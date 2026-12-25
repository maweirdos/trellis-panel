import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { checkedDirectory, components, directoryIdentity, hash, pathKey } from '@main/services/private-conversations/files'
import type { TaskChanges, TaskChangesRequest, TaskTurnChanges } from '@shared/task-changes'
import type { TaskExecutionSession, TaskExecutionWorkspace } from '@shared/task-execution-session'
import { withTreeChanges } from './adoption-guard'
import {
  assertSnapshotRoot, changedFiles, checkedPatch, fingerprint, snapshot, writePatch, type AdoptionSnapshot,
} from './adoption-snapshot'
import { assertPanelDirectories } from './panel-admission'
import { OID_RE, resolveEffectiveBaseForBranch, resolveTargetBranchName } from './worktree-baseline'
import { changeBudget, collectTreeDiff } from './worktree-manager'

type Point = TaskTurnChanges['before'][number]
type Member = TaskChanges['members'][number]
interface Repository {
  key: string
  name: string
  root: string
  exclude: string[]
  base?: string
  targetBranch?: string
}

export function comparisonChildren(workspace: TaskExecutionWorkspace) {
  const children = workspace.isolation === 'direct' ? workspace.directMembers : workspace.childWorktrees
  const keys = new Set<string>()
  return (children ?? []).map(child => {
    const key = child.relPath
    if (key.includes('\\') || keys.has(pathKey(key)) ||
        pathKey(components(workspace.repoRoot, key)) !== pathKey(checkedDirectory(child.repoRoot))) {
      throw new Error('子仓库与任务记录不符，请核对工作树。')
    }
    keys.add(pathKey(key))
    if ('worktreePath' in child) {
      if (!workspace.worktreePath || pathKey(components(workspace.worktreePath, key)) !== pathKey(checkedDirectory(child.worktreePath))) {
        throw new Error('子工作树与任务记录不符。')
      }
      return child
    }
    if (directoryIdentity(child.repoRoot) !== child.repoIdentity) throw new Error('原地子仓库已被替换。')
    return { relPath: key, worktreePath: child.repoRoot, baseSha: child.baseSha }
  })
}

function repositories(workspace: TaskExecutionWorkspace, base?: string): Repository[] {
  const root = assertPanelDirectories(workspace)
  const children = comparisonChildren(workspace)
  const isWorktree = workspace.isolation === 'worktree'
  const repos: Repository[] = []
  const umbrella = children.length > 0 && !base && !existsSync(join(root, '.git')) &&
    (workspace.isolation === 'direct' || workspace.baseBranch === 'multi-repo')
  if (!umbrella) {
    repos.push({
      key: '.', name: workspace.repoName, root, base,
      targetBranch: isWorktree ? (resolveTargetBranchName(workspace, '.', workspace.baseBranch) ?? undefined) : undefined,
      exclude: children.map(child => child.relPath),
    })
  }
  for (const child of children) {
    const fallbackBranch = 'baseBranch' in child ? child.baseBranch : undefined
    repos.push({
      key: child.relPath, name: child.relPath, root: child.worktreePath, base: child.baseSha,
      targetBranch: isWorktree ? (resolveTargetBranchName(workspace, child.relPath, fallbackBranch) ?? undefined) : undefined,
      exclude: [],
    })
  }
  return repos
}

function repositoryIdentity(state: AdoptionSnapshot): string {
  return hash(JSON.stringify([state.id, state.commonId, state.head, state.branch, state.index]))
}

/** A missing member stays unavailable. Never reuse a previous turn's checkpoint. */
export async function captureTurnPoints(workspace: TaskExecutionWorkspace, before?: Point[]): Promise<Point[]> {
  const repos = repositories(workspace)
  const points: Point[] = []
  for (let i = 0; i < repos.length; i += 3) {
    const batch = await Promise.allSettled(repos.slice(i, i + 3).map(async repo => {
      const previous = before?.find(item => item.key === repo.key)
      const state = await snapshot(repo.root, repo.exclude)
      const point: Point = { key: repo.key, tree: state.tree, revision: state.revision, repository: repositoryIdentity(state) }
      if (previous && previous.tree !== state.tree) {
        const files = await changedFiles(repo.root, previous.tree, state.tree, repo.exclude)
        point.contents = fingerprint(repo.root, files)
      }
      return point
    }))
    for (const result of batch) if (result.status === 'fulfilled') points.push(result.value)
  }
  return points
}

function hasBaseline(repo: Repository): boolean {
  return Boolean(repo.base && OID_RE.test(repo.base))
}

function turnRange(session: TaskExecutionSession, repo: Repository) {
  const turn = session.delivery?.turnChanges
  const before = turn?.before.find(item => item.key === repo.key)
  const after = turn?.after?.find(item => item.key === repo.key)
  return before && after ? { before, after } : undefined
}

const changedSinceTurn = '本轮结束后文件、分支或暂存区已变化，无法撤销。'

function readOnly(session: TaskExecutionSession): boolean {
  return session.workspace.isolation === 'direct' && Boolean(session.workspace.directMembers?.length)
}

async function checkTurn(repo: Repository, before: Point, after: Point) {
  if (before.repository !== after.repository) throw new Error('本轮更改了提交、分支或暂存区，请在 IDE 中核对。')
  const live = await snapshot(repo.root, repo.exclude)
  if (!live.branch || live.revision !== after.revision || repositoryIdentity(live) !== after.repository) {
    throw new Error(changedSinceTurn)
  }
  const paths = await changedFiles(repo.root, before.tree, after.tree, repo.exclude)
  if (paths.length && fingerprint(repo.root, paths) !== after.contents) throw new Error(changedSinceTurn)
  return { live, paths }
}

export async function taskChanges(session: TaskExecutionSession, scope: TaskChangesRequest['scope']): Promise<TaskChanges> {
  const repos = repositories(session.workspace, session.delivery?.baseSha)
  const result: TaskChanges = { members: [], canRevert: false }
  const budget = changeBudget()
  for (const repo of repos) {
    const member: Member = { key: repo.key, name: repo.name, files: [] }
    result.members.push(member)
    try {
      if (!existsSync(join(repo.root, '.git'))) {
        member.problem = '缺少 Git 仓库，无法比较。'
        continue
      }
      if (scope !== 'uncommitted' && !hasBaseline(repo)) {
        member.problem = '缺少任务起点。'
        continue
      }
      if (scope === 'turn') {
        const range = turnRange(session, repo)
        if (!range) {
          member.problem = '缺少本轮快照。'
          continue
        }
        const { before, after } = range
        const diff = await collectTreeDiff(repo.root, before.tree, after.tree, repo.exclude, budget)
        member.files = diff.files
        if (diff.truncated) member.problem = '文件较多，仅显示部分。'
        if (readOnly(session)) continue
        try {
          await checkTurn(repo, before, after)
        } catch {
          result.revertProblem = '文件、分支或暂存区与快照不符，无法撤销。'
        }
        continue
      }
      const live = await snapshot(repo.root, repo.exclude)
      const from = scope === 'uncommitted'
        ? live.head
        : (repo.base && repo.targetBranch
          ? await resolveEffectiveBaseForBranch(repo.root, repo.base, live.head, repo.targetBranch)
          : repo.base)
      if (!from) throw new Error('缺少起点。')
      const diff = await collectTreeDiff(repo.root, from, live.tree, repo.exclude, budget)
      member.files = diff.files
      if (scope === 'uncommitted' && !diff.truncated && live.partial.length) {
        // A staged edit can be undone on disk while the index still contains a change.
        const visible = new Set(member.files.flatMap(file => [file.path, file.previousPath]))
        const canceled = live.partial.filter(path => !visible.has(path))
        if (canceled.length) {
          const staged = await collectTreeDiff(repo.root, live.head, undefined, repo.exclude, budget, canceled)
          await assertSnapshotRoot(repo.root, live)
          member.files.push(...staged.files)
          diff.truncated = staged.truncated
        }
      }
      if (diff.truncated) member.problem = '文件较多，仅显示部分。'
    } catch {
      member.problem = '无法核对仓库或快照，请在 IDE 中查看。'
    }
  }
  if (session.workspace.directMembers?.length) comparisonChildren(session.workspace)
  result.canRevert = scope === 'turn' && !readOnly(session) && !result.revertProblem && !result.members.some(member => member.problem) &&
    result.members.some(member => member.files.length > 0)
  return result
}

interface RevertPlan {
  repo: Repository
  before: Point
  after: Point
  live: AdoptionSnapshot
  paths: string[]
  patch: Buffer
}

/** Preflight every member before confirmation, then recheck the exact same trees under the workcopy lease. */
export async function revertTaskTurn(
  session: TaskExecutionSession,
  guard: () => void,
  confirm: (details: string) => Promise<boolean>,
): Promise<boolean> {
  if (readOnly(session)) throw new Error('原地多仓任务仅支持查看改动。')
  const repos = repositories(session.workspace, session.delivery?.baseSha)
  const plans: RevertPlan[] = []
  const lines: string[] = []
  for (const repo of repos) {
    const range = turnRange(session, repo)
    if (!hasBaseline(repo) || !range) throw new Error('缺少任务起点或本轮快照，无法撤销。')
    const { before, after } = range
    const { live, paths } = await checkTurn(repo, before, after)
    if (!paths.length) continue
    const patch = await checkedPatch(repo.root, after.tree, before.tree, repo.exclude)
    plans.push({ repo, before, after, live, paths, patch })
    lines.push(`${repo.name} · ${live.branch}`, ...paths.map(path => `  ${path}`))
  }
  if (!plans.length) throw new Error('本轮没有可撤销的文件。')
  const details = lines.join('\n')
  if (details.length > 4096 || lines.length > 80) throw new Error('本轮文件过多，请在 IDE 中逐项核对。')
  guard()
  if (!await confirm(details)) return false
  const root = assertPanelDirectories(session.workspace)
  await withTreeChanges([root], guard, async check => {
    const applied: { plan: RevertPlan; digest: string }[] = []
    try {
      for (const { repo, before, after } of plans) await checkTurn(repo, before, after)
      for (const plan of plans) {
        const { repo, live, paths, patch, before, after } = plan
        await check()
        await assertSnapshotRoot(repo.root, live)
        guard()
        if (fingerprint(repo.root, paths) !== after.contents) throw new Error(changedSinceTurn)
        await writePatch(repo.root, patch)
        const digest = fingerprint(repo.root, paths)
        const restored = await snapshot(repo.root, repo.exclude)
        if (restored.tree !== before.tree || repositoryIdentity(restored) !== before.repository ||
          fingerprint(repo.root, paths) !== digest) throw new Error(`请核对「${repo.name}」的撤销结果。`)
        applied.push({ plan, digest })
      }
      await check()
    } catch (error) {
      const pending: string[] = []
      for (const { plan, digest } of applied.reverse()) {
        const { repo, live, paths, patch, after } = plan
        try {
          await check()
          await assertSnapshotRoot(repo.root, live)
          guard()
          if (fingerprint(repo.root, paths) !== digest) throw new Error(changedSinceTurn)
          await writePatch(repo.root, patch, true)
          if (fingerprint(repo.root, paths) !== after.contents) throw new Error(changedSinceTurn)
        } catch {
          pending.push(repo.name)
        }
      }
      if (pending.length) throw new Error(`撤销中断，请核对 ${pending.join('、')}。`, { cause: error })
      throw error
    }
  })
  return true
}

import { lstatSync } from 'node:fs'
import { lstat, opendir } from 'node:fs/promises'
import { join } from 'node:path'
import { directoryIdentity, hash, readRegular } from '@main/services/private-conversations/files'
import { listActiveTerminalsInDirectory } from '@main/services/terminal/worktree-coordinator'
import { inspectWorkcopyUse } from '@main/services/workcopy-use/client'
import { isActiveTaskExecutionStatus, type TaskExecutionSession } from '@shared/task-execution-session'
import { pendingPlatformRecords } from '@shared/task-release'
import type { WorktreeReclamation, WorktreeResourceView } from '@shared/task-worktree-resources'
import { withTreeChanges } from './adoption-guard'
import { assertSnapshotRoot, snapshot } from './adoption-snapshot'
import { activeIntegrations } from './code-delivery-copies'
import { assertPanelDirectories } from './panel-admission'
import { inspectWorktreeDeletion, umbrellaFiles, worktreeRepositories } from './worktree-adoption'
import { isValidHydratedDependency } from './worktree-dependency-links'
import {
  adoptionGit as git,
  assertManagedWorktree,
  isEphemeralWorktreeNoisePath,
  removeManagedMember,
} from './worktree-manager'

type Member = ReturnType<typeof worktreeRepositories>[number]
type Entry = WorktreeReclamation['members'][number]
type Resource = WorktreeResourceView['members'][number]
const envExtra = { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' }

export function retentionBlocker(session: TaskExecutionSession, stopping = false): string | undefined {
  if (session.worktreeProtected) return '已保护此工作树'
  if (!stopping && (isActiveTaskExecutionStatus(session.status) || session.stopIntent || session.botDelegation?.state === 'driving')) return '任务正在运行'
  if (session.turnDelivery && ['unknown', 'queued', 'pending'].includes(session.turnDelivery.state)) return '会话发送结果待核对'
  return deliveryRemovalBlocker(session)
}

export function deliveryRemovalBlocker(session: TaskExecutionSession): string | undefined {
  if (session.adoptionRecords?.some(item => item.state === 'pending')) return '应用结果待核对'
  if (session.codeDelivery?.records.some(item => item.status === 'pending' || item.status === 'unknown')) return '交付结果待核对'
  if (pendingPlatformRecords(session.releaseHistory ?? []).length) return '平台操作待核对'
  if (activeIntegrations(session).length) return '请先在提交代码中释放集成目录'
  return undefined
}

function members(session: TaskExecutionSession): Member[] {
  const parent = assertManagedWorktree(session)
  const { workspace } = session
  if (!workspace.worktreeIdentity || !workspace.repoIdentity || workspace.isolation !== 'worktree' ||
      directoryIdentity(workspace.repoRoot) !== workspace.repoIdentity) throw new Error('原项目目录身份待核对。')
  const progress = session.worktreeReclamation
  if (!progress) assertPanelDirectories(workspace)
  const rootMissing = !lstatSync(parent, { throwIfNoEntry: false })
  const repos = rootMissing ? [] : worktreeRepositories(session)
  const result = repos.filter(repo => repo.key !== '.').reverse()
  const root = repos.find(repo => repo.key === '.')
  if (rootMissing) {
    if (!progress || progress.members.some(row => row.key !== '.' && row.state !== 'removed')) throw new Error('工作树目录缺失，请核对现场。')
    for (const child of [...workspace.childWorktrees ?? []].reverse()) {
      result.push({ key: child.relPath, root: child.repoRoot, source: child.worktreePath, branch: child.worktreeBranch,
        name: child.relPath, target: null, exclude: [] })
    }
  }
  result.push(root ?? { key: '.', name: workspace.repoName, root: workspace.repoRoot, source: parent,
    branch: rootMissing && workspace.baseBranch !== 'multi-repo' ? workspace.worktreeBranch : undefined,
    base: session.delivery?.baseSha,
    target: workspace.targetBranches?.['.'] ?? workspace.baseBranch?.replace(/^refs\/remotes\/[^/]+\//, '') ?? null,
    exclude: result.map(item => item.key) })
  if (progress) {
    const byKey = new Map(progress.members.map(row => [row.key, row]))
    const identity = hash(JSON.stringify([byKey.get('.')?.directory, ...(workspace.childWorktrees ?? []).map(child => [
      child.relPath, byKey.get(child.relPath)?.original, byKey.get(child.relPath)?.directory,
    ])]))
    if (identity !== workspace.worktreeIdentity || result.length !== progress.members.length ||
        result.some((member, i) => progress.members[i]?.key !== member.key)) throw new Error('回收记录与原工作树不匹配。')
  }
  return result
}

const DIR_STAT_BATCH_SIZE = 64

async function directoryBytes(repo: Member): Promise<number> {
  const stack = ['']
  let bytes = 0
  let count = 0
  while (stack.length) {
    const prefix = stack.pop() ?? ''
    const dir = join(repo.source, prefix)
    if ((await lstat(dir)).isSymbolicLink()) throw new Error('目录已重定向')
    const filesToStat: string[] = []
    for await (const item of await opendir(dir)) {
      if (++count > 300_000) throw new Error('文件过多，请手动核对')
      const relative = prefix ? `${prefix}/${item.name}` : item.name
      if (repo.exclude.includes(relative)) continue
      if (item.isDirectory() && !item.isSymbolicLink()) stack.push(relative)
      else filesToStat.push(join(dir, item.name))
    }
    for (let i = 0; i < filesToStat.length; i += DIR_STAT_BATCH_SIZE) {
      const batch = filesToStat.slice(i, i + DIR_STAT_BATCH_SIZE)
      const stats = await Promise.all(batch.map(filePath => lstat(filePath)))
      for (const st of stats) bytes += st.size
    }
  }
  return bytes
}

/** Git ignores private files even during worktree removal. Only unchanged copies may be discarded. */
async function checkPrivateFiles(session: TaskExecutionSession, repo: Member): Promise<void> {
  if (!repo.branch) {
    if (umbrellaFiles(repo.source, repo.root, new Set(repo.exclude)).length) throw new Error('基座有本机独有文件')
    return
  }
  const lock = await git.text(['rev-parse', '--path-format=absolute', '--git-path', 'locked'], { cwd: repo.source, envExtra })
  if (lstatSync(lock.stdout.trim(), { throwIfNoEntry: false })) throw new Error('工作树已被 Git 锁定')
  // 校验并放行由系统挂载的 node_modules 依赖（目录联接或离线安装产物），避免 ls-files 深入扫描十万级依赖文件并误报私有文件
  const repoHydratedExcludes: string[] = []
  for (const rawDep of session.workspace.hydratedDependencies ?? []) {
    const rel = repo.key === '.'
      ? rawDep
      : rawDep.startsWith(`${repo.key}/`)
        ? rawDep.slice(repo.key.length + 1)
        : null
    if (!rel) continue
    if (repo.key === '.' && repo.exclude.some(key => rel === key || rel.startsWith(`${key}/`))) continue
    if (isValidHydratedDependency(repo.source, repo.root, rel)) {
      repoHydratedExcludes.push(rel)
    }
  }
  const args = [
    'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', '.',
    ...git.buildExcludePathspecs([...repo.exclude, ...repoHydratedExcludes]),
  ]
  const bytes = await git.buffer(args, { cwd: repo.source, envExtra })
  const ignored = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\0').filter(Boolean)
  const included = new Set(session.workspace.materializedIncludes)
  for (const path of ignored) {
    // Git can still list an ignored nested worktree as a single directory path.
    if (repo.exclude.some(key => path === `${key}/`)) continue
    if (isEphemeralWorktreeNoisePath(path)) continue
    const name = repo.key === '.' ? path : `${repo.key}/${path}`
    if (!included.has(name) || !readRegular(repo.source, path).bytes.equals(readRegular(repo.root, path).bytes)) {
      throw new Error(`有本机独有文件 · ${path}`)
    }
  }
}

export async function inspectSessionRemoval(session: TaskExecutionSession) {
  const problem = retentionBlocker(session, true)
  if (problem) throw new Error(problem)
  if (session.worktreeReclamation) throw new Error('请先在工作树管理中完成剩余回收。')
  const repos = members(session)
  for (const repo of repos) {
    const { uses } = await inspectWorkcopyUse(repo.source)
    if (uses.some(use => use.owner.kind !== 'agent' || use.state === 'unknown')) throw new Error(`${repo.name} 仍有服务或 Git 操作占用。`)
    await checkPrivateFiles(session, repo)
  }
  const inspected = await inspectWorktreeDeletion(session)
  return {
    ...inspected,
    async confirm(path: string) {
      const repo = repos.find(item => item.source === path)
      if (!repo) throw new Error('待清理目录已变化。')
      await inspected.confirm(path)
      await checkPrivateFiles(session, repo)
    },
  }
}

async function checkReachable(repo: Member, head: string): Promise<void> {
  const options = { cwd: repo.root, envExtra }
  if (head === repo.base) {
    const refs = await git.text(['for-each-ref', `--contains=${head}`, '--format=%(refname)', 'refs/heads', 'refs/remotes'], options)
    if (refs.stdout.split(/\r?\n/).some(ref => ref && !ref.startsWith('refs/heads/crux/'))) return
    throw new Error('任务起点已失去原分支引用')
  }
  if (!repo.target || repo.target === repo.branch) throw new Error('提交的合入目标待核对')
  const merged = await git.text(['merge-base', '--is-ancestor', head, `refs/heads/${repo.target}`], options)
    .then(() => true, () => false)
  if (!merged) throw new Error(`提交尚未合入 ${repo.target}`)
}

async function inspectMember(session: TaskExecutionSession, repo: Member, saved?: Entry) {
  const original = directoryIdentity(repo.root)
  if (saved && original !== saved.original) throw new Error('原仓库已替换')
  if (!lstatSync(repo.source, { throwIfNoEntry: false })) {
    if (!saved || saved.state === 'pending') throw new Error('工作树意外缺失')
    return { entry: saved, revision: 'missing' }
  }
  const directory = directoryIdentity(repo.source)
  if (saved && (saved.directory !== directory || saved.state === 'removed')) throw new Error('工作树已替换')
  const entry: Entry = { key: repo.key, directory, original, state: 'pending' }
  if (!repo.branch) {
    await checkPrivateFiles(session, repo)
    return { entry, revision: directory }
  }
  const state = await snapshot(repo.source, repo.exclude)
  const common = (await git.text(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repo.root, envExtra })).stdout.trim()
  if (state.commonId !== hash(directoryIdentity(common)) || state.branch !== repo.branch ||
      !lstatSync(join(repo.source, '.git')).isFile() || (saved && (saved.head !== state.head || saved.commonId !== state.commonId))) {
    throw new Error('工作树分支或仓库已变化')
  }
  if (state.localFiles.length) throw new Error(`${state.localFiles.length} 个文件待提交 · ${state.localFiles[0]}`)
  await checkReachable(repo, state.head)
  await checkPrivateFiles(session, repo)
  await assertSnapshotRoot(repo.source, state)
  entry.head = state.head
  entry.commonId = state.commonId
  return { entry, revision: state.revision }
}

export async function inspectResources(session: TaskExecutionSession, days: WorktreeResourceView['days'], eligibleAt?: number) {
  const progress = session.worktreeReclamation
  const view: WorktreeResourceView = {
    revision: '', days, eligibleAt, protected: Boolean(session.worktreeProtected), members: [],
    state: progress?.completedAt ? 'reclaimed' : progress ? 'partial' : 'kept',
  }
  const entries: Entry[] = []
  const revisions: string[] = []
  let hasNonTerminalUsers = false
  let hasActiveTerminals = false
  if (progress?.completedAt) {
    view.members = progress.members.map(item => ({ key: item.key, removed: true, users: [], bytes: 0 }))
  } else {
    view.problem = retentionBlocker(session)
    const repos = members(session)
    const inspectedMembers = await Promise.all(repos.map(async repo => {
      const saved = progress?.members.find(row => row.key === repo.key)
      const row: Resource = {
        key: repo.key,
        removed: saved?.state === 'removed',
        users: [],
        bytes: saved?.state === 'removed' ? 0 : undefined,
      }
      try {
        if (lstatSync(repo.source, { throwIfNoEntry: false })) {
          if (saved && (row.removed || directoryIdentity(repo.source) !== saved.directory)) throw new Error('工作树已替换')
          const [uses, bytes] = await Promise.all([
            inspectWorkcopyUse(repo.source),
            directoryBytes(repo),
          ])
          const activeTerminals = listActiveTerminalsInDirectory(repo.source)
          if (uses.uses.length > 0) hasNonTerminalUsers = true
          if (activeTerminals.length > 0) hasActiveTerminals = true
          row.users = [...new Set([
            ...uses.uses.map(use => use.owner.label + (use.state === 'unknown' ? ' · 待核对' : '')),
            ...activeTerminals.map(item => item.label),
          ])]
          row.bytes = bytes
          if (row.users.length || view.problem) return { row }
        }
        const checked = await inspectMember(session, repo, saved)
        return { row, checked }
      } catch (error) {
        row.problem = error instanceof Error ? error.message : '目录状态待核对'
        return { row }
      }
    }))
    for (const item of inspectedMembers) {
      view.members.push(item.row)
      if (item.checked) {
        entries.push(item.checked.entry)
        revisions.push(item.checked.revision)
      }
    }
    if (!view.problem && entries.length === view.members.length && !progress) view.state = 'available'
  }
  view.revision = hash(JSON.stringify([session.id, session.updatedAt, session.workspace, progress, view, entries, revisions]))
  return { view, entries, revisions, hasNonTerminalUsers, hasActiveTerminals }
}

async function removeBranch(repo: Member, entry: Entry, guard: () => void): Promise<void> {
  if (!repo.branch || !entry.head) return
  const ref = `refs/heads/${repo.branch}`
  const options = { cwd: repo.root, envExtra }
  const common = (await git.text(['rev-parse', '--path-format=absolute', '--git-common-dir'], options)).stdout.trim()
  if (hash(directoryIdentity(common)) !== entry.commonId) throw new Error('Git 仓库已变化，保留临时分支。')
  const refs = (await git.text(['for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)%09%(worktreepath)', ref], options)).stdout
  const branch = refs.split(/\r?\n/).find(line => line.startsWith(`${ref}\t`))
  if (!branch) return
  await checkReachable(repo, entry.head)
  if (branch !== `${ref}\t${entry.head}\t\t` || directoryIdentity(repo.root) !== entry.original ||
      hash(directoryIdentity(common)) !== entry.commonId) throw new Error('临时分支已变化或被其他工作树占用。')
  guard()
  await git.text(['update-ref', '--no-deref', '-d', ref, entry.head], options)
}

export async function reclaimResources(
  session: TaskExecutionSession, checked: Awaited<ReturnType<typeof inspectResources>>,
  guard: () => void, save: (progress: WorktreeReclamation) => void,
): Promise<void> {
  const { view, entries, revisions } = checked
  const repos = members(session)
  if (view.problem || entries.length !== repos.length || session.worktreeReclamation?.completedAt) throw new Error('请先处理工作树中的待核对项。')
  let progress = session.worktreeReclamation ?? { startedAt: new Date().toISOString(), members: entries }
  const mark = (key: string, state: Entry['state']): void => {
    guard()
    progress = { ...progress, members: progress.members.map(row => row.key === key ? { ...row, state } : row) }
    save(progress)
  }
  const root = assertManagedWorktree(session)
  const roots = lstatSync(root, { throwIfNoEntry: false }) ? [root] : []
  await withTreeChanges(roots, guard, async check => {
    for (const [index, repo] of repos.entries()) {
      const entry = progress.members[index]
      if (entry.state === 'removed') continue
      if (revisions[index] !== 'missing') {
        await removeManagedMember(repo.root, repo.source, Boolean(repo.branch), async () => {
          await check()
          const now = await inspectMember(session, repo, entry)
          if (now.revision !== revisions[index]) throw new Error('工作树已变化，请重新核对。')
          await check()
          if (directoryIdentity(repo.source) !== entry.directory || directoryIdentity(repo.root) !== entry.original) throw new Error('目录已变化。')
          if (repo.key === '.' && repos.some(item => item.key !== '.' && lstatSync(item.source, { throwIfNoEntry: false }))) {
            throw new Error('子仓库目录仍有内容，请核对。')
          }
          mark(repo.key, 'removing')
        })
      }
      guard()
      await removeBranch(repo, entry, guard)
      mark(repo.key, 'removed')
    }
  })
  guard()
  save({ ...progress, completedAt: new Date().toISOString() })
}

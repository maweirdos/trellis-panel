import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { components, directoryIdentity, hash, pathKey, readRegular } from '@main/services/private-conversations/files'
import type { TaskAdoptionMember, TaskAdoptionPreview, TaskAdoptionRecord, TaskAdoptionRequest } from '@shared/task-adoption'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { withTreeChanges } from './adoption-guard'
import {
  assertSnapshotRoot,
  changedFiles,
  changedFilesIgnoreEol,
  checkedPatch,
  fingerprint,
  lightSnapshot,
  materializeSnapshot,
  MergeConflictError,
  mergedTree,
  snapshot,
  targetDriftCount,
  writePatch,
  type AdoptionSnapshot,
} from './adoption-snapshot'
import { isAncestorCommit, OID_RE, resolveEffectiveBase, resolveTargetBranchName } from './worktree-baseline'
import { adoptionGit, isEphemeralWorktreeNoisePath } from './worktree-manager'

interface Repository {
  key: string
  name: string
  source: string
  root: string
  base?: string
  branch?: string
  target: string | null
  exclude: string[]
}

interface Plan {
  repo: Repository
  member: TaskAdoptionMember
  effectiveBase?: string
  source?: AdoptionSnapshot
  target?: AdoptionSnapshot
  targetRevision?: string
  previous?: TaskAdoptionRecord
  healedPending?: { readonly originalIndex: number; readonly healed: TaskAdoptionRecord }
  write?: {
    input: Buffer
    afterTree: string
    files: string[]
    beforeDigest: string
    sourceDigest: string
    identity: string
  }
}

export function worktreeRepositories(session: TaskExecutionSession): Repository[] {
  const workspace = session.workspace
  const parent = workspace.worktreePath
  if (!parent || workspace.isolation !== 'worktree') throw new Error('请选择隔离工作树中的任务。')
  const children = workspace.childWorktrees ?? []
  const repos: Repository[] = []
  if (workspace.baseBranch !== 'multi-repo' || existsSync(join(workspace.repoRoot, '.git'))) {
    repos.push({
      key: '.', name: workspace.repoName, source: parent, root: workspace.repoRoot,
      base: session.delivery?.baseSha, branch: workspace.worktreeBranch,
      target: resolveTargetBranchName(workspace, '.', workspace.baseBranch),
      exclude: children.map(child => child.relPath),
    })
  }
  const keys = new Set<string>()
  for (const child of children) {
    const key = child.relPath
    if (key.includes('\\') || keys.has(pathKey(key)) ||
        pathKey(components(parent, key)) !== pathKey(child.worktreePath) ||
        pathKey(components(workspace.repoRoot, key)) !== pathKey(child.repoRoot)) {
      throw new Error(`子仓库「${key}」与任务记录不匹配，请重新核对工作树。`)
    }
    keys.add(pathKey(key))
    repos.push({
      key, name: key, source: child.worktreePath, root: child.repoRoot, exclude: [],
      base: child.baseSha, branch: child.worktreeBranch,
      target: resolveTargetBranchName(workspace, key, child.baseBranch),
    })
  }
  return repos
}

function unique(files: string[]): string[] {
  return Array.from(new Set(files))
}

function repositoryPair(
  session: TaskExecutionSession,
  repo: Repository,
  source: Pick<AdoptionSnapshot, 'id' | 'commonId' | 'branch'>,
  target: Pick<AdoptionSnapshot, 'id' | 'commonId' | 'branch'>,
): string {
  if (source.commonId !== target.commonId || source.id === target.id || !repo.branch || source.branch !== repo.branch) {
    throw new Error('工作树分支或仓库身份已变化，请核对原任务目录。')
  }
  const identity = hash(JSON.stringify([source.id, source.commonId, target.id, repo.base]))
  if (session.adoptionRecords?.some(record => record.key === repo.key && record.identity !== identity)) {
    throw new Error('工作副本已变化，无法核对上次应用的内容。')
  }
  return identity
}

class PendingAdoptionUnverifiedError extends Error {
  readonly pendingAt: string
  constructor(pendingAt: string) {
    super('上次应用中断，原项目的部分文件已变化，请核对后再试。')
    this.name = 'PendingAdoptionUnverifiedError'
    this.pendingAt = pendingAt
  }
}

class BranchMismatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BranchMismatchError'
  }
}

async function priorApplication(
  records: TaskAdoptionRecord[], repo: Repository, source: AdoptionSnapshot, target: AdoptionSnapshot,
): Promise<{
  readonly record?: TaskAdoptionRecord
  readonly healedPending?: { readonly originalIndex: number; readonly healed: TaskAdoptionRecord }
}> {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i]
    if (record.key !== repo.key || record.target !== target.branch || record.state === 'rolled-back') continue
    if (record.state === 'applied') return { record }
    // A crash or Windows CRLF/IDE index-cache false mismatch can leave a pending record after Git already wrote the files.
    const current = fingerprint(repo.root, record.files)
    if (current === record.beforeDigest) continue
    const [changed, eolChanged] = await Promise.all([
      changedFiles(repo.root, record.afterTree, target.tree, repo.exclude),
      changedFilesIgnoreEol(repo.root, record.afterTree, target.tree, repo.exclude),
    ])
    if (!changed.some(path => record.files.includes(path)) || !eolChanged.some(path => record.files.includes(path))) {
      const healed: TaskAdoptionRecord = {
        ...record,
        afterTree: target.tree,
        afterDigest: current,
        state: 'applied',
      }
      return { record: healed, healedPending: { originalIndex: i, healed } }
    }
    // 若原项目相关文件已与当前任务工作树内容一致（仅忽略 EOL），说明改码已落盘，自动自愈避免永久死锁
    const sourceDiff = await changedFilesIgnoreEol(repo.root, source.tree, target.tree, repo.exclude)
    if (!sourceDiff.some(path => record.files.includes(path))) {
      const healed: TaskAdoptionRecord = {
        ...record,
        sourceHead: source.head,
        sourceTree: source.tree,
        afterTree: target.tree,
        afterDigest: current,
        state: 'applied',
      }
      return { record: healed, healedPending: { originalIndex: i, healed } }
    }
    throw new PendingAdoptionUnverifiedError(record.at)
  }
  return {}
}

async function prepare(
  session: TaskExecutionSession, repo: Repository, requested?: string,
): Promise<Plan> {
  const lastTarget = session.adoptionRecords?.findLast(record => record.key === repo.key && record.state === 'applied')?.target
  const member: TaskAdoptionMember = {
    key: repo.key, name: repo.name, branch: null, target: repo.target ?? requested ?? lastTarget ?? null,
    files: [], applied: false, dirty: false,
  }
  const plan: Plan = { repo, member }
  try {
    const [source, lightTarget] = await Promise.all([snapshot(repo.source, repo.exclude), lightSnapshot(repo.root, repo.exclude)])
    plan.source = source
    plan.targetRevision = lightTarget.revision
    member.branch = lightTarget.branch
    member.localFiles = [...lightTarget.localFiles]
    member.dirty = lightTarget.localFiles.length > 0
    member.files = source.localFiles
    const identity = repositoryPair(session, repo, source, lightTarget)
    if (!repo.base || !OID_RE.test(repo.base)) {
      throw new Error('缺少任务起点提交，请先核对改动范围。')
    }
    const effectiveBase = await resolveEffectiveBase(repo.root, repo.base, source.head, lightTarget.head)
    plan.effectiveBase = effectiveBase
    const cumulative = source.head === effectiveBase && source.partial.length === 0
      ? (source.tree === source.headTree ? [] : source.localFiles)
      : await changedFiles(repo.source, effectiveBase, source.tree, repo.exclude)
    member.files = cumulative
    const hasPriorRecord = (session.adoptionRecords ?? []).some(
      record => record.key === repo.key && record.state !== 'rolled-back',
    )
    if (!hasPriorRecord && !cumulative.length) {
      member.state = 'no_changes'
      return plan
    }
    if (!member.target) throw new Error('请先确认原项目的目标分支。')
    if (requested && requested !== member.target) throw new Error(`任务目标为 ${member.target}，请核对所选分支。`)
    if (lightTarget.branch !== member.target) {
      throw new BranchMismatchError(`原项目当前为 ${lightTarget.branch ?? '分离 HEAD'}，请切换到 ${member.target} 后重新预览。`)
    }
    const drift = await targetDriftCount(repo.root, effectiveBase, lightTarget.head)
    member.targetDrifted = drift.drifted
    if (drift.count > 0) member.driftCount = drift.count
    const target = await materializeSnapshot(lightTarget)
    plan.target = target
    plan.targetRevision = target.revision
    member.localFiles = target.localFiles
    member.dirty = target.localFiles.length > 0
    const prior = await priorApplication(session.adoptionRecords ?? [], repo, source, target)
    const previous = prior.record
    plan.previous = previous
    plan.healedPending = prior.healedPending
    const priorCoversEffectiveBase = Boolean(
      previous && (
        effectiveBase === repo.base
        || await isAncestorCommit(repo.root, effectiveBase, previous.sourceHead)
      ),
    )
    let from = priorCoversEffectiveBase ? previous!.sourceTree : effectiveBase
    if (previous && priorCoversEffectiveBase) {
      const [priorFiles, changes, delta] = await Promise.all([
        changedFiles(repo.source, effectiveBase, previous.sourceTree, repo.exclude),
        changedFilesIgnoreEol(repo.root, previous.afterTree, target.tree, repo.exclude),
        changedFilesIgnoreEol(repo.source, from, source.tree, repo.exclude),
      ])
      member.files = delta.length ? delta : cumulative
      // A user may have committed the patch, edited another line or reverted it.
      // Only advance from the previous source if its effect is still present.
      if (changes.some(file => previous.files.includes(file) && !priorFiles.includes(file))) {
        throw new Error('原项目已改写上次恢复或删除的文件，请先核对变更。')
      }
      if (changes.some(file => priorFiles.includes(file))) {
        const restored = await mergedTree(repo.root, effectiveBase, previous.sourceTree, target.tree, repo.exclude)
        if (restored !== target.tree) {
          if (restored !== previous.afterTree && target.tree !== previous.beforeTree) {
            throw new Error('原项目已改写上次应用的内容，请先核对变更。')
          }
          from = effectiveBase
        }
      }
      if (from === previous.sourceTree && !delta.length) {
        if (fingerprint(repo.source, previous.files) !== previous.sourceDigest &&
            (await changedFilesIgnoreEol(repo.source, previous.sourceTree, source.tree, repo.exclude)).some(file => previous.files.includes(file))) {
          throw new Error('任务文件的实际内容或权限已变化，请核对换行和文件模式。')
        }
        member.applied = true
        member.state = 'applied'
        return plan
      }
    } else if (!cumulative.length) {
      if (previous) {
        member.applied = true
        member.state = 'applied'
      } else {
        member.state = 'no_changes'
      }
      return plan
    }
    await adoptionGit.text(['merge-base', '--is-ancestor', effectiveBase, source.head], { cwd: repo.source })
    const afterTree = await mergedTree(repo.root, from, source.tree, target.tree, repo.exclude)
    if (afterTree === target.tree || (await changedFilesIgnoreEol(repo.root, target.tree, afterTree, repo.exclude)).length === 0) {
      member.applied = true
      member.state = 'applied'
      return plan
    }
    const files = await changedFiles(repo.root, target.tree, afterTree, repo.exclude)
    member.files = files
    const beforeDigest = fingerprint(repo.root, files)
    const sourceDigest = fingerprint(repo.source, member.files)
    const input = await checkedPatch(repo.root, target.tree, afterTree, repo.exclude)
    plan.write = { input, afterTree, files, beforeDigest, sourceDigest, identity }
    // ORT 三方合并与补丁校验均已零冲突通过，直接进入可合回就绪态（不再把目标分支正常的无冲突推进标为阻断告警）。
    member.state = 'ready'
  } catch (error) {
    if (error instanceof MergeConflictError) {
      member.state = 'conflict'
      if (error.conflictFiles.length > 0) member.conflictFiles = error.conflictFiles
    } else if (error instanceof PendingAdoptionUnverifiedError) {
      member.state = 'unverified'
      member.pendingRecordAt = error.pendingAt
    } else if (error instanceof BranchMismatchError) {
      member.state = 'branch_mismatch'
    } else {
      member.state = 'error'
    }
    member.problem = error instanceof Error ? error.message : '无法核对仓库，请重新预览。'
  }
  return plan
}

async function review(
  session: TaskExecutionSession,
  targets?: Record<string, string>,
  onHeal?: (records: TaskAdoptionRecord[]) => TaskExecutionSession | void,
  onPreviewSync?: (members: readonly TaskAdoptionMember[], currentSession: TaskExecutionSession) => TaskExecutionSession | void,
): Promise<{
  preview: TaskAdoptionPreview
  plans: Plan[]
}> {
  const repos = worktreeRepositories(session)
  if (Object.keys(targets ?? {}).some(key => !repos.some(repo => repo.key === key))) {
    throw new Error('所选目标不属于当前任务。')
  }
  const plans: Plan[] = []
  for (let i = 0; i < repos.length; i += 3) {
    plans.push(...await Promise.all(repos.slice(i, i + 3).map(repo =>
      prepare(session, repo, targets && Object.hasOwn(targets, repo.key) ? targets[repo.key] : undefined))))
  }
  let revisionSession = session
  const healedEntries = plans.map(plan => plan.healedPending).filter((item): item is NonNullable<Plan['healedPending']> => Boolean(item))
  if (healedEntries.length > 0 && session.adoptionRecords && onHeal) {
    const nextRecords = [...session.adoptionRecords]
    for (const entry of healedEntries) {
      nextRecords[entry.originalIndex] = entry.healed
    }
    const updated = onHeal(nextRecords)
    revisionSession = updated ?? { ...session, adoptionRecords: nextRecords }
  }
  const members = plans.map(plan => plan.member)
  if (onPreviewSync) {
    const synced = onPreviewSync(members, revisionSession)
    if (synced) revisionSession = synced
  }
  const revision = hash(JSON.stringify([
    revisionSession.id, revisionSession.createdAt, revisionSession.updatedAt, revisionSession.threadId, revisionSession.workspace,
    revisionSession.sourceDigest, revisionSession.externalRef, revisionSession.adoptionRecords,
    plans.map(({ repo, member, source, target, targetRevision, write }) => [
      repo, member, source?.revision, target?.revision ?? targetRevision,
      write && [write.afterTree, write.beforeDigest, write.sourceDigest, hash(write.input)],
    ]),
  ]))
  return { plans, preview: { revision, members } }
}

export async function previewAdoption(
  session: TaskExecutionSession,
  targets?: Record<string, string>,
  onHeal?: (records: TaskAdoptionRecord[]) => TaskExecutionSession | void,
  onPreviewSync?: (members: readonly TaskAdoptionMember[], currentSession: TaskExecutionSession) => TaskExecutionSession | void,
): Promise<TaskAdoptionPreview> {
  return (await review(session, targets, onHeal, onPreviewSync)).preview
}

export function umbrellaFiles(source: string, root: string, children: Set<string>): string[] {
  const changed: string[] = []
  const stack = ['']
  let remaining = 16 * 1024 * 1024
  while (stack.length) {
    const parent = stack.pop() ?? ''
    for (const item of readdirSync(join(source, parent), { withFileTypes: true })) {
      const path = parent ? `${parent}/${item.name}` : item.name
      if (children.has(path) || isEphemeralWorktreeNoisePath(path)) continue
      if (item.isDirectory() && !item.isSymbolicLink()) {
        stack.push(path)
        continue
      }
      if (!item.isFile()) throw new Error(`基座中存在无法核对的文件，请手动检查。${path}`)
      const { bytes } = readRegular(source, path, remaining)
      remaining -= bytes.length
      try {
        if (bytes.equals(readRegular(root, path).bytes)) continue
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      changed.push(path)
    }
  }
  return changed
}

interface WorktreeDeletionInspection {
  dirty: boolean
  adopted: boolean
  dirtyFileCount: number
  dirtyRepos: string[]
  sampleFiles: string[]
  confirm(path: string): Promise<void>
}

export async function inspectWorktreeDeletion(session: TaskExecutionSession): Promise<WorktreeDeletionInspection> {
  const { workspace } = session
  const root = workspace.worktreePath
  if (!root) throw new Error('缺少任务工作树路径。')
  const { plans } = await review(session)
  const directories = new Map<string, string>()
  const pending: string[] = []
  const dirtyRepos: string[] = []
  const remember = (name: string, files: string[]): void => {
    if (!files.length) return
    dirtyRepos.push(name === '.' ? '主仓库' : name)
    pending.push(...files.map(file => name === '.' ? file : `${name}/${file}`))
  }
  let received = false
  for (const { repo, effectiveBase, source, target, member, previous } of plans) {
    if (!source || !target) throw new Error(member.problem ?? '工作树归属无法核对，请保留原目录。')
    repositoryPair(session, repo, source, target)
    directories.set(repo.source, directoryIdentity(repo.source))
    directories.set(repo.root, directoryIdentity(repo.root))
    // A prior timestamp or a matching patch in a different branch is insufficient.
    const applied = member.applied && previous?.sourceTree === source.tree && previous.sourceHead === source.head
    received ||= applied
    const paths = applied ? [...source.partial] : unique([...member.files, ...source.localFiles])
    const base = effectiveBase ?? repo.base
    if (!applied && !paths.length && (!base || source.head !== base)) {
      paths.push(`待核对提交 ${source.head.slice(0, 12)}`)
    }
    remember(repo.key, paths)
  }
  const children = new Set(workspace.childWorktrees?.map(child => child.relPath))
  const umbrella = !plans.some(plan => plan.repo.key === '.')
  if (umbrella) {
    directories.set(root, directoryIdentity(root))
    remember('.', umbrellaFiles(root, workspace.repoRoot, children))
  }
  return {
    dirty: pending.length > 0,
    adopted: received && !pending.length,
    dirtyFileCount: pending.length,
    dirtyRepos,
    sampleFiles: pending.slice(0, 5),
    async confirm(path: string): Promise<void> {
      const plan = plans.find(item => item.repo.source === path)
      if (directoryIdentity(path) !== directories.get(path)) throw new Error('隔离目录已被替换，已停止清理。')
      if (umbrella && path === root) {
        if (umbrellaFiles(path, workspace.repoRoot, children).length) throw new Error('非 Git 基座包含新改动，请先手动保留。')
        return
      }
      if (!plan || directoryIdentity(plan.repo.root) !== directories.get(plan.repo.root)) {
        throw new Error('原仓库目录已被替换，已停止清理。')
      }
      const [source, target] = await Promise.all([
        snapshot(path, plan.repo.exclude), snapshot(plan.repo.root, plan.repo.exclude),
      ])
      if (plan.source?.revision !== source.revision || plan.target?.revision !== target.revision) {
        throw new Error('清理期间文件、分支或暂存区已变化，已保留工作树。')
      }
      await assertSnapshotRoot(path, source)
    },
  }
}

type WritablePlan = Required<Pick<Plan, 'repo' | 'member' | 'write' | 'source' | 'target'>>

function assertWritable(plan: Plan): asserts plan is WritablePlan {
  if (plan.member.problem || !plan.write || !plan.target || !plan.source) {
    throw new Error(`仓库「${plan.member.name}」${plan.member.problem ?? '没有待应用的改动。'}`)
  }
}

export async function adoptWorktreeChanges(
  session: TaskExecutionSession,
  request: TaskAdoptionRequest,
  guard: () => void,
  save: (records: TaskAdoptionRecord[]) => void,
): Promise<void> {
  if (request.sessionId !== session.id) throw new Error('任务会话已变化，请重新预览。')
  const { plans, preview } = await review(session, request.targets)
  guard()
  if (preview.revision !== request.revision) throw new Error('任务或仓库已变化，请重新预览改动。')
  const selected = plans.filter(plan => request.selected.includes(plan.repo.key))
  if (!selected.length || selected.length !== request.selected.length) throw new Error('请选择当前任务中的仓库。')
  const writes: WritablePlan[] = []
  for (const plan of selected) {
    if (plan.member.applied) continue
    assertWritable(plan)
    writes.push(plan)
  }
  if (!writes.length) return
  const parent = writes.find(plan => plan.repo.key === '.')
  const roots = parent ? [parent.repo.root] : writes.map(plan => plan.repo.root)
  const records = [...(session.adoptionRecords ?? [])]
  const applied: { plan: WritablePlan; index: number }[] = []
  await withTreeChanges(roots, guard, async check => {
    let current = ''
    try {
      for (const plan of writes) {
        const { repo, source, target, member, write } = plan
        current = member.name
        const [liveSource, liveTarget] = await Promise.all([snapshot(repo.source, repo.exclude), snapshot(repo.root, repo.exclude)])
        if (source.revision !== liveSource.revision || target.revision !== liveTarget.revision || !target.branch) {
          throw new Error('仓库已变化，请重新预览。')
        }
        await check()
        await adoptionGit.retainTrees(repo.root, source.tree, target.tree, write.afterTree, guard)
        await Promise.all([assertSnapshotRoot(repo.source, source), assertSnapshotRoot(repo.root, target)])
        if (fingerprint(repo.source, member.files) !== write.sourceDigest || fingerprint(repo.root, write.files) !== write.beforeDigest) {
          throw new Error('文件内容已变化，请重新预览。')
        }
        const record: TaskAdoptionRecord = {
          key: repo.key, target: target.branch, revision: request.revision, identity: write.identity,
          sourceHead: source.head, sourceTree: source.tree, sourceDigest: write.sourceDigest,
          targetHead: target.head, targetIndex: target.index,
          beforeTree: target.tree, afterTree: write.afterTree, beforeDigest: write.beforeDigest, files: write.files,
          state: 'pending', at: new Date().toISOString(),
        }
        const index = records.push(record) - 1
        guard()
        save([...records])
        guard()
        await writePatch(repo.root, write.input)
        const afterDigest = fingerprint(repo.root, write.files)
        const after = await snapshot(repo.root, repo.exclude)
        let treeMatched = after.tree === write.afterTree
        if (!treeMatched) {
          // Windows 下 CRLF 补丁适配会令磁盘 blob 与未适配的 LF afterTree 哈希不同；
          // 通过 --ignore-cr-at-eol 验证全文零内容差异，并核对修改路径严格落在预期范围内。
          const [eolDiff, touched] = await Promise.all([
            changedFilesIgnoreEol(repo.root, write.afterTree, after.tree, repo.exclude),
            changedFiles(repo.root, target.tree, after.tree, repo.exclude),
          ])
          const expectedSet = new Set(write.files)
          treeMatched = eolDiff.length === 0 && touched.every(file => expectedSet.has(file))
        }
        if (!treeMatched || after.index !== target.index || after.head !== target.head ||
            after.id !== target.id || after.branch !== target.branch || fingerprint(repo.root, write.files) !== afterDigest) {
          // 仅在目录、分支、HEAD 与暂存区均未漂移时尝试安全逆向撤回当前仓库，避免残留 pending 记录导致下次死锁
          if (after.id === target.id && after.branch === target.branch && after.head === target.head && after.index === target.index) {
            try {
              await writePatch(repo.root, write.input, true)
              if (fingerprint(repo.root, write.files) === write.beforeDigest) {
                records[index] = { ...record, state: 'rolled-back' }
                guard()
                save([...records])
              }
            } catch {
              // 撤回失败时保留 pending 记录待人工核对
            }
          }
          throw new Error('写入后仓库发生变化，请核对原项目。')
        }
        records[index] = { ...record, afterTree: after.tree, state: 'applied', afterDigest }
        applied.push({ plan, index })
        guard()
        save([...records])
      }
    } catch (error) {
      const results: string[] = []
      for (const { plan, index } of applied.reverse()) {
        const { repo, write, target } = plan
        try {
          const after = await snapshot(repo.root, repo.exclude)
          await check()
          await assertSnapshotRoot(repo.root, target)
          if (after.tree !== records[index].afterTree || fingerprint(repo.root, write.files) !== records[index].afterDigest) {
            throw new Error('写入后文件已变化。')
          }
          guard()
          await writePatch(repo.root, write.input, true)
          if (fingerprint(repo.root, write.files) !== write.beforeDigest) throw new Error('无法确认撤回结果。')
          records[index] = { ...records[index], state: 'rolled-back' }
          guard()
          save([...records])
          results.push(`${repo.name} 已撤回`)
        } catch {
          results.push(`${repo.name} 撤回结果待核对`)
        }
      }
      const detail = error instanceof Error ? error.message : '请重新预览。'
      throw new Error(`仓库「${current}」应用结果待核对。${detail} ${results.join('，')}`.trim(), { cause: error })
    }
  })
}

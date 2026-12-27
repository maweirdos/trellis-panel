import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { hash, pathKey } from '@main/services/private-conversations/files'
import { resolveWorkcopy } from '@main/services/workcopy-use/identity'
import {
  type CodeDeliveryChoice,
  type CodeDeliveryIntegrationCopy,
  type CodeDeliveryMember,
  type CodeDeliveryPreview,
  type CodeDeliveryPreviewRequest,
  codeDeliveryChoiceSchema,
} from '@shared/task-code-delivery'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { changedFiles, changedFilesIgnoreEol, mergedTree, selectedTree } from './adoption-snapshot'
import { activeIntegrations, deliveryChoices, deliveryRecords, integrationIdentity } from './code-delivery-copies'
import { planFixes, reviewExternalMerge } from './code-delivery-fixes'
import {
  contains,
  deliveryCopy,
  deliveryCopyLight,
  deliveryEffect,
  divergence,
  integrationTree,
  materializeDeliveryCopy,
  remoteIdentity,
  unmaterializedDeliveryCopy,
  type DeliveryCopy,
  type LightDeliveryCopy,
} from './code-delivery-git'
import { checkRelease, localTarget } from './code-delivery-worktree'
import { memberDirectories } from './member-context'
import { reviewPage } from './review-links'
import { inspectDeliveryVerification } from './verification'
import { resolveEffectiveBase, resolveEffectiveBaseForBranch, resolveTargetBranchName } from './worktree-baseline'
import { changeBudget, collectTreeDiff } from './worktree-manager'

export interface DeliveryPlan {
  member: CodeDeliveryMember
  task: DeliveryCopy
  original?: DeliveryCopy
  source: DeliveryCopy
  destination: DeliveryCopy
  target: string
  branch: string
  exclude: string[]
  tree: string
  base: string
  externalCommit?: string
  integrateHead?: string
  remoteId?: string
  pushHead?: string | null
  evidence?: string
  copy?: CodeDeliveryIntegrationCopy
  targetTip?: string
  picks?: string[]
  additional?: boolean
  pickConflict?: boolean
}

function repositories(session: TaskExecutionSession, versionId?: string) {
  const { workspace } = session
  const additional = versionId && versionId !== session.externalRef?.selectedFixVersionId
  const versions = session.externalRef?.additionalFixTargets?.filter(item => item.versionId === versionId)
  if (additional && (session.externalRef?.providerId !== 'jira' || versions?.length !== 1)) {
    throw new Error('此版本未列入当前任务的修复目标。')
  }
  const targets = additional ? versions?.[0].targetBranches : workspace.targetBranches
  const children = workspace.isolation === 'worktree' ? workspace.childWorktrees : workspace.directMembers
  const entries = (children ?? []).map(child => ({
    key: child.relPath, name: child.relPath, base: child.baseSha, baseBranch: child.baseBranch,
    branch: 'worktreeBranch' in child ? child.worktreeBranch : child.baseBranch,
    exclude: [] as string[],
  }))
  if (existsSync(join(workspace.repoRoot, '.git'))) {
    entries.unshift({
      key: '.', name: workspace.repoName, base: session.delivery?.baseSha, baseBranch: workspace.baseBranch,
      branch: workspace.worktreeBranch ?? workspace.baseBranch, exclude: entries.map(entry => entry.key),
    })
  }
  return entries.filter(entry => !additional || !children?.length || entry.key !== '.').map(entry => ({
    ...entry, additional: Boolean(additional), turnId: session.turnDelivery?.commandId,
    target: resolveTargetBranchName(
      workspace,
      entry.key,
      additional ? undefined : entry.baseBranch,
      additional ? (targets ?? null) : targets,
    ) ?? undefined,
    versionId: versionId ?? session.externalRef?.selectedFixVersionId,
  }))
}

type Repository = ReturnType<typeof repositories>[number]

function initialMember(session: TaskExecutionSession, repo: Repository, requested?: CodeDeliveryChoice): CodeDeliveryMember {
  const saved = deliveryChoices(session, repo.versionId)
  const records = deliveryRecords(session, repo.versionId).filter(record => record.key === repo.key)
  const previous = saved && Object.hasOwn(saved, repo.key) ? saved[repo.key] : undefined
  const rule = session.deliveryRules?.find(item => item.memberKey === repo.key)
  const choice: CodeDeliveryChoice = { ...(requested ?? previous ?? { mode: rule?.mode ?? 'local' }) }
  // A saved source selection belongs to the reviewed pair of copies in that turn.
  if (!requested && !records.some(row => row.status === 'pending' || row.status === 'unknown') &&
      (!choice.sourceRevision || records.at(-1)?.turnId !== session.turnDelivery?.commandId)) {
    choice.location = undefined
    choice.sourceRevision = undefined
    choice.paths = undefined
  }
  if (repo.additional || choice.fixCommits?.length) choice.isolated = true
  if (records.some(row => row.isolated && (row.status === 'pending' || row.status === 'unknown'))) choice.isolated = true
  const target = repo.target
  return {
    key: repo.key, versionId: repo.versionId, name: repo.name, choice, revision: '', target: target ?? null,
    location: choice.location ?? 'task', taskBranch: null, originalBranch: null, head: null,
    availablePaths: [], selectedPaths: [], files: [], actions: [], remotes: [], commits: [],
    needsSource: false, verified: false, published: false, effect: 'unconfirmed', incoming: 0, outgoing: 0,
    records,
  }
}

async function chooseSource(
  session: TaskExecutionSession, member: CodeDeliveryMember, repo: Repository,
  task: DeliveryCopy, original: DeliveryCopy, changed: string[], effectiveBase: string,
): Promise<DeliveryCopy> {
  const choice = member.choice
  if (task === original) {
    member.location = 'original'
    choice.location = 'original'
    return original
  }
  const revision = hash(JSON.stringify([repo.turnId, repo.versionId, member.target, task.state.revision, original.state.revision]))
  if (choice.sourceRevision && choice.sourceRevision !== revision) {
    choice.location = undefined
    choice.sourceRevision = undefined
    choice.paths = undefined
  }
  const applied = session.adoptionRecords?.findLast(item =>
    item.key === repo.key && item.state === 'applied' && item.target === member.target)
  const onTarget = original.state.branch === member.target
  const originalPaths = new Set(original.state.localFiles)
  const touched = changed.filter(path => originalPaths.has(path))
  let sameFiles = false
  if (changed.length && onTarget) {
    const differences = new Set(await changedFilesIgnoreEol(task.root, task.state.tree, original.state.tree, repo.exclude))
    sameFiles = changed.every(path => !differences.has(path))
    if (!sameFiles && applied) {
      sameFiles = await mergedTree(task.root, effectiveBase, task.state.tree, original.state.tree, repo.exclude)
        .then(async tree => tree === original.state.tree ||
          (await changedFilesIgnoreEol(task.root, tree, original.state.tree, repo.exclude)).length === 0, () => false)
    }
  }
  const integrated = onTarget && !task.state.localFiles.length && task.state.head !== effectiveBase &&
    await contains(task.root, original.state.head, task.state.head)
  const taskChanged = applied && applied.sourceTree !== task.state.tree &&
    (await changedFilesIgnoreEol(task.root, applied.sourceTree, task.state.tree, repo.exclude)).length > 0
  const fromOriginal = sameFiles || integrated || (onTarget && applied && !taskChanged)
  const originalChangedSinceApplied = applied && original.state.tree !== applied.afterTree &&
    (await changedFilesIgnoreEol(task.root, applied.afterTree, original.state.tree, repo.exclude)).length > 0
  const diverged = applied && onTarget
    ? taskChanged && originalChangedSinceApplied
    : touched.length > 0
  member.needsSource = !choice.location && !sameFiles && !integrated && Boolean(diverged)
  member.location = choice.location ?? (choice.mode !== 'review' && fromOriginal ? 'original' : 'task')
  if (choice.location) choice.sourceRevision = revision
  return member.location === 'original' ? original : task
}

async function selectPaths(
  plan: DeliveryPlan, repo: Repository, changed: string[], session: TaskExecutionSession,
): Promise<void> {
  const { source, member, task, original } = plan
  const { state, git, root } = source
  const local = new Set(state.localFiles)
  const selected = member.choice.paths
  member.availablePaths = [...local]
  if (selected && (new Set(selected).size !== selected.length || selected.some(path => !local.has(path)))) {
    member.choice.paths = undefined
    member.problem = '文件范围已变化，请重新选择。'
    return
  }
  const owned = new Set(changed)
  const mixed = new Set<string>()
  if (source === original && task !== original) {
    const applied = session.adoptionRecords?.filter(record => record.key === repo.key && record.state === 'applied' && record.target === member.target) ?? []
    for (const record of applied) {
      const previous = new Set(await changedFiles(root, record.targetHead, record.beforeTree, repo.exclude))
      for (const path of record.files) {
        owned.add(path)
        if (previous.has(path) && !applied.some(earlier => earlier !== record && earlier.at < record.at && earlier.files.includes(path))) mixed.add(path)
      }
    }
    if (applied.length === 0 && changed.some(path => local.has(path))) {
      const same = new Set(await changedFiles(root, task.state.tree, original.state.tree, repo.exclude))
      for (const path of changed) if (same.has(path)) mixed.add(path)
    }
  } else if (source === task && session.workspace.isolation === 'direct' && repo.base) {
    const before = await changedFiles(root, state.head, repo.base, repo.exclude)
    for (const path of before) if (local.has(path)) mixed.add(path)
  }
  member.selectedPaths = selected ?? [...local].filter(path => owned.has(path) && !mixed.has(path))
  const chosen = new Set(member.selectedPaths)
  const staged = git.staged.flatMap(file => file.origPath ? [file.path, file.origPath] : [file.path])
  if (state.partial.length || staged.some(path => !chosen.has(path))) {
    member.problem = '暂存区含其他修改，请先在 IDE 中核对。'
  } else if (member.selectedPaths.some(path => mixed.has(path))) {
    member.problem = '同一文件含原有修改，请在 IDE 中拆分。'
  } else if (local.size && !chosen.size) {
    member.problem = mixed.size ? '请在 IDE 中拆分原有修改。' : '请选择要提交的文件。'
  }
  plan.tree = await selectedTree(root, state, member.selectedPaths)
}

async function readRemoteFacts(plan: DeliveryPlan, repo: Repository, turnId?: string): Promise<void> {
  const { member, destination, target, branch } = plan
  const { root, git } = destination
  const choice = member.choice
  member.remotes = git.remotes.map(item => item.name).filter(name => /^[A-Za-z0-9][A-Za-z0-9._-]{0,249}$/.test(name))
  if (choice.mode === 'local') {
    if (choice.isolated) {
      plan.targetTip = await localTarget(root, target)
      if (plan.targetTip && plan.copy) Object.assign(member, await divergence(root, plan.targetTip, destination.state.head))
    }
    return
  }
  if (!choice.remote && member.remotes.length === 1) choice.remote = member.remotes[0]
  const remote = git.remotes.find(item => item.name === choice.remote)
  if (!remote || !member.remotes.includes(remote.name)) {
    member.problem = member.remotes.length ? '请选择交付远端。' : '此仓库未配置远端。'
    return
  }
  plan.remoteId = await remoteIdentity(root, remote.name)
  const route = member.records.filter(record => record.turnId === turnId && record.remoteIdentity === plan.remoteId &&
    record.target === target && record.branch === branch && record.mode === choice.mode &&
    Boolean(record.isolated) === Boolean(choice.isolated))
  const same = route.filter(record => record.status === 'succeeded')
  const latest = route.findLast(record => record.action === 'sync' || record.action === 'push')
  const observation = latest?.status === 'succeeded' ? latest : undefined
  member.remoteHead = observation?.targetHead
  plan.targetTip = member.remoteHead ?? undefined
  plan.pushHead = observation?.remoteHead
  const pushed = same.findLast(record => record.action === 'push')
  if (pushed) {
    member.published = true
    if (member.remoteHead) member.effect = await deliveryEffect(root, pushed, member.remoteHead, repo.exclude)
    else if (member.remoteHead === null) member.effect = 'absent'
  }
  if (choice.mode === 'review' && (!choice.isolated || plan.copy) && plan.pushHead === destination.state.head) {
    member.reviewPage = reviewPage(remote.pushUrl, branch, target)
    member.reviewUrl = same.findLast(record => record.action === 'review' && record.head === destination.state.head)?.reviewUrl
  }
  member.actions.push('sync')
  if (!member.remoteHead) return
  if (choice.isolated && !plan.copy && (plan.additional || choice.fixCommits)) return
  const facts = await divergence(root, member.remoteHead, destination.state.head)
  Object.assign(member, facts)
  if (!pushed && !facts.outgoing && destination.state.head !== plan.base && member.location === (choice.mode === 'direct' ? 'original' : 'task')) {
    const relevant = member.records.findLast(record => record.turnId === turnId && record.target === target && record.status === 'succeeded' &&
      (record.action === 'commit' || record.action === 'integrate') && record.head === destination.state.head)
    if (relevant) member.effect = await deliveryEffect(root, relevant, member.remoteHead, repo.exclude)
  }
}

async function canPublish(plan: DeliveryPlan, repo: Repository): Promise<boolean> {
  const { destination, task, member } = plan
  const { root, state } = destination
  if (plan.pushHead === state.head || !member.outgoing) return false
  if (plan.pushHead && !await contains(root, state.head, plan.pushHead)) {
    member.problem = '发布分支已分叉，请先在 IDE 中核对。'
    return false
  }
  if (member.outgoing !== member.commits.length) {
    member.problem = '待推送提交过多，请在 IDE 中逐项核对。'
    return false
  }
  const approved = new Set(member.records.filter(item => item.turnId === repo.turnId && item.integrationId === plan.copy?.id &&
    item.status === 'succeeded' && item.target === plan.target &&
    (item.action === 'commit' || item.action === 'integrate')).map(item => item.head))
  if (plan.externalCommit) approved.add(plan.externalCommit)
  for (const commit of member.commits) {
    if (approved.has(commit.head)) continue
    if (!plan.additional && !member.choice.fixCommits && task !== plan.original && plan.base && await contains(root, task.state.head, commit.head) &&
        await contains(root, commit.head, plan.base) && commit.head !== plan.base) continue
    member.problem = '原项目含独立提交，请先在 IDE 中核对并推送。'
    return false
  }
  return true
}

async function actionsFor(plan: DeliveryPlan, repo: Repository): Promise<void> {
  const { member, task, source, destination, original, target } = plan
  const { choice } = member
  const local = choice.mode === 'local'
  const review = choice.mode === 'review'
  const pending = member.records.findLast(item => item.status === 'pending' || item.status === 'unknown')
  if (pending) {
    member.actions = ['reconcile']
    member.problem = '上次操作结果待核对。'
    return
  }
  if (choice.isolated) return isolatedActions(plan, repo)
  if (!original) throw new Error('请重新核对目标目录。')
  if (member.needsSource) {
    member.problem = '两处代码有差异，请选择提交来源。'
    return
  }
  if (task === original && repo.branch && task.state.branch !== repo.branch) member.problem = `请切回任务开始时的 ${repo.branch}`
  if (!review && source === original && original.state.branch !== target) member.problem = `原项目需切换到 ${target}`
  if (review && (source !== task || task.state.branch === target)) member.problem = '请使用独立任务分支发起审核。'
  if (member.problem) return
  if (member.selectedPaths.length) {
    member.actions.push('commit')
    return
  }
  if (source.state.localFiles.length || !member.files.length && !member.outgoing && !member.incoming) return
  if (local && (task === original || source === original)) return
  if (!local && !member.remoteHead) {
    member.problem = member.remoteHead === null ? '远端目标分支不存在。' : '请先同步目标分支。'
    return
  }
  if (!review && original.state.branch !== target) {
    member.problem = `原项目需切换到 ${target}`
    return
  }
  if (destination.state.localFiles.length || !destination.git.clean) {
    member.problem = '请先处理目标目录的本地修改。'
    return
  }
  if (review && !member.outgoing) return
  if (member.incoming && member.remoteHead) {
    member.integration = 'update'
    plan.integrateHead = member.remoteHead
  } else if (!review && source === task && task !== original && !await contains(task.root, original.state.head, task.state.head)) {
    if (!plan.base || !await contains(task.root, task.state.head, plan.base) || !await contains(task.root, original.state.head, plan.base)) {
      member.problem = '任务与目标的起点不一致，请在 IDE 中核对。'
      return
    }
    if (choice.verifyBeforeIntegration && !member.verified) {
      member.actions.push('verify')
      return
    }
    member.integration = 'merge'
    plan.integrateHead = task.state.head
  }
  if (plan.integrateHead) {
    try {
      plan.tree = await integrationTree(destination.root, destination.state.head, plan.integrateHead, repo.exclude)
      member.actions.push('integrate')
    } catch (error) {
      member.problem = error instanceof Error ? error.message : '请在 IDE 中处理合并冲突。'
    }
    return
  }
  if (local) return
  if (source !== destination) {
    member.problem = '请切换到原项目，核对合入结果。'
    return
  }
  if (review && plan.pushHead === destination.state.head && member.outgoing) {
    member.actions.push('review')
    return
  }
  if (await canPublish(plan, repo)) {
    member.actions.push('verify')
    if (member.verified) member.actions.push('push')
  }
}

async function isolatedActions(plan: DeliveryPlan, repo: Repository): Promise<void> {
  const { member, task, destination, targetTip, copy } = plan
  const { choice } = member
  if (copy && !member.releaseProblem) {
    try {
      await checkRelease(plan)
      member.actions.push('release')
    } catch (error) {
      member.releaseProblem = error instanceof Error ? error.message : '请先核对集成目录占用。'
    }
  }
  if (member.problem && !(plan.pickConflict && !copy && targetTip)) return
  if (member.selectedPaths.length) {
    member.actions.push('commit')
    return
  }
  if (!targetTip) {
    member.problem = choice.mode === 'local' ? '找不到本地目标分支，请先同步远端。'
      : member.remoteHead === null ? '远端目标分支不存在。' : '请先同步目标分支。'
    return
  }
  if (!copy) {
    if (member.fixCommits ? !choice.fixCommits?.length : await contains(task.root, targetTip, task.state.head)) return
    member.actions.push('prepare')
    return
  }
  if (!destination.git.clean || destination.state.localFiles.length) {
    member.problem = '请先核对集成目录的修改。'
    return
  }
  if (!await contains(destination.root, destination.state.head, copy.start)) {
    member.problem = '集成分支已偏离创建时的目标，请在 IDE 中核对。'
    return
  }
  if (member.incoming) {
    member.integration = 'update'
    plan.integrateHead = targetTip
  } else if (plan.picks?.length) {
    member.integration = 'pick'
    member.actions.push('integrate')
    return
  } else if (!plan.additional && !choice.fixCommits && !await contains(task.root, destination.state.head, task.state.head)) {
    if (task.state.localFiles.length || !await contains(task.root, task.state.head, plan.base) ||
        !await contains(task.root, destination.state.head, plan.base)) {
      member.problem = '请先提交任务改动并核对共同起点。'
      return
    }
    if (choice.verifyBeforeIntegration && !member.verified) {
      member.actions.push('verify')
      return
    }
    member.integration = 'merge'
    plan.integrateHead = task.state.head
  }
  if (plan.integrateHead) {
    try {
      plan.tree = await integrationTree(destination.root, destination.state.head, plan.integrateHead, repo.exclude)
      member.actions.push('integrate')
    } catch {
      member.problem = `请在集成目录用 IDE 解决与 ${plan.integrateHead.slice(0, 12)} 的合并冲突，完成提交后重新预览。`
    }
    return
  }
  if (!member.outgoing) return
  if (choice.mode === 'local') {
    member.actions.push('verify')
    return
  }
  if (choice.mode === 'review' && plan.pushHead === destination.state.head) {
    member.actions.push('review')
    return
  }
  await reviewExternalMerge(plan)
  if (await canPublish(plan, repo)) {
    member.actions.push('verify')
    if (member.verified) member.actions.push('push')
  }
}

async function isolatedPlan(
  session: TaskExecutionSession, member: CodeDeliveryMember, repo: Repository, task: DeliveryCopy,
  originalRoot: string, base: string, target: string,
): Promise<DeliveryPlan> {
  const original = resolveWorkcopy(originalRoot)
  const taskCopy = resolveWorkcopy(task.root)
  if (!original.commonId || original.commonId !== taskCopy.commonId || pathKey(original.canonicalRoot) !== pathKey(originalRoot) ||
      session.workspace.isolation === 'worktree' && original.id === taskCopy.id) throw new Error('原仓库关联已变化。')
  member.originalBranch = original.branch?.replace(/^refs\/heads\//, '') ?? null
  const pending = member.records.findLast(row => row.status === 'unknown' || row.status === 'pending')
  const active = activeIntegrations(session).filter(row => row.key === repo.key && row.target === target && row.versionId === repo.versionId)
  if (active.length > 1) throw new Error('检测到重复的集成目录，请先核对。')
  const receipt = active[0]
  const copy = receipt?.integrationCopy
  const recovering = pending?.action === 'release' || pending?.action === 'prepare'
  let destination = task
  if (copy) {
    const { id, root, branch } = copy
    member.integrationCopy = { id, root, branch, target }
    if (session.worktreeProtected) member.releaseProblem = '任务工作树已保护。'
    if (!recovering) {
      if (!copy.workcopyId || copy.target !== target) throw new Error('缺少集成目录的身份记录。')
      integrationIdentity(session.id, member.key, copy, task.root)
      member.location = 'integration'
      destination = await deliveryCopy(root, [])
      if (destination.state.commonId !== task.state.commonId || destination.state.branch !== branch) {
        throw new Error('集成目录已变化，请重新核对。')
      }
    }
  }
  const { choice } = member
  choice.location = 'task'
  choice.sourceRevision = undefined
  let source = destination
  const picking = repo.additional || !!choice.fixCommits || session.workspace.isolation === 'direct'
  if (!copy || !recovering && !picking && !destination.state.localFiles.length &&
      (task.state.localFiles.length || choice.verifyBeforeIntegration && !await contains(task.root, destination.state.head, task.state.head))) {
    source = task
    member.location = 'task'
  }
  const branch = choice.mode === 'review' && copy ? copy.branch : target
  const plan: DeliveryPlan = {
    member, task, source, destination, copy, base, target, branch, additional: repo.additional,
    tree: source.state.tree, exclude: repo.exclude,
  }
  member.head = source.state.head
  if (recovering) return plan
  await readRemoteFacts(plan, repo, session.turnDelivery?.commandId)
  if (receipt?.remoteIdentity && receipt.remoteIdentity !== plan.remoteId && choice.mode !== 'local') {
    member.actions = []
    member.problem = member.releaseProblem = '集成目录绑定的远端已变化，请切回原远端。'
  }
  if (picking && !pending) {
    try {
      await planFixes(session, plan)
    } catch (error) {
      member.problem = error instanceof Error ? error.message : '无法核对任务修复提交。'
      member.actions = []
    }
  }
  if (source.state.localFiles.length && !(source === task && picking)) {
    const changed = source === task ? await changedFiles(task.root, base, task.state.tree, repo.exclude) : source.state.localFiles
    await selectPaths(plan, repo, changed, session)
    if (plan.picks?.length && plan.tree !== source.state.tree) member.problem = '请完整审阅本次移植的修改后再提交。'
  }
  return plan
}

async function buildPlan(session: TaskExecutionSession, member: CodeDeliveryMember, repo: Repository): Promise<DeliveryPlan> {
  const { root, originalRoot } = memberDirectories(session, repo.key)
  const isolated = session.workspace.isolation === 'worktree'
  const taskRead = deliveryCopy(root, repo.exclude)
  const originalLightRead: Promise<LightDeliveryCopy | undefined> = member.choice.isolated || !isolated
    ? Promise.resolve(undefined)
    : deliveryCopyLight(originalRoot, repo.exclude)
  const [task, originalLight] = await Promise.all([taskRead, originalLightRead])
  const originalMeta = !isolated ? task.state : originalLight?.light
  member.taskBranch = task.state.branch
  member.originalBranch = originalMeta?.branch ?? null
  if (isolated && (originalMeta && (task.state.commonId !== originalMeta.commonId || task.state.id === originalMeta.id) || task.state.branch !== repo.branch)) {
    throw new Error('任务工作树或分支已变化，请核对原任务。')
  }
  if (!repo.base || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(repo.base)) throw new Error('缺少任务起点，请在 IDE 中核对。')
  const target = member.target
  if (!target || target === 'HEAD') throw new Error('请先核对交付目标。')
  if (member.choice.isolated) {
    if (repo.branch && task.state.branch !== repo.branch) throw new Error('请切回任务开始时的分支。')
    const isolatedBase = await resolveEffectiveBaseForBranch(root, repo.base, task.state.head, target)
    const plan = await isolatedPlan(session, member, repo, task, originalRoot, isolatedBase, target)
    return finishPlan(session, repo, plan)
  }
  const effectiveBase = isolated
    ? await resolveEffectiveBase(root, repo.base, task.state.head, originalLight?.light.head)
    : repo.base
  // When HEAD === base and there are no partially staged files, `localFiles` is provably identical to `diff(base, tree)`.
  const changed = task.state.head === effectiveBase && task.state.partial.length === 0
    ? (task.state.tree === task.state.headTree ? [] : task.state.localFiles)
    : await changedFiles(root, effectiveBase, task.state.tree, repo.exclude)

  let original: DeliveryCopy
  if (!isolated) {
    original = task
  } else {
    if (!originalLight) throw new Error('请重新核对目标目录。')
    const applied = session.adoptionRecords?.findLast(item =>
      item.key === repo.key && item.state === 'applied' && item.target === member.target)
    const onTarget = originalLight.light.branch === member.target
    const originalPaths = new Set(originalLight.light.localFiles)
    const touched = changed.some(path => originalPaths.has(path))
    const needsMaterialize = Boolean(
      originalLight.light.materialized
      || member.choice.location === 'original'
      || applied
      || (changed.length > 0 && (originalLight.light.clean || touched || (onTarget && originalLight.light.head !== effectiveBase)))
      || (!task.state.localFiles.length && task.state.head !== effectiveBase),
    )
    original = needsMaterialize
      ? await materializeDeliveryCopy(originalLight)
      : unmaterializedDeliveryCopy(originalLight)
  }

  const source = original.state.tree
    ? await chooseSource(session, member, repo, task, original, changed, effectiveBase)
    : (() => {
      member.needsSource = false
      member.location = 'task'
      return task
    })()
  const destination = member.choice.mode === 'review' ? source : original
  const branch = member.choice.mode === 'direct' ? target : source.state.branch!
  member.head = source.state.head
  const plan: DeliveryPlan = { member, task, original, source, destination, target, branch, exclude: repo.exclude, tree: source.state.tree, base: effectiveBase }
  if (!destination.state.localFiles.length && destination.state.head !== effectiveBase && changed.length) {
    const turn = session.delivery?.turnChanges?.after?.find(item => item.key === repo.key)
    const applied = session.adoptionRecords?.findLast(item => item.key === repo.key && item.state === 'applied' && item.target === target)
    // A matching task snapshot can identify an external commit. An arbitrary clean checkout cannot.
    if (turn?.tree === destination.state.tree || applied?.afterTree === destination.state.tree ||
        isolated && task.state.head === destination.state.head && await contains(root, task.state.head, effectiveBase)) {
      plan.externalCommit = destination.state.head
    } else if (isolated && !task.state.localFiles.length && task.state.head !== effectiveBase &&
        await contains(root, task.state.head, effectiveBase) && await contains(root, destination.state.head, task.state.head)) {
      plan.externalCommit = task.state.head
    }
  } else if (isolated && destination === task && task.state.head !== effectiveBase && await contains(root, task.state.head, effectiveBase)) {
    // Commits on the task's own branch are its work even while other files there are still uncommitted.
    plan.externalCommit = task.state.head
  }
  await selectPaths(plan, repo, changed, session)
  await readRemoteFacts(plan, repo, session.turnDelivery?.commandId)
  return finishPlan(session, repo, plan)
}

async function finishPlan(session: TaskExecutionSession, repo: Repository, plan: DeliveryPlan): Promise<DeliveryPlan> {
  const { source, destination, task, original, member, target, branch } = plan
  const turnId = session.turnDelivery?.commandId
  const clean = !source.state.localFiles.length
  const baseline = clean && plan.targetTip && !member.incoming && source === destination ? plan.targetTip : plan.copy?.start ?? plan.base
  const selectingFixes = !plan.copy && member.fixCommits
  if (!selectingFixes || plan.picks?.length) {
    const from = selectingFixes ? plan.targetTip ?? plan.base : clean ? baseline : source.state.head
    const isUnchangedTree =
      (from === source.state.head && plan.tree === source.state.headTree) ||
      (from === task.state.head && plan.tree === task.state.headTree)
    const diff = isUnchangedTree
      ? { files: [], truncated: false }
      : await collectTreeDiff(source.root, from, plan.tree, repo.exclude, changeBudget())
    member.files = diff.files
    if (diff.truncated) member.problem = '文件过多，请在 IDE 中核对完整范围。'
  }
  const recovering = member.records.some(row => row.status === 'pending' || row.status === 'unknown')
  const verifyHere = !member.choice.isolated || plan.copy && !plan.picks?.length && !member.incoming
  if (!recovering && clean && verifyHere && (member.choice.mode !== 'local' || member.choice.verifyBeforeIntegration || plan.copy) && (member.files.length || member.outgoing)) {
    try {
      plan.evidence = (await inspectDeliveryVerification(session.id, repo.key, member.location, source.state,
        member.location === 'integration' ? plan.copy?.id : undefined)).revision
    } catch (error) {
      member.problem = error instanceof Error ? error.message : '无法核对运行版本。'
    }
    const verification = member.records.findLast(item => item.action === 'verify' && item.status === 'succeeded' &&
      item.turnId === turnId && item.remoteIdentity === plan.remoteId &&
      item.location === member.location && item.target === target && item.mode === member.choice.mode && item.integrationId === plan.copy?.id)
    member.verified = !!plan.evidence && verification?.evidence === plan.evidence && verification?.verification?.result === 'passed' &&
      verification.verification.route !== 'unknown' && verification.targetHead === (plan.targetTip ?? member.remoteHead) && verification.head === member.head
  }
  await actionsFor(plan, repo)
  if (member.actions.includes('integrate')) {
    const result = await collectTreeDiff(destination.root, destination.state.head, plan.tree, repo.exclude, changeBudget())
    member.files = result.files
    if (result.truncated) {
      member.actions = member.actions.filter(action => action !== 'integrate')
      member.problem = '合并范围过大，请在 IDE 中核对。'
    }
  }
  member.revision = hash(JSON.stringify([session.id, session.sourceDigest, turnId, session.workspace, repo.key, codeDeliveryChoiceSchema.parse(member.choice),
    member.records, target, branch, plan.remoteId, plan.tree, plan.integrateHead, plan.evidence, member.selectedPaths,
    member.versionId, plan.targetTip, plan.copy, plan.picks, task.state.revision, task.git.remotesDigest,
    original?.state.revision, original?.git.remotesDigest, destination.state.revision, destination.git.remotesDigest]))
  return plan
}

export async function inspectPlan(session: TaskExecutionSession, key: string, choice: CodeDeliveryChoice, versionId?: string): Promise<DeliveryPlan> {
  const repo = repositories(session, versionId).find(item => item.key === key)
  if (!repo) throw new Error('找不到此任务仓库。')
  return buildPlan(session, initialMember(session, repo, choice), repo)
}

const PREVIEW_REPO_CONCURRENCY = 4
const inFlightPreviews = new Map<string, Promise<CodeDeliveryPreview>>()

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length <= 1) {
    return items.length === 1 ? [await worker(items[0])] : []
  }
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = nextIndex
      nextIndex += 1
      if (idx >= items.length) return
      results[idx] = await worker(items[idx])
    }
  })
  await Promise.all(runners)
  return results
}

export async function previewCodeDelivery(
  session: TaskExecutionSession, input: CodeDeliveryPreviewRequest, guard: () => void,
): Promise<CodeDeliveryPreview> {
  guard()
  const repos = repositories(session, input.versionId).filter(repo => !input.onlyKey || input.onlyKey === repo.key)
  if (input.onlyKey && !repos.length) throw new Error('仓库已变化，请刷新全部成员。')

  const flightKey = JSON.stringify([
    session.id,
    session.sourceDigest,
    session.updatedAt,
    input.versionId ?? '',
    input.onlyKey ?? '',
    input.choices ?? null,
  ])
  const existing = inFlightPreviews.get(flightKey)
  if (existing) {
    const shared = await existing
    guard()
    return structuredClone(shared)
  }

  const pending = (async (): Promise<CodeDeliveryPreview> => {
    const members = await mapWithConcurrency(repos, PREVIEW_REPO_CONCURRENCY, async repo => {
      const choice = input.choices && Object.hasOwn(input.choices, repo.key) ? input.choices[repo.key] : undefined
      const member = initialMember(session, repo, choice)
      try {
        await buildPlan(session, member, repo)
      } catch (error) {
        member.actions = []
        member.problem = error instanceof Error ? error.message : '无法读取仓库，请刷新。'
      }
      return member
    })
    return { members, versionId: input.versionId ?? session.externalRef?.selectedFixVersionId }
  })().finally(() => {
    if (inFlightPreviews.get(flightKey) === pending) inFlightPreviews.delete(flightKey)
  })

  inFlightPreviews.set(flightKey, pending)
  const preview = await pending
  guard()
  return structuredClone(preview)
}

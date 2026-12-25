import { randomUUID } from 'node:crypto'
import { dialog, type BrowserWindow } from 'electron'
import { accessEventLog } from '@main/services/access/event-log'
import { clearGitCache } from '@main/services/git'
import { invalidateFilterSafetyCache } from '@main/services/git-filter-safety'
import { gitWorkspace, readRemoteHead } from '@main/services/git-workspace'
import { redactGitText, runGit } from '@main/services/git-workspace/lib/git'
import type { GitWorkspaceOperationOptions } from '@main/services/git-workspace/types'
import { hash, pathKey } from '@main/services/private-conversations/files'
import { inspectWorkcopyUse } from '@main/services/workcopy-use/client'
import type { GitWorkspaceMutationResult, GitWorkspaceReview } from '@shared/git-workspace'
import {
  type CodeDeliveryIntegrationCopy,
  type CodeDeliveryRecord,
  type CodeDeliveryRequest,
  codeDeliveryStateSchema,
} from '@shared/task-code-delivery'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { snapshot } from './adoption-snapshot'
import { preflightBatch } from './code-delivery-batch'
import { deliveryChoices, integrationIdentity } from './code-delivery-copies'
import { applyFixes, reconcilePatch } from './code-delivery-fixes'
import { commitTree, contains, readGitWorkspaceRevision, remoteIdentity, type DeliveryCopy } from './code-delivery-git'
import { inspectPlan, type DeliveryPlan } from './code-delivery-plan'
import { localTarget, prepareIntegration, reconcileIntegration, releaseIntegration } from './code-delivery-worktree'
import { checkJiraDeliveryTargets, inspectJiraTargetMismatches } from './jira-targets'
import { memberDirectories } from './member-context'
import { validateReviewUrl } from './review-links'
import { inspectDeliveryVerification } from './verification'
import { clearRepoInspectionCache } from './worktree-manager'

export { previewCodeDelivery } from './code-delivery-plan'
type DeliveryState = NonNullable<TaskExecutionSession['codeDelivery']>
type ActionResult = Partial<CodeDeliveryRecord>

async function checkIssue(session: TaskExecutionSession, plan: DeliveryPlan): Promise<string | undefined> {
  const checked = await checkJiraDeliveryTargets(session, plan.member.versionId, {
    memberKey: plan.member.key,
    plannedTarget: plan.target,
  })
  if (plan.additional && !checked.targets) throw new Error('无法核对移植版本。')
  return checked.warning
}

function requireRemote(plan: DeliveryPlan): string {
  const name = plan.member.choice.remote
  if (!name || !plan.remoteId) throw new Error('请先选择远端并同步。')
  return name
}

async function observeRemote(plan: DeliveryPlan): Promise<Pick<CodeDeliveryRecord, 'targetHead' | 'remoteHead'>> {
  const remote = requireRemote(plan)
  const { root } = plan.destination
  const targetHead = await readRemoteHead(root, remote, plan.target)
  const remoteHead = plan.branch === plan.target ? targetHead : await readRemoteHead(root, remote, plan.branch)
  if (await remoteIdentity(root, remote) !== plan.remoteId) throw new Error('远端地址已变化，请重新核对。')
  return { targetHead, remoteHead }
}

async function confirmAction(
  window: BrowserWindow,
  input: CodeDeliveryRequest,
  plan: DeliveryPlan,
  review: GitWorkspaceReview,
  jiraWarning?: string,
) {
  const push = input.action === 'push'
  const integrate = input.action === 'integrate'
  const verb = push ? '推送' : integrate ? '合入' : '提交'
  const confirmLabel = jiraWarning ? `仍${verb}` : verb
  const destination = push ? `${review.remote}/${review.remoteBranch}` : review.branch
  const detail = [
    jiraWarning && `注意：${jiraWarning}`,
    review.root, review.remoteUrl,
    plan.member.versionId && `修复版本 ${plan.member.versionId} · ${plan.target}`,
    plan.picks?.length && `请核对移植后的实际文件和冲突处理结果\n${plan.picks.join('\n')}`,
    push && `${review.branch} · ${plan.destination.state.head}`,
    push && plan.member.commits.map(item => `${item.head.slice(0, 10)}  ${item.subject}`).join('\n'),
    review.paths.slice(0, 30).join('\n'),
    review.paths.length > 30 && `另有 ${review.paths.length - 30} 个文件`,
    review.message,
  ].filter(Boolean).join('\n')
  const result = await dialog.showMessageBox(window, {
    type: jiraWarning ? 'warning' : 'question', title: `确认${verb}`, message: `${plan.member.name} · ${verb}到 ${destination}？`, detail,
    buttons: ['取消', confirmLabel], defaultId: 0, cancelId: 0, noLink: true,
  })
  return result.response === 1
}

function resultFields(result: GitWorkspaceMutationResult, action: CodeDeliveryRequest['action']): ActionResult {
  if (result.ok) return { head: result.committed ?? result.snapshot.head ?? undefined }
  const status = result.uncertain || (result.mutationCompleted && !result.committed) ? 'unknown'
    : result.committed ? 'succeeded' : 'failed'
  return {
    status, problem: redactGitText(result.error).slice(0, 1500),
    ...(result.committed && { head: result.committed }),
    ...(action === 'push' && result.mutationCompleted && { status: 'unknown' }),
  }
}

async function syncRemote(plan: DeliveryPlan, options: GitWorkspaceOperationOptions): Promise<ActionResult> {
  const { root } = plan.destination
  const revision = await readGitWorkspaceRevision(plan.destination)
  const result = await gitWorkspace.fetch(root, {
    expectedRoot: root, revision, confirm: true, remote: requireRemote(plan),
  }, options)
  if (!result.ok) return resultFields(result, 'sync')
  const facts = await observeRemote(plan)
  for (const head of new Set([facts.targetHead, facts.remoteHead])) {
    if (!head) continue
    const type = await runGit(root, ['cat-file', '-t', head], { allowFailure: true })
    if (type.code !== 0 || type.stdout.trim() !== 'commit') throw new Error('推送目标与已获取的提交不一致，请核对远端。')
  }
  return facts
}

async function reconcile(plan: DeliveryPlan, pending: CodeDeliveryRecord, options: GitWorkspaceOperationOptions): Promise<ActionResult> {
  const copy = pending.location === 'integration' ? plan.destination : pending.location === 'original' ? plan.original : plan.task
  if (!copy || pending.integrationId !== plan.copy?.id || Boolean(pending.isolated) !== Boolean(plan.member.choice.isolated)) {
    throw new Error('请切回上次操作使用的工作目录。')
  }
  if (pending.target !== plan.target || pending.mode !== plan.member.choice.mode || pending.remoteIdentity !== plan.remoteId) {
    throw new Error('请切回上次操作使用的模式和远端。')
  }
  const { uses } = await inspectWorkcopyUse(copy.root)
  if (uses.some(use => use.state === 'unknown' || use.kind === 'git-mutation' || use.kind === 'tree-change')) {
    throw new Error('上次 Git 操作仍在运行或清理待核对，请先核实原进程。')
  }
  if (pending.action === 'sync' || pending.action === 'push') {
    if (pending.branch !== plan.branch) throw new Error('请切回上次推送使用的分支。')
    const facts = await syncRemote(plan, options)
    if (facts.problem) return { status: 'unknown', problem: facts.problem }
    if (pending.action === 'sync') return facts
    if (pending.head && facts.remoteHead && await contains(copy.root, facts.remoteHead, pending.head)) return facts
    if (facts.remoteHead === pending.priorRemote) return { ...facts, status: 'failed', problem: '远端仍在原提交，请重新审阅。' }
    return { status: 'unknown', problem: '远端历史已变化，请核对原推送记录。' }
  }
  if (copy.state.branch !== pending.branch) throw new Error('请在原分支核对上次操作。')
  if (pending.action === 'integrate' && pending.fixCommits?.length) return reconcilePatch(plan, pending)
  if (copy.state.head === pending.before) {
    return { status: 'failed', problem: '分支仍在原提交，请核对工作文件。' }
  }
  const tree = await commitTree(copy.root, copy.state.head)
  const parents = (await runGit(copy.root, ['rev-list', '--parents', '-1', copy.state.head])).stdout.trim().split(' ').slice(1)
  const expected = pending.action === 'integrate'
    ? copy.state.head === pending.sourceHead && pending.before && await contains(copy.root, copy.state.head, pending.before) ||
      parents.length === 2 && parents[0] === pending.before && parents[1] === pending.sourceHead
    : parents.length === 1 && parents[0] === pending.before
  if (expected && tree === pending.tree) return { head: copy.state.head }
  return { status: 'unknown', problem: '提交与上次审阅不一致，请在 IDE 中核对。' }
}

async function confirmIsolated(
  session: TaskExecutionSession, window: BrowserWindow, request: CodeDeliveryRequest, plan: DeliveryPlan, guard: () => void,
  jiraWarning?: string,
): Promise<boolean> {
  const { member, copy, targetTip, task } = plan
  const release = request.action === 'release'
  const verb = release ? '回收集成目录和临时分支' : request.action === 'prepare' ? '准备集成目录' : '移植所选修复'
  const confirmLabel = !release && jiraWarning ? `仍${verb}` : verb
  const detail = [
    !release && jiraWarning && `注意：${jiraWarning}`,
    copy?.root, copy?.branch, `${member.choice.remote ?? '本地'} / ${plan.target} · ${targetTip}`,
    release && plan.destination.state.head,
    request.action === 'integrate' && plan.picks?.join('\n'),
    request.action === 'integrate' && member.files.map(item => item.path).join('\n'),
    plan.remoteId && '将重新读取远端目标。',
  ].filter(Boolean).join('\n')
  const reply = await dialog.showMessageBox(window, {
    type: release || jiraWarning ? 'warning' : 'question', title: verb, message: `${member.name} · ${verb}？`, detail,
    buttons: ['取消', confirmLabel], defaultId: 0, cancelId: 0, noLink: true,
  })
  guard()
  if (reply.response !== 1) return false
  if (!release) {
    const latestWarning = await checkIssue(session, plan)
    if (latestWarning !== jiraWarning) {
      throw new Error(latestWarning ? `确认期间 Jira 修复版本已变化：${latestWarning}` : '确认期间 Jira 工单目标已变化，请重新审阅。')
    }
  }
  guard()
  const current = plan.remoteId ? (await observeRemote(plan)).targetHead : await localTarget(task.root, plan.target)
  if (!targetTip || current !== targetTip) throw new Error('目标分支已变化，请重新核对。')
  if ((await snapshot(task.root, plan.exclude)).revision !== task.state.revision) throw new Error('任务内容已变化，请重新预览。')
  guard()
  return true
}

async function perform(
  session: TaskExecutionSession, request: CodeDeliveryRequest, plan: DeliveryPlan,
  copy: DeliveryCopy, window: BrowserWindow, guard: () => void,
  reserve: (item: CodeDeliveryIntegrationCopy) => void, pending?: CodeDeliveryRecord,
  jiraWarning?: string,
): Promise<ActionResult> {
  const { member, destination } = plan
  const { action, key } = request
  const { root, git } = copy
  const needsRemoteJiraRecheck = action === 'push' || Boolean(plan.additional) ||
    (member.choice.mode !== 'local' && (action === 'commit' || action === 'integrate'))
  const options: GitWorkspaceOperationOptions = {
    guard: () => { guard(); return true },
    validateContext: async () => {
      guard()
      const directories = memberDirectories(session, key)
      const currentRoot = plan.copy && copy === destination
        ? integrationIdentity(session.id, key, plan.copy, directories.root).canonicalRoot
        : copy === plan.original ? directories.originalRoot : directories.root
      if (pathKey(currentRoot) !== pathKey(root)) throw new Error('工作目录已变化，请重新预览。')
    },
    review: async preview => {
      guard()
      if (!await confirmAction(window, request, plan, preview, jiraWarning)) return false
      guard()
      if (needsRemoteJiraRecheck) {
        const latestWarning = await checkIssue(session, plan)
        if (latestWarning !== jiraWarning) {
          throw new Error(latestWarning ? `确认期间 Jira 修复版本已变化：${latestWarning}` : '确认期间 Jira 工单目标已变化，请重新审阅。')
        }
      }
      if (action === 'push') await preflightBatch(session, plan, guard)
      if (action === 'push' || action === 'integrate' && member.integration === 'merge' && member.choice.verifyBeforeIntegration) {
        const observed = await inspectDeliveryVerification(session.id, key, member.location, undefined,
          member.location === 'integration' ? plan.copy?.id : undefined)
        if (observed.revision !== plan.evidence) throw new Error('代码或运行环境已变化，请重新验证。')
      }
      if (action === 'integrate' && member.integration === 'merge' || action === 'push' && plan.copy || action === 'commit' && plan.picks) {
        const current = await snapshot(plan.task.root, plan.exclude)
        if (current.revision !== plan.task.state.revision) throw new Error('任务分支已变化，请重新审阅。')
      }
      if (action === 'integrate' && plan.copy && !plan.remoteId &&
          await localTarget(plan.task.root, plan.target) !== plan.targetTip) throw new Error('本地目标已变化。')
      if (plan.remoteId) {
        if (await remoteIdentity(destination.root, requireRemote(plan)) !== plan.remoteId) throw new Error('远端已切换。')
        if (action === 'push' || action === 'integrate') {
          const facts = await observeRemote(plan)
          if (facts.targetHead !== member.remoteHead || facts.remoteHead !== plan.pushHead) {
            throw new Error('远端已变化，请重新同步。')
          }
        }
      }
      guard()
      return true
    },
  }
  const needsWorkspaceRevision = action === 'commit'
    || (action === 'integrate' && member.integration !== 'pick')
    || action === 'push'
  const base = needsWorkspaceRevision
    ? { expectedRoot: root, revision: await readGitWorkspaceRevision(copy), confirm: true }
    : { expectedRoot: root, revision: '', confirm: true }
  switch (action) {
    case 'reconcile':
      if (!pending) throw new Error('未找到上次操作。')
      if (pending.action === 'prepare' || pending.action === 'release') {
        return reconcileIntegration(session.id, plan, pending, guard)
      }
      return reconcile(plan, pending, options)
    case 'prepare':
      return prepareIntegration(session.id, plan, guard, reserve)
    case 'release':
      await releaseIntegration(session.id, plan, guard)
      return {}
    case 'sync':
      return syncRemote(plan, options)
    case 'commit':
      return resultFields(await gitWorkspace.commit(root, { ...base, message: request.message }, {
        ...options, commitPaths: member.selectedPaths, expectedTree: plan.tree,
      }), action)
    case 'integrate': {
      if (member.integration === 'pick') {
        await applyFixes(session.id, plan, guard)
        return {}
      }
      const issue = session.externalRef?.displayKey
      const message = request.message ?? `${issue ? `${issue} ` : ''}合入 ${plan.integrateHead} 到 ${git.branch}`
      return resultFields(await gitWorkspace.integrate(root, { ...base, sourceHead: plan.integrateHead, message }, {
        ...options, expectedTree: plan.tree,
      }), action)
    }
    case 'push': {
      if (!member.verified || plan.pushHead === undefined) throw new Error('请同步分支并验证当前版本。')
      const result = await gitWorkspace.push(root, {
        ...base, branch: git.branch, remote: requireRemote(plan), remoteBranch: plan.branch,
      }, { ...options, expectedRemoteHead: plan.pushHead })
      if (!result.ok) return resultFields(result, action)
      const facts = await observeRemote(plan)
      if (!facts.remoteHead || !await contains(root, facts.remoteHead, copy.state.head)) {
        return { status: 'unknown', problem: '远端已变化，请核对推送结果。' }
      }
      return facts
    }
    case 'review': {
      const url = git.remotes.find(item => item.name === requireRemote(plan))?.pushUrl
      if (!request.reviewUrl || !url) throw new Error('请输入对应仓库的审核链接。')
      const reviewUrl = validateReviewUrl(request.reviewUrl, url)
      const remote = await observeRemote(plan)
      if (remote.remoteHead !== copy.state.head) throw new Error('源分支有变化，请重新同步。')
      return { reviewUrl }
    }
    case 'verify':
      if (!plan.evidence || !request.verification) throw new Error('请核对运行版本和验证结果。')
      if (request.verification.result === 'passed' && request.verification.route === 'unknown') throw new Error('请先核对请求去向。')
      return { evidence: plan.evidence, verification: request.verification }
  }
}

export async function executeCodeDelivery(
  session: TaskExecutionSession, input: CodeDeliveryRequest, window: BrowserWindow,
  guard: () => void, save: (state: DeliveryState) => void,
): Promise<void> {
  guard()
  const plan = await inspectPlan(session, input.key, input.choice, input.versionId)
  guard()
  const { member, destination, source } = plan
  const { action, key } = input
  if (member.revision !== input.revision || !member.actions.includes(action)) throw new Error('交付范围已变化，请重新审阅。')
  if (action === 'commit' && !input.message) throw new Error('请填写提交说明。')
  const writesCode = action === 'commit' || action === 'integrate' || action === 'push'
  const needsRemoteJiraCheck = action === 'push' || Boolean(plan.additional) ||
    (member.choice.mode !== 'local' && (action === 'commit' || action === 'integrate' || action === 'prepare'))
  let jiraWarning: string | undefined
  if (needsRemoteJiraCheck) {
    jiraWarning = await checkIssue(session, plan)
    guard()
  } else if ((action === 'commit' || action === 'integrate') && session.externalRef?.providerId === 'jira') {
    const advisory = await inspectJiraTargetMismatches(session, plan.member.versionId)
    guard()
    jiraWarning = advisory.get(key)?.summary
  }
  if (action === 'prepare' || action === 'release' || action === 'integrate' && member.integration === 'pick') {
    if (!await confirmIsolated(session, window, input, plan, guard, jiraWarning)) throw new Error('已取消操作。')
  }
  const previous = action === 'reconcile' ? member.records.findLast(item => item.status === 'unknown' || item.status === 'pending') : undefined
  const onDestination = action === 'integrate' || action === 'push' || action === 'sync' || action === 'release' ||
    previous?.action === 'push' || previous?.action === 'sync'
  const copy = onDestination ? destination : source
  const records = [...session.codeDelivery?.records ?? []]
  const choices = { ...deliveryChoices(session, member.versionId), [key]: { ...member.choice, paths: undefined } }
  const batch = action === 'push' ? await preflightBatch(session, plan, guard) : undefined
  guard()
  const origin = action === 'integrate' && member.integration !== 'update' || action === 'commit' && plan.picks
    ? plan.task : source
  const record: CodeDeliveryRecord = previous ?? {
    id: randomUUID(), key, action, status: 'pending', revision: member.revision,
    location: plan.copy && copy === destination ? 'integration' : copy === plan.original ? 'original' : 'task', mode: member.choice.mode,
    versionId: member.versionId, isolated: member.choice.isolated, integrationId: plan.copy?.id,
    fixCommits: action === 'push' || action === 'verify'
      ? member.fixCommits?.filter(item => item.applied).map(item => item.head)
      : action === 'integrate' && member.integration === 'pick' || action === 'commit' ? plan.picks : undefined,
    target: plan.target, branch: action === 'commit' || action === 'integrate' ? copy.state.branch ?? plan.branch : plan.branch,
    remote: member.choice.remote, remoteIdentity: plan.remoteId, remoteHead: plan.pushHead,
    turnId: session.turnDelivery?.commandId, batch,
    targetHead: plan.targetTip ?? member.remoteHead, priorRemote: plan.pushHead,
    deltaBase: member.remoteHead ?? undefined,
    before: copy.state.head, head: copy.state.head, sourceHead: plan.integrateHead ?? origin.state.head,
    tree: plan.tree, sourceTree: origin.state.tree, at: new Date().toISOString(),
  }
  const store = (updated: CodeDeliveryRecord): void => {
    const index = records.findIndex(item => item.id === updated.id)
    if (index === -1) records.push(updated)
    else records[index] = updated
    const state = session.codeDelivery
    const scoped = plan.additional && member.versionId
      ? { choices: state?.choices ?? {}, versionChoices: { ...state?.versionChoices, [hash(member.versionId)]: choices } }
      : { choices }
    save(codeDeliveryStateSchema.parse({ ...state, ...scoped, records }))
  }
  if (writesCode || action === 'sync' || action === 'release') store(record)
  let fields: ActionResult
  try {
    guard()
    fields = await perform(session, input, plan, copy, window, guard, item => {
      record.integrationCopy = item
      record.integrationId = item.id
      record.branch = item.branch
      record.location = 'integration'
      store(record)
    }, previous, jiraWarning)
  } catch (error) {
    const problem = error instanceof Error ? redactGitText(error.message).slice(0, 1500) : '请重新核对操作结果。'
    fields = { status: previous || writesCode || record.integrationCopy || action === 'release' ? 'unknown' : 'failed', problem }
  } finally {
    if (writesCode || action === 'sync' || action === 'reconcile' || action === 'prepare' || action === 'release') {
      clearGitCache()
      clearRepoInspectionCache()
      invalidateFilterSafetyCache(copy.root)
    }
  }
  if (action === 'integrate' && !fields.status && member.integration === 'merge') {
    choices[key].location = undefined
    choices[key].sourceRevision = undefined
  }
  const updated = { ...record, problem: undefined, status: 'succeeded' as const, ...fields, at: new Date().toISOString() }
  if (updated.action === 'sync' && updated.status === 'succeeded' && updated.remoteHead) {
    const current = member.records.filter(item => item.turnId === updated.turnId && item.integrationId === updated.integrationId)
    const candidate = plan.externalCommit ?? current.findLast(item => item.status === 'succeeded' &&
      item.target === plan.target && item.action === 'commit' && item.head === destination.state.head)?.head
    const known = current.findLast(item => item.status === 'succeeded' && item.action === 'push' && item.mode === updated.mode &&
      item.target === plan.target && item.branch === plan.branch && item.remoteIdentity === plan.remoteId)
    if (candidate && candidate !== known?.head && await contains(destination.root, updated.remoteHead, candidate) &&
        (!known?.head || await contains(destination.root, candidate, known.head))) {
      records.push({
        ...updated, id: randomUUID(), action: 'push', external: true, head: candidate,
        tree: await commitTree(destination.root, candidate), deltaBase: plan.base,
      })
    }
  }
  store(updated)
  if (writesCode) accessEventLog.append('git.workspaceMutation', { root: copy.root, operation: action, ok: updated.status === 'succeeded' })
  if (updated.problem) throw new Error(updated.problem)
}

import { randomUUID } from 'node:crypto'
import { dialog, type BrowserWindow } from 'electron'
import { DaemonError } from '@main/platform/errors'
import { jenkinsDelivery } from '@main/services/daemon-client/jenkins-delivery'
import type { JenkinsBinding, JenkinsDeliveryResult } from '@shared/jenkins-delivery'
import type { CodeDeliveryRecord } from '@shared/task-code-delivery'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import {
  currentPush, pendingPlatformRecords, sameBinding,
  type TaskReleaseRecord, type TaskReleaseRequest, type TaskReleaseResult,
} from '@shared/task-release'
import { checkJiraDeliveryTargets } from './jira-targets'

interface JenkinsRelease {
  session: TaskExecutionSession
  input: Extract<TaskReleaseRequest, { action: 'jenkinsRead' | 'jenkinsTrigger' }>
  window: BrowserWindow
  history: TaskReleaseRecord[]
  previous?: TaskReleaseRecord
  config: JenkinsBinding
  projectRoot: string
  push: CodeDeliveryRecord & { head: string }
  instanceId: string
  current: () => boolean
  store: (fields: Partial<TaskReleaseRecord>) => TaskReleaseResult
  assertSender: () => Promise<void>
  verifyTip: (branch: string, sha: string) => Promise<void>
}

function triggerBlock({ session, push, previous, config, history }: JenkinsRelease) {
  if (pendingPlatformRecords(history).length) return '请先核对上次平台操作。'
  const rule = session.deliveryRules?.find(item => item.memberKey === push.key)
  if (push.mode === 'local' || rule && rule.mode !== push.mode) return '请核对仓库交付方式。'
  const deploying = config.mode === 'deploy'
  if (deploying && rule?.environment && rule.environment !== config.environment) return `请选择 ${rule.environment} 的部署作业。`
  if (push.mode !== 'review') return
  const review = previous?.review
  if (review && (review.head !== push.head || review.state === 'closed' || review.state === 'locked')) return '请重新核对审核请求。'
  if (review?.state === 'merged') {
    if (!review.mergedHead || !previous?.equivalentMerge) return '合入结果待复验。'
  } else if (deploying && (!rule || rule.environment || review?.state !== 'open')) {
    return '请先核对平台合入结果。'
  }
}

export async function runJenkinsRelease(options: JenkinsRelease): Promise<TaskReleaseResult> {
  const { session, input, history, previous, push, config, current, store, assertSender, verifyTip } = options
  const { binding } = input
  const latest = history.at(-1)
  const pending = pendingPlatformRecords(history).find(row =>
    row.source === 'jenkins' && row.binding?.bindingId === binding.bindingId)
  if (pending && (!sameBinding(binding, pending.binding) || !pending.jenkins || !pending.jenkinsBranch)) {
    throw new Error('请在原 Jenkins 连接和作业中核对请求。')
  }
  if (!pending && currentPush(session, push.key, push.target, push.versionId)?.id !== push.id) {
    throw new Error('此提交只可核对原请求。')
  }
  // A review can merge while the source build is queued. Recovery must follow the original checkout.
  const review = previous?.review
  const merged = push.mode === 'review' && review?.state === 'merged'
  const branch = pending?.jenkinsBranch ?? (push.mode === 'direct' || merged ? push.target : push.branch)
  const sha = pending?.jenkins?.sha ?? (merged ? review.mergedHead : push.head)
  if (!sha) throw new Error('请先核对合入提交。')
  const context = {
    expectedRoot: options.projectRoot, ...binding, instanceId: options.instanceId,
    repository: config.repository, branch, sha, environment: config.environment,
  }
  const fields = {
    binding, jenkinsBranch: branch, review, equivalentMerge: previous?.equivalentMerge, targetHead: previous?.targetHead,
  }
  const block = triggerBlock(options)
  const check = (result: JenkinsDeliveryResult) => {
    if (result.job !== config.job || result.mode !== config.mode || result.environment !== config.environment ||
        result.sha !== sha || result.build && result.build.head !== sha ||
        result.deployment && (result.deployment.head !== sha || result.deployment.environment !== config.environment)) {
      throw new Error('Jenkins 作业、环境或提交已变化，请核对原请求。')
    }
  }
  const saveResult = async (result: JenkinsDeliveryResult, commandId?: string) => {
    await assertSender()
    check(result)
    if (commandId && result.commandId !== commandId || pending?.jenkins?.queueId && result.queueId !== pending.jenkins.queueId ||
        pending?.jenkins?.buildNumber && result.buildNumber !== pending.jenkins.buildNumber) {
      throw new Error('未找到匹配的 Jenkins 回执，请核对原请求。')
    }
    const waiting = !!result.commandId && !['passed', 'failed'].includes(result.status)
    const jenkins = { ...result, canTrigger: !block && !!config.shaParameter && result.status === 'idle' && result.canTrigger }
    if (block && result.canTrigger) jenkins.warnings = [block, ...result.warnings].slice(0, 20)
    return store({ ...fields, jenkins, commandId: result.commandId, pending: waiting,
      build: result.build, deployment: result.deployment })
  }
  if (input.action === 'jenkinsRead') {
    const result = await jenkinsDelivery({ ...context, action: 'read', commandId: pending?.commandId,
      queueId: pending?.jenkins?.queueId, buildNumber: input.buildNumber ?? pending?.jenkins?.buildNumber }, current)
    if (input.buildNumber && result.buildNumber !== input.buildNumber) throw new Error('构建编号与原请求不一致。')
    return saveResult(result, pending?.commandId)
  }
  if (block) throw new Error(block)
  if (!config.shaParameter || latest?.id !== input.previousId || latest.source !== 'jenkins' ||
      !sameBinding(binding, latest.binding) || latest.jenkinsBranch !== branch ||
      !latest.jenkins?.canTrigger || latest.jenkins.status !== 'idle') throw new Error('请重新核对 Jenkins 作业。')
  check(latest.jenkins)
  const validate = async (): Promise<string | undefined> => {
    const checked = await checkJiraDeliveryTargets(session, push.versionId, { memberKey: push.key, plannedTarget: push.target })
    const preflight = await jenkinsDelivery({ ...context, action: 'read' }, current)
    check(preflight)
    if (!preflight.canTrigger || preflight.status !== 'idle' || preflight.url !== latest.jenkins?.url) {
      throw new Error('作业状态或权限已变化，请重新核对。')
    }
    await verifyTip(branch, sha)
    return checked.warning
  }
  const jiraWarning = await validate()
  const action = config.mode === 'deploy' ? '触发部署' : '触发构建'
  const answer = await dialog.showMessageBox(options.window, {
    type: jiraWarning ? 'warning' : 'question', title: `Jenkins · ${action}`, message: `${action} · ${config.environment}`,
    detail: [jiraWarning && `注意：${jiraWarning}`, latest.jenkins.url, config.repository, branch, sha,
      ...Object.entries(config.parameters ?? {}).map(([key, value]) => `${key} = ${value}`)].filter(Boolean).join('\n'),
    buttons: ['取消', jiraWarning ? `仍${action}` : action], defaultId: 0, cancelId: 0, noLink: true,
  })
  if (answer.response !== 1) return {}
  const postWarning = await validate()
  if (postWarning !== jiraWarning) {
    throw new Error(postWarning ? `确认期间 Jira 修复版本已变化：${postWarning}` : '确认期间 Jira 工单目标已变化，请重新核对。')
  }
  const commandId = randomUUID()
  const intent = { ...fields, commandId, jenkins: { ...latest.jenkins, commandId, canTrigger: false, status: 'unknown' as const } }
  store({ ...intent, pending: true })
  let receipt: JenkinsDeliveryResult
  try {
    receipt = await jenkinsDelivery({ ...context, action: 'trigger', commandId }, current)
  } catch (error) {
    if (error instanceof DaemonError && error.outcome === 'not-admitted' &&
        ['E_DENIED', 'E_INVALID_ARG', 'E_CONFLICT', 'E_BUSY', 'E_UNAVAILABLE'].includes(error.code) && current()) {
      store({ ...intent, pending: false, jenkins: { ...intent.jenkins, status: 'failed' } })
    }
    throw error
  }
  return saveResult(receipt, commandId)
}

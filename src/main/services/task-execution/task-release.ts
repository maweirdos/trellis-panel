import { randomUUID } from 'node:crypto'
import { dialog, type BrowserWindow } from 'electron'
import { DaemonError } from '@main/platform/errors'
import { gitlabDelivery } from '@main/services/daemon-client/gitlab-delivery'
import { legacyIntegrationCall } from '@main/services/daemon-client/integration-legacy'
import { validBranch } from '@main/services/git-workspace/lib/helpers'
import { readPushHead, remoteAddress } from '@main/services/git-workspace/lib/remote'
import { pathKey } from '@main/services/private-conversations/files'
import { resolveWorkcopy } from '@main/services/workcopy-use/identity'
import { getProjectGeneration, getProjectRoot } from '@main/state'
import type { GitlabDeliveryResult } from '@shared/gitlab-delivery'
import { parseJenkinsBinding } from '@shared/jenkins-delivery'
import type { CodeDeliveryRecord } from '@shared/task-code-delivery'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import {
  currentPush, sameBinding, taskReleaseRecordSchema, unresolvedReleases, type TaskReleaseRecord, type TaskReleaseRequest, type TaskReleaseResult,
} from '@shared/task-release'
import { activeIntegrations, deliveryRecords, integrationIdentity } from './code-delivery-copies'
import { commitTree, contains, deliveryEffect, remoteIdentity } from './code-delivery-git'
import { checkJiraDeliveryTargets } from './jira-targets'
import { memberDirectories } from './member-context'

function matchesRepository(remote: string, base: string, scope: string): boolean {
  if (!scope || /[\\\s?#%]/.test(scope) || scope.split('/').some(part => !part || part === '.' || part === '..') ||
      /[\\\s?#\p{Cc}]/u.test(remote) || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(remote)) return false
  try {
    const expected = new URL(`${base}/${scope}`)
    const actual = new URL(remote.replace(/^git@([^:]+):\/?/, 'ssh://git@$1/'))
    if (actual.search || actual.hash || actual.pathname.replace(/\/$/, '').replace(/\.git$/, '') !== expected.pathname) return false
    if (actual.protocol === 'ssh:') return actual.hostname === expected.hostname && actual.username === 'git' && !actual.password
    return actual.origin === expected.origin && ['http:', 'https:'].includes(actual.protocol)
  } catch { return false }
}

/** A linked worktree can have its own push URL. Resolve the actual sender before reading its remote. */
function pushDirectory(session: TaskExecutionSession, push: CodeDeliveryRecord) {
  const { root, originalRoot } = memberDirectories(session, push.key)
  let directory = push.location === 'original' ? originalRoot : root
  if (push.location === 'integration') {
    const active = activeIntegrations(session).find(row => row.key === push.key && row.integrationId === push.integrationId)
    const copy = active?.integrationCopy
    if (copy && copy.workcopyId && copy.id === push.integrationId && copy.target === push.target && active?.status === 'succeeded') {
      integrationIdentity(session.id, push.key, copy, root)
      directory = copy.root
    } else if (!push.integrationId || !deliveryRecords(session, push.versionId).some(row =>
      row.action === 'release' && row.status === 'succeeded' && row.key === push.key &&
      row.target === push.target && row.integrationId === push.integrationId)) {
      throw new Error('无法核对原集成目录，请先核对回收记录。')
    }
  }
  const sender = resolveWorkcopy(directory)
  if (!sender.commonId || pathKey(sender.canonicalRoot) !== pathKey(directory) ||
      session.workspace.isolation === 'worktree' && sender.commonId !== resolveWorkcopy(directory === root ? originalRoot : root).commonId) {
    throw new Error('原推送仓库已变化，请重新核对任务副本。')
  }
  return sender
}

async function projectConnections(root: string, remote: string, current: () => boolean) {
  const result = await legacyIntegrationCall(root, 'list', {}, randomUUID(), randomUUID(), current)
  if (!result.ok) throw new Error(result.error)
  if (!result.data.root || pathKey(result.data.root) !== pathKey(root)) throw new Error('请切回任务所属项目。')
  const jenkins: NonNullable<TaskReleaseResult['jenkins']> = []
  const gitlab = result.data.bindings.flatMap(item => {
    const account = result.data.connections.find(connection => connection.id === item.connectionId)
    if (!item.enabled || !account?.enabled || pathKey(item.root) !== pathKey(root)) return []
    const binding = { bindingId: item.id, bindingRevision: item.revision, connectionId: account.id, connectionRevision: account.revision }
    const connection = { binding, label: item.label, accountName: account.name, name: `${item.label} · ${account.name}` }
    if (account.providerId === 'jenkins') {
      const config = parseJenkinsBinding(item.scope)
      if (config && matchesJenkinsRepository(remote, config.repository)) {
        const { job, mode, environment, shaParameter } = config
        jenkins.push({ ...connection, job, mode, environment, readOnly: !shaParameter })
      }
      return []
    }
    if (account.providerId !== 'gitlab') return []
    const base = account.config.baseUrl?.replace(/\/+$/, '')
    if (!base || !matchesRepository(remote, base, item.scope)) return []
    return [{ ...connection, projectPath: item.scope, instanceId: `gitlab:${base}` }]
  })
  return { gitlab, jenkins, catalog: result.data }
}

function matchesJenkinsRepository(remote: string, repository: string): boolean {
  const [host, ...path] = repository.split('/')
  if (/^ssh:\/\//i.test(remote) || /^git@/.test(remote)) {
    const url = URL.parse(remote.replace(/^git@([^:]+):\/?/, 'ssh://git@$1/'))
    if (!url || url.host.toLowerCase() !== host.toLowerCase()) return false
  }
  const protocol = /^http:\/\//i.test(remote) ? 'http' : 'https'
  return matchesRepository(remote, `${protocol}://${host}`, path.join('/'))
}

function runState(status?: string) {
  if (status === 'success') return 'passed'
  if (status === 'failed' || status === 'canceled') return 'failed'
  if (status === 'running' || status === 'pending' || status === 'created') return 'running'
  return 'unknown'
}

async function platformEvidence(root: string, push: CodeDeliveryRecord, data: GitlabDeliveryResult): Promise<Partial<TaskReleaseRecord>> {
  const { mr, pipeline, deployment } = data
  const mergedHead = mr?.state === 'merged' ? mr.mergeSha ?? mr.squashSha ?? undefined : undefined
  let equivalentMerge = false
  if (mr?.state === 'merged' && mergedHead && mr.sourceSha === data.sourceSha) {
    try {
      equivalentMerge = await contains(root, data.targetSha, mergedHead) &&
        await commitTree(root, mergedHead) === await commitTree(root, data.sourceSha) &&
        await deliveryEffect(root, { ...push, head: mergedHead, deltaBase: push.deltaBase ?? push.targetHead ?? undefined },
          data.targetSha, []) === 'present'
    } catch { /* Missing local commit objects require an explicit sync. */ }
  }
  const artifacts = pipeline?.matches ? pipeline.jobs.filter(job => job.artifact && job.sha === pipeline.sha && job.status === 'success') : []
  const job = artifacts.length === 1 ? artifacts[0] : undefined
  const artifact = job?.artifact && `${job.id}/${job.artifact.filename}`
  return {
    projectId: data.projectId, targetHead: data.targetSha, equivalentMerge,
    review: mr ? {
      url: mr.url, iid: mr.iid, state: mr.state === 'opened' ? 'open' : mr.state,
      head: mr.sourceSha, mergedHead,
      approval: mr.approved === null ? 'unknown' : mr.approved ? 'approved' : 'pending',
      checks: pipeline?.matches ? runState(pipeline.status) : 'unknown',
    } : undefined,
    build: pipeline ? {
      id: pipeline.id, job: job?.name ?? 'GitLab CI', head: pipeline.sha, url: pipeline.url,
      state: pipeline.matches ? runState(pipeline.status) : 'unknown', artifact: artifact && artifact.length <= 255 ? artifact : undefined,
    } : undefined,
    // A deployment linked to a pipeline does not establish which artifact is actually running.
    deployment: deployment ? {
      id: deployment.id, head: deployment.sha, environment: deployment.environment,
      state: deployment.matches ? runState(deployment.status) : 'unknown', url: deployment.url ?? undefined,
      reachable: deployment.environmentState === 'stopped' ? 'failed' : 'unknown',
    } : undefined,
  }
}

export async function taskRelease(
  session: TaskExecutionSession, input: TaskReleaseRequest, window: BrowserWindow,
  guard: () => void, save: (record: TaskReleaseRecord) => void,
): Promise<TaskReleaseResult> {
  guard()
  const push = session.codeDelivery?.records.find(item => item.id === input.pushId)
  const recovering = (input.action === 'connections' || input.action === 'refresh' || input.action === 'jenkinsRead') &&
    unresolvedReleases(session).some(row => row.id === input.pushId)
  if (!push?.head || !push.remote || !push.remoteIdentity || input.sessionId !== session.id ||
      !recovering && currentPush(session, push.key, push.target, push.versionId)?.id !== push.id) {
    throw new Error('交付提交已变化，请刷新。')
  }
  const { projectRoot } = memberDirectories(session, push.key)
  const history = session.releaseHistory?.filter(row => row.pushId === push.id) ?? []
  const last = history.at(-1)
  const previous = history.findLast(row => row.source === 'gitlab')
  const store = (fields: Partial<TaskReleaseRecord>, source: TaskReleaseRecord['source']): TaskReleaseResult => {
    guard()
    const record = taskReleaseRecordSchema.parse({ ...fields, source, id: randomUUID(), pushId: push.id, at: new Date().toISOString() })
    try {
      save(record)
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException)?.code ?? '')) throw error
      if (source === 'jenkins') throw new Error('无法保存 Jenkins 记录，请核对原作业。', { cause: error })
      const message = record.pending && source === 'gitlab' && !previous?.pending
        ? '会话记录被占用，创建请求尚未发送，请稍后重试。'
        : source === 'gitlab' ? '会话记录被占用，请稍后重新核对 GitLab 结果。' : '会话记录被占用，请稍后重新保存。'
      throw new Error(message, { cause: error })
    }
    return { record }
  }
  if (input.action === 'record') {
    if (input.previousId !== (last?.id ?? null)) throw new Error('构建记录已更新，请重新打开。')
    return store({ build: input.build, deployment: input.deployment, review: previous?.review,
      binding: previous?.binding, projectId: previous?.projectId, targetHead: previous?.targetHead,
      commandId: previous?.commandId, equivalentMerge: previous?.equivalentMerge, pending: previous?.pending }, 'manual')
  }
  const generation = getProjectGeneration()
  const current = () => {
    try {
      guard()
      const selected = getProjectRoot()
      return !!selected && pathKey(selected) === pathKey(projectRoot) && generation === getProjectGeneration()
    } catch { return false }
  }
  if (!current()) throw new Error('请切回任务所属项目，再核对平台。')
  const sender = pushDirectory(session, push)
  const root = sender.canonicalRoot
  const remote = push.remote
  const address = await remoteAddress(root, remote, 'push')
  const assertSender = async () => {
    if (!current() || await remoteIdentity(root, remote) !== push.remoteIdentity ||
        await remoteAddress(root, remote, 'push') !== address || !current()) {
      throw new Error('项目或推送地址已变化。')
    }
  }
  const { gitlab: connections, jenkins, catalog } = await projectConnections(projectRoot, address, current)
  await assertSender()
  if (input.action === 'connections') return {
    connections: connections.map(({ name, binding, label, accountName }) => ({ name, binding, label, accountName })),
    ...(jenkins.length && { jenkins }),
  }
  if (input.action === 'jenkinsRead' || input.action === 'jenkinsTrigger') {
    const selected = jenkins.find(item => sameBinding(item.binding, input.binding))
    const job = catalog.bindings.find(item => item.id === input.binding.bindingId)
    const config = job && parseJenkinsBinding(job.scope)
    const account = catalog.connections.find(item => item.id === input.binding.connectionId)
    if (!selected || !config || !account?.config.baseUrl) throw new Error('Jenkins 作业或项目连接已变化，请刷新。')
    const { runJenkinsRelease } = await import('./task-jenkins-release')
    return runJenkinsRelease({
      session, input, window, history, previous, config, projectRoot, push: { ...push, head: push.head },
      instanceId: `jenkins:${account.config.baseUrl}`, current, store: fields => store(fields, 'jenkins'),
      assertSender, verifyTip: async (branch, sha) => {
        await assertSender()
        await validBranch(root, branch)
        if (pushDirectory(session, push).id !== sender.id || await readPushHead(root, remote, branch, address) !== sha) {
          throw new Error('仓库或分支已变化，请重新同步。')
        }
        await assertSender()
      },
    })
  }
  const connection = connections.find(item => sameBinding(item.binding, input.binding))
  if (!connection || previous?.binding && (connection.binding.bindingId !== previous.binding.bindingId ||
      connection.binding.connectionId !== previous.binding.connectionId)) {
    throw new Error('原项目绑定已变化，请检查 GitLab 连接。')
  }
  const { binding, instanceId, projectPath } = connection
  const context = {
    expectedRoot: projectRoot, ...binding, instanceId, projectPath, projectId: previous?.projectId,
    sourceBranch: push.branch, targetBranch: push.target, sourceSha: push.head,
  }
  const link = push.mode === 'review' ? deliveryRecords(session, push.versionId).findLast(item =>
    item.action === 'review' && item.status === 'succeeded' && item.turnId === push.turnId &&
    item.mode === push.mode && item.branch === push.branch && item.integrationId === push.integrationId &&
    item.key === push.key && item.target === push.target && item.head === push.head && item.remoteIdentity === push.remoteIdentity) : undefined
  const iid = previous?.review?.iid ?? (link?.reviewUrl ? Number(link.reviewUrl.split('/').at(-1)) : undefined)
  const evidence = async (data: GitlabDeliveryResult) => {
    const fields = await platformEvidence(root, push, data)
    await assertSender()
    return fields
  }
  const data = await gitlabDelivery({ ...context, action: 'read', iid,
    environment: input.action === 'refresh' ? input.environment ?? previous?.deployment?.environment : previous?.deployment?.environment,
    ...(input.action === 'refresh' && { pipelineId: input.pipelineId }),
  }, current)
  guard()
  if (data.projectPath !== projectPath || data.sourceSha !== push.head || iid && data.mr?.iid !== iid ||
      previous?.projectId && previous.projectId !== data.projectId) {
    throw new Error('平台返回的项目、审核请求或提交不一致。')
  }
  const canCreate = !data.mr && data.canWrite && push.mode === 'review' && data.sourceHead === push.head &&
    data.targetSha === push.targetHead && !previous?.pending
  if (input.action === 'refresh' || data.mr) {
    return store({ ...await evidence(data), binding, canCreate,
      pending: previous?.pending && data.mr?.sourceSha !== push.head, commandId: previous?.commandId }, 'gitlab')
  }
  if (!canCreate || !last?.canCreate || !last.binding || !sameBinding(last.binding, binding) ||
      last.projectId !== data.projectId || last.targetHead !== data.targetSha) throw new Error('请同步代码并重新核对审核权限。')
  await assertSender()
  const preCheck = await checkJiraDeliveryTargets(session, push.versionId, { memberKey: push.key, plannedTarget: push.target })
  const jiraWarning = preCheck.warning
  const answer = await dialog.showMessageBox(window, {
    type: jiraWarning ? 'warning' : 'question', title: '创建审核请求', message: input.title,
    detail: [jiraWarning && `注意：${jiraWarning}`, connection.name, projectPath, `${push.branch} → ${push.target}`, push.head].filter(Boolean).join('\n'),
    buttons: ['取消', jiraWarning ? '仍创建合并请求' : '创建合并请求'], defaultId: 0, cancelId: 0, noLink: true,
  })
  if (answer.response !== 1) return {}
  guard()
  const postCheck = await checkJiraDeliveryTargets(session, push.versionId, { memberKey: push.key, plannedTarget: push.target })
  if (postCheck.warning !== jiraWarning) {
    throw new Error(postCheck.warning ? `确认期间 Jira 修复版本已变化：${postCheck.warning}` : '确认期间 Jira 工单目标已变化，请重新核对。')
  }
  await Promise.all([validBranch(root, push.branch), validBranch(root, push.target)])
  await assertSender()
  if (pushDirectory(session, push).id !== sender.id ||
      await readPushHead(root, remote, push.branch, address) !== push.head || !current() ||
      await readPushHead(root, remote, push.target, address) !== data.targetSha) {
    throw new Error('源分支或目标分支已变化，请重新同步。')
  }
  await assertSender()
  const commandId = randomUUID()
  const intent = { binding, commandId, projectId: data.projectId, targetHead: data.targetSha }
  store({ ...intent, pending: true, deployment: previous?.deployment, build: previous?.build }, 'gitlab')
  let receipt: GitlabDeliveryResult
  try {
    receipt = await gitlabDelivery({ ...context, action: 'create', projectId: data.projectId,
      commandId, title: input.title, targetSha: data.targetSha, environment: previous?.deployment?.environment }, current)
  } catch (error) {
    if (error instanceof DaemonError && error.outcome === 'not-admitted' &&
        ['E_DENIED', 'E_INVALID_ARG', 'E_CONFLICT', 'E_BUSY'].includes(error.code) && current()) {
      store({ ...intent, pending: false, deployment: previous?.deployment, build: previous?.build }, 'gitlab')
    }
    throw error
  }
  if (!receipt.mr || receipt.projectId !== data.projectId || receipt.projectPath !== projectPath ||
      receipt.sourceSha !== push.head || receipt.mr.sourceSha !== push.head) {
    throw new Error('审核结果待核对，请刷新原请求。')
  }
  return store({ ...intent, ...await evidence(receipt) }, 'gitlab')
}

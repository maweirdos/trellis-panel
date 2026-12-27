import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { DaemonError } from '@main/platform/errors'
import { cruxStableWorkspaceGeneration, cruxWorkspaceStatus } from '@main/services/crux/connection-service'
import type { DingTalkActions } from '@main/services/integrations/dingtalk-workspace'
import type { GitlabWorkspaceActions } from '@main/services/integrations/gitlab-workspace'
import { withDesktopTeamService } from '@main/services/team-desktop'
import type { ProviderDaemonMethod, ProviderSchemaParser, ProviderSchemaParsers } from '@shared/daemon-domains'
import { DINGTALK_DAEMON, dingtalkRequests, dingtalkResults, type DingInput, type DingOutput } from '@shared/dingtalk-integration'
import { EXTERNAL_WORK_DAEMON, EXTERNAL_WORK_VERSION, externalWorkRequests, externalWorkResults, type ExternalWorkApi, type ExternalWorkData, type ExternalWorkMethod, type ExternalWorkParsedRequest, type ExternalWorkRequest, type ExternalWorkResult } from '@shared/external-work'
import { FEISHU_DAEMON, feishuRequests, feishuResults, type FeishuInput, type FeishuMethod, type FeishuOutput } from '@shared/feishu-integration'
import { GITLAB_DAEMON, gitlabRequests, gitlabResults, type GitlabInput, type GitlabOutput } from '@shared/gitlab-integration'
import { ipcFail, IpcErrorCode } from '@shared/ipc-errors'
import { JIRA_DAEMON, jiraRequests, jiraResults, type JiraIntegrationApi, type JiraMethod, type JiraRequest, type JiraData, type JiraResult } from '@shared/jira-integration'
import { isProviderReadMethod } from '@shared/provider-cancellation'
import { nativeDomainCall, nativeProviderReadCall } from './runtime'

/** GUI state is supplied by native composition, never by the renderer. */
export interface ProviderWorkspaceSelection {
  root(): string | null
  generation(): number
}

type CapturedScope = { root: string; isCurrent(): boolean }
function physicalRoot(root: string): string {
  if (!isAbsolute(root)) throw new DaemonError('E_INVALID_ARG', '工作区必须是绝对路径。')
  try {
    const physical = realpathSync(root)
    if (!statSync(physical).isDirectory()) throw new Error('Not a directory')
    return physical
  } catch { throw new DaemonError('E_CONFLICT', '当前工作区目录已不可用，请重新选择项目。') }
}
function sameRoot(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}
function capture(selection: ProviderWorkspaceSelection, expectedRoot: string | null): CapturedScope {
  // A null DingTalk scope deliberately addresses profile application/account state.
  if (expectedRoot === null) return { root: '', isCurrent: () => true }
  const selected = selection.root(), generation = selection.generation()
  if (!selected) throw new DaemonError('E_DENIED', '请先打开所选项目，再操作集成工作区。')
  const root = physicalRoot(selected)
  if (!sameRoot(root, physicalRoot(expectedRoot))) throw new DaemonError('E_CONFLICT', '所选集成工作区与当前项目不同，请刷新。')
  const isCurrent = (): boolean => {
    const current = selection.root()
    if (!current || selection.generation() !== generation) return false
    try { return sameRoot(root, physicalRoot(current)) } catch { return false }
  }
  if (!isCurrent()) throw new DaemonError('E_CONFLICT', '项目已改变，尚未接纳集成操作。')
  return { root, isCurrent }
}

/** Typed feature adapters share the existing authenticated/bounded blob transport.
 * Check current GUI ownership before that transport can create a workspace grant.
 * Only static transient methods receive backend signal control. Durable job
 * cancellation always uses its explicit feature method. */
export function workspaceForwarder(selection: ProviderWorkspaceSelection) {
  const namespaceId = randomUUID()
  return async <I extends object, O>(method: ProviderDaemonMethod, request: ProviderSchemaParser<I>, response: ProviderSchemaParser<O>, raw: I, signal?: AbortSignal, ownerCurrent?: () => boolean): Promise<O> => {
    const parsed = request.safeParse(raw)
    if (!parsed.success) throw new DaemonError('E_INVALID_ARG', '集成请求参数无效。')
    const scope = 'expectedRoot' in parsed.data && typeof parsed.data.expectedRoot === 'string' ? capture(selection, parsed.data.expectedRoot) : { root: '', isCurrent: () => true }
    signal?.throwIfAborted()
    const commandId = 'commandId' in parsed.data && typeof parsed.data.commandId === 'string' ? parsed.data.commandId
      : 'requestId' in parsed.data && typeof parsed.data.requestId === 'string' ? parsed.data.requestId : undefined
    const body = scope.root ? { ...parsed.data, expectedRoot: scope.root } : parsed.data
    const isCurrent = () => scope.isCurrent() && (!ownerCurrent || ownerCurrent())
    const result = signal && isProviderReadMethod(method)
      ? await nativeProviderReadCall<unknown>(scope.root, method, body, namespaceId, signal, commandId, isCurrent)
      : await nativeDomainCall<unknown>(scope.root, method, body, commandId, () => !signal?.aborted && isCurrent())
    const data = response.safeParse(result)
    if (!data.success) throw new DaemonError('E_UNKNOWN', '后台结果未满足集成契约，请读取原配置、作业或回执核实结果。', 'unknown')
    return data.data
  }
}

export function createFeishuWorkspaceClient(selection: ProviderWorkspaceSelection) {
  const forward = workspaceForwarder(selection)
  const requests: ProviderSchemaParsers<typeof feishuRequests> = feishuRequests
  const responses: ProviderSchemaParsers<typeof feishuResults> = feishuResults
  return async <M extends FeishuMethod>(method: M, input: FeishuInput<M>): Promise<FeishuOutput<M>> => {
    if (method !== 'beginRegistration') {
      const hasTeamScope = 'selectedScopeKey' in input && Boolean(input.selectedScopeKey)
      const scopedMethod = ['configure', 'retry', 'disconnect', 'chats', 'reconcile'].includes(method)
        || (['snapshot', 'registrationStatus', 'cancelRegistration'].includes(method) && hasTeamScope)
      if (!scopedMethod) return forward(FEISHU_DAEMON[method], requests[method], responses[method], input)
      const generation = cruxStableWorkspaceGeneration()
      const workspace = await cruxWorkspaceStatus().catch(() => null)
      const selectedScopeKey = workspace?.state === 'connected' && workspace.connectionId ? workspace.key : undefined
      const current = () => generation === cruxStableWorkspaceGeneration()
      if ('selectedScopeKey' in input && input.selectedScopeKey && selectedScopeKey !== input.selectedScopeKey) throw new DaemonError('E_CONFLICT', '请重新选择原团队空间。')
      if (!current()) throw new DaemonError('E_CONFLICT', '当前团队空间已切换，请重试。')
      const result = await forward(FEISHU_DAEMON[method], requests[method], responses[method], { ...input, selectedScopeKey }, undefined, current)
      if (!current()) throw new DaemonError('E_CONFLICT', '当前团队空间已切换，请刷新原连接状态。')
      return result
    }
    const request = feishuRequests.beginRegistration.safeParse(input)
    if (!request.success) throw new DaemonError('E_INVALID_ARG', '飞书注册请求参数无效。')
    if (request.data.kind === 'organization') {
      return forward(FEISHU_DAEMON[method], requests[method], responses[method], input)
    }
    if (!request.data.scopeKey) throw new DaemonError('E_DENIED', '请先选择已配对的团队空间。')
    const nativeScope = capture(selection, request.data.expectedRoot)
    const before = cruxStableWorkspaceGeneration()
    if (!Number.isFinite(before)) throw new DaemonError('E_CONFLICT', '正在切换团队空间，请稍后再试。')
    const workspace = await cruxWorkspaceStatus()
    if (workspace.state !== 'connected' || workspace.key !== request.data.scopeKey || !workspace.connectionId) throw new DaemonError('E_DENIED', '飞书助手需要当前已连接的原团队空间。')
    const connectionId = workspace.connectionId
    await withDesktopTeamService(service => service.authorizeBusinessHook(connectionId))
    const current = () => nativeScope.isCurrent() && before === cruxStableWorkspaceGeneration()
    if (!current()) throw new DaemonError('E_CONFLICT', '飞书注册的原工作区在授权期间已改变。')
    const result = await forward(FEISHU_DAEMON[method], requests[method], responses[method], input, undefined, current)
    if (!current()) throw new DaemonError('E_CONFLICT', '团队空间已切换，请回到原团队核对授权。')
    return result
  }
}

/** One facade per native sender. Read IDs are remapped so another sender cannot
 * cancel the daemon's shared Jira reader by guessing/reusing a renderer UUID. */
export function createJiraWorkspaceClient(selection: ProviderWorkspaceSelection, clientSignal: AbortSignal): JiraIntegrationApi {
  const forward = workspaceForwarder(selection)
  const requests: ProviderSchemaParsers<typeof jiraRequests> = jiraRequests
  const responses: ProviderSchemaParsers<typeof jiraResults> = jiraResults
  const reads = new Map<string, { expectedRoot?: string; workspaceId?: string; root: string; nativeId: string; abort: AbortController }>()
  async function call<M extends JiraMethod>(method: M, raw: JiraRequest<M>): Promise<JiraResult<JiraData<M>>> {
    const parsed = requests[method].safeParse(raw)
    if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, 'Jira 工作区请求参数无效。')
    const input = parsed.data
    try {
      const data = await forward<JiraRequest<M>, JiraData<M>>(JIRA_DAEMON[method], requests[method], responses[method], input, clientSignal)
      return { ok: true, data }
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? Object.values(IpcErrorCode).find(value => value === error.code) : undefined
      return ipcFail(code ?? IpcErrorCode.Unknown, error instanceof DaemonError ? error.message : 'Jira 后台结果未确认，请读取原作业记录后再决定下一步。', error && typeof error === 'object' && 'commandId' in error ? { commandId: error.commandId } : undefined)
    }
  }
  async function read<M extends 'projects' | 'discover' | 'previewApi' | 'previewCsv' | 'browseProjects' | 'browseIssues' | 'browseIssue'>(method: M, raw: JiraRequest<M>): Promise<JiraResult<JiraData<M>>> {
    const parsed = requests[method].safeParse(raw)
    if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, 'Jira 读取参数无效。')
    const input = parsed.data
    if (reads.has(input.requestId)) return ipcFail(IpcErrorCode.Conflict, '此 Jira 读取标识仍在使用中。')
    if (reads.size >= 4) return ipcFail(IpcErrorCode.Busy, '最多同时读取四个 Jira 请求。')
    let root = ''
    if ('expectedRoot' in input && typeof input.expectedRoot === 'string') {
      try { root = capture(selection, input.expectedRoot).root }
      catch (error) { return ipcFail(error instanceof DaemonError ? error.code : IpcErrorCode.Conflict, 'Jira 来源项目已改变或不可用。') }
    }
    const retained = { expectedRoot: 'expectedRoot' in input && typeof input.expectedRoot === 'string' ? input.expectedRoot : undefined, workspaceId: 'workspaceId' in input ? input.workspaceId : undefined, root, nativeId: randomUUID(), abort: new AbortController() }
    reads.set(input.requestId, retained)
    const cancel = (): void => {
      retained.abort.abort()
      // Cleanup keeps the admitted owner even if the GUI has since switched roots.
      if (!root) return
      void nativeDomainCall(root, JIRA_DAEMON.cancelRead, { expectedRoot: root, workspaceId: retained.workspaceId, requestId: retained.nativeId }).catch(() => {
        process.emitWarning('The original Jira transient read cancellation was not confirmed.', { code: 'CRUX_JIRA_CANCEL' })
      })
    }
    clientSignal.addEventListener('abort', cancel, { once: true })
    try {
      const data = await forward<JiraRequest<M>, JiraData<M>>(JIRA_DAEMON[method], requests[method], responses[method], { ...input, requestId: retained.nativeId }, AbortSignal.any([clientSignal, retained.abort.signal]))
      return { ok: true, data }
    } catch (error) {
      return ipcFail(error instanceof DaemonError ? error.code : IpcErrorCode.Unavailable, error instanceof DaemonError ? error.message : 'Jira 读取未完成，请重新读取。')
    } finally { reads.delete(input.requestId); clientSignal.removeEventListener('abort', cancel) }
  }
  return {
    version: 1,
    context: i => call('context', i), projects: i => read('projects', i), browseProjects: i => read('browseProjects', i), browseIssues: i => read('browseIssues', i), browseIssue: i => read('browseIssue', i), browseCapabilities: i => call('browseCapabilities', i), selectProject: i => call('selectProject', i),
    snapshot: i => call('snapshot', i), discover: i => read('discover', i), bindAccount: i => call('bindAccount', i),
    savePlan: i => call('savePlan', i), planState: i => call('planState', i), catchUp: i => call('catchUp', i),
    previewApi: i => read('previewApi', i), previewCsv: i => read('previewCsv', i), startImport: i => call('startImport', i),
    history: i => call('history', i), jobDetail: i => call('jobDetail', i), cancel: i => call('cancel', i),
    resume: i => call('resume', i), rollback: i => call('rollback', i), resolveConflict: i => call('resolveConflict', i),
    reconcile: i => call('reconcile', i), receiver: i => call('receiver', i), localTasks: i => call('localTasks', i),
    async cancelRead(raw) {
      const parsed = jiraRequests.cancelRead.safeParse(raw)
      if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '取消 Jira 读取参数无效。')
      const retained = reads.get(parsed.data.requestId)
      if (!retained || retained.expectedRoot !== undefined && retained.expectedRoot !== parsed.data.expectedRoot || parsed.data.workspaceId !== undefined && retained.workspaceId !== parsed.data.workspaceId) return { ok: true, data: { cancelled: false } }
      retained.abort.abort()
      try {
        if (!retained.root) return { ok: true, data: { cancelled: true } }
        const data = jiraResults.cancelRead.parse(await nativeDomainCall(retained.root, JIRA_DAEMON.cancelRead, { ...parsed.data, expectedRoot: retained.root, requestId: retained.nativeId }))
        return { ok: true, data }
      } catch { return ipcFail(IpcErrorCode.Unavailable, '原 Jira 读取的后台取消尚未确认。') }
    }
  }
}

export function createGitlabWorkspaceClient(selection: ProviderWorkspaceSelection): GitlabWorkspaceActions {
  const forward = workspaceForwarder(selection)
  const requests: ProviderSchemaParsers<typeof gitlabRequests> = gitlabRequests
  const responses: ProviderSchemaParsers<typeof gitlabResults> = gitlabResults
  const call = <M extends keyof typeof GITLAB_DAEMON>(method: M, input: GitlabInput<M>, signal?: AbortSignal): Promise<GitlabOutput<M>> =>
    forward<GitlabInput<M>, GitlabOutput<M>>(GITLAB_DAEMON[method], requests[method], responses[method], input, signal)
  return {
    snapshot: (i, s) => call('snapshot', i, s), projects: (i, s) => call('projects', i, s), members: (i, s) => call('members', i, s), inspect: (i, s) => call('inspect', i, s),
    linkAccount: (i, s) => call('linkAccount', i, s), unlinkAccount: (i, s) => call('unlinkAccount', i, s), savePlan: (i, s) => call('savePlan', i, s), setPlanState: (i, s) => call('setPlanState', i, s),
    previewImport: (i, s) => call('previewImport', i, s), startImport: (i, s) => call('startImport', i, s), catchUp: (i, s) => call('catchUp', i, s), jobs: (i, s) => call('jobs', i, s),
    cancelJob: (i, s) => call('cancelJob', i, s), reconcileJob: (i, s) => call('reconcileJob', i, s), resolveConflict: (i, s) => call('resolveConflict', i, s), authorizeWrites: (i, s) => call('authorizeWrites', i, s),
    recoverHook: (i, s) => call('recoverHook', i, s), createIssue: (i, s) => call('createIssue', i, s), addComment: (i, s) => call('addComment', i, s), issueDetail: (i, s) => call('issueDetail', i, s), localTasks: (i, s) => call('localTasks', i, s)
  }
}

export function createDingTalkWorkspaceClient(selection: ProviderWorkspaceSelection): DingTalkActions {
  const forward = workspaceForwarder(selection)
  const requests: ProviderSchemaParsers<typeof dingtalkRequests> = dingtalkRequests
  const responses: ProviderSchemaParsers<typeof dingtalkResults> = dingtalkResults
  const call = <M extends keyof typeof DINGTALK_DAEMON>(method: M, input: DingInput<M>, signal?: AbortSignal): Promise<DingOutput<M>> =>
    forward<DingInput<M>, DingOutput<M>>(DINGTALK_DAEMON[method], requests[method], responses[method], input, signal)
  return {
    snapshot: (i, s) => call('snapshot', i, s), saveApp: (i, s) => call('saveApp', i, s), verifyApp: (i, s) => call('verifyApp', i, s), revokeApp: (i, s) => call('revokeApp', i, s),
    authorizeAccount: (i, s) => call('authorizeAccount', i, s), claimAccount: (i, s) => call('claimAccount', i, s), unlinkAccount: (i, s) => call('unlinkAccount', i, s),
    saveAssistant: (i, s) => call('saveAssistant', i, s), setAssistant: (i, s) => call('setAssistant', i, s), retryAssistant: (i, s) => call('retryAssistant', i, s),
    setNotifications: (i, s) => call('setNotifications', i, s), previewNotification: (i, s) => call('previewNotification', i, s), sendNotification: (i, s) => call('sendNotification', i, s),
    deliveries: (i, s) => call('deliveries', i, s), reconcileDelivery: (i, s) => call('reconcileDelivery', i, s), inbox: (i, s) => call('inbox', i, s),
    execute: (i, s) => call('execute', i, s), queryExecution: (i, s) => call('queryExecution', i, s), cancelExecution: (i, s) => call('cancelExecution', i, s)
  }
}

export function createExternalWorkClient(selection: ProviderWorkspaceSelection, clientSignal: AbortSignal): ExternalWorkApi {
  const forward = workspaceForwarder(selection)
  const requests: ProviderSchemaParsers<typeof externalWorkRequests> = externalWorkRequests
  const responses: ProviderSchemaParsers<typeof externalWorkResults> = externalWorkResults

  async function call<M extends ExternalWorkMethod>(
    method: M,
    raw: ExternalWorkRequest<M>
  ): Promise<ExternalWorkResult<ExternalWorkData<M>>> {
    const parsed = requests[method].safeParse(raw)
    if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '外部任务源请求参数无效。')
    try {
      const data = await forward<ExternalWorkParsedRequest<M>, ExternalWorkData<M>>(
        EXTERNAL_WORK_DAEMON[method],
        requests[method],
        responses[method],
        parsed.data as ExternalWorkParsedRequest<M>,
        clientSignal
      )
      return { ok: true, data }
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error
        ? Object.values(IpcErrorCode).find((value) => value === error.code)
        : undefined
      return ipcFail(
        code ?? IpcErrorCode.Unknown,
        error instanceof DaemonError ? error.message : '外部任务源后台调用失败，请刷新连接状态后再试。',
        error && typeof error === 'object' && 'commandId' in error ? { commandId: error.commandId } : undefined
      )
    }
  }

  return {
    version: EXTERNAL_WORK_VERSION,
    capabilities: (i) => call('capabilities', i),
    projects: (i) => call('projects', i),
    metadata: (i) => call('metadata', i),
    listItems: (i) => call('listItems', i),
    getItem: (i) => call('getItem', i),
    listActions: (i) => call('listActions', i),
    readAttachment: (i) => call('readAttachment', i),
    resolveLink: (i) => call('resolveLink', i),
    executeAction: (i) => call('executeAction', i),
    addComment: (i) => call('addComment', i)
  }
}

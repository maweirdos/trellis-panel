import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { McpServer as McpServerInstance } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { StreamableHTTPServerTransport as StreamableHTTPServerTransportInstance } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { withDesktopTeamService } from '../team-desktop'
import { EditorWorkflowSessionError, EditorWorkflowSessions } from './editor-workflow-session'
import { editorWorkflowProviderSchema, editorWorkflowSessionBindSchema, editorWorkflowSessionKeySchema, editorWorkflowSessionProofSchema, editorWorkflowHookContextSchema, editorWorkflowUnavailableSchema, EDITOR_WORKFLOW_ERROR_CODES, type EditorWorkflowSessionProof } from '../../../shared/editor-workflow-session'
import { editorInputPlan } from './editor-input-plan'
import { teamTaskProgressStateSchema } from '../../../shared/team-task-progress'
import { cruxTransitionTaskInputSchema } from '../../../shared/crux-schema'
import { sameTeamTaskRef, teamExecutionBundleRefSchema, teamExecutionCommandSchema, teamExecutionWorkflowRefSchema, teamExecutionExecutorSchema, teamExecutionSourceRefSchema, teamExecutionNativeStateSchema, teamExecutionFinalizationSchema, type TeamExecutionCommand } from '../../../shared/team-task-execution'
import { taskInputCanonical } from '../../../shared/team-canonical'
import { executionInputCommandSchema, executionInputSelectionIdSchema } from '../../../shared/team-execution-input'
import { executionArtifactKindSchema, executionCodeSourceSchema, executionSourceObservationSchema, executionOutputRefSchema, executionVersionRefSchema } from '../../../shared/team-execution-artifacts'
import type { TeamTaskRef } from '../../../shared/team-task-execution'
import type { EditorProvider } from '../../../shared/editor-bridge'

type Profile = { provider: EditorProvider; installationId: string }
type SessionKey = { id: string; provider?: EditorProvider }
const reconnectTools = new Set(['team_task_command_reconcile', 'team_task_release', 'team_task_execution_history', 'team_task_execution_read', 'team_editor_session_unbind'])

function editorRequest(request: IncomingMessage, body: unknown) {
  const call = z.object({ method: z.literal('tools/call'), params: z.object({
    name: z.string(), arguments: z.record(z.string(), z.unknown()).optional()
  }) }).safeParse(body)
  const name = call.success ? call.data.params.name : ''
  const args = call.success ? call.data.params.arguments : undefined
  const hook = name === 'team_editor_hook_context' ? editorWorkflowHookContextSchema.parse(args) : undefined
  const profileHeader = request.headers['x-crux-editor-profile']
  const id = profileHeader ?? hook?.installationId
  if (id === undefined && request.headers['x-crux-editor-provider'] === undefined) return { name }
  const profile: Profile = { provider: editorWorkflowProviderSchema.parse(request.headers['x-crux-editor-provider'] ?? hook?.provider),
    installationId: z.string().uuid().parse(id) }
  if (hook?.installationId && hook.installationId !== profile.installationId) throw new Error('编辑器接入身份已变化。')
  if (args?.provider && args.provider !== profile.provider
    || args?.session && editorWorkflowSessionProofSchema.parse(args.session).provider !== profile.provider
    || name === 'team_task_claim' && teamExecutionExecutorSchema.parse(args?.executor).engine !== profile.provider) throw new Error('编辑器与原安装不一致。')
  // The stdio client supplies the profile header even for manual context reads.
  // Only the native adapter supplies its installation in the event body alone.
  return { name, profile, hook: profileHeader === undefined ? hook : undefined }
}

const MAX_BODY_BYTES = 1024 * 1024

type EditorTaskMcpSdk = {
  readonly McpServer: typeof import('@modelcontextprotocol/sdk/server/mcp.js').McpServer
  readonly StreamableHTTPServerTransport: typeof import('@modelcontextprotocol/sdk/server/streamableHttp.js').StreamableHTTPServerTransport
  readonly JSONRPCNotificationSchema: typeof import('@modelcontextprotocol/sdk/types.js').JSONRPCNotificationSchema
}
let editorTaskMcpSdkPromise: Promise<EditorTaskMcpSdk> | undefined
function loadEditorTaskMcpSdk(): Promise<EditorTaskMcpSdk> {
  if (!editorTaskMcpSdkPromise) {
    editorTaskMcpSdkPromise = Promise.all([
      import('@modelcontextprotocol/sdk/server/mcp.js'),
      import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
      import('@modelcontextprotocol/sdk/types.js')
    ]).then(([mcp, http, types]) => ({
      McpServer: mcp.McpServer,
      StreamableHTTPServerTransport: http.StreamableHTTPServerTransport,
      JSONRPCNotificationSchema: types.JSONRPCNotificationSchema
    })).catch((error) => {
      editorTaskMcpSdkPromise = undefined
      throw error
    })
  }
  return editorTaskMcpSdkPromise
}
const MAX_SESSIONS = 16
const MAX_TASKS = 200
const MAX_TEXT_BYTES = 1024 * 1024
const taskInput = z.object({ taskId: z.string().min(1).max(200), spaceId: z.string().min(1).max(200), taskCreatedAt: z.string().min(1).max(100) }).strict()
const workflowRef = teamExecutionWorkflowRefSchema
const executorRef = teamExecutionExecutorSchema
const writer = taskInput.extend({ executionId: z.string().uuid(), generation: z.number().int().positive().safe(), commandId: z.string().uuid() }).strict()
const outputScope = writer.extend({ nodeId: z.string().min(1).max(512), attempt: z.number().int().positive().safe(), session: editorWorkflowSessionProofSchema }).strict()
const reportInput = outputScope.extend({ seq: z.number().int().positive().safe(), state: teamTaskProgressStateSchema, step: z.string().trim().max(500).nullable(), blockingReason: z.string().trim().max(500).nullable(), nativeState: teamExecutionNativeStateSchema }).strict()
const releaseInput = writer.extend({ nativeState: teamExecutionNativeStateSchema }).strict()
const claimInput = taskInput.extend({ commandId: z.string().uuid(), generation: z.number().int().nonnegative().safe(), inputBundle: teamExecutionBundleRefSchema,
  workflow: workflowRef, executor: executorRef, nodeId: z.string().min(1).max(512), attempt: z.number().int().positive().safe().default(1), predecessorExecutionId: z.string().uuid().nullable().default(null), source: teamExecutionSourceRefSchema.nullable().default(null) }).strict()
const captureInput = taskInput.extend({ executionId: z.string().uuid(), generation: z.number().int().positive().safe(), commandId: z.string().uuid(), roles: executionInputCommandSchema.shape.roles, selections: executionInputCommandSchema.shape.selections }).strict()
const readInput = taskInput
const historyInput = taskInput.extend({ executionId: z.string().uuid() }).strict()
const artifactInput = outputScope.extend({ outputId: z.string().min(1).max(200), artifactId: z.string().uuid(), artifactKind: executionArtifactKindSchema, title: z.string().trim().min(1).max(300), text: z.string().max(MAX_TEXT_BYTES), previousVersionId: z.string().uuid().nullable().default(null), disposition: z.enum(['draft', 'confirmed']).default('confirmed') }).strict()
const sealInput = outputScope.extend({ previousVersionId: z.string().uuid().nullable().default(null), previousDigest: z.string().regex(/^[a-f0-9]{64}$/).nullable().default(null), entries: z.array(z.union([z.object({ outputId: z.string().min(1).max(200), ref: executionOutputRefSchema }).strict(), z.object({ outputId: z.string().min(1).max(200), artifactId: z.string().uuid(), versionId: z.string().uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict()])).min(1).max(16) }).strict()
const checkpointInput = outputScope.extend({ previous: executionVersionRefSchema.nullable().default(null), manifestVersionId: z.string().uuid(), manifestDigest: z.string().regex(/^[a-f0-9]{64}$/), remainingWork: z.string().max(8192), source: executionCodeSourceSchema, observation: executionSourceObservationSchema.nullable().default(null) }).strict()
const completeInput = writer.extend({ session: editorWorkflowSessionProofSchema, finalization: teamExecutionFinalizationSchema }).strict()
const transitionInput = taskInput.extend({ commandId: z.string().uuid(), executionId: z.string().uuid().nullable(), generation: z.number().int().nonnegative().safe(), expectedRevision: z.number().int().nonnegative().safe(), transition: cruxTransitionTaskInputSchema }).strict()

type EditorBinding = {
  provider?: EditorProvider
  connectionId: string
  accountId: string | null
  origin: string
  pairingId: string
  deviceId: string
  ownerId: string
  projectId: string
  instanceId: string
  epoch: string
  authorizationRevision: number
}
type EditorSession = { binding: EditorBinding; abort: AbortController }

function digest(value: string): string { return createHash('sha256').update(value, 'utf8').digest('hex') }
function taskRef(binding: EditorBinding, input: z.infer<typeof taskInput>): TeamTaskRef {
  return { instanceId: binding.instanceId, projectId: binding.projectId, spaceId: input.spaceId, taskId: input.taskId, taskCreatedAt: input.taskCreatedAt }
}
function result(value: unknown): { content: [{ type: 'text'; text: string }]; structuredContent: Record<string, unknown>; isError: false } {
  const safe = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : { value }
  return { content: [{ type: 'text', text: JSON.stringify(safe) }], structuredContent: safe, isError: false }
}
function failure(error: unknown): { content: [{ type: 'text'; text: string }]; structuredContent: Record<string, unknown>; isError: true } {
  const message = error instanceof Error ? error.message : '编辑器任务工具未完成，请检查原任务回执与当前权限'
  return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], structuredContent: { ok: false, error: message }, isError: true }
}

export class EditorTaskMcpBridge {
  private readonly sessions = new Map<string, EditorSession>()
  private lifecycle = 0
  private withService: typeof withDesktopTeamService = withDesktopTeamService
  private readonly workflowSessions = new EditorWorkflowSessions(() => this.withService)

  configure(withService: typeof withDesktopTeamService): void { this.withService = withService }

  async handle(request: IncomingMessage, response: ServerResponse, sessionKey: string): Promise<void> {
    if (request.socket.remoteAddress !== '127.0.0.1' || request.headers.origin !== undefined) { this.reply(response, 403); request.resume(); return }
    if (request.method !== 'POST') { response.writeHead(405, { Allow: 'POST' }); response.end(); request.resume(); return }
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' || request.headers['content-encoding']) { this.reply(response, 415); request.resume(); return }
    const lifecycle = this.lifecycle
    let body: unknown
    try { body = await this.readBody(request) } catch { this.reply(response, 413); return }
    const { McpServer, StreamableHTTPServerTransport, JSONRPCNotificationSchema } = await loadEditorTaskMcpSdk()
    const parsed = JSONRPCNotificationSchema.safeParse(body)
    if (parsed.success && parsed.data.method === 'notifications/initialized') { /* The SDK handles the notification below. */ }
    let server: McpServerInstance | undefined
    let transport: StreamableHTTPServerTransportInstance | undefined
    try {
      const { profile, name, hook } = editorRequest(request, body)
      let credentialKey = digest(request.headers.authorization ?? '')
      if (profile) {
        const { editorInstallations } = await import('./editor-installation')
        if (!reconnectTools.has(name)) {
          if (hook) editorInstallations.observe(profile.provider, profile.installationId, hook.event)
          else editorInstallations.assertActive(profile.provider, profile.installationId)
        }
        credentialKey = digest(taskInputCanonical([credentialKey, profile]))
        sessionKey = digest(taskInputCanonical([sessionKey, profile]))
      }
      if (lifecycle !== this.lifecycle) throw new Error('原接入服务已关闭。')
      server = this.server(McpServer, { id: sessionKey, provider: profile?.provider }, credentialKey)
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      await server.connect(transport)
      await transport.handleRequest(request, response, body)
    } catch {
      if (!response.headersSent && !response.destroyed) this.reply(response, 400)
    } finally {
      await server?.close().catch(() => {})
      await transport?.close().catch(() => {})
    }
  }

  close(): void {
    this.lifecycle++
    for (const session of this.sessions.values()) session.abort.abort()
    this.sessions.clear()
    this.workflowSessions.close()
  }

  private server(McpServer: EditorTaskMcpSdk['McpServer'], sessionKey: SessionKey, credentialKey: string): McpServerInstance {
    const server = new McpServer({ name: 'crux-editor-tasks', version: '1.0.0' }, { maxToolInputElements: 128 })
    const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    const mutation = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    server.registerTool('team_editor_connection_select', { description: '选择 Crux 中已授权的团队连接。多连接时请传原任务显示的 connectionId，切换连接需要新会话。',
      inputSchema: z.object({ connectionId: z.string().uuid() }).strict(), annotations: mutation }, async input =>
      this.workflowCall(async () => this.publicBinding((await this.session(sessionKey, input.connectionId)).binding)))
    server.registerTool('team_editor_session_status', { description: '核对原生会话关联、最近一次上下文请求和团队已确认的进度。', inputSchema: editorWorkflowSessionKeySchema,
      annotations: readOnly }, async input => this.workflowCall(() => this.workflowSessions.status(credentialKey, input)))
    server.registerTool('team_editor_session_unbind', { description: '按原 bindingId 和修订解除本机会话关联。交还执行权须另用 team_task_release。', inputSchema: editorWorkflowSessionProofSchema,
      annotations: mutation }, async input => this.workflowCall(async () => this.workflowSessions.unbind(credentialKey, input)))
    server.registerTool('team_editor_session_bind', { description: '将原生会话关联到指定任务、已捕获的输入和岗位。首次 expectedRevision=0，重新关联须当前修订。', inputSchema: editorWorkflowSessionBindSchema, annotations: mutation }, async input => this.workflowCall(async () => {
      const { binding } = await this.session(sessionKey, input.connectionId)
      if (binding.instanceId !== input.task.instanceId || binding.projectId !== input.task.projectId) throw new Error('原任务与所选连接不一致。')
      return this.workflowSessions.bind(credentialKey, input)
    }))
    server.registerTool('team_editor_hook_context', { description: '按显式原生 session 读取 root 或指定 role 的固定正文。Codex 子代理传父 session_id 和明确 role；角色只选上下文。缺绑定/角色、旧代次、权限变化或 required 正文不全均明确失败。', inputSchema: editorWorkflowHookContextSchema, annotations: readOnly }, async input => this.workflowCall(() => this.workflowSessions.context(credentialKey, input)))
    server.registerTool('team_tasks_list', { description: '列出当前账号和设备可见的团队任务。返回的是当前团队服务快照，不代表已领取或拥有写入权。', inputSchema: z.object({ includeClosed: z.boolean().optional().default(false) }).strict(), annotations: readOnly }, async input => this.call(sessionKey, async binding => this.withService(async service => {
      const snapshot = await service.cruxSnapshot(binding.connectionId, { expectedInstanceId: binding.instanceId })
      this.assertSnapshot(binding, snapshot)
      const items = snapshot.snapshot.tasks.filter(task => input.includeClosed || !['done', 'cancelled'].includes(snapshot.snapshot.taskStatuses.find(status => status.id === task.statusId)?.category ?? ''))
        .slice(0, MAX_TASKS).map(task => ({ id: task.id, spaceId: task.spaceId, createdAt: task.createdAt, title: task.title, statusId: task.statusId, priority: task.priority, assigneeIds: task.assigneeIds, handlerId: task.workflow?.handlerId ?? task.assigneeIds[0] ?? null, workflowStage: task.workflow?.stage ?? null, executor: task.executor ?? null }))
      return { binding: this.publicBinding(binding), tasks: items, truncated: snapshot.snapshot.tasks.length > items.length }
    })))
    server.registerTool('team_task_context', { description: '核对所选任务的采用版本、工作流和捕获清单。多个岗位候选时需明确选择，并在对应节点补齐绑定技能。', inputSchema: taskInput, annotations: readOnly }, async input => this.call(sessionKey, async binding => this.withService(async service => {
      const context = await service.taskDevelopmentContext(binding.connectionId, input.taskId, binding.instanceId)
      this.assertSnapshot(binding, context.snapshot)
      return { binding: this.publicBinding(binding), context: editorInputPlan(context, taskRef(binding, input)) }
    })))
    server.registerTool('team_task_execution_read', { description: '读取一个任务当前的执行代次和写入者。', inputSchema: readInput, annotations: readOnly }, async input => this.call(sessionKey, async binding => this.withService(async service => {
      const task = taskRef(binding, input)
      const view = await service.executionRead({ connectionId: binding.connectionId, task })
      if (!sameTeamTaskRef(view.task, task) || view.epoch !== binding.epoch || view.authorizationRevision !== binding.authorizationRevision) throw new Error('执行视图已切换到另一任务或服务世代')
      return { binding: this.publicBinding(binding), view }
    })))
    server.registerTool('team_cutover_check', { description: '只读核对当前原导入任务的活动迁移、原本机安装日志和实际连接器摘要；调用者不能提供路径或静默授权。', inputSchema: taskInput, annotations: readOnly }, async input => this.call(sessionKey, async binding => this.withService(async service => ({ binding: this.publicBinding(binding), admission: await service.cutoverCheck({ connectionId: binding.connectionId, task: taskRef(binding, input) }) }))))
    server.registerTool('team_task_execution_history', { description: '读取当前团队服务保存的指定执行历史和回执。', inputSchema: historyInput, annotations: readOnly }, async input => this.call(sessionKey, async binding => this.withService(async service => ({ binding: this.publicBinding(binding), history: await service.executionHistory({ connectionId: binding.connectionId, task: taskRef(binding, input), executionId: input.executionId }) }))))
    server.registerTool('team_task_execution_input', { description: '核对原执行的输入摘要和材料标识。读取正文须提供显式关联的会话和 selectionId。', inputSchema: historyInput.extend({
      selectionId: executionInputSelectionIdSchema.optional(), session: editorWorkflowSessionProofSchema.optional() }).strict(), annotations: readOnly }, async input => this.call(sessionKey, async binding => this.withService(async service => {
      const task = taskRef(binding, input)
      const scope = { connectionId: binding.connectionId, task, executionId: input.executionId }
      if (input.selectionId && !input.session) throw new Error('请先关联原编辑器会话。')
      const session = input.session && await this.workflowSessions.authorize(credentialKey, input.session, task, input.executionId)
      const value = await service.executionInputRead({ ...scope, selectionId: input.selectionId })
      if ('resource' in value) {
        if (!input.session || !session || session.connectionId !== binding.connectionId || value.inputDigest !== session.inputDigest
          || value.resource.selection.id !== input.selectionId || value.status !== 'available' || value.text === null
          || digest(value.text) !== value.resource.bodyDigest || Buffer.byteLength(value.text) !== value.resource.byteLength
          || ![session.rootNodeId, ...Object.values(session.roleNodeIds)].includes(value.resource.selection.nodeId)) throw new Error('材料与原会话的节点或版本不一致。')
        await this.workflowSessions.authorize(credentialKey, input.session, task, input.executionId)
        return { binding: this.publicBinding(binding), input: value }
      }
      if (!sameTeamTaskRef(value.input.task, task) || value.input.executionId !== input.executionId || value.input.epoch !== binding.epoch
        || value.input.actorId !== binding.ownerId || value.input.deviceId !== binding.deviceId || value.purpose !== 'use') throw new Error('原执行输入已变化。')
      return { binding: this.publicBinding(binding), input: { digest: value.input.digest, generation: value.input.generation,
        resources: value.input.resources.map(({ selection, bodyDigest, byteLength }) => ({ selectionId: selection.id, nodeId: selection.nodeId,
          kind: selection.source.kind, required: selection.required, bodyDigest, byteLength })) } }
    })))
    server.registerTool('team_task_claim', { description: '使用原任务的 generation、inputBundle、workflow 和引擎 codex 或 claude 认领。先保留 commandId，重试只提交相同参数。', inputSchema: claimInput, annotations: mutation }, async input => this.call(sessionKey, async binding => this.withService(async service => {
      const task = taskRef(binding, input)
      const command: TeamExecutionCommand = {
        contractVersion: 2, commandId: input.commandId, task, expectedEpoch: binding.epoch, expectedActorId: binding.ownerId, expectedDeviceId: binding.deviceId,
        expectedGeneration: input.generation, expectedExecutionId: null, kind: 'claim', ownership: 'editor-owned', workflow: input.workflow, executor: input.executor,
        inputBundle: input.inputBundle, predecessorExecutionId: input.predecessorExecutionId, source: input.source, nodeId: input.nodeId, attempt: input.attempt
      }
      const scope = { connectionId: binding.connectionId, task, command }
      const receipt = await service.executionReconcile(scope)
      if (receipt) return { binding: this.publicBinding(binding), reply: { status: 'duplicate', commandId: input.commandId, result: receipt } }
      const context = await service.taskDevelopmentContext(binding.connectionId, input.taskId, binding.instanceId)
      this.assertSnapshot(binding, context.snapshot)
      const { plan } = editorInputPlan(context, task)
      if (!plan?.agents.length || taskInputCanonical(plan.inputBundle) !== taskInputCanonical(input.inputBundle)
        || taskInputCanonical(plan.workflow) !== taskInputCanonical(input.workflow) || !plan.nodes.some(node => node.id === input.nodeId)
        || !['codex', 'claude'].includes(input.executor.engine)) throw new Error('请核对原任务的岗位、引擎和采用版本。')
      const view = await service.executionRead({ connectionId: binding.connectionId, task })
      if (!sameTeamTaskRef(view.task, task) || view.epoch !== binding.epoch || view.authorizationRevision !== binding.authorizationRevision
        || view.generation !== input.generation || view.active) throw new Error('任务已有执行者或代次已变化，请先核对原认领。')
      await this.assertCurrent(binding)
      return { binding: this.publicBinding(binding), reply: await service.executionCommand(scope) }
    })))
    server.registerTool('team_task_capture_input', { description: '领取后固定原执行的已采用工作流、Agent 摘要和输入选择。先生成并保留 commandId、roles 和 selections，回执不明时重试完全相同的参数；输入固定后只能读取，不能替换。', inputSchema: captureInput, annotations: mutation }, async input => this.call(sessionKey, async binding => this.withService(async service => {
      const task = taskRef(binding, input)
      await this.assertEditorOwner(binding, task, input.executionId, input.generation)
      const command = executionInputCommandSchema.parse({ contractVersion: 2, kind: 'capture', commandId: input.commandId, task,
        expectedEpoch: binding.epoch, expectedActorId: binding.ownerId, expectedDeviceId: binding.deviceId,
        expectedExecutionId: input.executionId, expectedGeneration: input.generation, roles: input.roles, selections: input.selections })
      return { binding: this.publicBinding(binding), reply: await service.executionInputCapture({ connectionId: binding.connectionId, task, command }) }
    })))
    server.registerTool('team_task_progress', { description: '上报当前 editor-owned 执行的进度。进度命令使用原任务执行代次和服务回执。', inputSchema: reportInput, annotations: mutation }, async input => this.command(sessionKey, credentialKey, input, 'report', command => ({ ...command, seq: input.seq, state: input.state, step: input.step, blockingReason: input.blockingReason, nativeState: input.nativeState })))
    server.registerTool('team_task_save_artifact', { description: '保存当前执行的新产物版本。编辑器先生成并保留 artifactId；产物正文和摘要由同一命令绑定，不能复用旧文件或其他执行。', inputSchema: artifactInput, annotations: mutation }, async input => this.command(sessionKey, credentialKey, input, 'save-artifact', command => ({ ...command, artifactId: input.artifactId, previousVersionId: input.previousVersionId, artifactKind: input.artifactKind, title: input.title, text: input.text, expectedDigest: digest(input.text), disposition: input.disposition })))
    server.registerTool('team_task_seal_delivery', { description: '按已确认的产物或固定文档 ref 形成 T04 交付清单。数据库交付同时选择 implement 文档、selected-file SQL 与 check-report 的原始版本；check-report 的设备报告不代表服务器读取过本机文件或验证数据库上传。', inputSchema: sealInput, annotations: mutation }, async input => this.command(sessionKey, credentialKey, input, 'seal-delivery', command => ({ ...command, previous: input.previousVersionId && input.previousDigest ? { versionId: input.previousVersionId, digest: input.previousDigest } : null, entries: input.entries.map(entry => ({ outputId: entry.outputId, ref: 'ref' in entry ? entry.ref : { kind: 'confirmed-artifact' as const, executionId: input.executionId, artifactId: entry.artifactId, versionId: entry.versionId, bodyDigest: entry.digest } })) })))
    server.registerTool('team_task_checkpoint', { description: '保存当前节点的接力检查点和剩余工作。更新时传入上一版检查点的 versionId 和 digest。', inputSchema: checkpointInput, annotations: mutation }, async input => this.command(sessionKey, credentialKey, input, 'checkpoint', command => ({ ...command, previous: input.previous, manifest: { versionId: input.manifestVersionId, digest: input.manifestDigest }, remainingWork: input.remainingWork, source: input.source, observation: input.observation })))
    server.registerTool('team_task_complete', { description: '提交当前 editor-owned 执行的完成证据、固定 outputs、manifest 和 checkpoint。使用保留的原 commandId；完成执行后仍需显式业务流转，服务统一校验交付门禁。', inputSchema: completeInput, annotations: mutation }, async input => this.command(sessionKey, credentialKey, input, 'finalize', command => ({ ...command, finalization: input.finalization })))
    server.registerTool('team_task_release', { description: '协作释放 editor-owned 写入权。释放只改变团队执行权，不宣称外部编辑器进程已经停止。', inputSchema: releaseInput, annotations: mutation }, async input => this.command(sessionKey, credentialKey, input, 'release', command => ({ ...command, nativeState: input.nativeState })))
    server.registerTool('team_task_transition', { description: '执行受团队 ACL 和任务版本保护的业务流转。首次 execution_read 后保留 generation、active.executionId（无 active 时为 null）及自行生成的 commandId；回执不明时重试完全相同参数，工具先核对原回执。', inputSchema: transitionInput, annotations: mutation }, async input => this.call(sessionKey, async binding => this.withService(async service => {
      const task = taskRef(binding, input)
      if (input.executionId) await this.assertEditorOwner(binding, task, input.executionId, input.generation)
      const command = { contractVersion: 2 as const, commandId: input.commandId, task, expectedEpoch: binding.epoch, expectedActorId: binding.ownerId, expectedDeviceId: binding.deviceId, expectedGeneration: input.generation, expectedExecutionId: input.executionId, kind: 'transition' as const, expectedRevision: input.expectedRevision, transition: input.transition }
      const receipt = await service.executionReconcile({ connectionId: binding.connectionId, task, command })
      const reply = receipt ? { status: 'duplicate' as const, commandId: command.commandId, result: receipt } : await service.executionCommand({ connectionId: binding.connectionId, task, command })
      return { binding: this.publicBinding(binding), reply }
    })))
    server.registerTool('team_task_command_reconcile', { description: '核对原命令的团队服务回执。只接受同一任务、同一代次和同一命令正文，不会换 UUID 重发。', inputSchema: z.object({ task: taskInput, command: z.record(z.string(), z.unknown()) }).strict(), annotations: readOnly }, async input => this.call(sessionKey, async binding => this.withService(async service => ({ binding: this.publicBinding(binding), receipt: await service.executionReconcile({ connectionId: binding.connectionId, task: taskRef(binding, input.task), command: teamExecutionCommandSchema.parse(input.command) }) }))))
    return server
  }

  private async workflowCall<T>(action: () => Promise<T>): Promise<ReturnType<typeof result> | ReturnType<typeof failure>> {
    try { return result(await action()) }
    catch (error) {
      const reason = error instanceof EditorWorkflowSessionError ? error.reason : error instanceof z.ZodError ? 'invalid-request' : 'context-unavailable'
      const unavailable = editorWorkflowUnavailableSchema.parse({ status: 'unavailable', reason, code: EDITOR_WORKFLOW_ERROR_CODES[reason],
        message: error instanceof EditorWorkflowSessionError ? error.message : 'The fixed editor context could not be verified; inspect the current binding and required inputs' })
      return { ...result(unavailable), isError: true }
    }
  }

  private async call<T>(key: SessionKey, action: (binding: EditorBinding) => Promise<T>): Promise<ReturnType<typeof result> | ReturnType<typeof failure>> {
    try {
      const session = await this.session(key)
      const value = await action(session.binding)
      if (this.sessions.get(key.id) !== session || session.abort.signal.aborted) throw new Error('编辑器连接已关闭，请重新关联原任务。')
      await this.assertCurrent(session.binding)
      if (this.sessions.get(key.id) !== session) throw new Error('原会话已变化，请重新关联。')
      return result(value)
    } catch (error) { return failure(error) }
  }

  private async assertEditorOwner(binding: EditorBinding, task: TeamTaskRef, executionId: string, generation: number): Promise<void> {
    const original = await this.withService(service => service.executionHistory({ connectionId: binding.connectionId, task, executionId }))
    if (!sameTeamTaskRef(task, original.task) || original.executionId !== executionId || original.generation !== generation
      || original.actorId !== binding.ownerId || original.deviceId !== binding.deviceId || original.epoch !== binding.epoch
      || original.ownership !== 'editor-owned' || binding.provider && original.executor.engine !== binding.provider) {
      throw new Error('当前调用无权操作这项执行，请核对编辑器原任务及代次。')
    }
  }

  private async command<T extends z.infer<typeof writer> & { nodeId?: string; attempt?: number; session?: EditorWorkflowSessionProof }>(
    key: SessionKey, credentialKey: string, input: T, kind: 'report' | 'save-artifact' | 'seal-delivery' | 'checkpoint' | 'release' | 'finalize',
    build: (command: Record<string, unknown>) => Record<string, unknown>
  ): Promise<ReturnType<typeof result> | ReturnType<typeof failure>> {
    return this.call(key, async binding => {
      const task = taskRef(binding, input)
      const producer = kind === 'release' || kind === 'finalize' ? {} : kind === 'report' ? { nodeId: input.nodeId, attempt: input.attempt } : { expectedNodeId: input.nodeId, expectedAttempt: input.attempt }
      const base = { contractVersion: 2 as const, commandId: input.commandId, task, expectedEpoch: binding.epoch, expectedActorId: binding.ownerId, expectedDeviceId: binding.deviceId, expectedGeneration: input.generation, expectedExecutionId: input.executionId, kind, ...producer }
      const command = teamExecutionCommandSchema.parse(build(base))
      const scope = { connectionId: binding.connectionId, task, command }
      await this.assertEditorOwner(binding, task, input.executionId, input.generation)
      const receipt = await this.withService(service => service.executionReconcile(scope))
      if (receipt) return { binding: this.publicBinding(binding), reply: { status: 'duplicate', commandId: input.commandId, result: receipt } }
      if (kind !== 'release') {
        if (!input.session) throw new Error('请先关联原编辑器会话。')
        const original = await this.workflowSessions.authorize(credentialKey, input.session, task, input.executionId, input.generation)
        if (binding.connectionId !== original.connectionId || input.nodeId && ![original.rootNodeId, ...Object.values(original.roleNodeIds)].includes(input.nodeId)) {
          throw new Error('当前会话未关联这个连接或岗位。')
        }
      }
      if (this.sessions.get(key.id)?.binding !== binding) throw new Error('原编辑器会话已关闭。')
      const reply = await this.withService(service => service.executionCommand(scope))
      return { binding: this.publicBinding(binding), reply }
    })
  }

  private async session({ id: key, provider }: SessionKey, connectionId?: string): Promise<EditorSession> {
    const lifecycle = this.lifecycle
    const existing = this.sessions.get(key)
    if (existing) {
      if (connectionId && connectionId !== existing.binding.connectionId) throw new Error('请在新会话中选择其他团队连接。')
      await this.assertCurrent(existing.binding)
      if (existing !== this.sessions.get(key)) throw new Error('原编辑器连接已关闭。')
      return existing
    }
    if (this.sessions.size >= MAX_SESSIONS) throw new Error('编辑器 MCP 连接数已达到上限')
    const binding = await this.withService(async service => {
      const available = (await service.connections()).filter(item => item.state === 'active' && !item.accessLocked && item.ownerId && item.projectId
        && (!connectionId || item.connectionId === connectionId))
      if (available.length > 1) throw new Error('请先用 team_editor_connection_select 选择原任务的团队连接。')
      const connection = available[0]
      if (!connection || !connection.ownerId || !connection.projectId) throw new Error('当前没有可用于编辑器领取的团队连接')
      const snapshot = await service.cruxSnapshot(connection.connectionId)
      this.assertSnapshotValues(connection.connectionId, connection.projectId, connection.ownerId, connection.deviceId, snapshot)
      return { provider, connectionId: connection.connectionId, accountId: connection.accountId, origin: connection.origin, pairingId: connection.pairingId, deviceId: connection.deviceId, ownerId: connection.ownerId, projectId: connection.projectId, instanceId: snapshot.instanceId, epoch: snapshot.epoch, authorizationRevision: snapshot.authorizationRevision }
    })
    await this.assertCurrent(binding)
    if (lifecycle !== this.lifecycle) throw new Error('接入服务已重启，请重新关联原任务。')
    const concurrent = this.sessions.get(key)
    if (concurrent) {
      if (taskInputCanonical(binding) !== taskInputCanonical(concurrent.binding)) throw new Error('其他请求已经选择不同的团队连接。')
      return concurrent
    }
    if (this.sessions.size >= MAX_SESSIONS) throw new Error('编辑器 MCP 连接数已达到上限')
    const session = { binding, abort: new AbortController() }
    this.sessions.set(key, session)
    return session
  }

  private async assertCurrent(binding: EditorBinding): Promise<void> {
    await this.withService(async service => {
      const connection = (await service.connections()).find(item => item.connectionId === binding.connectionId)
      if (!connection || connection.state !== 'active' || connection.accessLocked || connection.deviceId !== binding.deviceId
        || connection.accountId !== binding.accountId || connection.origin !== binding.origin || connection.pairingId !== binding.pairingId
        || connection.ownerId !== binding.ownerId || connection.projectId !== binding.projectId) throw new Error('编辑器原设备或账号权限已撤销')
      const snapshot = await service.cruxSnapshot(binding.connectionId, { expectedInstanceId: binding.instanceId })
      this.assertSnapshot(binding, snapshot)
    })
  }

  private assertSnapshot(binding: EditorBinding, snapshot: { projectId: string; instanceId: string; epoch: string; authorizationRevision: number; actor: { id: string } }): void {
    this.assertSnapshotValues(binding.connectionId, binding.projectId, binding.ownerId, binding.deviceId, snapshot)
    if (snapshot.instanceId !== binding.instanceId || snapshot.epoch !== binding.epoch || snapshot.authorizationRevision !== binding.authorizationRevision) throw new Error('编辑器固定任务服务代次或授权版本已变化')
  }

  private assertSnapshotValues(_connectionId: string, projectId: string, actorId: string, _deviceId: string, snapshot: { projectId: string; instanceId: string; epoch: string; authorizationRevision: number; actor: { id: string } }): void {
    if (snapshot.projectId !== projectId || snapshot.actor.id !== actorId) throw new Error('团队快照不属于当前编辑器账号或项目')
  }

  private publicBinding(binding: EditorBinding): Record<string, unknown> { return { connectionId: binding.connectionId, projectId: binding.projectId, ownerId: binding.ownerId, deviceId: binding.deviceId, instanceId: binding.instanceId, epoch: binding.epoch, authorizationRevision: binding.authorizationRevision } }
  private async readBody(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request) { size += Buffer.byteLength(chunk); if (size > MAX_BODY_BYTES) throw new Error('request too large'); chunks.push(Buffer.from(chunk)) }
    const raw = Buffer.concat(chunks).toString('utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid JSON body')
    return parsed
  }
  private reply(response: ServerResponse, status: number): void { if (!response.headersSent && !response.destroyed) { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify({ error: 'editor MCP request rejected' })) } }
}

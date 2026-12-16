import type { CruxProgressApi, CruxProgressQuery, CruxProgressResult, CruxProgressValue, TestDeliveryQuery } from '../../../src/shared/crux-task-progress'
import { cruxProgressQuerySchema, cruxProgressReportSchema } from '../../../src/shared/crux-task-progress'
import { ipcFail, IpcErrorCode } from '../../../src/shared/ipc-errors'
import { teamTaskProgressCommandSchema, teamTaskProgressDtoSchema, teamTaskProgressReceiptSchema, type TeamTaskProgressCommand, type TeamTaskProgressDto } from '../../../src/shared/team-task-progress'
import { sameTeamTaskRef, teamExecutionViewSchema, teamTaskIdentity, teamTaskRefSchema } from '../../../src/shared/team-task-execution'
import { executionArtifactDigestText, executionArtifactRefSchema, executionArtifactViewSchema } from '../../../src/shared/team-execution-artifacts'
import { taskInputCanonical } from '../../../src/shared/team-canonical'
import type { CruxWorkspaceContext } from '../../../src/shared/crux-remote'
import type { TeamSession } from './contracts'
import { ApiError, digest, isClientSession, pendingCommands, prepareCommand, request, sendCommand, settleCommandReference, verifyDocument, type PendingCommand, type PreparedCommand } from './client'

const retained = new Map<string, PreparedCommand<TeamTaskProgressDto>>()
type Options = { projectId: string; session: TeamSession; context(): CruxWorkspaceContext; isCurrent(): boolean }
/** Browser-only reporting over the shared wire. Native execution capabilities remain absent. */
export class BrowserTaskProgress {
  private readonly cache = new Map<string, TeamTaskProgressDto>()
  private readonly mutations = new Set<string>()
  private readonly lifetime = new AbortController()
  private live = true
  readonly api: CruxProgressApi
  constructor(private readonly options: Options) {
    this.api = {
      status: (input) => this.status(input),
      testDelivery: input => this.testDelivery(input),
      testArtifact: input => this.testArtifact(input),
      report: async (input) => this.mutate(input, async (server) => {
        const parsed = cruxProgressReportSchema.parse(input)
        if (parsed.takeover) {
          if (parsed.takeover.expectedGeneration !== server.generation || parsed.takeover.expectedBindingId !== server.binding?.bindingId) throw new ApiError('TASK_PROGRESS_BINDING_CONFLICT', '确认期间主要会话已变化，请重新核对后接管。', 409)
          server = await this.command(input.taskId, server, { kind: 'bind', ...parsed.takeover, source: { kind: 'web' } })
        }
        if (!server.binding) server = await this.command(input.taskId, server, { kind: 'bind', expectedGeneration: server.generation, expectedBindingId: null, source: { kind: 'web' } })
        if (!this.ownBinding(server)) throw new ApiError('TASK_PROGRESS_BINDING_CONFLICT', '任务已绑定其他会话，请保留摘要并核对当前绑定。', 409)
        return this.command(input.taskId, server, { kind: 'report', bindingId: server.binding.bindingId, seq: (server.progress?.seq ?? 0) + 1, state: parsed.activity, step: parsed.step, blockingReason: parsed.blocker })
      }),
      detach: async (input) => this.mutate(input, async (server) => {
        if (!this.ownBinding(server)) throw new ApiError('TASK_PROGRESS_BINDING_CONFLICT', '仅能解除当前浏览器拥有的人工进度绑定。', 409)
        return this.command(input.taskId, server, { kind: 'release', bindingId: server.binding.bindingId, seq: (server.progress?.seq ?? 0) + 1 })
      }),
      retry: async (input) => this.mutate(input, async () => {
        const entry = this.references(input.taskId)[0]
        if (!entry) return this.read(input.taskId)
        const current = await this.read(input.taskId)
        const receipt = await request(`${this.path(input.taskId)}/commands/${entry.commandId}`, teamTaskProgressReceiptSchema.nullable(), this.readOptions())
        if (receipt) {
          if (receipt.commandId !== entry.commandId || receipt.epoch !== current.epoch) throw new ApiError('WORKSPACE_EPOCH_CHANGED', '原操作属于先前服务代次，不能继续重放。', 409)
          settleCommandReference(entry); retained.delete(entry.commandId)
          if (receipt.kind !== 'release' && receipt.bindingId !== current.binding?.bindingId) throw new ApiError('TASK_PROGRESS_BINDING_CONFLICT', '原操作已确认，但主要会话绑定已更新，请核对当前任务。', 409)
          return current
        }
        const original = retained.get(entry.commandId)
        if (!original || entry.workspace?.epoch !== current.epoch || entry.workspace?.instanceId !== current.instanceId) throw new ApiError('PAYLOAD_UNAVAILABLE', '尚未找到原回执；原操作仍未确认。页面重载或服务代次改变后不能重构原内容。')
        return this.send(input.taskId, original)
      }, true)
    }
  }
  dispose(): void { this.live = false; this.lifetime.abort(); this.cache.clear() }
  private current = (): boolean => this.live && this.options.isCurrent() && isClientSession(this.options.session)
  private readOptions() { return { signal: this.lifetime.signal, isCurrent: this.current, notifyDenied: false } }
  private path(taskId: string): string { return `/api/projects/${this.options.projectId}/crux/tasks/${encodeURIComponent(taskId)}/progress` }
  private references(taskId: string): PendingCommand[] { return pendingCommands(this.options.session.person.userId).filter((entry) => entry.path === `${this.path(taskId)}/commands`) }
  private validateQuery(input: CruxProgressQuery): void {
    cruxProgressQuerySchema.parse({ workspaceKey: input.workspaceKey, taskId: input.taskId })
    if (!this.current() || input.workspaceKey !== this.options.context().key) throw new ApiError('OWNER_CHANGED', '原任务工作区已关闭。')
  }
  private ownBinding(server: TeamTaskProgressDto): server is TeamTaskProgressDto & { binding: NonNullable<TeamTaskProgressDto['binding']> } {
    return Boolean(server.binding?.source.kind === 'web' && server.binding.reporterId === this.options.context().actorId && server.binding.deviceId === null)
  }
  private validate(server: TeamTaskProgressDto, taskId: string): void {
    const context = this.options.context()
    if (!this.current() || server.projectId !== this.options.projectId || server.taskId !== taskId || context.epoch !== server.epoch || context.instanceId !== server.instanceId || server.authorizationRevision < (context.authorizationRevision ?? 0)) throw new ApiError('WORKSPACE_EPOCH_CHANGED', '原任务来源或权限已变化，请重新核对。', 409)
  }
  private async read(taskId: string): Promise<TeamTaskProgressDto> {
    const server = await request(this.path(taskId) + '?execution=1', teamTaskProgressDtoSchema, this.readOptions())
    this.validate(server, taskId)
    this.cache.delete(taskId); this.cache.set(taskId, server)
    while (this.cache.size > 32) { const key = this.cache.keys().next(); if (key.done) break; this.cache.delete(key.value) }
    return server
  }
  private value(input: CruxProgressQuery, server: TeamTaskProgressDto | null, offline = false): CruxProgressValue {
    return { workspaceKey: input.workspaceKey, taskId: input.taskId, server, freshness: offline ? 'cached-offline' : this.references(input.taskId).length ? 'pending' : 'remote', local: null }
  }
  private failure(input: CruxProgressQuery, cause: unknown): CruxProgressResult {
    const error = cause instanceof ApiError ? cause : new ApiError('UNAVAILABLE', cause instanceof Error ? cause.message : '进度暂不可用')
    const offline = ['NETWORK_UNAVAILABLE', 'INVALID_RESPONSE'].includes(error.code)
    const conflict = error.status === 409 || error.code.includes('CONFLICT')
    if (!offline) this.cache.delete(input.taskId)
    let value: CruxProgressValue | undefined
    if (this.current() && (offline || error.uncertain)) value = this.value(input, this.cache.get(input.taskId) ?? null, offline)
    return { ok: false, code: conflict ? IpcErrorCode.Conflict : IpcErrorCode.Unavailable, error: error.message, ...(value ? { value } : {}), ...(error.uncertain ? { outcomeUnknown: true } : {}) }
  }
  private async status(input: CruxProgressQuery): Promise<CruxProgressResult> {
    try { this.validateQuery(input); return { ok: true, value: this.value(input, await this.read(input.taskId)) } }
    catch (error) { return this.failure(input, error) }
  }
  private executionScope(input: TestDeliveryQuery) {
    this.validateQuery(input)
    const { taskId, spaceId, taskCreatedAt } = input
    const { epoch, instanceId, authorizationRevision } = this.options.context()
    const task = teamTaskRefSchema.parse({ projectId: this.options.projectId, instanceId, taskId, spaceId, taskCreatedAt })
    const query = new URLSearchParams({ contractVersion: '2', instanceId: task.instanceId, spaceId, taskCreatedAt })
    const path = `/api/projects/${task.projectId}/crux/tasks/${encodeURIComponent(taskId)}/executions`
    const assertCurrent = () => {
      this.validateQuery(input)
      const context = this.options.context()
      if (context.epoch !== epoch || context.instanceId !== instanceId || context.authorizationRevision !== authorizationRevision) {
        throw new ApiError('OWNER_CHANGED', '任务或权限已变化，请重新打开原任务。')
      }
    }
    return { task, path, query, assertCurrent }
  }
  private readonly testDelivery: NonNullable<CruxProgressApi['testDelivery']> = async input => {
    try {
      const { task, path, query, assertCurrent } = this.executionScope(input)
      const view = await request(`${path}?${query}`, teamExecutionViewSchema, this.readOptions())
      assertCurrent()
      const context = this.options.context()
      if (view.epoch !== context.epoch || view.authorizationRevision !== context.authorizationRevision || !sameTeamTaskRef(view.task, task)) {
        throw new ApiError('OWNER_CHANGED', '任务或权限已变化，请重新打开原任务。')
      }
      const execution = view.active ?? view.latest
      if (!execution || execution.ownership === 'editor-owned' && 'requiresCode' in input && !input.requiresCode) return { ok: true, value: null }
      if (!sameTeamTaskRef(execution.task, task)) throw new ApiError('OWNER_CHANGED', '当前交付与原任务不一致。')
      if ('requiresCode' in input) {
        const active = execution.authority === 'active' && view.active?.executionId === execution.executionId && execution.generation === view.generation
        const released = execution.authority === 'released' && !view.active && execution.generation + 1 === view.generation
        if (execution.epoch !== view.epoch || execution.actorId !== context.actorId || !active && !released || execution.collaboration && !released) {
          throw new ApiError('EXECUTION_DELIVERY_CONFLICT', '请由原执行人核对当前任务，并在执行设备上完成交付。')
        }
      }
      const final = execution.finalization
      const checkpoint = execution.checkpoints?.find(item => item.versionId === final?.checkpoint?.versionId && item.digest === final.checkpoint.digest)
      if (final?.outcome !== 'completed' || !final.manifest || !final.checkpoint || !final.outputs.length ||
        !checkpoint?.observation || checkpoint.source.kind === 'none' || checkpoint.manifest.versionId !== final.manifest.versionId ||
        checkpoint.manifest.digest !== final.manifest.digest) {
        throw new ApiError('EXECUTION_FINALIZATION_REQUIRED', '本轮代码还没有交付，请在执行设备上核对交付清单与代码版本。')
      }
      const reference = { executionId: execution.executionId, manifest: final.manifest, checkpoint: final.checkpoint }
      const manifest = execution.deliveries?.find(item => item.versionId === reference.manifest.versionId)
      if ('submission' in input && taskInputCanonical(input.submission) !== taskInputCanonical(reference) ||
        !manifest || manifest.digest !== reference.manifest.digest || manifest.taskIdentity !== teamTaskIdentity(task) ||
        checkpoint.taskIdentity !== manifest.taskIdentity || manifest.executionId !== reference.executionId || checkpoint.executionId !== reference.executionId ||
        taskInputCanonical(manifest.entries.map(entry => entry.ref)) !== taskInputCanonical(final.outputs) ||
        await digest(executionArtifactDigestText(manifest)) !== manifest.digest || await digest(executionArtifactDigestText(checkpoint)) !== checkpoint.digest) {
        throw new ApiError('EXECUTION_DELIVERY_CONFLICT', '执行成果与本轮提测版本不一致，请刷新原任务后核对。')
      }
      const artifacts = final.outputs.flatMap(ref => {
        if (ref.kind !== 'confirmed-artifact' || ref.executionId !== execution.executionId) return []
        const artifact = execution.artifacts?.find(item => item.versionId === ref.versionId && item.artifactId === ref.artifactId &&
          item.executionId === ref.executionId && item.bodyDigest === ref.bodyDigest && item.disposition === 'confirmed')
        if (!artifact) throw new ApiError('BODY_MISMATCH', '交付清单中的成果版本无法核对。')
        return [{ ref, kind: artifact.kind, title: artifact.title, byteLength: artifact.byteLength, createdAt: artifact.createdAt }]
      })
      assertCurrent()
      return { ok: true, value: { reference, source: checkpoint.source, outputCount: final.outputs.length, artifacts } }
    } catch (error) {
      return ipcFail(IpcErrorCode.Unavailable, error instanceof ApiError ? error.message : '无法读取本轮交付，请刷新原任务后重试。')
    }
  }
  private readonly testArtifact: NonNullable<CruxProgressApi['testArtifact']> = async input => {
    try {
      const { task, path, query, assertCurrent } = this.executionScope(input)
      const ref = executionArtifactRefSchema.parse(input.ref)
      const result = await this.testDelivery(input)
      if (!result.ok) return result
      if (!result.value?.artifacts.some(item => taskInputCanonical(item.ref) === taskInputCanonical(ref))) {
        throw new ApiError('EXECUTION_DELIVERY_CONFLICT', '所选文件不属于本轮提测版本。')
      }
      assertCurrent()
      const { artifact, text } = await request(`${path}/${ref.executionId}/artifacts/${ref.versionId}?${query}`, executionArtifactViewSchema, this.readOptions())
      if (artifact.taskIdentity !== teamTaskIdentity(task) || artifact.disposition !== 'confirmed' || artifact.artifactId !== ref.artifactId ||
        artifact.versionId !== ref.versionId || artifact.executionId !== ref.executionId || artifact.bodyDigest !== ref.bodyDigest) {
        throw new ApiError('BODY_MISMATCH', '交付内容与选定版本不一致。')
      }
      await verifyDocument(text, ref.bodyDigest, artifact.byteLength)
      assertCurrent()
      return { ok: true, value: { text } }
    } catch (error) {
      return ipcFail(IpcErrorCode.Unavailable, error instanceof ApiError ? error.message : '无法核对交付正文，请重新打开原任务。')
    }
  }
  private async mutate(input: CruxProgressQuery, operation: (current: TeamTaskProgressDto) => Promise<TeamTaskProgressDto>, retry = false): Promise<CruxProgressResult> {
    try {
      this.validateQuery(input)
      if (this.mutations.has(input.taskId)) throw new ApiError('IN_FLIGHT', '当前任务进度正在保存。')
      if (!retry && this.references(input.taskId).length) throw new ApiError('OUTCOME_UNKNOWN', '原操作仍待核对，请先重试未同步内容。', 0, true)
      this.mutations.add(input.taskId)
      try {
        const baseline = this.cache.get(input.taskId)
        const current = await this.read(input.taskId)
        if (!retry && baseline && (baseline.generation !== current.generation || baseline.binding?.bindingId !== current.binding?.bindingId || baseline.progress?.seq !== current.progress?.seq)) throw new ApiError('TASK_PROGRESS_BINDING_CONFLICT', '摘要或主要会话已更新，草稿已保留；请重新核对后提交。', 409)
        return { ok: true, value: this.value(input, await operation(current)) }
      }
      finally { this.mutations.delete(input.taskId) }
    } catch (error) { return this.failure(input, error) }
  }
  private async command(taskId: string, server: TeamTaskProgressDto, input: Record<string, unknown>): Promise<TeamTaskProgressDto> {
    this.validate(server, taskId)
    const prepared = await prepareCommand(`${this.path(taskId)}/commands`, { ...input, expectedEpoch: server.epoch }, teamTaskProgressDtoSchema, this.options.projectId,
      { origin: location.origin, instanceId: server.instanceId, epoch: server.epoch, operation: `task-progress:${String(input.kind)}`, expectedRevision: server.generation })
    teamTaskProgressCommandSchema.parse(prepared.body)
    retained.set(prepared.entry.commandId, prepared)
    return this.send(taskId, prepared)
  }
  private async send(taskId: string, prepared: PreparedCommand<TeamTaskProgressDto>): Promise<TeamTaskProgressDto> {
    const command: TeamTaskProgressCommand = teamTaskProgressCommandSchema.parse(prepared.body)
    const reply = await sendCommand(prepared, { ...this.readOptions(), validateResult: (raw) => this.validate(teamTaskProgressDtoSchema.parse(raw), taskId) })
    retained.delete(prepared.entry.commandId)
    const server = reply.result
    const matches = command.kind === 'bind' ? this.ownBinding(server) && server.generation === command.expectedGeneration + 1 : command.kind === 'release' ? !server.binding : server.binding?.bindingId === command.bindingId && server.progress?.seq === command.seq
    if (!matches) throw new ApiError('TASK_PROGRESS_BINDING_CONFLICT', '原操作已有回执，但绑定或摘要已更新，请核对当前进度。', 409)
    this.cache.set(taskId, server)
    return server
  }
}

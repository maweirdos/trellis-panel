import type { CruxApi, CruxFailure, CruxPendingCommand, CruxSnapshot } from '../../../src/shared/crux'
import { cruxRemoteCommandSchema, cruxRemoteSnapshotSchema, type CruxRemoteCommand, type CruxRemoteSnapshot, type CruxWorkspaceContext } from '../../../src/shared/crux-remote'
import { cruxMutationInputSchemas, type CruxMutationName } from '../../../src/shared/crux-domain/commands'
import { triageQueue } from '../../../src/shared/crux-domain/planning'
import type { DesktopApi } from '../../../src/shared/types'
import type { TeamProject, TeamSession } from './contracts'
import { ApiError, archiveCommand, authEvents, canRetry, isClientSession, pendingCommands, prepareCommand, reconcileCommand, request, retainWorkspaceConflict, sendCommand, settleCommandReference, type PendingCommand, type PreparedCommand } from './client'
import { CruxCommandOutbox } from './crux-command-outbox'
import { authorizedTaskCards, CruxChangeCursor, cruxChangePageSchema, type CruxChangePage } from '../../../src/shared/crux-task-sync'
import { BrowserCreationApi } from './creation-browser-api'
import type { CreationApi } from '../../../src/shared/creation-api'
import { BrowserTaskProgress } from './task-progress-browser-api'
import { ipcFail, IpcErrorCode } from '../../../src/shared/ipc-errors'
import { cruxTaskCardsQuerySchema, type CruxProgressApi, type CruxTaskCardsResult } from '../../../src/shared/crux-task-progress'
import { BrowserCodeResources } from './code-resource-browser-api'
import type { CruxCodeResourceApi } from '../../../src/shared/crux-code-resources'
import { BrowserTaskMaterials } from './task-materials-browser-api'
import type { CruxTaskMaterialsApi } from '../../../src/shared/crux-task-materials'
import { BrowserGovernance } from './governance-browser-api'
import { BrowserTeamContent } from './content-browser-api'
import type { TeamContentApi } from '../../../src/shared/team-content-api'
import type { TeamGovernanceApi } from '../../../src/shared/team-governance'
import { assertHistoryOwner, historyQuerySchema, readTaskHistory, type TaskHistoryReader } from '../../../src/shared/trellis-task-history'

type SnapshotReply = { ok: true; data: CruxSnapshot; context: CruxWorkspaceContext; taskId?: string }
type Pending = { entry: PendingCommand; prepared?: PreparedCommand<CruxRemoteSnapshot>; command?: CruxRemoteCommand; instanceId: string | null; createdAt: number; outcomeUnknown: boolean; errorCode: string | null }
// The active tab keeps the validated object. Only the encrypted workspace outbox survives restart.
const retained = new Map<string, Pending>()
const pinnedInstances = new Map<string, string>()
export type BrowserWorkspaceOptions = { project: TeamProject; session: TeamSession; origin?: string }

/** One authenticated browser lease. No local desktop data or credentials are stored. */
export class BrowserCruxWorkspace {
  private live = true
  private locked = false
  private instanceChanged = false
  private instanceId: string | null
  private epochGeneration = 0
  private readonly retiredEpochs = new Set<string>()
  private snapshotValue: CruxRemoteSnapshot | null = null
  private pending: Pending | null = null
  private journalError: unknown = null
  private readonly outbox: CruxCommandOutbox
  private readonly restored: Promise<void>
  private recoveryError: unknown
  private readonly changes = new CruxChangeCursor()
  private taskSignals: CruxWorkspaceContext['taskSignals']
  private confirmedAt?: number
  private legacy = false
  private checking = false
  private nextReceiptCheck = 0
  private preparing = false
  private referenceCount = 0
  private sending = false
  private readonly lifetime = new AbortController()
  private readonly listeners = new Set<Parameters<CruxApi['onWorkspaceChanged']>[0]>()
  private polling: Promise<void> | null = null
  private lastError: string | undefined
  private lastPublished = ''
  private state: CruxWorkspaceContext['state'] = 'offline'
  readonly key: string
  readonly crux: CruxApi
  readonly creations: BrowserCreationApi
  readonly progress: BrowserTaskProgress
  readonly resources: BrowserCodeResources
  readonly materials: BrowserTaskMaterials
  readonly governance: BrowserGovernance
  readonly teamContent: BrowserTeamContent

  constructor(private readonly options: BrowserWorkspaceOptions) {
    this.key = JSON.stringify([options.origin ?? location.origin, options.session.person.userId, options.project.projectId])
    this.teamContent = new BrowserTeamContent({ session: options.session, projectId: options.project.projectId, teamId: options.project.teamId, context: () => this.context(), isCurrent: () => this.current() })
    for (const key of retained.keys()) { const [origin, userId] = JSON.parse(key) as string[]; if (origin !== location.origin || userId !== options.session.person.userId) retained.delete(key) }
    for (const key of pinnedInstances.keys()) { const [origin, userId] = JSON.parse(key) as string[]; if (origin !== location.origin || userId !== options.session.person.userId) pinnedInstances.delete(key) }
    this.syncReferences()
    this.instanceId = pinnedInstances.get(this.key) ?? this.pending?.instanceId ?? null
    this.outbox = new CruxCommandOutbox(this.key)
    this.restored = this.restore()
    this.crux = {
      workspaceStatus: async () => this.canInspect() ? { ok: true, context: this.context() } : this.failure(new ApiError('OWNER_CHANGED', '工作区的登录身份已改变')),
      workspacePending: async () => {
        await this.restored
        if (!this.canInspect()) return this.failure(new ApiError('OWNER_CHANGED', '工作区的登录身份已改变'))
        this.syncReferences()
        return this.journalError || this.recoveryError ? this.failure(this.journalError ?? this.recoveryError) : { ok: true, data: this.pendingList() }
      },
      discardWorkspaceCommand: async ({ commandId }) => {
        await this.restored
        if (!this.canInspect()) return this.failure(new ApiError('OWNER_CHANGED', '工作区的登录身份已改变'))
        if (this.sending || this.checking || this.preparing) return this.failure(new ApiError('IN_FLIGHT', '请等待当前操作核对结束'))
        this.syncReferences(commandId)
        if (this.journalError) return this.failure(this.journalError)
        if (this.pending?.entry.commandId !== commandId) return this.failure(new ApiError('NOT_FOUND', '原操作已不存在'))
        if (this.pending.outcomeUnknown && !this.pendingRetired(this.pending)) return this.failure(new ApiError('OUTCOME_UNKNOWN', '原操作结果未确认，请先核对原回执'))
        this.checking = true
        try {
          const pending = this.pending
          await this.outbox.settle(commandId)
          if (!this.canInspect() || this.pending !== pending) throw new ApiError('OWNER_CHANGED', '原操作已变化')
          archiveCommand(pending.entry, pending.outcomeUnknown)
        } catch (error) { return this.failure(error) }
        finally { this.checking = false }
        this.pending = null; retained.delete(this.key); this.syncReferences(); this.publish()
        return { ok: true, context: this.context() }
      },
      selectWorkspace: async () => this.failure(new ApiError('UNSUPPORTED_WEB_ACTION', '请使用网页版左侧工作区选择器切换工作区')),
      retryWorkspaceCommand: async ({ commandId }) => {
        await this.restored
        if (this.sending || this.preparing || this.checking) return this.failure(new ApiError('IN_FLIGHT', '原操作正在核对'))
        this.syncReferences(commandId)
        if (this.journalError) return this.failure(this.journalError)
        if (this.pending?.entry.commandId !== commandId) return this.failure(new ApiError('NOT_FOUND', '原操作已不存在'))
        this.checking = true
        try {
          if (!this.current()) return this.failure(new ApiError('OWNER_CHANGED', '原工作区当前不可写'))
          if (!this.snapshotValue) { const read = await this.read(); if (!read.ok) return read }
          if (this.pendingRetired(this.pending)) return this.failure(new ApiError('WORKSPACE_EPOCH_CHANGED', '原操作已属于先前作用域，请明确归档引用', 409))
          const pending = this.pending
          const confirmed = await this.reconcile(pending)
          if (confirmed) return confirmed
          if (!pending.prepared || !canRetry(pending.entry)) return this.failure(new ApiError('PAYLOAD_UNAVAILABLE', '重载后只保留原操作标识和摘要，回执仍未确认；没有原载荷，不能构造重试'))
          return await this.send(pending)
        } catch (error) {
          if (error instanceof ApiError && ['OPERATION_FORBIDDEN', 'SPACE_ACCESS_DENIED', 'MANAGEMENT_REQUIRED'].includes(error.code)) await this.read()
          return this.failure(error)
        } finally { this.checking = false }
      },
      onWorkspaceChanged: (listener) => { this.listeners.add(listener); this.startPolling(); return () => this.listeners.delete(listener) },
      snapshot: () => this.read(),
      triageQueue: async (spaceId) => {
        const reply = await this.read()
        if (!reply.ok) return reply
        try { return { ok: true, data: triageQueue(reply.data, spaceId) } } catch (error) { return this.failure(error) }
      },
      createSpace: (input) => this.mutate('createSpace', input), updateSpace: (input) => this.mutate('updateSpace', input),
      joinSpace: (input) => this.mutate('joinSpace', input),
      inviteMember: async () => this.rosterUnsupported(), updateMember: async () => this.rosterUnsupported(), removeMember: async () => this.rosterUnsupported(),
      setSpaceMembers: (input) => this.mutate('setSpaceMembers', input),
      createTaskType: (input) => this.mutate('createTaskType', input), updateTaskType: (input) => this.mutate('updateTaskType', input), removeTaskType: (input) => this.mutate('removeTaskType', input),
      createTaskStatus: (input) => this.mutate('createTaskStatus', input), removeTaskStatus: (input) => this.mutate('removeTaskStatus', input), createLabel: (input) => this.mutate('createLabel', input), archiveLabel: (input) => this.mutate('archiveLabel', input),
      createTask: async (input) => {
        const reply = await this.mutate('createTask', input)
        return reply.ok && reply.taskId ? { ...reply, taskId: reply.taskId } : reply.ok ? this.failure(new ApiError('COMMITTED_NOT_VISIBLE', '原操作已提交；新任务目前不在授权可见范围，请先核对结果再创建新操作')) : reply
      },
      updateTask: (input) => this.mutate('updateTask', input), restoreLightweightTask: (input) => this.mutate('restoreLightweightTask', input),
      transitionTask: (input) => this.mutate('transitionTask', input), recordVersionDelivery: (input) => this.mutate('recordVersionDelivery', input), removeTask: (input) => this.mutate('removeTask', input), addRelation: (input) => this.mutate('addRelation', input), removeRelation: (input) => this.mutate('removeRelation', input),
      recordTaskDelivery: (input) => this.mutate('recordTaskDelivery', input),
      saveMilestone: (input) => this.mutate('saveMilestone', input),
      completeMilestone: (input) => this.mutate('completeMilestone', input),
      removeMilestone: (input) => this.mutate('removeMilestone', input),
      addComment: (input) => this.mutate('addComment', input), resolveComment: (input) => this.mutate('resolveComment', input),
      createProject: (input) => this.mutate('createProject', input), updateProject: (input) => this.mutate('updateProject', input),
      createIteration: (input) => this.mutate('createIteration', input), updateIteration: (input) => this.mutate('updateIteration', input), completeIteration: (input) => this.mutate('completeIteration', input),
      saveView: (input) => this.mutate('saveView', input), removeView: (input) => this.mutate('removeView', input), triage: (input) => this.mutate('triage', input),
      saveAutomation: (input) => this.mutate('saveAutomation', input), toggleAutomation: (input) => this.mutate('toggleAutomation', input), removeAutomation: (input) => this.mutate('removeAutomation', input), runAutomation: (input) => this.mutate('runAutomation', input), markAutomationSeen: (input) => this.mutate('markAutomationSeen', input),
      markInboxRead: (input) => this.mutate('markInboxRead', input), snoozeInbox: (input) => this.mutate('snoozeInbox', input), clearInbox: (input) => this.mutate('clearInbox', input), restoreInbox: (input) => this.mutate('restoreInbox', input),
      saveAgent: (input) => this.mutate('saveAgent', input), removeAgent: (input) => this.mutate('removeAgent', input), saveSkill: (input) => this.mutate('saveSkill', input), removeSkill: (input) => this.mutate('removeSkill', input), saveCrew: (input) => this.mutate('saveCrew', input), removeCrew: (input) => this.mutate('removeCrew', input),
      resetDemo: async () => this.failure(new ApiError('UNSUPPORTED_WEB_ACTION', '共享工作区不支持重置为本机演示数据'))
    }
    this.creations = new BrowserCreationApi({ projectId: options.project.projectId, session: options.session, context: () => this.context(), isCurrent: this.current, subscribe: (callback) => this.crux.onWorkspaceChanged(callback) })
    this.progress = new BrowserTaskProgress({ projectId: options.project.projectId, session: options.session, context: () => this.context(), isCurrent: this.current })
    this.resources = new BrowserCodeResources({ projectId: options.project.projectId, session: options.session, context: () => this.context(), isCurrent: this.current })
    this.materials = new BrowserTaskMaterials({ projectId: options.project.projectId, session: options.session, context: () => this.context(), isCurrent: this.current, subscribe: callback => this.crux.onWorkspaceChanged(callback) })
    this.governance = new BrowserGovernance({ projectId: options.project.projectId, session: options.session, context: () => this.context(), isCurrent: this.current, subscribe: callback => this.crux.onWorkspaceChanged(callback) })
    authEvents.addEventListener('denied', this.denied)
  }

  private async restore(): Promise<void> {
    try {
      const saved = await this.outbox.restore(this.current)
      if (!saved || !this.current()) return
      const { prepared, rejection } = saved
      const { entry } = prepared
      const pending: Pending = { entry, prepared, command: cruxRemoteCommandSchema.parse(prepared.body),
        instanceId: entry.workspace?.instanceId ?? null, createdAt: entry.createdAt, outcomeUnknown: !rejection, errorCode: rejection ?? null }
      retained.set(this.key, pending)
      this.syncReferences(entry.commandId)
      this.publish()
    } catch (error) {
      if (this.current()) {
        this.recoveryError = error instanceof ApiError ? error : new ApiError('JOURNAL_UNAVAILABLE', '本机待同步记录无法读取，请恢复浏览器存储后重试')
        this.publish()
      }
    }
  }
  context(): CruxWorkspaceContext {
    return { key: this.key, origin: this.options.origin ?? location.origin, connectionId: null, projectId: this.options.project.projectId, projectName: this.options.project.name, actorId: this.snapshotValue?.actor.id ?? null, canManage: this.snapshotValue?.canManage ?? false, revision: this.snapshotValue?.revision ?? 0, state: this.state, pendingCount: this.referenceCount,
      ...(this.snapshotValue ? { epoch: this.snapshotValue.epoch, authorizationRevision: this.snapshotValue.authorizationRevision, taskSignals: this.taskSignals } : {}),
      ...(this.state === 'offline' ? { lastConfirmedAt: this.confirmedAt } : {}),
      ...(this.instanceId ? { instanceId: this.instanceId } : {}), ...(this.lastError ? { error: this.lastError } : {}) }
  }

  private owns = (): boolean => this.live && isClientSession(this.options.session) && (this.options.origin ?? location.origin) === location.origin
  private current = (): boolean => this.owns() && !this.locked
  private canInspect(): boolean { return this.owns() && (!this.locked || this.instanceChanged) }
  isCurrent(): boolean { return this.current() }
  private denied = (): void => { if (this.live) this.revoke('此工作区的访问权限已失效，请重新核对登录与工作区权限') }
  private publish(snapshot?: CruxSnapshot): void {
    const context = this.context(), signature = JSON.stringify([context, this.sending, this.pending?.errorCode, this.pending?.outcomeUnknown])
    if (signature === this.lastPublished) return
    this.lastPublished = signature
    for (const listener of this.listeners) listener(context, snapshot)
  }
  private revoke(message: string): void {
    this.locked = true; this.state = 'access-revoked'; this.lastError = message
    this.snapshotValue = null; this.pending = null; this.referenceCount = 0; retained.delete(this.key); this.lifetime.abort(); this.publish()
  }
  dispose(): void {
    this.teamContent.dispose()
    this.governance.dispose()
    this.materials.dispose()
    this.resources.dispose()
    this.progress.dispose()
    this.creations.dispose()
    this.live = false; this.lifetime.abort(); authEvents.removeEventListener('denied', this.denied)
    if (this.pending && isClientSession(this.options.session) && (!this.locked || this.instanceChanged)) {
      if (this.sending) this.pending.outcomeUnknown = true
      retained.set(this.key, this.pending)
    } else retained.delete(this.key)
    this.snapshotValue = null; this.pending = null; this.listeners.clear()
  }
  private references(): PendingCommand[] { return pendingCommands(this.options.session.person.userId).filter((entry) => entry.projectId === this.options.project.projectId && entry.path === this.path('commands') && (!entry.workspace || entry.workspace.origin === (this.options.origin ?? location.origin))) }
  private fromReference(entry: PendingCommand): Pending {
    const volatile = retained.get(this.key)
    if (volatile?.entry.commandId === entry.commandId && volatile.entry.digest === entry.digest) { volatile.entry = entry; volatile.outcomeUnknown ||= entry.state === 'unknown'; return volatile }
    return { entry, instanceId: entry.workspace?.instanceId ?? null, createdAt: entry.createdAt, outcomeUnknown: true, errorCode: null }
  }
  private syncReferences(commandId?: string): void {
    try {
      const entries = this.references(); this.referenceCount = entries.length
      const entry = entries.find((item) => item.commandId === (commandId ?? this.pending?.entry.commandId)) ?? entries[0]
      this.pending = entry ? this.fromReference(entry) : null; this.journalError = null
    } catch (error) { this.journalError = error }
  }
  private pendingList(): CruxPendingCommand[] {
    return this.references().map((entry) => {
      const pending = this.pending?.entry.commandId === entry.commandId ? this.pending : this.fromReference(entry)
      return { commandId: entry.commandId, digest: entry.digest, operation: entry.workspace?.operation ?? pending.command?.operation ?? 'cruxCommand', state: this.sending && pending === this.pending ? 'sending' : this.pendingRetired(pending) ? 'retired' : pending.errorCode === 'REVISION_CONFLICT' ? 'conflict' : !pending.prepared ? 'reference-only' : 'pending', outcomeUnknown: pending.outcomeUnknown, errorCode: pending.errorCode, createdAt: entry.createdAt }
    })
  }
  private pendingRetired(pending: Pending): boolean { return this.instanceChanged || Boolean(this.snapshotValue && pending.entry.workspace && (pending.entry.workspace.instanceId !== this.snapshotValue.instanceId || pending.entry.workspace.epoch !== this.snapshotValue.epoch)) }
  private async reconcile(pending: Pending): Promise<SnapshotReply | undefined> {
    let receipt: CruxRemoteSnapshot | undefined
    const original = pending.entry.workspace
    const head = this.snapshotValue
    const passedRevision = original && head && this.state === 'connected' && original.instanceId === head.instanceId &&
      original.epoch === head.epoch && head.revision > original.expectedRevision
    await reconcileCommand(pending.entry, { notifyDenied: false, signal: this.lifetime.signal, isCurrent: this.current, validateResult: (raw) => {
      receipt = this.validateReceipt(raw, pending)
    } })
    if (receipt) return this.confirm(pending, receipt)
    if (passedRevision && this.current() && this.pending?.entry.commandId === pending.entry.commandId && !this.pendingRetired(pending)) {
      await this.outbox.settle(pending.entry.commandId, 'REVISION_CONFLICT')
      if (!this.current() || this.pending?.entry.commandId !== pending.entry.commandId || this.pendingRetired(pending)) {
        throw new ApiError('OWNER_CHANGED', '原工作区已切换')
      }
      retainWorkspaceConflict(pending.entry)
      pending.entry.state = 'pending'
      pending.errorCode = 'REVISION_CONFLICT'
      pending.outcomeUnknown = false
      retained.set(this.key, pending)
      this.syncReferences(pending.entry.commandId)
      this.publish()
      throw new ApiError('REVISION_CONFLICT', '此操作的原版本已过期，请核对当前任务后再提交。', 409)
    }
  }
  private async confirm(pending: Pending, receipt: CruxRemoteSnapshot): Promise<SnapshotReply> {
    pending.outcomeUnknown = true
    const result = await this.read()
    if (!result.ok || !this.current() || this.pending?.entry.commandId !== pending.entry.commandId || result.context.instanceId !== receipt.instanceId ||
      result.context.epoch !== receipt.epoch || result.context.revision < receipt.revision) {
      throw new ApiError('COMMITTED_REFRESH_UNAVAILABLE', '原操作已有回执，正在核对当前工作区，请保留原操作。', 0, true)
    }
    await this.outbox.settle(pending.entry.commandId)
    if (!this.current() || this.pending?.entry.commandId !== pending.entry.commandId || this.pendingRetired(pending)) throw new ApiError('OWNER_CHANGED', '原工作区已切换', 0, true)
    settleCommandReference(pending.entry)
    retained.delete(this.key)
    this.pending = null
    this.syncReferences()
    this.publish()
    const latest = this.cachedReply()
    return { ...latest, ...(receipt.taskId && latest.data.tasks.some(task => task.id === receipt.taskId) ? { taskId: receipt.taskId } : {}) }
  }
  private validateReceipt(raw: unknown, pending: Pending): CruxRemoteSnapshot {
    const parsed = cruxRemoteSnapshotSchema.safeParse(raw), scope = pending.entry.workspace
    if (!parsed.success) throw new ApiError('INVALID_RESPONSE', '无法核对原操作回执', 0, true)
    const value = parsed.data
    if (value.projectId !== this.options.project.projectId || value.actor.id !== this.options.session.person.userId || pending.instanceId && value.instanceId !== pending.instanceId || scope && (value.epoch !== scope.epoch || value.revision !== scope.expectedRevision + 1)) throw new ApiError('INVALID_RESPONSE', '原操作回执的账号、工作区、实例、代次或修订不匹配', 0, true)
    return value
  }
  private rosterUnsupported(): CruxFailure { return this.failure(new ApiError('UNSUPPORTED_WEB_ACTION', '请在“团队与成员”中管理真实账号、邀请和工作区授权')) }
  private failure(error: unknown, scopeRead = false): CruxFailure {
    const apiError = error instanceof ApiError ? error : new ApiError('WORKSPACE_ERROR', error instanceof Error ? error.message : '工作区操作失败')
    const businessDenied = ['OPERATION_FORBIDDEN', 'SPACE_ACCESS_DENIED', 'MANAGEMENT_REQUIRED'].includes(apiError.code)
    if (this.live && !this.locked && (apiError.status === 401 || apiError.status === 403 && (scopeRead || !businessDenied) || !isClientSession(this.options.session))) this.revoke(apiError.message)
    else if (this.live && !this.locked && ['NETWORK_UNAVAILABLE', 'INVALID_RESPONSE'].includes(apiError.code)) { this.state = 'offline'; this.lastError = apiError.message; this.publish() }
    return { ok: false, error: apiError.message, code: apiError.code, context: this.context(), pending: !!this.pending, outcomeUnknown: apiError.uncertain || this.pending?.outcomeUnknown }
  }
  private cachedReply(): SnapshotReply {
    if (!this.snapshotValue) throw new ApiError('WORKSPACE_UNAVAILABLE', '请先加载当前工作区')
    return { ok: true, data: this.snapshotValue.snapshot, context: this.context() }
  }
  private accept(value: CruxRemoteSnapshot, generation: number, page?: CruxChangePage): SnapshotReply {
    if (!this.current()) throw new ApiError('OWNER_CHANGED', '工作区的登录身份已改变')
    if (value.projectId !== this.options.project.projectId || value.actor.id !== this.options.session.person.userId) throw new ApiError('INVALID_RESPONSE', '工作区回执的工作区或账号不匹配', 0, true)
    if (this.instanceId && this.instanceId !== value.instanceId) {
      this.instanceChanged = true; this.locked = true; this.state = 'access-revoked'; this.snapshotValue = null
      this.lastError = '团队服务实例已改变，原工作区已锁定；原操作只能明确归档，不能迁移重放'
      if (this.pending) this.pending.errorCode = 'WORKSPACE_INSTANCE_CHANGED'
      this.lifetime.abort(); this.publish()
      throw new ApiError('WORKSPACE_INSTANCE_CHANGED', this.lastError, 409)
    }
    this.instanceId = value.instanceId; pinnedInstances.set(this.key, value.instanceId)
    const cached = this.snapshotValue
    if (cached && cached.epoch !== value.epoch) {
      // A read begun before an accepted epoch transition cannot roll it back.
      if (generation !== this.epochGeneration || this.retiredEpochs.has(value.epoch)) {
        return this.cachedReply()
      }
      this.retiredEpochs.add(cached.epoch); this.epochGeneration++
      this.taskSignals = undefined
      this.snapshotValue = value
    } else if (!cached) { this.snapshotValue = value; this.epochGeneration++ }
    else if (value.revision >= cached.revision && value.authorizationRevision >= cached.authorizationRevision) {
      if (cached.revision !== value.revision || cached.authorizationRevision !== value.authorizationRevision) this.taskSignals = this.changes.visibleSignals(value)
      this.snapshotValue = value
    }
    if (this.pending && this.pendingRetired(this.pending)) this.pending.errorCode = 'WORKSPACE_EPOCH_CHANGED'
    if (page && this.snapshotValue) this.taskSignals = this.changes.apply(page, this.snapshotValue)
    this.confirmedAt = Date.now()
    this.state = 'connected'; this.lastError = undefined
    this.publish(this.snapshotValue?.snapshot)
    return this.cachedReply()
  }
  private path(suffix: string): string { return `/api/projects/${encodeURIComponent(this.options.project.projectId)}/crux/${suffix}` }
  private async read(afterRevision?: number, page?: CruxChangePage): Promise<SnapshotReply | CruxFailure> {
    if (!this.current()) return this.failure(new ApiError('OWNER_CHANGED', '工作区的登录身份已改变'))
    try {
      const generation = this.epochGeneration
      const query = afterRevision === undefined ? '' : `?afterRevision=${afterRevision}&waitMs=10000`
      return this.accept(await request(this.path('snapshot') + query, cruxRemoteSnapshotSchema, { signal: this.lifetime.signal, isCurrent: this.current, notifyDenied: false }), generation, page)
    } catch (error) { return this.failure(error, true) }
  }
  private async mutate(operation: CruxMutationName, input: unknown): Promise<SnapshotReply | CruxFailure> {
    await this.restored
    if (!this.current()) return this.failure(new ApiError('OWNER_CHANGED', '工作区的登录身份已改变'))
    if (this.preparing || this.sending || this.checking) return this.failure(new ApiError('IN_FLIGHT', '原操作正在准备或核对'))
    if (this.recoveryError) return this.failure(this.recoveryError)
    this.preparing = true
    try {
      this.syncReferences()
      if (this.journalError) return this.failure(this.journalError)
      const parsed = cruxMutationInputSchemas[operation].parse(input)
      if (this.pending) {
        if (this.pendingRetired(this.pending)) return this.failure(new ApiError('WORKSPACE_EPOCH_CHANGED', '原操作属于先前工作区代次，请明确归档；编辑草稿保留，未创建新操作', 409))
        const pending = this.pending
        if (await this.reconcile(pending)) return this.failure(new ApiError('ORIGINAL_COMMAND_RECONCILED', '原操作已提交，请先核对当前结果；本次没有创建新操作'))
        if (pending.command?.operation === operation && JSON.stringify(pending.command.input) === JSON.stringify(parsed)) return this.send(pending)
        if (!pending.prepared) return this.failure(new ApiError('PAYLOAD_UNAVAILABLE', '原回执仍未确认；重载后没有原载荷，不能猜测重试或另建相同意图'))
        return this.failure(new ApiError('PENDING_COMMAND', '请先核对或放弃原操作；当前编辑内容仍保留在表单中'))
      }
      if (!this.snapshotValue) return this.failure(new ApiError('WORKSPACE_UNAVAILABLE', '请先加载已授权的工作区'))
      const head = this.snapshotValue, generation = this.epochGeneration
      const prepared = await prepareCommand(this.path('commands'), { expectedEpoch: head.epoch, expectedRevision: head.revision, expectedAuthorizationRevision: head.authorizationRevision, operation, input: structuredClone(parsed) }, cruxRemoteSnapshotSchema, this.options.project.projectId, { origin: this.options.origin ?? location.origin, instanceId: head.instanceId, epoch: head.epoch, operation, expectedRevision: head.revision })
      try { await this.outbox.save(prepared) }
      catch (error) {
        settleCommandReference(prepared.entry)
        if (error instanceof ApiError && error.code === 'PENDING_COMMAND') await this.restore()
        throw error
      }
      if (!this.current()) throw new ApiError('OWNER_CHANGED', '原工作区已关闭，请返回原账号核对本机记录')
      this.pending = { entry: prepared.entry, prepared, command: cruxRemoteCommandSchema.parse(prepared.body), instanceId: head.instanceId, createdAt: prepared.entry.createdAt, outcomeUnknown: false, errorCode: null }
      retained.set(this.key, this.pending)
      this.referenceCount++
      this.publish()
      if (!this.current() || generation !== this.epochGeneration) return this.failure(new ApiError('OWNER_CHANGED', '准备原操作期间工作区来源已改变，未发送'))
      return this.send(this.pending)
    } catch (error) { return this.failure(error) }
    finally { this.preparing = false }
  }
  private async send(pending: Pending): Promise<SnapshotReply | CruxFailure> {
    if (!this.current()) return this.failure(new ApiError('OWNER_CHANGED', '工作区的登录身份已改变'))
    if (!this.snapshotValue) { const reply = await this.read(); if (!reply.ok) return reply }
    if (!this.current() || this.pending !== pending) return this.failure(new ApiError('OWNER_CHANGED', '原工作区或操作已改变，未发送'))
    if (this.pendingRetired(pending)) { pending.errorCode = 'WORKSPACE_EPOCH_CHANGED'; this.publish(); return this.failure(new ApiError('WORKSPACE_EPOCH_CHANGED', '原操作属于先前工作区代次，不能改写 expectedEpoch 后重放；请明确归档原操作', 409)) }
    if (this.sending) return this.failure(new ApiError('IN_FLIGHT', '原操作正在核对'))
    if (!pending.prepared || !pending.command || !canRetry(pending.entry)) return this.failure(new ApiError('PAYLOAD_UNAVAILABLE', '只保留原操作引用，没有可重试的原载荷'))
    const prepared = pending.prepared, command = pending.command, generation = this.epochGeneration
    this.sending = true; this.publish()
    try {
      const reply = await sendCommand(prepared, { notifyDenied: false, signal: this.lifetime.signal, isCurrent: () => this.current() && generation === this.epochGeneration && this.pending?.entry.commandId === pending.entry.commandId && !this.pendingRetired(pending), retainRejected: (error) => error.status === 409 || error.code === 'OWNER_CHANGED', validateResult: (raw) => { this.validateReceipt(raw, pending) } })
      if (reply.commandId !== command.commandId) throw new ApiError('INVALID_RESPONSE', '服务端没有返回匹配的操作回执', 0, true)
      return await this.confirm(pending, reply.result)
    } catch (error) {
      if (this.current() && this.pending === pending) {
        pending.errorCode = error instanceof ApiError ? error.code : 'WORKSPACE_ERROR'
        pending.outcomeUnknown ||= !(error instanceof ApiError) || error.uncertain
        // The common client retains unknown references even when a later retry is denied.
        // Only a definitive rejection of a previously known intent removes its journal entry.
        try {
          if (!this.references().some((entry) => entry.commandId === pending.entry.commandId)) {
            await this.outbox.settle(command.commandId)
            if (this.current()) { this.pending = null; retained.delete(this.key); this.syncReferences() }
          } else {
            retained.set(this.key, pending)
            if (!pending.outcomeUnknown) await this.outbox.settle(command.commandId, pending.errorCode)
          }
        } catch (journalError) { this.recoveryError = journalError }
        if (error instanceof ApiError && error.code === 'WORKSPACE_EPOCH_CHANGED') await this.read()
        if (error instanceof ApiError && ['OPERATION_FORBIDDEN', 'SPACE_ACCESS_DENIED', 'MANAGEMENT_REQUIRED'].includes(error.code)) await this.read()
      }
      return this.failure(error)
    } finally { this.sending = false; if (this.live) this.publish() }
  }
  async cards(raw: unknown): Promise<CruxTaskCardsResult> {
    try {
      const { workspaceKey, taskIds } = cruxTaskCardsQuerySchema.parse(raw)
      if (!this.current() || workspaceKey !== this.key || this.state !== 'connected') throw Error()
      if (this.legacy) return ipcFail(IpcErrorCode.Version, '当前团队服务未提供任务进度摘要。')
      const page = await request(this.path('changes') + '?cards=' + taskIds.join(','), cruxChangePageSchema, {
        signal: this.lifetime.signal, isCurrent: this.current, notifyDenied: false
      })
      if (!this.current() || page.deviceId !== null) throw Error()
      if (!page.cards) return ipcFail(IpcErrorCode.Version, '当前团队服务未提供任务进度摘要。')
      return { ok: true, cards: authorizedTaskCards(page, this.context(), taskIds), serverTime: page.serverTime }
    } catch (error) {
      if (error instanceof ApiError && (error.code === 'NOT_FOUND' || error.code === 'INVALID_INPUT')) {
        return ipcFail(IpcErrorCode.Version, '当前团队服务未提供任务进度摘要。')
      }
      if (error instanceof ApiError && [401, 403].includes(error.status)) this.failure(error, true)
      return ipcFail(IpcErrorCode.Unavailable, '暂时无法核对团队任务状态。')
    }
  }
  private async sync(): Promise<void> {
    await this.restored
    if (!this.current()) return
    if (this.legacy) {
      await this.read(this.snapshotValue?.revision)
    } else {
      const generation = this.epochGeneration
      const query = this.changes.cursor ? '?cursor=' + encodeURIComponent(this.changes.cursor) : ''
      try {
        const page = await request(this.path('changes') + query, cruxChangePageSchema, {
          signal: this.lifetime.signal, isCurrent: this.current, notifyDenied: false
        })
        if (!this.current() || generation !== this.epochGeneration && this.snapshotValue?.epoch !== page.epoch) return
        if (page.actorId !== this.options.session.person.userId || page.projectId !== this.options.project.projectId || page.deviceId !== null) {
          this.revoke('同步进度与当前账号或工作区不一致')
          return
        }
        if (this.state !== 'connected' || !this.snapshotValue || this.changes.needsSnapshot(page, this.snapshotValue)) {
          const result = await this.read(undefined, page)
          if (!result.ok) return
        } else {
          this.taskSignals = this.changes.apply(page, this.snapshotValue)
          this.confirmedAt = Date.now()
          this.publish()
        }
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          this.legacy = true
          await this.read()
        } else this.failure(error, true)
        return
      }
    }
    if (this.state !== 'connected' || !this.current() || this.sending || this.preparing || this.checking) return
    this.syncReferences()
    const pending = this.pending
    if (!pending?.outcomeUnknown || this.pendingRetired(pending) || Date.now() < this.nextReceiptCheck) return
    this.nextReceiptCheck = Date.now() + 10_000
    this.checking = true
    try {
      await this.reconcile(pending)
    } catch (error) { this.failure(error) }
    finally { this.checking = false }
  }
  private startPolling(): void {
    if (this.polling || !this.current()) return
    this.polling = (async () => {
      while (this.current() && this.listeners.size) {
        const before = Date.now()
        await this.sync()
        if (!this.current() || !this.listeners.size) break
        // Bound retries after a transport error; abort immediately on owner change.
        const interval = this.legacy ? 500 : this.changes.hasMore ? 100 : 2000
        const delay = this.state === 'offline' ? 3000 : Math.max(100, interval - (Date.now() - before))
        if (delay) await new Promise<void>((resolve) => {
          const finish = (): void => { clearTimeout(timer); this.lifetime.signal.removeEventListener('abort', finish); resolve() }
          const timer = setTimeout(finish, delay); this.lifetime.signal.addEventListener('abort', finish, { once: true })
        })
      }
    })().finally(() => { this.polling = null })
  }
}

let active: BrowserCruxWorkspace | null = null
export function bindBrowserCrux(workspace: BrowserCruxWorkspace): () => void {
  active?.dispose(); active = workspace
  return () => { workspace.dispose(); if (active === workspace) active = null }
}

/** Shared renderer imports are redirected here by Vite; never install window.crux. */
const crux = new Proxy({} as CruxApi, { get: (_target, property) => {
  if (property === 'onWorkspaceChanged') return (callback: Parameters<CruxApi['onWorkspaceChanged']>[0]) => active?.crux.onWorkspaceChanged(callback) ?? (() => {})
  return (...args: unknown[]) => {
    if (!active) return Promise.resolve({ ok: false, error: '浏览器工作区尚未连接', code: 'WORKSPACE_UNAVAILABLE' })
    const method = Reflect.get(active.crux, property)
    if (typeof method !== 'function') return Promise.reject(new ApiError('UNSUPPORTED_WEB_ACTION', `浏览器不支持 crux.${String(property)}`))
    return Reflect.apply(method, active.crux, args)
  }
} })
const creations = new Proxy({} as CreationApi, { get: (_target, property) => {
  if (property === 'onChanged') return (callback: Parameters<CreationApi['onChanged']>[0]) => active?.creations.onChanged(callback) ?? (() => {})
  return (...args: unknown[]) => {
    if (!active) return Promise.resolve({ ok: false, code: 'WORKSPACE_UNAVAILABLE', error: '浏览器工作区尚未连接' })
    const method = Reflect.get(active.creations, property)
    return typeof method === 'function' ? Reflect.apply(method, active.creations, args) : Promise.resolve({ ok: false, code: 'UNSUPPORTED_WEB_ACTION', error: `浏览器不支持 creations.${String(property)}` })
  }
} })
function unsupportedNative(path: string): unknown {
  return new Proxy(() => Promise.reject(new ApiError('UNSUPPORTED_WEB_ACTION', `网页版不支持桌面能力：${path}`)), {
    get: (_target, property) => property === 'then' ? undefined : unsupportedNative(`${path}.${String(property)}`)
  })
}
// DesktopApi is the shared renderer's type boundary. Support crux, creations and the trusted
// team-management route; every desktop action rejects explicitly.
function progressUnavailable(message = '浏览器工作区不支持此进度操作。') {
  return Promise.resolve(ipcFail(IpcErrorCode.Unavailable, message))
}
const progressMethods: CruxProgressApi = {
  cards: input => active?.cards(input) ?? progressUnavailable(),
  testDelivery: input => active?.progress.api.testDelivery?.(input) ?? progressUnavailable(),
  testArtifact: input => active?.progress.api.testArtifact?.(input) ?? progressUnavailable(),
  status: input => active?.progress.api.status(input) ?? progressUnavailable(),
  report: input => active?.progress.api.report(input) ?? progressUnavailable(),
  retry: input => active?.progress.api.retry(input) ?? progressUnavailable(),
  detach: input => active?.progress.api.detach(input) ?? progressUnavailable()
}
// Dynamic callers of older desktop actions also receive the browser failure envelope.
const cruxProgress = new Proxy(progressMethods, {
  get(target, property) {
    if (Object.hasOwn(target, property)) return Reflect.get(target, property)
    return () => progressUnavailable(active && property === 'start' ? '网页版不能启动本机 Agent，请使用桌面端。' : undefined)
  }
})
const cruxResources = new Proxy({} as CruxCodeResourceApi, { get: (_target, property) => (...args: unknown[]) => {
  const method = active && Reflect.get(active.resources.api, property)
  return typeof method === 'function' ? Reflect.apply(method, active?.resources.api, args) : Promise.resolve({ ok: false, code: 'WORKSPACE_UNAVAILABLE', error: '浏览器工作区尚未连接' })
} })
const cruxMaterials = new Proxy({} as CruxTaskMaterialsApi, { get: (_target, property) => (...args: unknown[]) => {
  const method = active && Reflect.get(active.materials.api, property)
  return typeof method === 'function' ? Reflect.apply(method, active?.materials.api, args) : Promise.resolve({ ok: false, code: 'WORKSPACE_UNAVAILABLE', error: '浏览器材料工作区尚未连接' })
} })
const cruxGovernance = new Proxy({} as TeamGovernanceApi, { get: (_target, property) => (...args: unknown[]) => {
  const method = active && Reflect.get(active.governance.api, property)
  return typeof method === 'function' ? Reflect.apply(method, active?.governance.api, args) : Promise.resolve({ ok: false, code: 'WORKSPACE_UNAVAILABLE', error: '团队规则与输入尚未连接' })
} })
const teamContent = new Proxy({} as TeamContentApi, { get: (_target, property) => (...args: unknown[]) => {
  const method = active && Reflect.get(active.teamContent.api, property)
  return typeof method === 'function' ? Reflect.apply(method, active?.teamContent.api, args) : Promise.resolve({ ok: false, code: 'WORKSPACE_UNAVAILABLE', error: '团队内容工作区尚未连接' })
} })
const trellisTaskHistory: TaskHistoryReader = async raw => {
  const workspace = active
  try {
    if (!workspace?.isCurrent()) throw Error()
    const input = historyQuerySchema.parse(raw)
    assertHistoryOwner(workspace.context(), input)
    const result = await readTaskHistory(input, (path, schema) => request(path, schema, {
      isCurrent: () => active === workspace && workspace.isCurrent(), notifyDenied: false
    }))
    if (active !== workspace || !workspace.isCurrent()) throw Error()
    assertHistoryOwner(workspace.context(), input)
    return result
  } catch { return ipcFail(IpcErrorCode.Unavailable, '暂时无法读取历史材料，请核对当前任务和空间权限。') }
}
export const api = new Proxy({
  trellisTaskHistory,
  crux, creations, cruxProgress, cruxResources, cruxMaterials, cruxGovernance, teamContent,
  integrations: undefined,
  copyToClipboard: async (text: string): Promise<void> => { await navigator.clipboard.writeText(text) },
  openExternal: async (url: string): Promise<void> => {
    const target = new URL(url, location.origin)
    if (target.origin !== location.origin || target.pathname !== '/' || target.search || target.hash !== '#people') throw new ApiError('UNSUPPORTED_WEB_ACTION', '网页版仅支持前往当前服务的团队与邀请页面')
    location.hash = '#people'
  }
}, { get: (target, property) => property in target ? Reflect.get(target, property) : unsupportedNative(String(property)) }) as unknown as DesktopApi
/** A compatible crux bridge is present; this does not claim native IPC availability. */
export const hasIpc = true

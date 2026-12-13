import { runtimeBodies } from '../../../../shared/daemon-runtime'
import { isCollaborationApi, validCollaborationFiles } from '../../../../shared/collaboration-api-models'
import type { CollaborationControl, CollaborationRun, CollaborationStart } from '../../../../shared/model-collaboration'
import type { ConversationAuthority } from '../../../../shared/conversation/desktop'
import { DaemonError } from '../../../platform/errors'
import { profileData } from '../../../platform/storage-paths'
import { directoryIdentity, pathKey } from '../../../services/private-conversations/files'
import { teamDigest } from '../../../services/model-collaboration/team-source'
import { teamIntent } from '../../../services/model-collaboration/team-record'
import type { WorkcopyUseRegistry } from '../../../services/workcopy-use/registry'
import type { ConversationDriverRegistry } from '../../../services/conversation/providers/registry'
import { loadDriverFingerprintKey } from '../../../services/conversation/providers/core/catalog'
import type { ConversationRuntime } from '../conversation'
import { active } from './graph'
import { CollaborationExecution } from './execution'
import { CollaborationStore, digest, newRecord, type CollaborationRecord } from './store'
import { CollaborationWorker } from './worker'
import { targetConfiguration } from './worker-target'
import { apiBinding, sendCollaborationText } from './text-request'
import { CollaborationWorkspaces } from './workspaces'
import {
  assertCollaborationTeamAccess, deliverCollaborationTeamRun, releaseCollaborationTeam,
  reportCollaborationTeamRun, resolveCollaborationTeamRun, type CollaborationTeamRun,
} from './team'

export type CollaborationHost = {
  profile: string
  directory: string
  kernel: ConversationRuntime
  drivers: ConversationDriverRegistry
  registry: WorkcopyUseRegistry
  notify(root: string): void
}
type Authority = ConversationAuthority & { assertSpawnCurrent(): void }
type Method = 'runtime.collaborationStart' | 'runtime.collaborationList' | 'runtime.collaborationControl'

function publicView(record: CollaborationRecord, attached: boolean, compact = false): CollaborationRun {
  const { run } = record
  const interrupted = !attached && (run.items.some(active) || run.status === 'stopping')
  const paused = !attached && !interrupted && ['running', 'preparing'].includes(run.status)
  return {
    ...run,
    released: record.released === true,
    pendingAction: record.pendingAction,
    canDeliver: Boolean(run.canDeliver && !record.released && !run.deliveredAt && (!run.base || run.diff)),
    ...(interrupted && { status: 'unknown' as const, error: '后台已重新启动，请核对原回合。' }),
    ...(paused && { status: 'paused' as const, error: '原有执行已暂停，请核对后继续。' }),
    ...(compact && {
      source: undefined, diff: undefined, goal: run.goal.slice(0, 200),
      plan: { ...run.plan, steps: run.plan.steps.map(step => ({ ...step, instruction: '' })) },
    }),
    items: run.items.map(item => ({
      ...item,
      ...(interrupted && active(item) && { status: 'unknown' as const }),
      ...(compact && { instruction: '', messages: [], history: [], output: undefined, diff: undefined, question: undefined }),
    })),
  }
}

export class CollaborationRuntime {
  private readonly store: CollaborationStore
  private readonly worker: CollaborationWorker
  private readonly workspaces: CollaborationWorkspaces
  private readonly attached = new Map<string, CollaborationExecution>()
  private readonly authorities = new WeakMap<CollaborationRecord, Authority>()
  private readonly opening = new Map<string, Promise<CollaborationExecution>>()
  private readonly unsubscribe: () => void
  private readonly key: Buffer
  private closed = false

  constructor(private readonly host: CollaborationHost) {
    this.store = new CollaborationStore(host.kernel.databaseHandle())
    this.key = loadDriverFingerprintKey(host.directory)
    this.workspaces = new CollaborationWorkspaces(host)
    this.worker = new CollaborationWorker(host)
    this.unsubscribe = this.worker.subscribe(() => {
      for (const execution of this.attached.values()) if (execution.busy) execution.wake()
    })
  }

  private bind(item: CollaborationRun['items'][number], root: string): string {
    const { target, kind } = item
    if (!target || kind === 'check') throw new DaemonError('E_INVALID_ARG', '模型步骤没有有效的目标。')
    if (isCollaborationApi(target.instanceId)) {
      if (kind === 'implement' && !validCollaborationFiles(item.apiFiles)) {
        throw new DaemonError('E_DENIED', 'API 开发需要先指定允许读取和生成的文件。')
      }
      return apiBinding(target, this.key)
    }
    return targetConfiguration(this.host.drivers.require(target.instanceId), target, kind === 'implement', root)
  }

  private verifySource(input: CollaborationStart, authority: Authority): void {
    const { source } = input
    if (!source) return
    if (input.team) throw new DaemonError('E_DENIED', '个人会话不能自动转交给团队。')
    const managedRoot = profileData(this.host.profile).workspace
    const projectId = source.managed ? digest([pathKey(managedRoot), directoryIdentity(managedRoot)]) : authority.projectId
    const message = source.kind === 'message'
    const table = message ? 'conversation_v2_projection_messages' : 'conversation_v2_projection_turn_items'
    const condition = message ? "item.message_id=? AND item.role='assistant' AND item.streaming=0"
      : "item.turn_item_id=? AND item.type='proposed_plan' AND item.status='completed'"
    const row = this.host.kernel.databaseHandle().prepare(`SELECT item.run_id, item.payload_json
      FROM ${table} item
      JOIN conversation_v2_projection_threads thread ON thread.thread_id=item.thread_id
      JOIN conversation_v2_projection_runs turn ON turn.thread_id=item.thread_id AND turn.run_id=item.run_id
      WHERE thread.owner_id=? AND thread.space_id=? AND thread.project_id=? AND thread.deleted_at IS NULL
        AND thread.archived_at IS NULL AND item.thread_id=? AND item.node_id IS NULL
        AND turn.status='completed' AND ${condition}`)
      .get(authority.ownerId, authority.spaceId, projectId, source.threadId, source.messageId) as
        { run_id: string; payload_json: string } | undefined
    const plan = row && JSON.parse(row.payload_json)
    const matches = message ? plan?.role === 'assistant' && plan.text === source.text
      : plan?.type === 'proposed_plan' && plan.markdown === source.text
    if (!matches || plan.streaming || !source.text.trim() || source.runId && source.runId !== row?.run_id) {
      throw new DaemonError('E_CONFLICT', '原方案内容或版本已变化，请重新选择。')
    }
  }

  async dispatch(method: Method, raw: unknown, authority: Authority, commandId?: string): Promise<CollaborationRun | CollaborationRun[]> {
    const input = runtimeBodies[method].parse(raw)
    const ticket = input.ticket
    const { profile } = this.host
    const guard = (): void => {
      if (this.closed) throw new DaemonError('E_UNAVAILABLE', '后台正在关闭。')
      authority.assertSpawnCurrent()
    }
    guard()
    if (pathKey(input.cwd) !== pathKey(authority.cwd) || authority.binding.kind !== 'personal' || Boolean(input.team) !== Boolean(ticket)) {
      throw new DaemonError('E_DENIED', '协作需要当前工程和原任务授权。')
    }
    const scope = digest([authority.ownerId, authority.projectId, authority.spaceId, input.team, ticket])
    if (input.team && ticket) await assertCollaborationTeamAccess(profile, ticket, authority.cwd, input.team, guard)
    guard()
    const read = (id: string, compact = false): CollaborationRun => {
      const record = this.store.read(scope, id)
      return publicView(record, this.attached.has(id) || this.opening.has(id), compact)
    }
    if (method === 'runtime.collaborationList') {
      const { runId } = runtimeBodies[method].parse(raw)
      return runId ? [read(runId)] : this.store.recent(scope).map(id => read(id, true))
    }
    if (!commandId || !('commandId' in input) || commandId !== input.commandId) {
      throw new DaemonError('E_DENIED', '协作命令缺少原始编号。')
    }
    if (method === 'runtime.collaborationStart') {
      const { ticket: _ticket, ...start } = runtimeBodies[method].parse(raw)
      const existing = this.store.replay(scope, commandId, start)
      if (existing) return read(existing)
      if (Boolean(start.team) !== Boolean(start.expectation)) {
        throw new DaemonError('E_CONFLICT', '请重新核对任务阶段和已采用材料版本。')
      }
      const intent = ticket ? teamIntent(profile, ticket, commandId) : undefined
      if (ticket && intent?.requestDigest !== teamDigest(start)) {
        throw new DaemonError('E_CONFLICT', '团队任务的目标或分工已经变化。')
      }
      this.verifySource(start, authority)
      const record = newRecord(start, scope, ticket)
      for (const [index, item] of record.run.items.entries()) {
        if (item.kind === 'check') continue
        try { record.steps[index].binding = this.bind(item, start.cwd) }
        catch (error) {
          record.steps[index].bindingError = error instanceof DaemonError ? error.message : '无法核对所选实例的本机配置。'
        }
      }
      if (intent) {
        record.run.requiresClaim = Boolean(intent.claim)
        record.run.canDeliver = Boolean(intent.claim)
      }
      this.store.save(record, start)
      void this.open(record, authority).then(execution => execution.wake()).catch(error => {
        if (this.closed) return
        record.paused = true
        record.run.status = 'paused'
        record.run.error = error instanceof Error ? error.message.slice(0, 500) : '协作授权暂时不可用。'
        this.store.save(record)
        this.host.notify(authority.cwd)
      })
      return publicView(record, true)
    }
    const { ticket: _ticket, ...control } = runtimeBodies[method].parse(raw)
    const duplicate = this.store.replay(scope, commandId, control)
    if (duplicate) return read(duplicate)
    const record = this.store.read(scope, control.runId)
    if (record.run.revision !== control.revision) throw new DaemonError('E_CONFLICT', '工作进度已更新，请核对最新状态。')
    if (!this.attached.has(control.runId) && !this.opening.has(control.runId)) {
      const view = publicView(record, false)
      if (view.status === 'unknown' && !['reconcile', 'stop'].includes(control.action)) {
        throw new DaemonError('E_CONFLICT', '请先核对重启前的原执行。')
      }
      if (view.status === 'paused') record.paused = true
      if (view.status === 'unknown' && !record.pendingAction) {
        for (const item of record.run.items) if (active(item)) item.status = 'unknown'
        record.paused = !record.stopped
      }
    }
    if (record.released) throw new DaemonError('E_CONFLICT', '原协作已结束。')
    const execution = await this.open(record, authority, control)
    guard()
    if (execution.record.scope !== scope || execution.record.run.revision !== control.revision) {
      throw new DaemonError('E_CONFLICT', '原协作或工作进度已变化，请核对最新记录。')
    }
    this.authorities.set(execution.record, authority)
    await execution.control(control)
    return read(control.runId)
  }

  private open(record: CollaborationRecord, authority: Authority, control?: CollaborationControl): Promise<CollaborationExecution> {
    const id = record.run.id
    const current = this.attached.get(id)
    if (current) return Promise.resolve(current)
    let pending = this.opening.get(id)
    if (!pending) {
      pending = this.attach(record, authority, control).finally(() => { this.opening.delete(id) })
      this.opening.set(id, pending)
    }
    return pending
  }

  private async attach(record: CollaborationRecord, authority: Authority, control?: CollaborationControl): Promise<CollaborationExecution> {
    const { worker, workspaces, host } = this
    const { run, ticket } = record
    const { profile } = host
    this.authorities.set(record, authority)
    const guard = (): void => {
      if (this.closed) throw new DaemonError('E_UNAVAILABLE', '后台已关闭。')
      const current = this.authorities.get(record)
      if (!current) throw new DaemonError('E_DENIED', '请重新连接原协作所在的工程。')
      current.assertSpawnCurrent()
    }
    let team: CollaborationTeamRun | undefined
    const cleanupOnly = control?.action === 'stop' && !control.stepId || record.stopped || record.pendingAction === 'deliver'
    if (ticket && run.team && !cleanupOnly) {
      team = await resolveCollaborationTeamRun(profile, ticket, authority.cwd, run.team, run.plan, run.id, guard)
    }
    guard()
    let syncing: Promise<void> | undefined
    let changed = false
    const syncStatus = (error?: string): void => {
      if (this.closed || record.released || record.pendingAction || record.stopped || run.syncError === error) return
      run.syncError = error
      this.store.save(record)
      host.notify(authority.cwd)
    }
    const report = (): void => {
      if (!ticket || !team?.executionId || record.pendingAction || record.released || record.stopped || this.closed) return
      changed = true
      if (syncing) return
      syncing = Promise.resolve().then(async () => {
        while (changed && !this.closed && !record.pendingAction && !record.released && !record.stopped) {
          changed = false
          await reportCollaborationTeamRun(profile, ticket, run, guard)
          syncStatus()
        }
      }).catch(() => {
        syncStatus('团队进度同步尚未确认。本机已保留执行记录，下一次进度变化时会再次同步。')
      }).finally(() => {
        syncing = undefined
        if (changed) report()
      })
    }
    const execution = new CollaborationExecution(record, {
      worker, workspaces, team, ownerId: authority.ownerId, projectId: authority.projectId,
      bind: item => this.bind(item, run.cwd), sendText: input => sendCollaborationText({ ...input, key: this.key }),
      neverAdmitted: commandId => this.store.neverAdmitted(commandId),
      assertCurrent: guard,
      save: command => { this.store.save(record, command); report() },
      notify: () => { host.notify(authority.cwd) },
      settle: async state => {
        await syncing
        if (ticket) await releaseCollaborationTeam(profile, ticket, run.id, guard, state)
      },
      deliver: async (commandId, verifyWorkspace) => {
        if (!ticket) throw new DaemonError('E_DENIED', '没有团队任务交付授权。')
        await syncing
        await deliverCollaborationTeamRun(profile, ticket, run.id, run, commandId, guard, verifyWorkspace)
      },
    })
    this.attached.set(run.id, execution)
    for (const [id, previous] of this.attached) {
      if (this.attached.size <= 8) break
      if (id !== run.id && !previous.busy && ['completed', 'stopped', 'failed'].includes(previous.record.run.status)) {
        this.attached.delete(id)
        await previous.shutdown()
      }
    }
    return execution
  }

  activityCount(): number {
    return this.opening.size + [...this.attached.values()].filter(execution => execution.busy).length
  }

  ownsWorkspace(within: (path: string) => boolean): boolean {
    return [...this.attached.values()].some(execution => execution.busy && within(execution.record.run.cwd))
  }

  async shutdown(): Promise<void> {
    this.closed = true
    this.unsubscribe()
    await Promise.allSettled([...this.opening.values(), ...[...this.attached.values()].map(execution => execution.shutdown())])
    this.attached.clear()
  }
}

import { runtimeBodies } from '../../../../shared/daemon-runtime'
import { isCollaborationApi, validCollaborationFiles } from '../../../../shared/collaboration-api-models'
import type { CollaborationControl, CollaborationRun, CollaborationStart } from '../../../../shared/model-collaboration'
import type { ConversationAuthority } from '../../../../shared/conversation/desktop'
import { DaemonError } from '../../../platform/errors'
import { DesktopTeamError } from '../../../services/team-platform/types'
import { profileData } from '../../../platform/storage-paths'
import { directoryIdentity, pathKey } from '../../../services/private-conversations/files'
import { teamDigest } from '../../../services/model-collaboration/team-source'
import { readTeamClaim, teamIntent } from '../../../services/model-collaboration/team-record'
import type { WorkcopyUseRegistry } from '../../../services/workcopy-use/registry'
import type { ConversationDriverRegistry } from '../../../services/conversation/providers/registry'
import { loadDriverFingerprintKey } from '../../../services/conversation/providers/core/catalog'
import type { ConversationRuntime } from '../conversation'
import { active } from './graph'
import { CollaborationExecution } from './execution'
import { assertPersonalAccess, personalAuthority } from './personal'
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
      source: undefined, diff: undefined, retired: undefined, goal: run.goal.slice(0, 200),
      plan: { ...run.plan, steps: run.plan.steps.map(step => ({ ...step, instruction: '' })) },
    }),
    items: run.items.map(item => ({
      ...item,
      ...(interrupted && active(item) && { status: 'unknown' as const }),
      ...(compact && { instruction: '', messages: [], history: [], output: undefined, diff: undefined, question: undefined,
        observation: undefined, instance: undefined, decision: undefined, preparedInput: undefined }),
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
    if (input.personal && input.team) throw new DaemonError('E_DENIED', '个人任务与团队任务的执行身份冲突。')
    const scope = digest([authority.ownerId, authority.projectId, authority.spaceId, input.team ?? input.personal, ticket])
    if (input.personal) assertPersonalAccess(profile, input.personal)
    const observing = method === 'runtime.collaborationList' ||
      ('action' in input && !('stepId' in input && input.stepId) && (input.action === 'stop' || input.action === 'reconcile'))
    if (input.team && ticket) await assertCollaborationTeamAccess(profile, ticket, authority.cwd, input.team, guard, observing)
    guard()
    const read = (id: string, compact = false): CollaborationRun => {
      const record = this.store.read(scope, id)
      if (ticket && record.run.requiresClaim && !record.run.executionId && (!compact || !record.released)) {
        // Older records and interrupted claims can predate the first saved progress update.
        try {
          const intent = teamIntent(profile, ticket, id)
          const receipt = intent && readTeamClaim(profile, intent)
          if (receipt) {
            record.run.executionId = receipt.executionId
            record.run.generation = receipt.generation
            record.run.predecessorExecutionId = intent.claim?.predecessorExecutionId ?? undefined
          }
        } catch { /* Retain access to the local record while the claim is unconfirmed. */ }
      }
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
      if (Boolean(start.team) !== Boolean(start.expectation) || Boolean(start.personal) !== Boolean(start.personalInput)
        || start.personal && start.source) {
        throw new DaemonError('E_CONFLICT', '请重新核对任务阶段和已采用材料版本。')
      }
      const intent = ticket ? teamIntent(profile, ticket, commandId) : undefined
      if (ticket && intent?.requestDigest !== teamDigest(start)) {
        throw new DaemonError('E_CONFLICT', '团队任务的目标或分工已经变化。')
      }
      this.verifySource(start, authority)
      const record = newRecord(start, scope, ticket)
      if (start.personal) {
        if (this.store.personalActive(start.personal, commandId)) throw new DaemonError('E_CONFLICT', '本机任务已有运行，请先查看原记录。')
        record.personalDigest = personalAuthority(profile, start.personal, record.run).digest
      }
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
        record.run.predecessorExecutionId = intent.claim?.predecessorExecutionId ?? intent.observation?.predecessorExecutionId ?? undefined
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
    if (control.personal && !['stop', 'reconcile'].includes(control.action) && this.store.personalActive(control.personal, control.runId)) {
      throw new DaemonError('E_CONFLICT', '当前任务已有其他运行，请先核对原执行。')
    }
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
    if (control.action === 'sync') {
      const intent = ticket && teamIntent(profile, ticket, record.run.id)
      const claim = intent && readTeamClaim(profile, intent)
      if (!claim || claim.executionId !== record.run.executionId || claim.generation !== record.run.generation ||
          !record.run.syncError || record.pendingAction || record.stopped) {
        throw new DaemonError('E_CONFLICT', '仅可同步原团队执行的未确认进度。')
      }
    }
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
    if (current) {
      if (!current.observingTeam || !control || control.action === 'stop' || control.action === 'reconcile') return Promise.resolve(current)
      if (current.busy) throw new DaemonError('E_CONFLICT', '正在核对原协作，请等待原回合结束。')
      this.attached.delete(id)
      void current.shutdown()
    }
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
    const personal = run.personal && !cleanupOnly ? personalAuthority(profile, run.personal, run, record.personalDigest) : undefined
    if (ticket && run.team && !cleanupOnly && control?.action !== 'reconcile') {
      team = await resolveCollaborationTeamRun(profile, ticket, authority.cwd, run.team, run.plan, run.id, guard)
    }
    guard()
    let syncing: Promise<void> | undefined
    let changed = false
    let disposed = false
    let retry: ReturnType<typeof setTimeout> | undefined
    let delay = 2000
    const reporting = () => !disposed && !this.closed && !record.released && !record.pendingAction && !record.stopped
    const syncStatus = (error?: string): void => {
      if (!reporting() || run.syncError === error) return
      run.syncError = error
      this.store.save(record)
      host.notify(authority.cwd)
    }
    const report = (observeOnly = false): void => {
      clearTimeout(retry)
      if (!ticket || !team?.executionId || !reporting()) return
      changed = true
      if (syncing) return
      syncing = Promise.resolve().then(async () => {
        while (changed && reporting()) {
          changed = false
          const result = await reportCollaborationTeamRun(profile, ticket, run, guard, observeOnly)
          observeOnly = false
          delay = 2000
          syncStatus(result === 'pending' ? '团队尚未收到最新进度，确认后可重新同步。' : undefined)
        }
      }).catch(error => {
        if (!reporting()) return
        const transport = error instanceof DesktopTeamError ? error.transport : undefined
        if (!transport || !['network', 'timeout'].includes(transport.reason)) {
          syncStatus('团队进度未确认，请核对当前任务和设备的执行权。')
          return
        }
        // An interrupted POST may already be committed. Only observe it until an explicit retry or new progress.
        const inspect = observeOnly || transport.method === 'POST'
        syncStatus('本机已保存进度，恢复连接后自动核对。')
        retry = setTimeout(() => report(inspect), delay)
        retry.unref()
        delay = Math.min(delay * 2, 30_000)
      }).finally(() => {
        syncing = undefined
        if (changed) report()
      })
    }
    const execution = new CollaborationExecution(record, {
      worker, workspaces, team, personal, ownerId: authority.ownerId, projectId: authority.projectId,
      bind: item => this.bind(item, run.cwd), sendText: input => sendCollaborationText({ ...input, key: this.key }),
      neverAdmitted: commandId => this.store.neverAdmitted(commandId),
      assertCurrent: guard,
      save: command => {
        if (team?.executionId) {
          run.executionId = team.executionId
          run.generation = team.generation
        }
        this.store.save(record, command)
        report()
      },
      notify: () => { host.notify(authority.cwd) },
      dispose: () => {
        disposed = true
        clearTimeout(retry)
      },
      settle: async state => {
        await syncing
        if (ticket) await releaseCollaborationTeam(profile, ticket, run.id, guard, state)
      },
      deliver: async (commandId, verifyWorkspace) => {
        if (!ticket) throw new DaemonError('E_DENIED', '没有团队任务交付授权。')
        await syncing
        return deliverCollaborationTeamRun(profile, ticket, run.id, run, commandId, guard, verifyWorkspace)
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

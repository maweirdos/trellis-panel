import { createHash } from 'node:crypto'
import type { CruxSnapshot } from '../../../src/shared/crux'
import { taskInputCanonical } from '../../../src/shared/team-canonical'
import type { TeamDevice } from '../../../src/shared/team-platform'
import { teamTaskIdentity, type TeamTaskRef } from '../../../src/shared/team-task-execution'
import {
  teamRemoteRuntimeBindingSchema, teamRemoteRuntimeInputSchema, teamRemoteRuntimeOperationSchema,
  teamRemoteRuntimeTargetSchema, teamRemoteRuntimeViewSchema, type TeamRemoteRuntimeInput,
  type TeamRemoteRuntimeOperation, type TeamRemoteRuntimeRequest, type TeamRemoteRuntimeTarget, type TeamRemoteRuntimeView,
} from '../../../src/shared/team-remote-runtime'
import type { CruxWorkspaceHost } from './crux-workspace'
import { TeamServiceError } from './errors'
import { createStoredDecoder } from './stored-decoder'
import type { StorePrincipal } from './store-types'
import { taskProgressFence } from './task-progress'

type Host = Pick<CruxWorkspaceHost, 'transaction' | 'identity' | 'mutation' | 'get' | 'all' | 'run'> & {
  runtimeFence(principal: StorePrincipal, task: TeamTaskRef): string | null
  device(deviceId: string): TeamDevice | undefined
}
type Context = TeamRemoteRuntimeInput & { scope: string; fence: string | null; now: number }
type Request<K extends TeamRemoteRuntimeRequest['kind']> = Extract<TeamRemoteRuntimeRequest, { kind: K }>
const pendingMs = 2 * 60_000
const decode = createStoredDecoder('Stored runtime binding or operation is invalid')
const targetRecord = teamRemoteRuntimeTargetSchema.omit({ available: true, online: true })
const inflight = "json_extract(recordJson,'$.status') IN ('pending','claimed')"

function conflict(message: string): never {
  throw new TeamServiceError('RUNTIME_CONFLICT', message, 409)
}
function forbidden(): never {
  throw new TeamServiceError('RUNTIME_FORBIDDEN', 'Original paired device and current task authority required', 403)
}

/** Every transition runs synchronously on the existing team writer. Only the executor observes processes. */
export class TeamRemoteRuntime {
  constructor(private readonly host: Host) {}

  invalidate(projectId: string, taskId: string): void {
    this.host.run('UPDATE team_runtime_bindings SET released=1 WHERE projectId=? AND taskId=? AND released=0', projectId, taskId)
  }

  reconcileWorkspace(projectId: string, before: CruxSnapshot, after: CruxSnapshot): void {
    // A subsequent restoration of space access must not revive an old binding.
    const rows = this.host.all('SELECT DISTINCT taskId FROM team_runtime_bindings WHERE projectId=? AND released=0', projectId)
    for (const { taskId } of rows) {
      const old = before.tasks.find(item => item.id === taskId)
      const task = after.tasks.find(item => item.id === taskId)
      const space = after.spaces.find(item => item.id === task?.spaceId)
      const handler = task?.workflow ? task.workflow.handlerId : task?.assigneeIds[0]
      if (!old || !task || !space || !handler || !space.memberIds.includes(handler) || space.archived ||
        old.createdAt !== task.createdAt || old.assigneeGeneration !== task.assigneeGeneration ||
        taskProgressFence(this.host, projectId, old).fence !== taskProgressFence(this.host, projectId, task).fence) {
        this.invalidate(projectId, String(taskId))
      }
    }
  }

  private context(principal: StorePrincipal, input: TeamRemoteRuntimeInput): Context {
    const { task, actorId, deviceId, epoch } = input
    if (principal.actor.kind !== 'device' || principal.person.userId !== actorId ||
      principal.deviceId !== deviceId || principal.projectId !== task.projectId) forbidden()
    if (this.host.identity().epoch !== epoch) conflict('Service epoch changed')
    const fence = this.host.runtimeFence(principal, task)
    const scope = createHash('sha256').update(JSON.stringify([teamTaskIdentity(task), epoch, actorId])).digest('hex')
    return { ...input, scope, fence, now: Date.now() }
  }

  private device(ctx: Context, deviceId: string) {
    const peer = this.host.device(deviceId)
    if (peer?.status === 'active' && peer.projectId === ctx.task.projectId && peer.ownerId === ctx.actorId) return peer
    return undefined
  }

  private targets(ctx: Context): TeamRemoteRuntimeTarget[] {
    const rows = this.host.all(`SELECT bindingJson,deviceId,revision,observationJson,observedAt,fence
      FROM team_runtime_bindings WHERE scope=? AND released=0 ORDER BY bindingId LIMIT 65`, ctx.scope)
    return rows.map(row => {
      const binding = decode(teamRemoteRuntimeBindingSchema, row.bindingJson)
      const target = decode(targetRecord, {
        ...binding, deviceId: row.deviceId, revision: row.revision, observedAt: row.observedAt,
        observation: decode(targetRecord.shape.observation, row.observationJson),
      })
      const peer = this.device(ctx, target.deviceId)
      return { ...target, deviceName: peer?.deviceName, online: peer?.online ?? false, available: !!peer && !!ctx.fence && ctx.fence === row.fence }
    })
  }

  private bind(ctx: Context, request: Request<'bind'>): void {
    if (!ctx.fence) forbidden()
    const { binding, observation } = request
    const targets = this.targets(ctx)
    const previous = this.host.get('SELECT bindingJson FROM team_runtime_bindings WHERE bindingId=?', binding.bindingId)
    if (previous) {
      const target = targets.find(item => item.bindingId === binding.bindingId)
      if (!target?.available || target.deviceId !== ctx.deviceId ||
        taskInputCanonical(decode(teamRemoteRuntimeBindingSchema, previous.bindingJson)) !== taskInputCanonical(binding)) {
        conflict('A changed or released binding requires a new identity')
      }
      // An acknowledgement retry cannot overwrite a later observation.
      return
    }
    if (targets.length >= 64) throw new TeamServiceError('CAPACITY_EXCEEDED', 'Release an existing runtime binding first', 409)
    this.host.run(`INSERT INTO team_runtime_bindings(bindingId,scope,projectId,taskId,deviceId,fence,bindingJson,observationJson,observedAt)
      VALUES(?,?,?,?,?,?,?,?,?)`, binding.bindingId, ctx.scope, ctx.task.projectId, ctx.task.taskId, ctx.deviceId,
    ctx.fence, JSON.stringify(binding), JSON.stringify(observation), ctx.now)
  }

  private unbind(ctx: Context, request: Request<'unbind'>): void {
    const row = this.host.get('SELECT bindingJson FROM team_runtime_bindings WHERE scope=? AND deviceId=? AND bindingId=?',
      ctx.scope, ctx.deviceId, request.bindingId)
    if (!row || decode(teamRemoteRuntimeBindingSchema, row.bindingJson).generation !== request.generation) forbidden()
    this.host.run('UPDATE team_runtime_bindings SET released=1 WHERE bindingId=?', request.bindingId)
  }

  private save(ctx: Context, operation: TeamRemoteRuntimeOperation): void {
    this.host.run('UPDATE team_runtime_operations SET recordJson=? WHERE scope=? AND commandId=?',
      JSON.stringify(operation), ctx.scope, operation.commandId)
  }

  private enqueue(ctx: Context, request: Request<'request'>): void {
    const target = this.targets(ctx).find(item => item.bindingId === request.bindingId)
    if (!target?.available || target.deviceId === ctx.deviceId || target.deviceId !== request.targetDeviceId) forbidden()
    if (target.generation !== request.generation || target.revision !== request.expectedRevision ||
      target.observation.runId !== request.expectedRunId) conflict('Observed execution generation or instance changed')
    if (request.action !== 'inspect') {
      const { state, runId } = target.observation
      const last = this.host.get(`SELECT recordJson FROM team_runtime_operations WHERE bindingId=?
        AND json_extract(recordJson,'$.status') IN ('unknown','completed','failed') ORDER BY rowid DESC LIMIT 1`, target.bindingId)
      const canStart = ['idle', 'stopped', 'failed'].includes(state)
      const canStop = !!runId && ['running', 'ready', 'starting'].includes(state)
      if (!target.online || ctx.now - target.observedAt >= pendingMs ||
        last && decode(teamRemoteRuntimeOperationSchema, last.recordJson).status === 'unknown' ||
        !(request.action === 'start' ? canStart : canStop)) {
        throw new TeamServiceError('RUNTIME_INSPECT_REQUIRED', 'Inspect the current device and instance first', 409)
      }
    }
    const row = this.host.get(`SELECT recordJson FROM team_runtime_operations WHERE bindingId=? AND ${inflight}`, target.bindingId)
    if (row) {
      const prior = decode(teamRemoteRuntimeOperationSchema, row.recordJson)
      if (prior.status === 'claimed' || (prior.expiresAt > ctx.now && this.device(ctx, prior.requesterDeviceId))) {
        conflict('Reconcile the existing operation first')
      }
      this.save(ctx, { ...prior, status: 'expired', updatedAt: ctx.now })
    }
    const { kind: _kind, ...intent } = request
    const operation: TeamRemoteRuntimeOperation = {
      ...intent, requesterDeviceId: ctx.deviceId, status: 'pending', createdAt: ctx.now,
      updatedAt: ctx.now, expiresAt: ctx.now + pendingMs, observation: null,
    }
    this.host.run(`INSERT INTO team_runtime_operations(scope,commandId,bindingId,requesterDeviceId,targetDeviceId,recordJson)
      VALUES(?,?,?,?,?,?)`, ctx.scope, request.commandId, target.bindingId, ctx.deviceId, target.deviceId, JSON.stringify(operation))
  }

  private respond(ctx: Context, request: Request<'claim' | 'report'>): boolean {
    const row = this.host.get('SELECT recordJson FROM team_runtime_operations WHERE scope=? AND commandId=? AND targetDeviceId=?',
      ctx.scope, request.commandId, ctx.deviceId)
    if (!row) forbidden()
    const op = decode(teamRemoteRuntimeOperationSchema, row.recordJson)
    if (op.bindingId !== request.bindingId || op.generation !== request.generation || op.targetDeviceId !== ctx.deviceId) forbidden()
    if (request.kind === 'claim' && op.status !== 'pending') return false
    if (request.kind === 'report' && op.status === request.outcome && taskInputCanonical(op.observation) === taskInputCanonical(request.observation)) return false
    const target = this.targets(ctx).find(item => item.bindingId === op.bindingId)
    if (!target?.available || target.deviceId !== ctx.deviceId || target.generation !== op.generation ||
      target.revision !== op.expectedRevision || target.observation.runId !== op.expectedRunId) conflict('Binding or instance changed')
    if (op.status === 'pending' && (op.expiresAt <= ctx.now || !this.device(ctx, op.requesterDeviceId))) forbidden()
    if (request.kind === 'claim') {
      this.save(ctx, { ...op, status: 'claimed', updatedAt: ctx.now })
      return true
    }
    if (op.status !== 'claimed' && !(op.status === 'pending' && request.outcome === 'denied')) {
      conflict('Only a claimed operation can report an outcome')
    }
    const { observation, outcome } = request
    if (outcome === 'completed') {
      if (op.action === 'start' && !['starting', 'running', 'ready'].includes(observation.state)) conflict('Start requires a live instance')
      if (op.action === 'stop' && (!['idle', 'stopped'].includes(observation.state) ||
        observation.runId && observation.runId !== op.expectedRunId)) conflict('Stop must verify the original instance')
    }
    this.save(ctx, { ...op, status: outcome, observation, updatedAt: ctx.now })
    // A refusal cannot refresh a stale observation or publish any new process facts.
    if (outcome === 'denied' && taskInputCanonical(observation) !== taskInputCanonical(target.observation)) {
      conflict('A denied request must retain the previous observation')
    }
    this.host.run(`UPDATE team_runtime_bindings SET revision=revision+1,observationJson=?,observedAt=? WHERE bindingId=?`,
      JSON.stringify(observation), outcome === 'denied' ? target.observedAt : ctx.now, op.bindingId)
    return false
  }

  private view(ctx: Context, granted = false): TeamRemoteRuntimeView {
    const { task, actorId, epoch, deviceId, request } = ctx
    const targets = this.targets(ctx)
    const commandId = 'commandId' in request && request.commandId
    const rows = this.host.all(`SELECT recordJson FROM team_runtime_operations
      WHERE scope=? AND (requesterDeviceId=? OR targetDeviceId=?)
      ${commandId ? 'AND commandId=?' : ''}
      ORDER BY (${inflight}) DESC,json_extract(recordJson,'$.updatedAt') DESC,rowid DESC LIMIT 128`,
    ctx.scope, deviceId, deviceId, ...(commandId ? [commandId] : []))
    const operations = rows.map(row => {
      const op = decode(teamRemoteRuntimeOperationSchema, row.recordJson)
      if (op.status === 'pending' || op.status === 'claimed') {
        const available = targets.some(item => item.bindingId === op.bindingId && item.available)
        const requester = this.device(ctx, op.requesterDeviceId)
        if (op.status === 'pending' && (!available || !requester || op.expiresAt <= ctx.now)) return { ...op, status: 'expired' as const }
        if (!available) return { ...op, status: 'unknown' as const }
        if (!requester) return { ...op, requesterRevoked: true as const }
      }
      return op
    })
    return teamRemoteRuntimeViewSchema.parse({ task, actorId, epoch, deviceId, targets, operations, granted, serverTime: ctx.now })
  }

  dispatch(principal: StorePrincipal, raw: unknown): TeamRemoteRuntimeView {
    const input = teamRemoteRuntimeInputSchema.parse(raw)
    const { request } = input
    if (request.kind === 'request') {
      // Keep command identity in the shared ledger. A duplicate reads current status and never grants execution.
      this.host.mutation(principal.actor, request.commandId, 'remoteRuntime', input,
        current => { this.context(current, input) }, current => {
          this.enqueue(this.context(current, input), request)
          return { commandId: request.commandId }
        })
      return this.view(this.context(principal, input))
    }
    if (request.kind === 'read') return this.view(this.context(principal, input))
    return this.host.transaction(() => {
      const ctx = this.context(principal, input)
      if (request.kind === 'bind') this.bind(ctx, request)
      else if (request.kind === 'unbind') this.unbind(ctx, request)
      else return this.view(ctx, this.respond(ctx, request))
      return this.view(ctx)
    })
  }
}

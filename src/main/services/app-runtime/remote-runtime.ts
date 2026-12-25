import { randomUUID } from 'node:crypto'
import { cruxStableWorkspaceGeneration, cruxWorkspaceStatus } from '@main/services/crux/connection-service'
import { hash } from '@main/services/private-conversations/files'
import { withDesktopTeamService } from '@main/services/team-desktop'
import { resolveWorkcopy } from '@main/services/workcopy-use'
import { IpcErrorCode, ipcFail } from '@shared/ipc-errors'
import type { TaskRemoteRuntimeInput, TaskRemoteRuntimeResult, TaskRemoteRuntimeState } from '@shared/task-remote-runtime'
import type { TeamRemoteRuntimeRequest, TeamRemoteRuntimeView } from '@shared/team-remote-runtime'
import type { ApplicationRuntime } from './lib/controller'
import { remoteRuntimeContext } from './remote-runtime-context'
import { executeRemoteRequest, inspectReceiver, observeRemoteApp, remoteAppPlans, type RemoteReview } from './remote-runtime-execution'
import { remoteRuntimeStore, type RemoteReceipts } from './remote-runtime-store'
import type { ApplicationTaskContextResolver } from './task-services'
import { AppRuntimeError } from './types'

const conflict = (message: string) => new AppRuntimeError(message, IpcErrorCode.Conflict)
const digest = (...values: unknown[]) => hash(JSON.stringify(values))

function failure(error: unknown) {
  if (error instanceof AppRuntimeError) return ipcFail(error.code, error.message)
  const code = error instanceof Error && 'code' in error ? error.code : null
  if (['FORBIDDEN', 'RUNTIME_FORBIDDEN', 'EXECUTION_FORBIDDEN', 'UNAUTHORIZED', 'ACCESS_LOCKED', 'BINDING_CHANGED', IpcErrorCode.Denied].includes(String(code))) {
    return ipcFail(IpcErrorCode.Denied, '设备或任务授权已失效，请核对原账号。')
  }
  if (code === 'RUNTIME_INSPECT_REQUIRED') return ipcFail(IpcErrorCode.Conflict, '请先核对远程实例。')
  if (code === 'NOT_FOUND' || code === 'INVALID_RESPONSE') {
    return ipcFail(IpcErrorCode.Unavailable, '团队服务暂不支持远程运行。')
  }
  return ipcFail(IpcErrorCode.Io, '连接或任务状态待核对，请刷新原操作。')
}

function retain(view: TeamRemoteRuntimeView, data: RemoteReceipts): void {
  const byId = new Map(data.operations.map(item => [item.commandId, item]))
  for (const row of view.operations) {
    byId.set(row.commandId, row)
    if (row.commandId === data.pending?.commandId) {
      const pending = data.pending
      if (row.requesterDeviceId !== view.deviceId || row.action !== pending.action || row.bindingId !== pending.bindingId ||
        row.targetDeviceId !== pending.targetDeviceId || row.expectedRunId !== pending.expectedRunId ||
        row.generation !== pending.generation || row.expectedRevision !== pending.expectedRevision) throw conflict('操作回执不匹配。')
      delete data.pending
    }
  }
  data.operations = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 128)
}

export function createRemoteRuntime(runtime: ApplicationRuntime, resolveContext: ApplicationTaskContextResolver) {
  const busy = new Set<string>()
  const receivers = new Map<string, () => boolean>()

  return async function run(input: TaskRemoteRuntimeInput, review: RemoteReview): Promise<TaskRemoteRuntimeResult> {
    const { query, expected, operation } = input
    const generation = cruxStableWorkspaceGeneration()
    const current = () => review.current() && generation === cruxStableWorkspaceGeneration()
    const context = await cruxWorkspaceStatus()
    const { connectionId, actorId, projectId, instanceId, epoch } = context
    if (!current() || context.key !== query.workspaceKey || !connectionId || !projectId || !actorId || !instanceId || !epoch) {
      return ipcFail(IpcErrorCode.Denied, '请打开原团队任务。')
    }
    const connection = await withDesktopTeamService(async service =>
      (await service.connections()).find(item => item.connectionId === connectionId), 'passive')
    if (!current() || !connection || connection.ownerId !== actorId || connection.projectId !== projectId ||
      connection.origin !== context.origin) return ipcFail(IpcErrorCode.Denied, '原账号或连接已变化。')
    const { deviceId, deviceName } = connection
    const key = digest(connectionId, actorId, deviceId, projectId, instanceId, epoch, query, expected)
    const store = remoteRuntimeStore(key)
    const data = store.read()
    const receiver = data.receiver
    if (operation.kind === 'disable' && receiver?.bindingId === operation.bindingId) receivers.delete(receiver.bindingId)
    if (busy.has(key)) return ipcFail(IpcErrorCode.Busy, '原操作仍在处理，请稍后刷新。')
    busy.add(key)
    for (const [id, active] of receivers) if (!active()) receivers.delete(id)
    let plans: TaskRemoteRuntimeState['plans']
    const state = (serverTime = 0, targets: TaskRemoteRuntimeState['targets'] = []): TaskRemoteRuntimeState => ({
      deviceId, deviceName, serverTime, targets, plans, operations: data.operations, uncertain: data.pending?.commandId,
      receiver: data.receiver ? {
        bindingId: data.receiver.bindingId, appId: data.receiver.appId,
        enabled: !!receivers.get(data.receiver.bindingId)?.(),
      } : null,
    })
    const initial = JSON.stringify(data)
    try {
      if (context.state !== 'connected' || connection.state !== 'active' || connection.accessLocked) {
        throw new AppRuntimeError('原设备已离线或授权已失效。', IpcErrorCode.Denied)
      }
      const session = { connectionId, actorId, projectId, instanceId, epoch, generation }
      const source = await remoteRuntimeContext(input, session, resolveContext)
      const { task, resourceDigest } = source
      const send = async (request: TeamRemoteRuntimeRequest) => {
        if (!current()) throw conflict('原任务窗口已变化。')
        const view = await withDesktopTeamService(service =>
          service.remoteRuntime({ connectionId, task, epoch, actorId, deviceId, request }), 'passive')
        if (!current()) throw conflict('原任务窗口已变化。')
        return view
      }
      let view = await send({ kind: 'read' })
      retain(view, data)
      const bound = view.targets.find(target => target.deviceId === deviceId && target.bindingId === receiver?.bindingId)
      if (receiver && (!bound?.available || bound.workcopyDigest !== receiver.workcopyDigest ||
        bound.resourceDigest !== resourceDigest || bound.generation !== receiver.generation)) receivers.delete(receiver.bindingId)
      if (data.pending) retain(await send({ kind: 'read', commandId: data.pending.commandId }), data)
      if (initial !== JSON.stringify(data)) store.save(data)
      if (operation.kind === 'disable') {
        if (!receiver || operation.bindingId !== receiver.bindingId) throw conflict('请刷新本机接收状态。')
        if (bound) {
          view = await send({ kind: 'unbind', bindingId: receiver.bindingId, generation: receiver.generation })
        }
        delete data.receiver
      } else if (operation.kind === 'enable' || operation.kind === 'respond' || operation.kind === 'plans' || operation.kind === 'verify') {
        if (!('root' in source)) throw conflict('请打开原任务的执行副本。')
        const { root, development, workcopyDigest } = source
        const copy = resolveWorkcopy(root)
        const resolve = async () => {
          const latest = await remoteRuntimeContext(input, session, resolveContext)
          if (!current() || JSON.stringify(latest) !== JSON.stringify(source) || resolveWorkcopy(root).revision !== copy.revision) {
            throw conflict('原任务的授权或副本已变化。')
          }
        }
        const owner = {
          taskKey: source.taskKey, taskLabel: `${task.taskId} · 远程运行`, bindingId: development.contextId,
          attemptId: `${development.contextId}:${development.generation}`, contextRevision: `${development.generation}:${development.inputVersion}`,
        }
        const base = { runtime, root, owner, workcopyId: copy.id, resolve, send }
        if (operation.kind === 'respond') {
          const row = view.operations.find(item => item.commandId === operation.commandId && item.targetDeviceId === deviceId)
          if (!row || !receiver || !bound?.available || row.bindingId !== receiver.bindingId || row.generation !== receiver.generation ||
            receiver.resourceDigest !== resourceDigest || receiver.workcopyDigest !== workcopyDigest ||
            bound.workcopyDigest !== workcopyDigest || bound.resourceDigest !== resourceDigest) throw conflict('原请求或接收范围已变化。')
          const active = () => current() && (row.status === 'claimed' || !!receivers.get(receiver.bindingId)?.())
          if (!active()) throw conflict('本机接收已关闭，请解除原绑定。')
          view = await executeRemoteRequest({ ...base, receiver, current: active }, row, review, operation.accept, bound.observation)
        } else if (operation.kind === 'plans' || operation.kind === 'verify') {
          if (operation.kind === 'verify') {
            if (receiver) throw conflict('请先关闭原接收绑定。')
            const inspection = await runtime.inspectLaunch(root, operation.appId)
            if (inspection.workcopyId !== copy.id) throw conflict('实际启动目录属于其他副本。')
            await runtime.verifyEnvironment(root, operation.appId, inspection.app.definition.revision,
              operation.planId, actorId, review.confirmEnvironment, resolve)
          }
          plans = await remoteAppPlans(runtime, root, copy.id)
          await resolve()
        } else {
          if (receiver) throw conflict('请先关闭原接收绑定。')
          const inspection = await runtime.inspectLaunch(root, operation.appId)
          if (inspection.planId !== operation.planId || inspection.environment.id !== operation.checkId ||
            inspection.workcopyId !== copy.id || inspection.environment.status !== 'verified') {
            throw conflict('请先在本机核对当前应用环境。')
          }
          const binding = { bindingId: randomUUID(), generation: development.generation, resourceDigest, workcopyDigest }
          const local = { ...binding, appId: operation.appId, revision: inspection.app.definition.revision,
            planId: operation.planId, checkId: operation.checkId }
          if (!current() || !await review.confirm('enable', inspection.app, root, deviceName)) throw conflict('已取消接收。')
          await resolve()
          const executor = { ...base, receiver: local, current }
          const observation = observeRemoteApp(executor, await inspectReceiver(executor))
          if (observation.state === 'unknown') throw conflict('请先在运行中心核对原实例及引用。')
          data.receiver = local
          store.save(data)
          view = await send({ kind: 'bind', binding, observation })
          receivers.set(binding.bindingId, current)
        }
      } else if (operation.kind === 'request' || operation.kind === 'retry') {
        const pending = data.pending
        if (operation.kind === 'request' && pending) throw conflict('请先核对原操作。')
        if (operation.kind === 'retry' && pending && pending.commandId !== operation.commandId) throw conflict('请刷新原操作。')
        const request = operation.kind === 'request' ? { ...operation, commandId: randomUUID() } : pending
        if (request) {
          const target = view.targets.find(item => item.deviceId !== deviceId && item.deviceId === request.targetDeviceId &&
            item.bindingId === request.bindingId && item.generation === request.generation && item.resourceDigest === resourceDigest)
          if (!target || target.revision !== request.expectedRevision || target.observation.runId !== request.expectedRunId) {
            if (pending) { delete data.pending; store.save(data) }
            throw conflict('原接收设备或实例已变化，请重新核对。')
          }
          if (!target.available || !target.online || view.operations.some(item => item.bindingId === target.bindingId &&
            (item.status === 'pending' || item.status === 'claimed'))) throw conflict('设备离线或有操作待核对。')
          const last = data.operations.find(item => item.bindingId === target.bindingId)
          if (request.action !== 'inspect' && (view.serverTime - target.observedAt >= 120000 || last?.status === 'unknown')) {
            if (pending) { delete data.pending; store.save(data) }
            throw conflict('请先核对远程实例。')
          }
          data.pending = request
          store.save(data)
          try {
            view = await send(request)
          } catch (error) {
            if (error instanceof Error && 'outcomeUnknown' in error && error.outcomeUnknown === false) {
              delete data.pending
              store.save(data)
            }
            throw error
          }
        }
      }
      retain(view, data)
      if (initial !== JSON.stringify(data)) store.save(data)
      return { ok: true, state: state(view.serverTime, view.targets.filter(item => item.deviceId !== deviceId && item.resourceDigest === resourceDigest)) }
    } catch (error) {
      const result = failure(error)
      if (result.code === IpcErrorCode.Denied && receiver) receivers.delete(receiver.bindingId)
      return current() ? { ...result, state: state() } : result
    } finally {
      busy.delete(key)
    }
  }
}

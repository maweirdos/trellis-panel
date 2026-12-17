import type { ApplicationLaunchPreview, ApplicationSummary } from '../../../shared/app-runtime'
import type { RemoteAppPlan } from '../../../shared/task-remote-runtime'
import type {
  TeamRemoteRuntimeObservation, TeamRemoteRuntimeOperation, TeamRemoteRuntimeRequest, TeamRemoteRuntimeView,
} from '../../../shared/team-remote-runtime'
import { IpcErrorCode } from '../../../shared/ipc-errors'
import type { ApplicationRuntime } from './lib/controller'
import type { RemoteReceiver } from './remote-runtime-store'
import { AppRuntimeError, type ApplicationLaunchInspection, type ApplicationTaskReferenceOwner } from './types'

export type RemoteReview = {
  current(): boolean
  confirmEnvironment(inspection: ApplicationLaunchInspection): Promise<boolean>
  confirmStart(device: string, preview: ApplicationLaunchPreview): Promise<boolean>
  confirm(action: 'enable' | 'inspect' | 'stop', app: ApplicationSummary, root: string, device: string): Promise<boolean>
}
export type RemoteExecutor = {
  runtime: ApplicationRuntime
  root: string
  workcopyId: string
  owner: ApplicationTaskReferenceOwner
  receiver: RemoteReceiver
  current(): boolean
  resolve(): Promise<void>
  send(request: TeamRemoteRuntimeRequest): Promise<TeamRemoteRuntimeView>
}

function originalReference(executor: RemoteExecutor, app: ApplicationSummary) {
  const reference = app.serviceUses?.[0]
  const { owner } = executor
  return app.serviceUses?.length === 1 && reference && reference.disposition === 'created' && !reference.consumerRoot &&
    reference.taskKey === owner.taskKey && reference.bindingId === owner.bindingId &&
    reference.attemptId === owner.attemptId && reference.contextRevision === owner.contextRevision &&
    reference.workcopyId === executor.workcopyId && reference.coordination === 'ready' &&
    reference.checkId === executor.receiver.checkId && reference.runId === app.run?.id ? reference : undefined
}

export async function remoteAppPlans(runtime: ApplicationRuntime, root: string, workcopyId: string): Promise<RemoteAppPlan[]> {
  const listed = await runtime.list(root)
  if (!listed.ok) throw new AppRuntimeError(listed.error, listed.code)
  const plans: RemoteAppPlan[] = []
  for (const { definition } of listed.apps) {
    const plan: RemoteAppPlan = { appId: definition.id, name: definition.name, planId: '', checkId: null }
    try {
      const inspection = await runtime.inspectLaunch(root, definition.id)
      plan.planId = inspection.planId
      if (inspection.workcopyId !== workcopyId) plan.blocked = '启动目录属于其他副本'
      else if (inspection.environment.status === 'verified') plan.checkId = inspection.environment.id
      else if (!inspection.canVerify) plan.blocked = inspection.environment.reason ?? '请检查应用配置'
    } catch { plan.blocked = '启动配置不可用' }
    plans.push(plan)
  }
  return plans
}

/** No cwd, argv, environment, log text, URL or arbitrary app label crosses the team boundary. */
export function observeRemoteApp(executor: RemoteExecutor, app: ApplicationSummary): TeamRemoteRuntimeObservation {
  if (!app.run) return { state: app.canStart ? 'idle' : 'unknown', runId: null }
  if (app.processState === 'stopped' || app.processState === 'exited' || app.processState === 'failed') {
    return { state: app.processState === 'failed' ? 'failed' : 'stopped', runId: null }
  }
  if (!originalReference(executor, app) || app.processState !== 'running') return { state: 'unknown', runId: null }
  return {
    state: app.readiness.state === 'ready' && app.ports.every(port => port.state === 'owned') ? 'ready' : 'running',
    runId: app.run.id, ports: app.ports.filter(port => port.state === 'owned').map(port => port.port), route: 'unknown',
  }
}

export async function inspectReceiver(executor: RemoteExecutor) {
  const { receiver, runtime, root } = executor
  const inspection = await runtime.inspectLaunch(root, receiver.appId)
  if (inspection.planId !== receiver.planId || inspection.environment.id !== receiver.checkId ||
    inspection.environment.status !== 'verified' || inspection.workcopyId !== executor.workcopyId ||
    inspection.app.definition.revision !== receiver.revision ||
    !executor.current()) throw new AppRuntimeError('本机应用或环境已变化，请重新开启接收。', IpcErrorCode.Conflict)
  return inspection.app
}

export async function executeRemoteRequest(
  executor: RemoteExecutor, operation: TeamRemoteRuntimeOperation, review: RemoteReview, accept: boolean,
  published: TeamRemoteRuntimeObservation,
): Promise<TeamRemoteRuntimeView> {
  const { receiver, root, owner, runtime, send } = executor
  const { commandId, bindingId, generation, requesterDeviceId, expectedRunId } = operation
  const original = { commandId, bindingId, generation }
  const report = (outcome: 'completed' | 'failed' | 'denied' | 'unknown', observation: TeamRemoteRuntimeObservation) =>
    send({ kind: 'report', ...original, outcome, observation })
  const assertCurrent = () => {
    if (!executor.current() || !review.current()) throw new AppRuntimeError('本机接收已关闭。', IpcErrorCode.Denied)
  }
  const read = () => send({ kind: 'read', commandId })
  // A claim may have succeeded just before a crash or a lost response. Observation
  // is the only recoverable effect here, even if a new launch would be possible.
  if (operation.status === 'claimed') {
    const current = await runtime.get(root, receiver.appId)
    if (!current.ok) throw new AppRuntimeError(current.error, current.code)
    if (!accept || !await review.confirm('inspect', current.app, root, requesterDeviceId)) return read()
    await executor.resolve()
    assertCurrent()
    const latest = await runtime.get(root, receiver.appId)
    if (!latest.ok || current.app.run?.id !== latest.app.run?.id) return read()
    return report('unknown', observeRemoteApp(executor, latest.app))
  }
  if (operation.status !== 'pending') return read()
  if (!accept) return report('denied', published)
  const app = await inspectReceiver(executor)
  const before = observeRemoteApp(executor, app)
  if (operation.action !== 'inspect' && expectedRunId !== before.runId) return report('denied', published)
  let granted = false
  let attempted = false
  const checkGrant = (view: TeamRemoteRuntimeView) => {
    assertCurrent()
    const row = view.operations.find(item => item.commandId === commandId)
    const target = view.targets.find(item => item.bindingId === bindingId)
    if (!row || row.status !== 'claimed' || row.bindingId !== bindingId || row.generation !== generation ||
      row.requesterRevoked || row.expiresAt <= view.serverTime || !target?.available || target.deviceId !== view.deviceId ||
      target.generation !== generation || target.revision !== operation.expectedRevision || target.observation.runId !== expectedRunId ||
      target.resourceDigest !== receiver.resourceDigest || target.workcopyDigest !== receiver.workcopyDigest ||
      row.action !== operation.action || row.requesterDeviceId !== requesterDeviceId || row.targetDeviceId !== view.deviceId ||
      row.expectedRevision !== operation.expectedRevision || row.expectedRunId !== expectedRunId) {
      throw new AppRuntimeError('远程请求已失效。', IpcErrorCode.Conflict)
    }
  }
  async function revalidate() {
    await executor.resolve()
    if (granted) checkGrant(await read())
    assertCurrent()
  }
  async function claim(): Promise<boolean> {
    await revalidate()
    attempted = true
    const view = await send({ kind: 'claim', ...original, confirmed: true })
    if (!view.granted) return false
    checkGrant(view)
    granted = true
    return true
  }
  let completed = false
  try {
    assertCurrent()
    if (operation.action === 'start' && app.canStart && expectedRunId === null) {
      // The runtime prepares the actual command and serializes review with spawn.
      const result = await runtime.start(root, receiver.appId, {
        expectedRevision: receiver.revision, requireConfirmation: true, taskKey: owner.taskKey, taskOwner: owner,
        taskGuard: { workcopyId: executor.workcopyId, expectedPlanId: receiver.planId, expectedCheckId: receiver.checkId },
        assertCurrent: revalidate, isCurrent: executor.current,
        confirm: async preview => {
          assertCurrent()
          return await review.confirmStart(requesterDeviceId, preview) && await claim()
        },
      })
      completed = result.ok && result.disposition === 'started' && !!originalReference(executor, result.app)
    } else if (operation.action === 'stop') {
      const reference = originalReference(executor, app)
      if (expectedRunId && reference && app.canStop && await review.confirm('stop', app, root, requesterDeviceId) && await claim()) {
        completed = await runtime.sleepTaskReference(reference, true, revalidate) === 'stopped'
      }
    } else if (operation.action === 'inspect' && await review.confirm('inspect', app, root, requesterDeviceId)) {
      completed = await claim()
    }
  } catch (error) {
    if (!granted) throw error
  }
  if (attempted && !granted) return read()
  if (!granted) return report('denied', published)
  const after = observeRemoteApp(executor, await inspectReceiver(executor))
  if (after.state === 'unknown' || !completed && after.runId !== expectedRunId ||
    operation.action === 'start' && completed && !after.runId ||
    operation.action === 'stop' && completed && after.runId) return report('unknown', after)
  return report(completed ? 'completed' : 'failed', after)
}

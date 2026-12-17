import type { TeamRemoteRuntimeInput, TeamRemoteRuntimeView } from '../../../shared/team-remote-runtime'
import { sameTeamTaskRef } from '../../../shared/team-task-execution'
import { canonicalTeamJson } from './codec'
import { DesktopTeamError } from './types'

export function verifyRuntimeReply(input: TeamRemoteRuntimeInput, view: TeamRemoteRuntimeView): TeamRemoteRuntimeView {
  const { request, deviceId } = input
  function mismatch(): never {
    throw new DesktopTeamError('RECEIPT_MISMATCH', '远程运行回执与原任务、设备或操作不符。', request.kind !== 'read')
  }
  if (input.actorId !== view.actorId || input.epoch !== view.epoch || deviceId !== view.deviceId ||
    !sameTeamTaskRef(input.task, view.task) || (view.granted && request.kind !== 'claim') ||
    new Set(view.targets.map(item => item.bindingId)).size !== view.targets.length ||
    new Set(view.operations.map(item => item.commandId)).size !== view.operations.length ||
    view.operations.some(item => item.requesterDeviceId !== deviceId && item.targetDeviceId !== deviceId)) mismatch()
  if (request.kind === 'bind') {
    const target = view.targets.find(item => item.bindingId === request.binding.bindingId)
    if (!target || target.deviceId !== deviceId || target.generation !== request.binding.generation ||
      target.resourceDigest !== request.binding.resourceDigest || target.workcopyDigest !== request.binding.workcopyDigest) mismatch()
  } else if (request.kind === 'unbind') {
    if (view.targets.some(item => item.bindingId === request.bindingId)) mismatch()
  } else if (request.kind === 'read') {
    if (request.commandId && view.operations.some(item => item.commandId !== request.commandId)) mismatch()
  } else {
    const operation = view.operations.find(item => item.commandId === request.commandId)
    if (!operation || operation.bindingId !== request.bindingId || operation.generation !== request.generation) mismatch()
    if (request.kind === 'request') {
      if (operation.requesterDeviceId !== deviceId || operation.targetDeviceId !== request.targetDeviceId ||
        operation.action !== request.action || operation.expectedRunId !== request.expectedRunId ||
        operation.expectedRevision !== request.expectedRevision) mismatch()
    } else {
      if (operation.targetDeviceId !== deviceId) mismatch()
      if (request.kind === 'report' && (operation.status !== request.outcome ||
        canonicalTeamJson(operation.observation) !== canonicalTeamJson(request.observation))) mismatch()
      if (view.granted) {
        const target = view.targets.find(item => item.bindingId === operation.bindingId)
        if (operation.status !== 'claimed' || operation.expiresAt <= view.serverTime || !target?.available ||
          target.deviceId !== deviceId || target.generation !== operation.generation ||
          target.revision !== operation.expectedRevision || target.observation.runId !== operation.expectedRunId) mismatch()
      }
    }
  }
  return view
}

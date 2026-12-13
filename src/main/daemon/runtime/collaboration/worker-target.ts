import type { CollaborationTarget } from '../../../../shared/model-collaboration'
import { DaemonError } from '../../../platform/errors'
import { commandPayloadDigest } from '../../../services/conversation/persistence/event-store'
import type { ConversationDriverDescriptor, ConversationDriverRegistration } from '../../../services/conversation/providers/registry'

export function targetConfiguration(registration: ConversationDriverRegistration, target: CollaborationTarget, write: boolean, cwd?: string): string {
  const configuration = registration.configurationKey?.(undefined, undefined, cwd)
  if (registration.instanceId !== target.instanceId || !configuration || !registration.ordinaryTaskAccess) {
    throw new DaemonError('E_UNAVAILABLE', '无法核对所选引擎的实例、配置或受限访问能力。')
  }
  if (write) {
    if (process.platform !== 'win32' || registration.executionAccess !== 'native-workspace-write' ||
      registration.delegatedWorktreeAccess !== 'native-workspace-write' || !registration.executionAdapterVersion ||
      !registration.reconcileOwnerClosure) {
      throw new DaemonError('E_UNAVAILABLE', '所选引擎无法在独立工作副本中受控写入并核对进程退出。')
    }
  } else if (registration.planningAccess !== 'native-read-only' && registration.ordinaryTaskAccess !== 'tools-disabled') {
    throw new DaemonError('E_UNAVAILABLE', '规划和评审需要原生只读或禁用工具的引擎。')
  }
  if (target.options?.length && !registration.turnModelOptions) {
    throw new DaemonError('E_UNAVAILABLE', '此引擎不能按回合指定所选模型参数。')
  }
  return commandPayloadDigest({
    target, write, configuration, driver: registration.driverKind, binding: registration.bindingKey?.(undefined, undefined, cwd),
    catalog: registration.catalogKey?.(undefined, cwd), access: registration.ordinaryTaskAccess,
    adapter: write ? registration.executionAdapterVersion : undefined,
  })
}

export function targetSource(registration: ConversationDriverRegistration, target: CollaborationTarget,
  descriptor: ConversationDriverDescriptor, cwd: string, access?: 'read-only' | 'workspace-write'): string {
  if (descriptor.provisional || descriptor.actions.chat.state !== 'verified' ||
    descriptor.configurationKey !== registration.configurationKey?.(undefined, undefined, cwd)) {
    throw new DaemonError('E_CONFLICT', '原引擎没有返回当前配置下可用的真实模型目录。')
  }
  if (descriptor.actions.cancel.state === 'unsupported' ||
    registration.ordinaryTaskAccess === 'native-read-only' && descriptor.actions.readOnly.state === 'unsupported' && !access ||
    access === 'workspace-write' && descriptor.actions.execution.state === 'unsupported' ||
    access === 'read-only' && registration.ordinaryTaskAccess === 'native-read-only' && descriptor.actions.readOnly.state !== 'verified') {
    throw new DaemonError('E_DENIED', '原生会话没有确认本次协作所需的权限或控制能力。')
  }
  const models = descriptor.models.filter(model => model.id === target.modelId)
  if (models.length !== 1 || models[0].providerId !== target.providerId) {
    throw new DaemonError('E_CONFLICT', '指定模型或来源已失效，或原生模型编号不唯一。')
  }
  for (const { id, value } of target.options ?? []) {
    const options = descriptor.options.filter(item => item.id === id && (item.modelId === undefined || item.modelId === target.modelId))
    const option = options.length === 1 ? options[0] : undefined
    if (!option?.turnSelectable || (typeof value === 'boolean'
      ? typeof option.current !== 'boolean' || option.choices.length !== 0
      : option.choices.filter(choice => choice.value === value).length !== 1)) {
      throw new DaemonError('E_CONFLICT', `模型参数 ${id} 没有唯一可用的指定值。`)
    }
  }
  return commandPayloadDigest([target.modelId, models[0].providerId, descriptor.protocolVersion, descriptor.version])
}

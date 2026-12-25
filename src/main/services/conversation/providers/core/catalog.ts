import { createHmac, randomBytes } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DaemonError } from '@main/platform/errors'
import { readBounded, writeExclusiveAtomic } from '@main/platform/files'
import { checkedDirectory } from '@main/services/private-conversations/files'
import type { ConversationDriverAction, ConversationDriverDescriptor, ConversationDriverEvidence } from '@shared/conversation/driverCatalog'
import type { DriverCapabilityContract } from './turn-config'

const temporaryFingerprintKey = randomBytes(32)
export type MutableDriverActions = Partial<Record<ConversationDriverAction, ConversationDriverEvidence>>
const actions: readonly ConversationDriverAction[] = [
  'chat', 'planning', 'execution', 'cancel', 'steer', 'resume', 'goal', 'goalPause',
  'compact', 'nativeSubthreads', 'modelSwitch', 'readOnly', 'toolApproval',
]

export function loadDriverFingerprintKey(protectedDirectory: string): Buffer {
  const file = join(checkedDirectory(protectedDirectory), 'conversation-driver-fingerprint.v1')
  const read = (): Buffer => {
    const entry = lstatSync(file)
    if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1) throw new DaemonError('E_DENIED', '原引擎配置凭据已被重定向。')
    const key = readBounded(file, 128)
    if (!/^[0-9a-f]{64}$/u.test(key)) throw new DaemonError('E_CONFLICT', '原引擎配置凭据无法核实。')
    return Buffer.from(key, 'hex')
  }
  try { return read() }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  try { writeExclusiveAtomic(file, randomBytes(32).toString('hex')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  return read()
}

export function driverConfigurationKey(values: unknown, fingerprintKey: Buffer = temporaryFingerprintKey): string {
  return createHmac('sha256', fingerprintKey).update(JSON.stringify(values)).digest('hex')
}

export function driverActionEvidence(
  overrides: Partial<ConversationDriverDescriptor['actions']>,
): ConversationDriverDescriptor['actions'] {
  const unknown: ConversationDriverEvidence = {
    state: 'unknown', source: 'native-handshake', detail: '当前实例尚未提供该操作的可核对证据。',
  }
  return Object.fromEntries(actions.map(action => [action, overrides[action] ?? unknown])) as Record<ConversationDriverAction, ConversationDriverEvidence>
}

export function hostUnsupported(detail: string): ConversationDriverEvidence {
  return { state: 'unsupported', source: 'host-policy', detail }
}

/**
 * 将驱动注册表声明的静态宿主能力（host-policy）叠加到非预览描述符上。
 * 仅补齐当前为 `unknown` 的静态宿主能力（不覆盖已显式判定的 `verified` / `unsupported`），
 * 且 `toolApproval` 仅对普通个人工作区（非只读/受控规划任务）生效，保留跨目录丢弃动态证据的边界。
 */
export function applyRegistrationHostCapabilities(
  descriptor: ConversationDriverDescriptor,
  capabilities: DriverCapabilityContract | undefined,
  options: { readonly ordinaryTask: boolean; readonly ownerScope?: string },
): ConversationDriverDescriptor {
  if (descriptor.provisional || !capabilities) return descriptor
  const updates: MutableDriverActions = {}
  if (!options.ordinaryTask && !options.ownerScope && capabilities.personalToolApproval
    && descriptor.actions.toolApproval.state === 'unknown') {
    updates.toolApproval = {
      state: 'verified',
      source: 'host-policy',
      detail: '该驱动在个人工作区已接入宿主工具权限审批桥接。',
    }
  }
  if (capabilities.steer && descriptor.actions.steer.state === 'unknown') {
    updates.steer = {
      state: 'verified',
      source: 'host-policy',
      detail: '该驱动支持在运行中将补充消息直接注入当前原生回合。',
    }
  }
  if (!Object.keys(updates).length) return descriptor
  return {
    ...descriptor,
    actions: { ...descriptor.actions, ...updates },
  }
}

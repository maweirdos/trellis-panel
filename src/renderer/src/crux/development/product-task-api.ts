import type { ProductTaskApi, ProductTaskResults } from '@shared/product-task-entry'
import type { TaskInputRead } from '@shared/team-task-inputs'
import { api, hasIpc } from '../../api'

/**
 * 返回兼容期的 productTask IPC 客户端；无 IPC 或不存在该通道时返回 null。
 */
export function productTaskApi(): ProductTaskApi | null {
  return hasIpc && api && Object.hasOwn(api, 'productTask') && api.productTask ? api.productTask : null
}

export function previousExecutionReason(result: ProductTaskResults | null, inputs?: TaskInputRead | null): string | undefined {
  if (!result?.executionId) return
  const original = result.inputBundle, current = inputs?.current
  const reason = result.device?.reason
  if (reason === 'inputs-changed' || reason === 'task-basis-changed' || inputs && original !== undefined &&
    (original?.bundleId !== current?.bundleId || original?.digest !== current?.digest || original?.revision !== current?.revision)) {
    return '本轮要求已更新，请按新要求继续。'
  }
  if (reason && !result.device?.current) return '原执行已失去交付权限，请核对当前处理人和执行设备。'
}

export function testHandoffBlocker(result: ProductTaskResults | null, inputs?: TaskInputRead | null): string | undefined {
  const reason = previousExecutionReason(result, inputs)
  if (reason) return reason
  if (result?.executionId && (result.canHandOff === false || !result.finalized && !result.canFinish)) {
    return '请由原执行人在执行设备上完成本轮交付。'
  }
}

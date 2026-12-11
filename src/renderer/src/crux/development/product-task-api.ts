import type { ProductTaskApi } from '@shared/product-task-entry'
import { api, hasIpc } from '../../api'

/**
 * 返回兼容期的 productTask IPC 客户端；无 IPC 或不存在该通道时返回 null。
 */
export function productTaskApi(): ProductTaskApi | null {
  return hasIpc && api && Object.hasOwn(api, 'productTask') && api.productTask ? api.productTask : null
}

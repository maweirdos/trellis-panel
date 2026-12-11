import type { TaskExecutionApi } from '@shared/task-execution-session'
import { api, hasIpc } from '../../api'

/**
 * 返回桌面端 TaskExecution IPC 接口；在浏览器预览 / team-web 等无 IPC 环境下安全降级为 null。
 * 必须使用 Object.hasOwn 检查，避免在 team-web Proxy 上触发未知属性访问异常。
 */
export function taskExecutionApi(): TaskExecutionApi | null {
  if (!hasIpc || !api) return null
  if (!Object.hasOwn(api, 'taskExecution')) return null
  return api.taskExecution ?? null
}

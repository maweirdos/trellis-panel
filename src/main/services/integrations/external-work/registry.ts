import type {
  ExternalWorkData,
  ExternalWorkParsedRequest
} from '../../../../shared/external-work'
import { IpcErrorCode } from '../../../../shared/ipc-errors'
import type { ProviderId } from '../../../../shared/integrations'
import type { ResolvedConnection } from '../types'
import { ExternalWorkError, type TaskTrackerPort } from './types'

/**
 * 后端外部任务源插件注册表（零厂商硬编码）。
 * 新增任务源（如禅道 ZenTao、GitLab Issues）只需实现 TaskTrackerPort 并调用 register()。
 */
export class TaskTrackerRegistry {
  private readonly plugins = new Map<ProviderId, TaskTrackerPort>()

  register(plugin: TaskTrackerPort): void {
    this.plugins.set(plugin.providerId, plugin)
  }

  has(providerId: ProviderId): boolean {
    return this.plugins.has(providerId)
  }

  supportedProviders(): ProviderId[] {
    return [...this.plugins.keys()]
  }

  get(providerId: ProviderId): TaskTrackerPort {
    const plugin = this.plugins.get(providerId)
    if (!plugin) {
      throw new ExternalWorkError(
        IpcErrorCode.Unavailable,
        `任务源插件「${providerId}」尚未安装，无法执行外部任务操作。`
      )
    }
    return plugin
  }

  capabilities(connection: ResolvedConnection, signal?: AbortSignal): Promise<ExternalWorkData<'capabilities'>> {
    return this.get(connection.public.providerId).capabilities(connection, signal)
  }

  projects(connection: ResolvedConnection, signal?: AbortSignal): Promise<ExternalWorkData<'projects'>> {
    return this.get(connection.public.providerId).projects(connection, signal)
  }

  listItems(
    connection: ResolvedConnection,
    input: ExternalWorkParsedRequest<'listItems'>,
    signal?: AbortSignal
  ): Promise<ExternalWorkData<'listItems'>> {
    return this.get(connection.public.providerId).listItems(connection, input, signal)
  }

  getItem(
    connection: ResolvedConnection,
    input: ExternalWorkParsedRequest<'getItem'>,
    signal?: AbortSignal
  ): Promise<ExternalWorkData<'getItem'>> {
    return this.get(connection.public.providerId).getItem(connection, input, signal)
  }

  listActions(
    connection: ResolvedConnection,
    input: ExternalWorkParsedRequest<'listActions'>,
    signal?: AbortSignal
  ): Promise<ExternalWorkData<'listActions'>> {
    return this.get(connection.public.providerId).listActions(connection, input, signal)
  }

  readAttachment(
    connection: ResolvedConnection,
    input: ExternalWorkParsedRequest<'readAttachment'>,
    signal?: AbortSignal
  ): Promise<ExternalWorkData<'readAttachment'>> {
    return this.get(connection.public.providerId).readAttachment(connection, input, signal)
  }

  executeAction(
    connection: ResolvedConnection,
    input: ExternalWorkParsedRequest<'executeAction'>,
    signal?: AbortSignal
  ): Promise<ExternalWorkData<'executeAction'>> {
    return this.get(connection.public.providerId).executeAction(connection, input, signal)
  }

  addComment(
    connection: ResolvedConnection,
    input: ExternalWorkParsedRequest<'addComment'>,
    signal?: AbortSignal
  ): Promise<ExternalWorkData<'addComment'>> {
    return this.get(connection.public.providerId).addComment(connection, input, signal)
  }
}

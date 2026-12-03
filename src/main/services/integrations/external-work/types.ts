import type {
  ExternalWorkData,
  ExternalWorkParsedRequest
} from '../../../../shared/external-work'
import type { IpcErrorCode } from '../../../../shared/ipc-errors'
import type { ProviderId } from '../../../../shared/integrations'
import type { ResolvedConnection } from '../types'

export class ExternalWorkError extends Error {
  constructor(
    readonly code: IpcErrorCode,
    message: string,
    readonly outcome: 'not-admitted' | 'unknown' = 'not-admitted'
  ) {
    super(message)
    this.name = 'ExternalWorkError'
  }
}

/**
 * 后端外部任务源统一插件接口（TaskTrackerPort）。
 * 每个任务管理工具（Jira、未来禅道、GitLab Issues 等）实现该接口并注册到 TaskTrackerRegistry，
 * 核心服务与守护进程不感知任何具体厂商细节。
 */
export interface TaskTrackerPort {
  readonly providerId: ProviderId
  capabilities(connection: ResolvedConnection, signal?: AbortSignal): Promise<ExternalWorkData<'capabilities'>>
  projects(connection: ResolvedConnection, signal?: AbortSignal): Promise<ExternalWorkData<'projects'>>
  listItems(
    connection: ResolvedConnection,
    input: ExternalWorkParsedRequest<'listItems'>,
    signal?: AbortSignal
  ): Promise<ExternalWorkData<'listItems'>>
  getItem(
    connection: ResolvedConnection,
    input: ExternalWorkParsedRequest<'getItem'>,
    signal?: AbortSignal
  ): Promise<ExternalWorkData<'getItem'>>
  listActions(
    connection: ResolvedConnection,
    input: ExternalWorkParsedRequest<'listActions'>,
    signal?: AbortSignal
  ): Promise<ExternalWorkData<'listActions'>>
  readAttachment(
    connection: ResolvedConnection,
    input: ExternalWorkParsedRequest<'readAttachment'>,
    signal?: AbortSignal
  ): Promise<ExternalWorkData<'readAttachment'>>
  executeAction(
    connection: ResolvedConnection,
    input: ExternalWorkParsedRequest<'executeAction'>,
    signal?: AbortSignal
  ): Promise<ExternalWorkData<'executeAction'>>
  addComment(
    connection: ResolvedConnection,
    input: ExternalWorkParsedRequest<'addComment'>,
    signal?: AbortSignal
  ): Promise<ExternalWorkData<'addComment'>>
}

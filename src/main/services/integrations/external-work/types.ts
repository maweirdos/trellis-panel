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

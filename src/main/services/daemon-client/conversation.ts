/** GUI native facade for the new conversation kernel. */
import type { ConversationAggregatedThread, ConversationThreadSummary } from '@shared/conversation/agent-binding'
import type { ConversationAttachmentBytesInput, ConversationAttachmentContent, StagedConversationAttachment } from '@shared/conversation/attachments'
import type { ConversationThreadCommandState, ConversationThreadEventPage, ConversationThreadHistoryPage, ConversationThreadSnapshot } from '@shared/conversation/command-runtime'
import type { ConversationAggregatedSearchMatch, ConversationCheckpointDiffResult, ConversationCommandState, ConversationEventPage, ConversationReasoningTranslation, ConversationSearchMatch } from '@shared/conversation/desktop'
import type { ConversationDriverDescriptor } from '@shared/conversation/driverCatalog'
import type { ConversationKnowledgeAttachment } from '@shared/conversation/knowledge-reference'
import type { NativeConversationTask } from '@shared/conversation/task-native'
import { conversationTaskScopeSchema } from '@shared/conversation/task-scope'
import type { RuntimeBody } from '@shared/daemon-runtime'
import { ipcFail, IpcErrorCode, type IpcFail } from '@shared/ipc-errors'
import type { OpenArtifactMcpGrant } from '@shared/open-artifact'
import type { DesktopApi } from '@shared/types'
import { runtimeCall, type ConversationReadBinding } from './runtime'

const failure = (error: unknown): IpcFail => {
  if (error && typeof error === 'object' && 'ok' in error && (error as { ok: unknown }).ok === false) return error as IpcFail
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  const known = Object.values(IpcErrorCode).find(value => value === code) ?? IpcErrorCode.Unavailable
  const outcome = error && typeof error === 'object' && 'outcome' in error ? error.outcome : undefined
  const recovery = error && typeof error === 'object' && 'recovery' in error
    ? (error as { recovery?: IpcFail['recovery'] }).recovery
    : undefined
  const extra: Record<string, unknown> = {}
  if (outcome === 'unknown' || outcome === 'not-admitted') extra.outcome = outcome
  if (recovery) extra.recovery = recovery
  return ipcFail(known, error instanceof Error ? error.message : '后台对话内核不可用', Object.keys(extra).length ? extra : undefined)
}

type CreateInput = RuntimeBody<'runtime.conversationCreate'>
export async function readConversationTaskScope(task: NativeConversationTask, isCurrent: () => boolean): Promise<Awaited<ReturnType<DesktopApi['conversationTaskScope']>>> {
  try {
    const result = await runtimeCall<{ scope: unknown }, 'runtime.conversationTaskScope'>('', 'runtime.conversationTaskScope', task, undefined, isCurrent)
    return { ok: true, scope: conversationTaskScopeSchema.parse(result.scope) }
  } catch (error) { return failure(error) }
}

export const listConversationModels = async (root: string, isCurrent?: () => boolean, task?: NativeConversationTask): Promise<Awaited<ReturnType<DesktopApi['conversationModels']>>> => {
  try {
    const models = await runtimeCall<unknown, 'runtime.conversationModels'>(root, 'runtime.conversationModels', task ? { task } : {}, undefined, isCurrent)
    return { ok: true, models: models as Array<{ id: string; displayName: string; isDefault: boolean }> }
  } catch (error) { return failure(error) }
}

export const createConversationThread = async (root: string, input: CreateInput, isCurrent?: () => boolean): Promise<Awaited<ReturnType<DesktopApi['conversationCreate']>>> => {
  try {
    const result = await runtimeCall<ConversationCommandState, 'runtime.conversationCreate'>(root, 'runtime.conversationCreate', input, input.commandId, isCurrent)
    return { ok: true, ...result }
  } catch (error) { return failure(error) }
}

export const listConversationThreads = async (root: string, isCurrent?: () => boolean, filter: RuntimeBody<'runtime.conversationList'> = {}): Promise<Awaited<ReturnType<DesktopApi['conversationList']>>> => {
  try {
    const threads = await runtimeCall<readonly ConversationThreadSummary[], 'runtime.conversationList'>(root, 'runtime.conversationList', filter, undefined, isCurrent)
    return { ok: true, threads }
  } catch (error) { return failure(error) }
}

export const listAllConversationThreads = async (
  input: RuntimeBody<'runtime.conversationListAll'>,
  isCurrent?: () => boolean,
): Promise<{ ok: true; items: readonly ConversationAggregatedThread[]; succeededRoots: readonly string[]; liveThreadIds: readonly string[] } | IpcFail> => {
  try {
    const result = await runtimeCall<{ items: readonly ConversationAggregatedThread[]; succeededRoots: readonly string[]; liveThreadIds: readonly string[] }, 'runtime.conversationListAll'>(
      '',
      'runtime.conversationListAll',
      input,
      undefined,
      isCurrent,
    )
    return { ok: true, items: result.items, succeededRoots: result.succeededRoots, liveThreadIds: result.liveThreadIds }
  } catch (error) { return failure(error) }
}

export const searchConversationThreads = async (
  root: string,
  input: RuntimeBody<'runtime.conversationSearch'>,
  isCurrent?: () => boolean,
): Promise<Awaited<ReturnType<DesktopApi['conversationSearch']>>> => {
  try {
    const matches = await runtimeCall<readonly ConversationSearchMatch[], 'runtime.conversationSearch'>(
      root,
      'runtime.conversationSearch',
      input,
      undefined,
      isCurrent,
    )
    return { ok: true, matches }
  } catch (error) { return failure(error) }
}

export const searchAllConversationThreads = async (
  input: RuntimeBody<'runtime.conversationSearchAll'>,
  isCurrent?: () => boolean,
): Promise<Awaited<ReturnType<DesktopApi['conversationSearchAll']>>> => {
  try {
    const result = await runtimeCall<{ matches: readonly ConversationAggregatedSearchMatch[] }, 'runtime.conversationSearchAll'>(
      '',
      'runtime.conversationSearchAll',
      input,
      undefined,
      isCurrent,
    )
    return { ok: true, matches: result.matches }
  } catch (error) { return failure(error) }
}

export const readConversationCheckpointDiff = async (
  root: string,
  input: RuntimeBody<'runtime.conversationCheckpointDiff'>,
  isCurrent?: () => boolean,
): Promise<Awaited<ReturnType<DesktopApi['conversationCheckpointDiff']>>> => {
  try {
    const result = await runtimeCall<ConversationCheckpointDiffResult, 'runtime.conversationCheckpointDiff'>(
      root,
      'runtime.conversationCheckpointDiff',
      input,
      undefined,
      isCurrent,
    )
    return { ok: true, result }
  } catch (error) { return failure(error) }
}

export const translateConversationReasoning = async (
  root: string,
  input: RuntimeBody<'runtime.conversationTranslateReasoning'>,
  isCurrent?: () => boolean,
): Promise<Awaited<ReturnType<DesktopApi['conversationTranslateReasoning']>>> => {
  try {
    const translation = await runtimeCall<ConversationReasoningTranslation, 'runtime.conversationTranslateReasoning'>(
      root,
      'runtime.conversationTranslateReasoning',
      input,
      undefined,
      isCurrent,
    )
    return { ok: true, translation }
  } catch (error) { return failure(error) }
}

/** Throws like the workbench call it belongs to, so its failure is reported in one place. */
export const draftConversationCommitMessage = (
  root: string,
  input: RuntimeBody<'runtime.conversationDraftCommitMessage'>,
  isCurrent?: () => boolean,
): Promise<string> => runtimeCall<string, 'runtime.conversationDraftCommitMessage'>(root, 'runtime.conversationDraftCommitMessage', input, undefined, isCurrent)

export const readConversationThread = async (
  root: string,
  threadId: string,
  isCurrent?: () => boolean,
  task?: NativeConversationTask,
  artifactMcp?: OpenArtifactMcpGrant,
  binding?: ConversationReadBinding,
): Promise<Awaited<ReturnType<DesktopApi['conversationRead']>>> => {
  try {
    const snapshot = await runtimeCall<ConversationThreadSnapshot | null, 'runtime.conversationRead'>(
      root,
      'runtime.conversationRead',
      { threadId, ...(task && { task }), ...(artifactMcp && { artifactMcp }) },
      undefined,
      isCurrent,
      binding,
    )
    if (snapshot === null) return ipcFail(IpcErrorCode.NotFound, '会话不存在或不属于当前工程')
    const { asOfSequence } = snapshot
    if (!Number.isSafeInteger(asOfSequence) || asOfSequence < 0) return ipcFail(IpcErrorCode.Io, '会话快照游标无效，请重新加载')
    return { ok: true, ...snapshot }
  } catch (error) { return failure(error) }
}

export const readConversationEvents = async (root: string, input: RuntimeBody<'runtime.conversationEvents'>, isCurrent?: () => boolean): Promise<Awaited<ReturnType<DesktopApi['conversationEvents']>>> => {
  try {
    const page = await runtimeCall<ConversationEventPage | null, 'runtime.conversationEvents'>(root, 'runtime.conversationEvents', input, undefined, isCurrent)
    if (page === null) return ipcFail(IpcErrorCode.NotFound, '会话不存在或不属于当前工程')
    return { ok: true, page }
  } catch (error) { return failure(error) }
}

export const readConversationCommand = async (root: string, commandId: string, isCurrent?: () => boolean, task?: NativeConversationTask): Promise<Awaited<ReturnType<DesktopApi['conversationCommand']>>> => {
  try {
    const receipt = await runtimeCall<ConversationCommandState | null, 'runtime.conversationCommand'>(root, 'runtime.conversationCommand', { commandId, ...(task && { task }) }, undefined, isCurrent)
    return { ok: true, receipt }
  } catch (error) { return failure(error) }
}

export const applyConversationCommand = async (root: string, input: RuntimeBody<'runtime.conversationApply'>, isCurrent: () => boolean): Promise<Awaited<ReturnType<DesktopApi['conversationApply']>>> => {
  const { commandId } = input.command
  try {
    const receipt = await runtimeCall<ConversationThreadCommandState, 'runtime.conversationApply'>(root, 'runtime.conversationApply', input, commandId, isCurrent)
    return { ok: true, receipt }
  } catch (error) {
    const failed = failure(error)
    return ipcFail(failed.code, failed.error, { ...failed, commandId })
  }
}

export const readConversationThreadCommand = async (root: string, input: RuntimeBody<'runtime.conversationThreadCommand'>, isCurrent: () => boolean): Promise<Awaited<ReturnType<DesktopApi['conversationThreadCommand']>>> => {
  try {
    const receipt = await runtimeCall<ConversationThreadCommandState | null, 'runtime.conversationThreadCommand'>(root, 'runtime.conversationThreadCommand', input, undefined, isCurrent)
    return { ok: true, receipt }
  } catch (error) { return failure(error) }
}

export const readConversationEventDelta = async (
  root: string, input: Omit<RuntimeBody<'runtime.conversationEventDelta'>, 'observe'>, isCurrent: () => boolean,
  binding?: ConversationReadBinding,
): Promise<Awaited<ReturnType<DesktopApi['conversationEventDelta']>>> => {
  try {
    const page = await runtimeCall<ConversationThreadEventPage | null, 'runtime.conversationEventDelta'>(root, 'runtime.conversationEventDelta', input, undefined, isCurrent, binding)
    return page === null ? ipcFail(IpcErrorCode.NotFound, '会话不存在或不属于当前工程') : { ok: true, page }
  } catch (error) { return failure(error) }
}

export const readConversationHistory = async (root: string, input: RuntimeBody<'runtime.conversationHistory'>, isCurrent: () => boolean): Promise<Awaited<ReturnType<DesktopApi['conversationHistory']>>> => {
  try {
    const page = await runtimeCall<ConversationThreadHistoryPage | null, 'runtime.conversationHistory'>(root, 'runtime.conversationHistory', input, undefined, isCurrent)
    return page === null ? ipcFail(IpcErrorCode.NotFound, '会话不存在或不属于当前工程') : { ok: true, page }
  } catch (error) { return failure(error) }
}

type DriverList = Extract<Awaited<ReturnType<DesktopApi['conversationDrivers']>>, { ok: true }>['drivers']
export const listConversationDrivers = async (root: string, isCurrent: () => boolean, task?: NativeConversationTask): Promise<Awaited<ReturnType<DesktopApi['conversationDrivers']>>> => {
  try {
    const drivers = await runtimeCall<DriverList, 'runtime.conversationDrivers'>(root, 'runtime.conversationDrivers', task ? { task } : {}, undefined, isCurrent)
    return { ok: true, drivers }
  } catch (error) { return failure(error) }
}

export const describeConversationDriver = async (root: string, input: RuntimeBody<'runtime.conversationDescribeDriver'>, isCurrent: () => boolean): Promise<Awaited<ReturnType<DesktopApi['conversationDescribeDriver']>>> => {
  try {
    const descriptor = await runtimeCall<ConversationDriverDescriptor, 'runtime.conversationDescribeDriver'>(root, 'runtime.conversationDescribeDriver', input, undefined, isCurrent)
    return { ok: true, descriptor }
  } catch (error) { return failure(error) }
}

export async function stageConversationAttachment(
  root: string,
  input: RuntimeBody<'runtime.conversationAttachmentList'> & (ConversationAttachmentBytesInput | { knowledge: ConversationKnowledgeAttachment }),
  isCurrent: () => boolean,
): Promise<Awaited<ReturnType<DesktopApi['conversationAttachmentStage']>>> {
  try {
    let wire: RuntimeBody<'runtime.conversationAttachmentStage'>
    if ('knowledge' in input) wire = input
    else {
      const { bytes, ...metadata } = input
      wire = { ...metadata, data: Buffer.from(bytes).toString('base64') }
    }
    const attachment = await runtimeCall<StagedConversationAttachment, 'runtime.conversationAttachmentStage'>(
      root, 'runtime.conversationAttachmentStage', wire, undefined, isCurrent,
    )
    return { ok: true, attachment }
  } catch (error) { return failure(error) }
}

export async function listConversationAttachments(root: string, input: RuntimeBody<'runtime.conversationAttachmentList'>, isCurrent: () => boolean): Promise<Awaited<ReturnType<DesktopApi['conversationAttachmentList']>>> {
  try {
    const attachments = await runtimeCall<readonly StagedConversationAttachment[], 'runtime.conversationAttachmentList'>(root, 'runtime.conversationAttachmentList', input, undefined, isCurrent)
    return { ok: true, attachments }
  } catch (error) { return failure(error) }
}

export async function releaseConversationAttachment(root: string, input: RuntimeBody<'runtime.conversationAttachmentRelease'>, isCurrent: () => boolean): Promise<Awaited<ReturnType<DesktopApi['conversationAttachmentRelease']>>> {
  try {
    const released = await runtimeCall<boolean, 'runtime.conversationAttachmentRelease'>(root, 'runtime.conversationAttachmentRelease', input, undefined, isCurrent)
    return { ok: true, released }
  } catch (error) { return failure(error) }
}

export async function readConversationAttachment(root: string, input: RuntimeBody<'runtime.conversationAttachmentRead'>, isCurrent: () => boolean): Promise<Awaited<ReturnType<DesktopApi['conversationAttachmentRead']>>> {
  try {
    const result = await runtimeCall<(Omit<ConversationAttachmentContent, 'bytes'> & { data: string }) | null, 'runtime.conversationAttachmentRead'>(root, 'runtime.conversationAttachmentRead', input, undefined, isCurrent)
    if (!result) return ipcFail(IpcErrorCode.NotFound, '附件不存在或不属于当前会话。')
    const { data, ...metadata } = result
    return { ok: true, content: { ...metadata, bytes: Buffer.from(data, 'base64') } }
  } catch (error) { return failure(error) }
}

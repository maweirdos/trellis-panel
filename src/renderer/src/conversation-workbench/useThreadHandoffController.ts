import { useCallback, useEffect, useState, type MutableRefObject } from 'react'
import { hasBlockingRuntimeRequest } from './threadControlState'
import type { ConversationApplyResult, ConversationRun, ConversationThreadProjection, ThreadReadTarget } from './threadProjectionModel'
import { buildComposerOutgoingText, type ComposerModel } from './useComposerSend'
import { updateComposerDraft, type ComposerDraftContent } from './useComposerDraft'
import { unavailableModelReason, type ConversationModelCatalog } from './useConversationModelCatalog'
import type { ConversationThreadController } from './useConversationThread'

export interface UseThreadHandoffControllerInput {
  readonly controller: ConversationThreadController
  readonly projection: ConversationThreadProjection | undefined
  readonly catalog: ConversationModelCatalog
  readonly selectedModel: ComposerModel | null
  readonly activeRun: ConversationRun | undefined
  readonly resumableRunId: string | null
  readonly visibleThreadId: string | undefined
  readonly writable: boolean
  readonly archivedThread: boolean
  readonly assignedDraft: boolean
  readonly isTaskThread: boolean
  readonly supportsPersonalModes: boolean
  readonly composerDraftKey: string
  readonly composerContent: ComposerDraftContent
  readonly mountedRef: MutableRefObject<boolean>
  readonly targetRef: MutableRefObject<ThreadReadTarget | null | undefined>
  readonly onControlFailure: (failure: Extract<ConversationApplyResult, { ok: false }> | undefined) => void
  readonly onBumpListRevision: () => void
  readonly onReload: () => void
}

export interface ThreadHandoffController {
  readonly canCrossRuntimeHandoff: boolean
  readonly crossRuntimeTarget: boolean
  readonly handoffPending: boolean
  readonly handoffStartedAt: string | null
  readonly handoffConfirmHint: boolean
  readonly setHandoffConfirmHint: (value: boolean) => void
  readonly runtimeLabelFor: (instanceId: string) => string
  readonly handleCrossRuntimeHandoff: (mode: 'send' | 'continue') => void
}

/**
 * 独占跨引擎上下文接力（`thread.handoff`）的可达性裁决、确认态提示与执行收尾，
 * 从 `ConversationWorkbench` 抽离，与 `ThreadSessionMachine` 状态机解耦协作。
 */
export function useThreadHandoffController(input: UseThreadHandoffControllerInput): ThreadHandoffController {
  const {
    controller,
    projection,
    catalog,
    selectedModel,
    activeRun,
    resumableRunId,
    visibleThreadId,
    writable,
    archivedThread,
    assignedDraft,
    isTaskThread,
    supportsPersonalModes,
    composerDraftKey,
    composerContent,
    mountedRef,
    targetRef,
    onControlFailure,
    onBumpListRevision,
    onReload,
  } = input

  const [handoffStartedAt, setHandoffStartedAt] = useState<string | null>(null)
  const handoffPending = handoffStartedAt !== null
  const [handoffConfirmHint, setHandoffConfirmHint] = useState(false)

  const canCrossRuntimeHandoff = Boolean(
    writable
    && projection
    && !archivedThread
    && !assignedDraft
    && !isTaskThread
    && supportsPersonalModes
    && projection.relations.parent?.access !== 'read-only'
    && !activeRun
    && !(projection.queuePaused && projection.queuedRuns.length > 0)
    && !hasBlockingRuntimeRequest(projection.runtimeRequests)
    && projection.runs.some(candidate =>
      Boolean(candidate.startedAt) && !candidate.outcomeUnknown
      && ['completed', 'cancelled', 'interrupted', 'failed'].includes(candidate.status)),
  )

  const crossRuntimeTarget = Boolean(
    canCrossRuntimeHandoff
    && projection
    && selectedModel
    && selectedModel.instanceId !== projection.thread.modelSelection.instanceId,
  )

  useEffect(() => {
    setHandoffConfirmHint(false)
  }, [visibleThreadId, selectedModel?.instanceId, selectedModel?.id])

  const runtimeLabelFor = useCallback(
    (targetInstanceId: string): string =>
      catalog.instances.find(item => item.instanceId === targetInstanceId)?.displayName ?? targetInstanceId,
    [catalog.instances],
  )

  const handleCrossRuntimeHandoff = useCallback((mode: 'send' | 'continue'): void => {
    if (!canCrossRuntimeHandoff || !projection || !selectedModel || handoffPending) return
    if (unavailableModelReason(catalog, selectedModel)) return
    const threadId = projection.thread.id
    const isContinue = mode === 'continue' && resumableRunId !== null
    if (!isContinue && composerContent.attachments.length > 0) return
    const outgoing = isContinue
      ? ''
      : buildComposerOutgoingText({
        text: composerContent.text,
        attachments: composerContent.attachments,
        references: composerContent.references,
      }).trim()
    if (!isContinue && !outgoing) return
    setHandoffStartedAt(new Date().toISOString())
    setHandoffConfirmHint(false)
    onControlFailure(undefined)
    const operation = controller.apply({
      type: 'thread.handoff',
      commandId: crypto.randomUUID(),
      threadId,
      messageId: `msg_${crypto.randomUUID()}`,
      text: outgoing,
      instanceId: selectedModel.instanceId,
      model: selectedModel.id,
      ...(selectedModel.options?.length ? { options: selectedModel.options.map(option => ({ id: option.id, value: option.value })) } : {}),
      ...(isContinue && resumableRunId ? { manualContinuationOfRunId: resumableRunId } : {}),
    })
    void operation.then(result => {
      if (!mountedRef.current || targetRef.current?.threadId !== threadId) return
      onControlFailure(result.ok ? undefined : result)
      if (result.ok) {
        if (!isContinue) {
          updateComposerDraft(composerDraftKey, current => ({ ...current, text: '', references: [] }))
        }
        onBumpListRevision()
        onReload()
      }
    }).finally(() => {
      if (mountedRef.current) setHandoffStartedAt(null)
    })
  }, [
    canCrossRuntimeHandoff,
    catalog,
    composerContent.attachments,
    composerContent.references,
    composerContent.text,
    composerDraftKey,
    controller,
    handoffPending,
    mountedRef,
    onBumpListRevision,
    onControlFailure,
    onReload,
    projection,
    resumableRunId,
    selectedModel,
    targetRef,
  ])

  return {
    canCrossRuntimeHandoff,
    crossRuntimeTarget,
    handoffPending,
    handoffStartedAt,
    handoffConfirmHint,
    setHandoffConfirmHint,
    runtimeLabelFor,
    handleCrossRuntimeHandoff,
  }
}

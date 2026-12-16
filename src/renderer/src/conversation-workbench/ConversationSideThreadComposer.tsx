import { useImperativeHandle, useRef, useState, type JSX, type RefObject } from 'react'
import type { ConversationTaskLocator } from '../../../shared/conversation/task-scope'
import { useInteractionGuard } from '../utils/interaction-scope'
import type { OpenAssistantCitation } from './AssistantCitationChip'
import { insertAssistantCitationIntoDraft, type CitationDraftHandle } from './assistantCitationDraft'
import type { ComposerDockedNotice } from './ComposerDockedTray'
import type { ComposerPromptEditorHandle } from './ComposerPromptEditorTiptap'
import { ConversationComposer } from './ConversationComposer'
import { useComposerSend } from './useComposerSend'
import type { ConversationModelCatalog } from './useConversationModelCatalog'
import { canResumeThread, deriveResumableRunId, isActiveRun, type ConversationApplyResult, type ConversationThreadController } from './useConversationThread'

export function sideThreadDraftScope(scopeKey: string, root: string, hostThreadId: string): string {
  return JSON.stringify([scopeKey, root, hostThreadId])
}

export function ConversationSideThreadComposer({ root, task, scopeKey, previousScope, threadId, controller, catalog, writable, citationDraftRef, onOpenCitation }: {
  root: string; task?: ConversationTaskLocator; scopeKey: string; previousScope?: string; threadId: string
  controller: ConversationThreadController; catalog: ConversationModelCatalog; writable: boolean
  citationDraftRef?: RefObject<CitationDraftHandle | null>
  onOpenCitation?: OpenAssistantCitation
}): JSX.Element {
  const projection = controller.active?.projection
  const activeRun = projection?.runs.slice().reverse().find(item => item.status !== 'queued' && isActiveRun(item))
  const running = Boolean(activeRun)
  const selection = projection?.thread.modelSelection
  const instance = catalog.instances.find(item => item.instanceId === selection?.instanceId)
  const descriptor = instance?.read?.status === 'ready' ? instance.read.descriptor : undefined
  const canSteer = Boolean(running && descriptor?.actions.steer.state === 'verified')
  const send = useComposerSend({ root, task, scopeKey, previousScope, threadId, running, canSteer, targetRunId: activeRun?.id, interactive: writable,
    onAccepted: () => controller.reload() })
  const editorRef = useRef<ComposerPromptEditorHandle>(null)
  const canInteract = useInteractionGuard()
  useImperativeHandle(citationDraftRef, () => ({
    insert: citation => {
      if (writable && citation.threadId === threadId) insertAssistantCitationIntoDraft(citation, send, editorRef, canInteract)
    },
  }))
  const selected = send.model ?? (selection ? {
    instanceId: selection.instanceId, id: selection.model, options: selection.options,
    displayName: catalog.models.find(model => model.instanceId === selection.instanceId && model.id === selection.model)?.displayName
      ?? selection.model,
  } : null)
  const [issue, setIssue] = useState<Extract<ConversationApplyResult, { ok: false }>>()
  const [resuming, setResuming] = useState(false)
  const settle = (result: ConversationApplyResult): void => setIssue(result.ok ? undefined : result)
  const resumableRunId = deriveResumableRunId(projection)
  const hasHeldQueuedRuns = Boolean(projection?.queuePaused && projection.queuedRuns.length > 0)
  const canResume = canResumeThread(projection, resumableRunId) && !issue?.uncertain && (resumableRunId === null || Boolean(selected))
  const resumeLabel = resumableRunId !== null ? '继续对话' : '继续排队消息'
  const handleResume = (): void => {
    if (!canResume || resuming) return
    setResuming(true)
    const operation = resumableRunId !== null && selected
      ? controller.resume({
        sourceRunId: resumableRunId,
        instanceId: selected.instanceId,
        model: selected.id,
        options: selected.options,
      })
      : controller.resume()
    void operation.then(settle).finally(() => setResuming(false))
  }
  const dockedNotice: ComposerDockedNotice | null = issue ? {
    id: `side:${issue.commandId}`,
    tone: issue.uncertain ? 'warning' : 'error',
    title: issue.uncertain ? '侧聊结果待核对' : '侧聊操作未完成',
    diagnostic: issue.reason,
    ...(issue.uncertain ? {
      action: {
        label: '查询回执',
        disabled: controller.pendingCommands.has(issue.commandId),
        onClick: () => void controller.checkCommand(issue.commandId).then(settle),
      },
    } : {
      onDismiss: () => setIssue(undefined),
    }),
  } : null
  return (
    <ConversationComposer interactive={writable} root={root} send={send} catalog={catalog} model={selected}
      editorRef={editorRef} onOpenCitation={onOpenCitation} dockedNotice={dockedNotice}
      onModelChange={send.setModel} lockedInstanceId={selection?.instanceId} running={running} activeRunId={activeRun?.id ?? null}
      canStop={running && descriptor?.actions.cancel.state !== 'unsupported' && !issue?.uncertain}
      onStop={() => { if (activeRun) void controller.stop(activeRun.id).then(settle) }}
      canResume={canResume} resuming={resuming} resumeLabel={resumeLabel}
      onResume={hasHeldQueuedRuns || resumableRunId !== null ? handleResume : undefined}
      queuePaused={Boolean(projection?.queuePaused)} canSteer={canSteer && activeRun?.modelSelection.model === selected?.id} />
  )
}

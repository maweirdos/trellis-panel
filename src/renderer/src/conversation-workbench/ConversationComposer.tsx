import { ArrowUp, Check, ChevronDown, Columns2, Compass, File as FileIcon, Image, LoaderCircle, Mic, MicOff, Play, Quote, Shield, ShieldCheck, ShieldOff, Square, X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react'
import { collaborationApiCatalog } from '@/model-collaboration/api-models'
import { normalizeFeedbackDiagnostic } from '@/my/FeedbackNotice'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { useMy } from '@/my/store'
import { Button, Dropdown, DropdownHeader, DropdownItem, Tooltip } from '@/my/ui'
import { useApp } from '@/store'
import { scheduleIntentPrewarm } from '@/utils/intent-prewarm'
import { formatArtifactCommentsTextForDisplay } from '@shared/conversation/artifactCommentMessage'
import type { ConversationDriverSkill } from '@shared/conversation/driverCatalog'
import type { ProviderInteractionMode, RuntimeMode } from '@shared/conversation/providerPolicy'
import type { OpenAssistantCitation } from './AssistantCitationChip'
import { ComposerAddMenu, type ComposerTaskSection } from './ComposerAddMenu'
import { ComposerDockedTray, type ComposerDockedNotice } from './ComposerDockedTray'
import { ComposerPromptEditorTiptap, type ComposerPromptEditorHandle, type ComposerPromptSnapshot } from './ComposerPromptEditorTiptap'
import { ComposerStashMenu } from './ComposerStashMenu'
import { ComposerSurface } from './ComposerSurface'
import { composerSuggestionOptionId, ConversationComposerMenu, type ComposerMenuHighlightSource } from './ConversationComposerMenu'
import { ConversationModelPicker } from './ConversationModelPicker'
import { formatComposerFileLink } from './chatProjectFileLinks'
import {
  buildComposerPromptHistoryEntries,
  shouldTriggerPromptHistory,
  stepComposerPromptHistory,
  type ComposerPromptHistoryMessage,
  type ComposerPromptHistoryPosition,
} from './composerPromptHistory'
import { conversationError } from './conversation-error'
import type { PromptSuggestion } from './promptSuggestion'
import { VoiceInputSetupModal } from './speech/VoiceInputSetupModal'
import { useComposerSpeech } from './speech/useComposerSpeech'
import { useDictationShortcut } from './speech/useDictationShortcut'
import { shouldAttachPastedText } from './useComposerAttachments'
import { CONVERSATION_TEXT_LIMIT, isQuoteReference, updateComposerDraft } from './useComposerDraft'
import { detectComposerTrigger, useComposerMenuItems, type ComposerMentionableThread, type ComposerMenuItem } from './useComposerMenuItems'
import { useComposerProjectPaths, type ComposerProjectPathTarget } from './useComposerProjectPaths'
import type { ComposerModel, useComposerSend } from './useComposerSend'
import { unavailableModelReason, type ConversationModelCatalog } from './useConversationModelCatalog'

export type { ComposerMentionableThread } from './useComposerMenuItems'

const noThreads: readonly ComposerMentionableThread[] = []
const noSkills: readonly ConversationDriverSkill[] = []

export interface ConversationComposerProps {
  readonly interactive: boolean
  /** Project root scoping the model picker's favorites and recents. */
  readonly root: string
  readonly send: ReturnType<typeof useComposerSend>
  readonly catalog: ConversationModelCatalog
  readonly model: ComposerModel | null
  readonly onModelChange: (model: ComposerModel | null) => void
  readonly onCurrentModelSelected?: () => void
  readonly lockedInstanceId?: string
  readonly running: boolean
  readonly activeRunId?: string | null
  readonly canStop: boolean
  readonly onStop: () => void
  readonly onForceStop?: () => void
  readonly forceStopping?: boolean
  readonly stopUnconfirmed?: boolean
  readonly canResume?: boolean
  readonly resuming?: boolean
  readonly resumeLabel?: string
  readonly onResume?: () => void
  /** 返回 true 时拦截普通发送（例如跨 Runtime 切换需在上方确认条走上下文接力）。 */
  readonly onBeforeSend?: () => boolean
  readonly queuePaused: boolean
  readonly canSteer: boolean
  readonly disabledReason?: string | null
  readonly placeholder?: string
  readonly editorRef?: RefObject<ComposerPromptEditorHandle | null>
  readonly leadingControls?: ReactNode
  readonly contextControl?: ReactNode
  readonly taskSection?: ComposerTaskSection
  readonly draftReferences?: ReactNode
  readonly artifactBanner?: ReactNode
  readonly queueTray?: ReactNode
  readonly footerTray?: ReactNode
  readonly topDock?: ReactNode
  readonly topDockVisible?: boolean
  readonly topDockKey?: string
  readonly dockedNotice?: ComposerDockedNotice | null
  readonly collapsed?: boolean
  readonly quietDisabled?: boolean
  readonly suppressModelStatusHint?: boolean
  /** Provides the route to model settings for the no-model notice and the picker; chat supplies a draft return point. */
  readonly onOpenModelSettings?: () => void
  readonly onPaste?: React.ClipboardEventHandler<HTMLDivElement>
  readonly onDrop?: React.DragEventHandler<HTMLFormElement>
  readonly onDragOver?: React.DragEventHandler<HTMLFormElement>
  readonly previousPrompt?: string
  readonly promptHistoryMessages?: readonly ComposerPromptHistoryMessage[]
  readonly promptSuggestion?: PromptSuggestion | null
  readonly mentionableThreads?: readonly ComposerMentionableThread[]
  readonly onOpenCitation?: OpenAssistantCitation
  readonly projectPaths?: ComposerProjectPathTarget
  readonly runtimeMode?: RuntimeMode
  readonly interactionMode?: ProviderInteractionMode
  readonly onRuntimeModeChange?: (mode: RuntimeMode) => void
  readonly onInteractionModeChange?: (mode: ProviderInteractionMode) => void
  readonly onCollaborate?: (goal: string, target?: ComposerModel) => void
  readonly modesDisabled?: boolean
  readonly multiModel?: {
    readonly selectedModels: readonly ComposerModel[]
    readonly sending: boolean
    readonly issue: string | null
    readonly onToggleModel: (model: ComposerModel) => void
    readonly onClear: () => void
    readonly onDismissIssue: () => void
    readonly onSend: (prompt: string) => Promise<boolean>
  }
}

const STOP_PENDING_MAX_MS = 10_000
const STOP_LANDED_CLICK_GUARD_MS = 500

type StopPhase = 'pending' | 'timedOut' | 'landed' | null

function useStopPhase(input: {
  readonly scopeKey: string
  readonly runId: string | null
  readonly canInterrupt: boolean
  readonly interactive: boolean
}) {
  const { scopeKey, runId, canInterrupt, interactive } = input
  const [state, setState] = useState<{
    readonly scopeKey: string
    readonly runId: string | null
    readonly phase: StopPhase
  }>({ scopeKey, runId, phase: null })

  let phase = state.phase
  if (state.scopeKey !== scopeKey) {
    phase = null
    setState({ scopeKey, runId, phase: null })
  } else if (runId !== null && state.runId !== runId) {
    phase = null
    setState({ scopeKey, runId, phase: null })
  } else if (interactive) {
    if ((state.phase === 'pending' || state.phase === 'timedOut') && !canInterrupt) {
      phase = 'landed'
      setState({ scopeKey, runId, phase: 'landed' })
    } else if (state.phase === 'landed' && canInterrupt) {
      phase = null
      setState({ scopeKey, runId, phase: null })
    }
  }

  useEffect(() => {
    if (phase === 'pending') {
      const timeout = window.setTimeout(() => {
        setState((current) => current.scopeKey === scopeKey && current.phase === 'pending'
          ? { ...current, phase: 'timedOut' } : current)
      }, STOP_PENDING_MAX_MS)
      return () => window.clearTimeout(timeout)
    }
    if (phase === 'landed') {
      const timeout = window.setTimeout(() => {
        setState((current) => current.scopeKey === scopeKey && current.phase === 'landed'
          ? { ...current, phase: null } : current)
      }, STOP_LANDED_CLICK_GUARD_MS)
      return () => window.clearTimeout(timeout)
    }
    return undefined
  }, [phase, scopeKey])

  const markPending = (): void => {
    setState({ scopeKey, runId, phase: 'pending' })
  }

  return [phase, markPending] as const
}

function resolveComposerDispatchMode(running: boolean, canSteer: boolean, alternateModifier: boolean): 'auto' | 'steer' {
  if (!running || !canSteer) return 'auto'
  return alternateModifier ? 'steer' : 'auto'
}

export function ConversationComposer({
  interactive, root, send, catalog, model, onModelChange, onCurrentModelSelected, lockedInstanceId, running, activeRunId = null, canStop, onStop,
  onForceStop, forceStopping = false, stopUnconfirmed = false,
  canResume = false, resuming = false, resumeLabel = '继续对话', onResume, onBeforeSend, queuePaused,
  canSteer, disabledReason, placeholder, editorRef, leadingControls, contextControl, draftReferences, artifactBanner, queueTray, footerTray,
  topDock, topDockVisible = false, topDockKey,
  dockedNotice = null, collapsed = false, quietDisabled = false, suppressModelStatusHint = false, onOpenModelSettings, onPaste, onDrop, onDragOver, previousPrompt,
  promptHistoryMessages, promptSuggestion,
  taskSection, mentionableThreads = noThreads, onOpenCitation, projectPaths,
  runtimeMode = 'approval-required', interactionMode = 'default', onRuntimeModeChange, onInteractionModeChange, modesDisabled = false,
  multiModel,
  onCollaborate,
}: ConversationComposerProps): JSX.Element {
  const toolbar = useRef<HTMLDivElement>(null)
  const localEditor = useRef<ComposerPromptEditorHandle>(null)
  const promptRef = editorRef ?? localEditor
  const menuAnchorRef = useRef<HTMLDivElement>(null)
  const modelTrigger = useRef<HTMLButtonElement>(null)
  const runtimeTriggerRef = useRef<HTMLButtonElement>(null)
  const restoredSelection = useRef<{ key: string; start: number; end: number }>()
  const speechDraftRead = useRef<{ key: string; text: string }>()
  const pasteInline = useRef(false)
  const diagnosticId = useId()
  const menuId = useId()
  const [caret, setCaret] = useState<{ key: string; position: number }>()
  const [dismissedTrigger, dismissTrigger] = useState('')
  const [highlight, setHighlight] = useState<{
    triggerKey: string
    itemId: string
    source: ComposerMenuHighlightSource
    seq: number
  }>()
  const [referenceRequest, setReferenceRequest] = useState<{ key: string }>()
  const [referenceError, setReferenceError] = useState<{ key: string; message: string }>()
  const latestDraftKey = useRef(send.draftKey)
  latestDraftKey.current = send.draftKey
  const state = send.state
  const [copyFailure, setCopyFailure] = useState<string>()
  const [dismissedSuggestionKey, setDismissedSuggestionKey] = useState<string | null>(null)
  const [submitPromptNotice, setSubmitPromptNotice] = useState<{ readonly key: string; readonly kind: 'no-model' | 'wrong-instance' } | null>(null)
  const historyNavRef = useRef<{
    draftKey: string
    position: ComposerPromptHistoryPosition | null
    liveDraft: string
  }>({ draftKey: send.draftKey, position: null, liveDraft: '' })
  const applyingHistoryRef = useRef(false)
  if (historyNavRef.current.draftKey !== send.draftKey) {
    historyNavRef.current = { draftKey: send.draftKey, position: null, liveDraft: '' }
  }
  const historyEntries = useMemo(() => {
    if (promptHistoryMessages && promptHistoryMessages.length > 0) {
      return buildComposerPromptHistoryEntries(promptHistoryMessages)
    }
    return previousPrompt?.trim() ? [{ id: 'previous', prompt: previousPrompt.trim() }] : []
  }, [previousPrompt, promptHistoryMessages])
  const speech = useComposerSpeech({
    ownerKey: send.draftKey,
    disabled: !interactive,
    readDraft: () => {
      const input = promptRef.current
      if (!input) return null
      const text = send.readDraft()
      speechDraftRead.current = { key: send.draftKey, text }
      const { start, end } = input.readSnapshot().selection
      return { text, selection: { start: Math.min(start, text.length), end: Math.min(end, text.length) } }
    },
    commitDraft: (text, selection) => {
      const expected = speechDraftRead.current
      if (expected?.key !== send.draftKey) return
      send.setDraft(current => {
        if (current !== expected.text) return current
        restoredSelection.current = { key: send.draftKey, ...selection }
        return text
      })
    },
  })
  useLayoutEffect(() => {
    const selection = restoredSelection.current
    if (!selection) return
    restoredSelection.current = undefined
    if (selection.key === send.draftKey) promptRef.current?.setSelectionRange(selection.start, selection.end)
  }, [promptRef, send.draft, send.draftKey])
  const speechPhase = speech.state.phase
  const speechBusy = speechPhase === 'preparing' || speechPhase === 'transcribing'
  const recording = speechPhase === 'recording'
  const dictationShortcutLabel = useDictationShortcut({
    enabled: interactive,
    available: speech.available,
    mode: speech.shortcutMode,
    phase: speechPhase,
    setupOpen: speech.setup.open,
    start: speech.start,
    stop: speech.stop,
    cancel: speech.cancel,
  })
  const openVoiceSettings = (): void => {
    useMy.getState().setSettingsView('voice')
    useApp.getState().setPage('settings')
  }
  const intake = send.attachmentIntake
  const attachmentPending = intake.state.pending
  const staleAttachment = send.attachments.some(item => item.expiresAt <= Date.now())
  const attachmentAvailable = interactive && intake.available && intake.canEdit
  const trigger = interactive && caret?.key === send.draftKey
    ? detectComposerTrigger(send.draft, caret.position) : null
  const triggerKey = trigger ? JSON.stringify([send.draftKey, trigger.kind, trigger.rangeStart, trigger.query]) : ''
  const findingReference = referenceRequest?.key === send.draftKey
  const activeTrigger = !findingReference && triggerKey !== dismissedTrigger ? trigger : null
  const selectedInstanceId = model?.instanceId
  const describeForSkill = catalog.scopeAllowsSkills && Boolean(activeTrigger &&
    (activeTrigger.kind === 'skill' || activeTrigger.kind === 'slash-command' && activeTrigger.query !== 'model'))
  const needsDescriptor = interactive && (Boolean(lockedInstanceId) || describeForSkill)
  const selectedInstance = catalog.instances.find(item => item.instanceId === selectedInstanceId)
  const { ensure, refresh, status: catalogStatus } = catalog
  useEffect(() => {
    if (!needsDescriptor || !selectedInstanceId) return
    if (catalogStatus === 'idle') void refresh()
    else if (selectedInstance && !selectedInstance.read) void ensure(selectedInstanceId)
  }, [catalogStatus, ensure, needsDescriptor, refresh, selectedInstance, selectedInstanceId])
  const skills = catalog.scopeAllowsSkills && selectedInstanceId
    ? catalog.suggestionSkills?.(selectedInstanceId) ?? noSkills : noSkills
  const files = useComposerProjectPaths(projectPaths, activeTrigger)
  const settings = useApp(state => state.settings?.ai)
  const suggestModels = Boolean(onCollaborate && activeTrigger?.kind === 'path' && activeTrigger.query.trim())
  const collaborationModels = useMemo(() => {
    if (!suggestModels) return []
    const native = catalog.models.filter(model => catalog.instances.some(instance =>
      instance.instanceId === model.instanceId && instance.taskAccess?.discussion !== false))
    return [...native, ...collaborationApiCatalog(settings).models]
  }, [catalog.instances, catalog.models, settings, suggestModels])
  const menuItems = useComposerMenuItems(activeTrigger, skills, mentionableThreads, attachmentAvailable && !attachmentPending,
    { available: interactive && send.sideChatAvailable }, files, collaborationModels)
  const menuOpen = activeTrigger !== null
  const visibleSuggestion = !running && !send.hasContent && interactive && !menuOpen
    && promptSuggestion && dismissedSuggestionKey !== promptSuggestion.key
    ? promptSuggestion
    : null
  const acceptPromptSuggestion = (): void => {
    if (!visibleSuggestion) return
    const nextText = visibleSuggestion.text
    restoredSelection.current = { key: send.draftKey, start: nextText.length, end: nextText.length }
    send.setDraft(nextText)
    promptRef.current?.focus()
  }
  const activeHighlight = highlight?.triggerKey === triggerKey ? highlight : undefined
  const activeIndex = activeHighlight
    ? Math.max(0, menuItems.findIndex(item => item.id === activeHighlight.itemId)) : 0
  const selectedMenuItem = menuItems[activeIndex]
  const isSearchingSkills = describeForSkill && Boolean(selectedInstance) && (!selectedInstance?.read || selectedInstance.read.status === 'loading')
  const canSteerDraft = canSteer && send.attachments.length === 0 && !model?.options?.length
  const wrongLockedInstance = Boolean(model && lockedInstanceId && model.instanceId !== lockedInstanceId)
  const unavailableModel = model ? unavailableModelReason(catalog, model) : undefined
  const runtimeModeLabel = runtimeMode === 'full-access'
    ? '完全访问'
    : runtimeMode === 'auto-accept-edits' || runtimeMode === 'auto'
      ? '自动修改'
      : '审批执行'
  const runtimeModeIcon = runtimeMode === 'full-access'
    ? <ShieldOff size={14} aria-hidden="true" />
    : runtimeMode === 'auto-accept-edits' || runtimeMode === 'auto'
      ? <ShieldCheck size={14} aria-hidden="true" />
      : <Shield size={14} aria-hidden="true" />
  const fanoutActive = Boolean(!lockedInstanceId && multiModel && multiModel.selectedModels.length >= 2)
  const overLimit = send.outgoingLength > CONVERSATION_TEXT_LIMIT
  const canAttemptSend = fanoutActive
    ? Boolean(interactive && !disabledReason && !overLimit && !attachmentPending && !findingReference && !multiModel?.sending && Boolean(send.draft.trim()))
    : Boolean(interactive && !disabledReason && !overLimit && !attachmentPending && !findingReference && !staleAttachment &&
      send.hasSendableContent &&
      (state.phase === 'idle' || (state.phase === 'rejected' && state.restored)))
  const allowSend = fanoutActive ? canAttemptSend : Boolean(canAttemptSend && model && !unavailableModel && !wrongLockedInstance)
  const canInterrupt = running && canStop
  const [stopPhase, markStopPending] = useStopPhase({
    scopeKey: send.draftKey,
    runId: activeRunId,
    canInterrupt,
    interactive,
  })
  const stopPending = stopPhase === 'pending'
  const stopped = stopPhase === 'landed'
  const showStop = canInterrupt || stopPhase !== null
  const showForceStop = Boolean(onForceStop && canInterrupt && !stopPending && (stopPhase === 'timedOut' || stopUnconfirmed))
  const showResume = !showStop && !running && canResume && Boolean(onResume) && !send.hasSendableContent
  const showSend = !showResume && (!showStop || send.hasSendableContent)
  const lastSubmit = useRef<{ key: string; time: number }>()
  const allowResume = Boolean(showResume && interactive && !disabledReason && !wrongLockedInstance && !attachmentPending && !findingReference && !resuming &&
    (state.phase === 'idle' || (state.phase === 'rejected' && state.restored)))
  const sendLabel = fanoutActive
    ? (multiModel?.sending ? '正在并行发送…' : `并行发给 ${multiModel?.selectedModels.length ?? 2} 个模型`)
    : running ? '发送并加入队列' : '发送'
  const stopLabel = stopped ? '已停止' : stopPending ? '正在停止…' : '停止当前回合'
  const primaryResumeLabel = resuming ? '正在继续…' : resumeLabel
  const triggerStop = (): void => {
    if (!interactive || !canInterrupt || stopPending || stopped) return
    if (lastSubmit.current?.key === send.draftKey && performance.now() - lastSubmit.current.time < STOP_LANDED_CLICK_GUARD_MS) return
    markStopPending()
    onStop()
  }
  const triggerResume = (): void => {
    if (!allowResume) return
    lastSubmit.current = { key: send.draftKey, time: performance.now() }
    onResume?.()
  }
  const submit = (alternate = false): void => {
    if (stopped || stopPending) return
    if (fanoutActive && multiModel) {
      if (!allowSend) return
      setSubmitPromptNotice(null)
      void multiModel.onSend(send.draft)
      return
    }
    if (!canAttemptSend) return
    if (!model || unavailableModel) {
      setSubmitPromptNotice({ key: send.draftKey, kind: 'no-model' })
      return
    }
    if (wrongLockedInstance) {
      setSubmitPromptNotice({ key: send.draftKey, kind: 'wrong-instance' })
      return
    }
    if (onBeforeSend?.()) return
    setSubmitPromptNotice(null)
    if (!running) lastSubmit.current = { key: send.draftKey, time: performance.now() }
    void send.send(model, { deliveryIntent: resolveComposerDispatchMode(running, canSteerDraft, alternate) })
  }
  const activeSubmitNotice = submitPromptNotice && submitPromptNotice.key === send.draftKey
    && ((submitPromptNotice.kind === 'no-model' && (!model || unavailableModel)) || (submitPromptNotice.kind === 'wrong-instance' && wrongLockedInstance))
    ? submitPromptNotice
    : null
  useEffect(() => {
    if (submitPromptNotice && model && !wrongLockedInstance && !unavailableModel && catalogStatus === 'ready' &&
      selectedInstance?.read?.status === 'ready' && !selectedInstance.read.descriptor.provisional) {
      setSubmitPromptNotice(null)
    }
  }, [catalogStatus, model, selectedInstance, submitPromptNotice, unavailableModel, wrongLockedInstance])
  const diagnostic = state.phase === 'unknown' || state.phase === 'rejected' ? state.reason : undefined
  const activeDockedNotice: ComposerDockedNotice | null = (() => {
    if (dockedNotice?.priority === 'chassis') {
      return dockedNotice
    }
    if (state.phase === 'unknown') {
      return {
        id: `unknown:${state.submission.commandId}`,
        tone: 'warning',
        title: '发送结果待核对',
        diagnostic,
        action: {
          label: state.checking ? '正在查询…' : '查询回执',
          loading: state.checking,
          disabled: !interactive,
          onClick: () => void send.checkReceipt(),
        },
      }
    }
    if (state.phase === 'rejected') {
      const copyFailed = state.submission.commandId === copyFailure
      return {
        id: `rejected:${state.submission.commandId}`,
        tone: 'error',
        title: copyFailed ? '无法复制原稿，可暂存后取回' : '消息未受理',
        diagnostic,
        ...(state.restored
          ? { onDismiss: () => send.dismissRejected() }
          : {
            action: {
              label: send.hasContent ? '暂存并取回原稿' : '取回原稿',
              disabled: !interactive || attachmentPending || Boolean(send.hasContent && send.stash),
              onClick: () => { send.restore(send.hasContent); promptRef.current?.focus() },
            },
            ...(send.hasContent && state.submission.sourceText ? {
              secondaryAction: {
                label: '复制原稿',
                disabled: !interactive,
                onClick: () => {
                  setCopyFailure(undefined)
                  void send.copyRejectedDraft().catch(() => setCopyFailure(state.submission.commandId))
                },
              },
            } : {}),
          }),
      }
    }
    if (speech.state.error) {
      return {
        id: `speech:${speech.state.error}`,
        tone: 'error',
        title: '语音输入失败',
        diagnostic: speech.state.error,
        action: { label: '语音设置', onClick: openVoiceSettings },
      }
    }
    if (intake.state.error) {
      return {
        id: `intake:${intake.state.error}`,
        tone: 'error',
        title: '未能准备附件',
        diagnostic: intake.state.error,
        ...(intake.state.retry ? {
          action: { label: '重试', disabled: !attachmentAvailable, onClick: intake.state.retry },
        } : {}),
      }
    }
    if (referenceError?.key === send.draftKey) {
      return {
        id: `reference:${referenceError.message}`,
        tone: 'error',
        title: '未能引用会话',
        diagnostic: referenceError.message,
        onDismiss: () => setReferenceError(undefined),
      }
    }
    if (multiModel?.issue) {
      return {
        id: `multimodel:${multiModel.issue}`,
        tone: 'warning',
        title: '多模型发送存在异常',
        diagnostic: multiModel.issue,
        onDismiss: multiModel.onDismissIssue,
      }
    }
    if (overLimit) {
      return {
        id: 'over-limit',
        tone: 'warning',
        title: `消息超出 ${CONVERSATION_TEXT_LIMIT.toLocaleString('zh-CN')} 字符上限`,
      }
    }
    if (staleAttachment) {
      return {
        id: 'stale-attachment',
        tone: 'warning',
        title: '有附件已过期，请移除后重新添加',
      }
    }
    if (activeSubmitNotice) {
      const configure = activeSubmitNotice.kind === 'no-model' ? onOpenModelSettings : undefined
      const findingModels = catalogStatus === 'idle' || catalogStatus === 'loading'
        || catalogStatus === 'ready' && !catalog.models.length && catalog.instances.some(item => !item.read || item.read.status === 'loading')
      const canPick = catalog.models.some(item => !lockedInstanceId || item.instanceId === lockedInstanceId)
      const retryCatalog = catalogStatus === 'failed'
      const draftSaved = dockedNotice?.id !== 'draft:in-memory'
      const recoveryTitle = !draftSaved ? '当前草稿仅在本次打开期间保留'
        : findingModels ? '正在查看可用模型，草稿已留住'
        : retryCatalog ? '模型目录读取失败，草稿已留住'
        : '还没连上模型，写好的内容已留住'
      return {
        id: `submit:${activeSubmitNotice.kind}`,
        tone: 'warning',
        title: !draftSaved || configure && !canPick ? recoveryTitle : activeSubmitNotice.kind === 'wrong-instance'
          ? '请选择此会话所用实例中的模型' : '请先选择一个可用模型',
        description: !draftSaved ? dockedNotice?.description : undefined,
        diagnostic: retryCatalog ? catalog.error : unavailableModel,
        action: configure && !canPick && retryCatalog
          ? { label: '重新读取', onClick: () => void refresh(true) }
          : configure && !canPick ? { label: '配置模型', onClick: configure }
            : { label: '选择模型', onClick: () => modelTrigger.current?.click() },
        ...(configure && (canPick || retryCatalog) ? { secondaryAction: { label: '配置模型', onClick: configure } } : {}),
        onDismiss: () => setSubmitPromptNotice(null),
      }
    }
    if (disabledReason) {
      return {
        id: `disabled:${disabledReason}`,
        tone: 'neutral',
        title: disabledReason,
      }
    }
    return dockedNotice
  })()
  const trackCaret = ({ selection }: ComposerPromptSnapshot): void => {
    setCaret(selection.start === selection.end ? { key: send.draftKey, position: selection.start } : undefined)
  }
  const pickMenuItem = async (item: ComposerMenuItem): Promise<void> => {
    if (!activeTrigger || send.readDraft() !== send.draft) return
    const source = send.draft
    const { rangeStart, rangeEnd } = activeTrigger
    const replacement = item.type === 'skill' ? `$${item.name} `
      : item.type === 'file' ? item.kind === 'directory' ? `@${item.path}/` : `${formatComposerFileLink(item.path)} `
      : item.type === 'artifacts' ? item.commandText
      : item.type === 'side' ? `/${item.name} ` : ''
    const end = replacement.endsWith(' ') && source[rangeEnd] === ' ' ? rangeEnd + 1 : rangeEnd
    const next = source.slice(0, rangeStart) + replacement + source.slice(end)
    const position = rangeStart + replacement.length
    dismissTrigger(triggerKey)
    setReferenceError(undefined)
    if (item.type === 'collaboration') {
      if (onCollaborate && collaborationModels.filter(model => model.instanceId === item.model.instanceId && model.id === item.model.id).length === 1) {
        onCollaborate(next, item.model)
      }
      return
    }
    if (item.type === 'thread') {
      if (!mentionableThreads.some(thread => thread.id === item.threadId)) return
      const key = send.draftKey
      const request = { key }
      setReferenceRequest(request)
      try {
        if (await send.quoteThread(item.threadId, source, next)) requestAnimationFrame(() => {
          const input = promptRef.current
          if (latestDraftKey.current === key && input && input.readSnapshot().value === next && document.activeElement === input.element) {
            input.setSelectionRange(position, position)
          }
        })
      } catch (error) {
        if (latestDraftKey.current === key) {
          setReferenceError({ key, message: normalizeFeedbackDiagnostic(conversationError(error)) })
        }
      } finally {
        setReferenceRequest(current => current === request ? undefined : current)
      }
      return
    }
    if (item.type === 'attachment' && !await intake.pick()) return
    send.setDraft(current => {
      if (current !== source) return current
      restoredSelection.current = { key: send.draftKey, start: position, end: position }
      return next
    })
    if (item.type === 'model') modelTrigger.current?.click()
  }
  const quoteReferences = send.references.filter(isQuoteReference)
  const contextReferences = send.references.filter(reference => !isQuoteReference(reference))
  const hasChipTray = send.attachments.length > 0 || contextReferences.length > 0
  const hasQuoteTray = quoteReferences.length > 0
  return <ComposerSurface.Shell collapsed={collapsed}>
    {artifactBanner}
    <VoiceInputSetupModal setup={speech.setup} />
    <ComposerSurface.Host
      {...guideAnchorProps(GUIDE_ANCHORS.chatComposer)}
      dockedTray={
        <>
          {topDock && (
            <div
              key={topDockKey}
              className="conversation-dock-anchor conversation-top-dock-anchor"
              data-stacked={activeDockedNotice ? 'true' : undefined}
            >
              <div
                ref={(element) => { element?.toggleAttribute('inert', !topDockVisible) }}
                className="conversation-dock-slot conversation-top-dock-slot"
                data-visible={topDockVisible ? 'true' : 'false'}
                aria-hidden={topDockVisible ? undefined : true}
              >
                <div className="conversation-dock-clip">
                  {topDock}
                </div>
              </div>
            </div>
          )}
          <ComposerDockedTray notice={activeDockedNotice} diagnosticId={diagnosticId} />
        </>
      }
      queue={queueTray}
      footerTray={footerTray}
      quietDisabled={quietDisabled}
      onSubmit={event => { event.preventDefault(); submit() }}
      onDragOver={event => {
        onDragOver?.(event)
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault()
          event.dataTransfer.dropEffect = attachmentAvailable && !attachmentPending ? 'copy' : 'none'
        }
      }}
      onDrop={event => {
        onDrop?.(event)
        if (event.defaultPrevented || !event.dataTransfer.files.length) return
        event.preventDefault()
        if (attachmentAvailable && !attachmentPending) void intake.addFiles(Array.from(event.dataTransfer.files))
      }}>
      {draftReferences}
      <div className="my-attach-tray" data-open={hasChipTray ? 'true' : undefined}>
        <div className="my-attach-tray-inner">
          {hasChipTray && <div className="acp-source-references">
            {send.attachments.map(attachment => <div className="acp-source-chip conversation-context-chip my-attach-chip" data-kind="file" key={attachment.id}>
              {attachment.type === 'image' ? <Image size={14} aria-hidden="true" /> : <FileIcon size={14} aria-hidden="true" />}
              <span title={attachment.name}>{attachment.name}</span>
              <button type="button" className="my-icon-control" aria-label={`移除附件 ${attachment.name}`}
                disabled={!attachmentAvailable || attachmentPending}
                onClick={() => void intake.remove(attachment.id)}><X size={13} aria-hidden="true" /></button>
            </div>)}
            {contextReferences.map(reference => {
              const isArtifactComments = reference.id.startsWith('artifact-annotations:')
              const previewTitle = reference.text ? formatArtifactCommentsTextForDisplay(reference.text) : reference.label
              const removeLabel = isArtifactComments
                ? `从本次发送中移除${reference.label}（不删除画布批注）`
                : `移除${reference.label}`
              return (
                <div className="acp-source-chip conversation-context-chip my-attach-chip" data-kind="citation" key={reference.id}>
                  <Quote size={13} aria-hidden="true" />
                  <span title={previewTitle}>{reference.label}</span>
                  <button
                    type="button"
                    className="my-icon-control"
                    title={removeLabel}
                    aria-label={removeLabel}
                    disabled={!interactive}
                    onClick={() => send.removeReference(reference.id)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
              )
            })}
          </div>}
        </div>
      </div>
      <div className="my-attach-tray" data-open={hasQuoteTray ? 'true' : undefined}>
        <div className="my-attach-tray-inner">
          {hasQuoteTray && <div className="conversation-composer-quotes" role="list" aria-label="引用内容">
            {quoteReferences.map(reference => (
              <div className="conversation-quote-block is-composer" role="listitem" key={reference.id}>
                <div className="conversation-quote-static">
                  <span className="conversation-quote-content">
                    <span className="conversation-quote-text" dir="auto">{reference.text}</span>
                  </span>
                </div>
                <span className="conversation-quote-actions">
                  <button
                    type="button"
                    className="conversation-quote-action-btn"
                    title="移除引用"
                    aria-label={`移除引用：${reference.label}`}
                    disabled={!interactive}
                    onClick={() => send.removeReference(reference.id)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </span>
              </div>
            ))}
          </div>}
        </div>
      </div>
      {attachmentPending && <p className="my-activity-note px-4 pt-2" role="status">
        <LoaderCircle size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />正在准备附件…
      </p>}
      <ComposerPromptEditorTiptap editorRef={promptRef} anchorRef={menuAnchorRef} draftKey={send.draftKey}
        value={send.draft} skills={skills} allowSideChat={interactive && send.sideChatAvailable} disabled={!interactive}
        placeholder={placeholder ?? (visibleSuggestion ? visibleSuggestion.text : running ? '补充要求…' : '说说你的想法…')}
        placeholderSuffix={!placeholder && visibleSuggestion ? (
          <button
            type="button"
            tabIndex={-1}
            className="conversation-placeholder-tab"
            title={`${visibleSuggestion.reason}：按 Tab 或点击补全，按 Esc 恢复默认提示`}
            onPointerDown={(event) => event.preventDefault()}
            onClick={acceptPromptSuggestion}
          >
            <kbd className="my-kbd">Tab</kbd>
          </button>
        ) : undefined}
        describedBy={activeDockedNotice ? diagnosticId : undefined} invalid={overLimit}
        onOpenCitation={onOpenCitation}
        suggestionListId={menuOpen && menuItems.length ? menuId : undefined}
        activeSuggestionId={menuOpen && selectedMenuItem ? composerSuggestionOptionId(menuId, selectedMenuItem.id) : undefined}
        onChange={(snapshot, textChanged) => {
          if (document.activeElement === promptRef.current?.element) trackCaret(snapshot)
          if (!textChanged) return
          if (!applyingHistoryRef.current) {
            historyNavRef.current = { draftKey: send.draftKey, position: null, liveDraft: '' }
          }
          setReferenceError(undefined)
          send.setDraft(snapshot.value)
        }}
        onFocus={snapshot => {
          dismissTrigger('')
          trackCaret(snapshot)
          scheduleIntentPrewarm('conversation.compose', 'focus')
        }}
        onBlur={() => setCaret(undefined)}
        onPaste={event => {
          const inline = pasteInline.current
          pasteInline.current = false
          onPaste?.(event)
          if (event.defaultPrevented || !attachmentAvailable || attachmentPending) return
          const files = Array.from(event.clipboardData.files)
          if (files.length) {
            event.preventDefault()
            void intake.addFiles(files)
            return
          }
          const text = event.clipboardData.getData('text/plain')
          const selection = promptRef.current?.readSnapshot().selection
          const inlineLength = send.outgoingLength + text.length - (selection ? selection.end - selection.start : 0)
          if (inline || !shouldAttachPastedText(text, inlineLength, CONVERSATION_TEXT_LIMIT)) return
          event.preventDefault()
          void intake.addPastedText(text)
        }}
        onCommandKeyDown={event => {
          pasteInline.current = Boolean(event.shiftKey && event.ctrlKey && !event.altKey && !event.metaKey &&
            (event.code === 'KeyV' || event.key.toLowerCase() === 'v'))
          if (event.isComposing || event.keyCode === 229) return
          if (menuOpen && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              dismissTrigger(triggerKey)
              return
            }
            if (selectedMenuItem && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault()
              const direction = event.key === 'ArrowDown' ? 1 : -1
              const next = menuItems[(activeIndex + direction + menuItems.length) % menuItems.length]
              setHighlight(previous => ({
                triggerKey,
                itemId: next.id,
                source: 'keyboard',
                seq: (previous?.seq ?? 0) + 1,
              }))
              return
            }
            if (selectedMenuItem && (event.key === 'Enter' || event.key === 'Tab')) {
              event.preventDefault()
              void pickMenuItem(selectedMenuItem)
              return
            }
          }
          if (!menuOpen && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
            if (event.key === 'Tab' && visibleSuggestion) {
              event.preventDefault()
              acceptPromptSuggestion()
              return
            }
            if (event.key === 'Escape' && visibleSuggestion) {
              event.preventDefault()
              setDismissedSuggestionKey(visibleSuggestion.key)
              return
            }
            if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && historyEntries.length > 0 && interactive) {
              const direction = event.key === 'ArrowUp' ? 'backward' : 'forward'
              const snapshot = promptRef.current?.readSnapshot()
              const value = snapshot?.value ?? send.draft
              const selectionStart = snapshot?.selection.start ?? value.length
              const selectionEnd = snapshot?.selection.end ?? value.length
              const nav = historyNavRef.current
              if (shouldTriggerPromptHistory({
                value,
                selectionStart,
                selectionEnd,
                direction,
                inHistoryMode: nav.position !== null,
              })) {
                const stepped = stepComposerPromptHistory({
                  direction,
                  entries: historyEntries,
                  position: nav.position,
                  currentDraft: value,
                  liveDraft: nav.liveDraft,
                })
                if (stepped) {
                  event.preventDefault()
                  historyNavRef.current = {
                    draftKey: send.draftKey,
                    position: stepped.position,
                    liveDraft: stepped.liveDraft,
                  }
                  applyingHistoryRef.current = true
                  restoredSelection.current = { key: send.draftKey, start: stepped.prompt.length, end: stepped.prompt.length }
                  send.setDraft(stepped.prompt)
                  queueMicrotask(() => { applyingHistoryRef.current = false })
                  return
                }
              }
            }
          }
          if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey) return
          if (!interactive || (event.altKey && (!running || !canSteerDraft))) return
          event.preventDefault()
          if (!event.repeat) submit(event.altKey)
        }} />
      <ConversationComposerMenu
        open={menuOpen}
        id={menuId}
        anchor={menuAnchorRef}
        items={menuItems}
        activeIndex={activeIndex}
        triggerKind={activeTrigger?.kind}
        highlightSource={activeHighlight?.source}
        highlightSeq={activeHighlight?.seq}
        isLoading={activeTrigger ? (activeTrigger.kind === 'path' ? files.pending : isSearchingSkills) : false}
        emptyStateText={files.error ?? undefined}
        onHighlight={(index, source) => {
          const item = menuItems[index]
          if (item && index !== activeIndex) {
            setHighlight(previous => ({
              triggerKey,
              itemId: item.id,
              source,
              seq: (previous?.seq ?? 0) + 1,
            }))
          }
        }}
        onSelect={item => void pickMenuItem(item)}
      />
      <div className="acp-composer-toolbar conversation-composer-toolbar" ref={toolbar}>
        <ComposerAddMenu interactive={interactive}
          attachment={{
            available: attachmentAvailable && !attachmentPending,
            disabledReason: attachmentPending ? '正在准备附件…' : intake.state.error ?? (attachmentAvailable ? undefined : '当前会话无法添加附件。'),
            pick: () => void intake.pick(),
          }}
          taskSection={taskSection}
          onCollaborate={onCollaborate ? () => onCollaborate(send.readDraft()) : undefined}
          planMode={onInteractionModeChange ? {
            active: interactionMode === 'plan',
            disabled: modesDisabled,
            onToggle: () => onInteractionModeChange(interactionMode === 'plan' ? 'default' : 'plan'),
          } : undefined}
          multiModel={!lockedInstanceId && multiModel ? {
            models: catalog.models,
            selectedModels: multiModel.selectedModels,
            disabled: !interactive || multiModel.sending,
            onToggleModel: multiModel.onToggleModel,
            onClear: multiModel.onClear,
          } : undefined}
          activeProvider={selectedInstance?.driverKind} />
        {leadingControls}
        {onRuntimeModeChange && <Dropdown disabled={!interactive || modesDisabled} placement="top" align="left" gap={8} width={276}
          positionAnchorRef={runtimeTriggerRef}
          trigger={({ open, toggle }) => <Tooltip label={`执行权限：${runtimeModeLabel}`}>
            <button ref={runtimeTriggerRef} type="button"
              className="my-composer-control acp-mode-trigger"
              data-risk={runtimeMode === 'full-access' ? 'high' : undefined}
              aria-label={`执行权限：${runtimeModeLabel}`} aria-haspopup="menu" aria-expanded={open}
              disabled={!interactive || modesDisabled} onClick={toggle}>
              {runtimeModeIcon}
              <span>{runtimeModeLabel}</span>
              <ChevronDown size={11} className="opacity-60" aria-hidden="true" />
            </button>
          </Tooltip>}>
          {close => <>
            <DropdownHeader>执行权限</DropdownHeader>
            <DropdownItem icon={<Shield size={14} aria-hidden="true" />}
              selected={runtimeMode === 'approval-required'}
              description="修改文件与执行命令前先确认"
              onClick={() => { onRuntimeModeChange('approval-required'); close() }}>审批执行</DropdownItem>
            <DropdownItem icon={<ShieldCheck size={14} aria-hidden="true" />}
              selected={runtimeMode === 'auto-accept-edits' || runtimeMode === 'auto'}
              description="自动修改文件，执行命令仍需确认"
              onClick={() => { onRuntimeModeChange('auto-accept-edits'); close() }}>自动修改</DropdownItem>
            <DropdownItem icon={<ShieldOff size={14} aria-hidden="true" />}
              selected={runtimeMode === 'full-access'}
              description="跳过确认直接执行，仅限可信目录"
              onClick={() => { onRuntimeModeChange('full-access'); close() }}>完全访问</DropdownItem>
          </>}
        </Dropdown>}
        {onInteractionModeChange && interactionMode === 'plan' && (
          <button
            type="button"
            className="my-composer-control conversation-composer-active-pill"
            title="当前处于计划模式（只读分析），点击退出"
            aria-label="退出计划模式"
            disabled={!interactive || modesDisabled}
            onClick={() => onInteractionModeChange('default')}
          >
            <Compass size={13} aria-hidden="true" />
            <span>计划模式</span>
            <X size={11} className="conversation-composer-active-pill-close" aria-hidden="true" />
          </button>
        )}
        {fanoutActive && multiModel && (
          <button
            type="button"
            className="my-composer-control conversation-composer-active-pill"
            title={`已选 ${multiModel.selectedModels.length} 个模型并行对比发送，点击取消`}
            aria-label={`取消 ${multiModel.selectedModels.length} 个模型并行对比`}
            disabled={!interactive || multiModel.sending}
            onClick={multiModel.onClear}
          >
            <Columns2 size={13} aria-hidden="true" />
            <span className="tabular-nums">对比 {multiModel.selectedModels.length} 模型</span>
            <X size={11} className="conversation-composer-active-pill-close" aria-hidden="true" />
          </button>
        )}
        <ComposerStashMenu
          disabled={!interactive}
          hasContent={send.hasContent}
          draftText={send.draft}
          references={send.references}
          hasAttachments={send.attachments.length > 0}
          legacyStash={send.stash}
          onClearDraft={() => {
            updateComposerDraft(send.draftKey, (current) => ({ ...current, text: '', references: [] }))
          }}
          onApplyEntry={(entry) => {
            restoredSelection.current = { key: send.draftKey, start: entry.prompt.length, end: entry.prompt.length }
            updateComposerDraft(send.draftKey, (current) => ({
              ...current,
              text: entry.prompt,
              references: [...entry.references],
            }))
            promptRef.current?.focus()
          }}
          onLegacyStash={() => send.stashDraft()}
          onLegacyRestore={() => {
            send.restoreStash()
            promptRef.current?.focus()
          }}
        />
        <div className="conversation-composer-send-controls" {...guideAnchorProps(GUIDE_ANCHORS.chatModelPicker)}>
          <ConversationModelPicker anchor={toolbar} triggerRef={modelTrigger} catalog={catalog} value={model} lockedInstanceId={lockedInstanceId} root={root}
            onChange={onModelChange} onCurrentModelSelected={onCurrentModelSelected} onOpenModelSettings={onOpenModelSettings}
            disabled={!interactive} suppressStatusHint={suppressModelStatusHint} />
          {contextControl}
          {(speech.available || speechBusy || recording || showSend || showForceStop || showStop || showResume || (running && canSteerDraft && send.hasSendableContent)) && (
            <span className="my-toolbar-divider" aria-hidden="true" />
          )}
          {speech.available && <button type="button" className="my-icon-control shrink-0"
            title={recording ? `停止录音（${dictationShortcutLabel}）` : `语音输入（${dictationShortcutLabel}）`}
            aria-label={recording ? '停止录音' : '语音输入'}
            aria-pressed={recording} disabled={!interactive || speechBusy}
            onClick={() => { if (recording) void speech.stop(); else void speech.start() }}>
            {speechBusy ? <LoaderCircle className="animate-spin motion-reduce:animate-none" size={15} aria-hidden="true" />
              : recording ? <MicOff size={15} aria-hidden="true" /> : <Mic size={15} aria-hidden="true" />}
          </button>}
          {(speechBusy || recording) && <button type="button" className="my-icon-control shrink-0" aria-label="取消语音输入"
            disabled={!interactive} onClick={() => void speech.cancel()}><X size={14} aria-hidden="true" /></button>}
          {running && canSteerDraft && send.hasSendableContent && <button type="button" className="my-composer-control shrink-0 px-1.5 py-1 text-my-xs"
            title="插话（Alt+Enter）" disabled={!allowSend || stopPending} onClick={() => submit(true)}>插话</button>}
          {showSend && <button type="submit" className="my-icon-control shrink-0" title={sendLabel} aria-label={sendLabel}
            disabled={!canAttemptSend || stopPending || stopped}>
            <ArrowUp key="send-glyph" size={16} className="my-composer-action-morph" aria-hidden="true" />
          </button>}
          {showForceStop && <Button type="button" size="sm" variant="outline" className="shrink-0"
            title="引擎未响应停止请求，点击强制终止当前回合"
            disabled={!interactive || forceStopping} onClick={() => onForceStop?.()}>
            {forceStopping ? '正在强停…' : '强制停止'}
          </Button>}
          {showStop && !showForceStop && (
            <button type="button" className="my-icon-control conversation-composer-primary-stop shrink-0"
              title={stopLabel} aria-label={stopLabel} disabled={!interactive || stopPending || stopped} onClick={triggerStop}
              aria-busy={stopPending || undefined}>
              {stopPending ? <LoaderCircle key="stop-pending" size={15} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                : stopped ? <Check key="stop-landed" size={15} className="my-check-draw" aria-hidden="true" />
                  : <Square key="stop-glyph" size={12} fill="currentColor" className="my-composer-action-morph" aria-hidden="true" />}
            </button>
          )}
          {showResume && (
            <button type="button" className="my-icon-control conversation-composer-primary-resume shrink-0"
              title={primaryResumeLabel} aria-label={primaryResumeLabel} aria-busy={resuming || undefined}
              disabled={!allowResume} onClick={triggerResume}>
              {resuming
                ? <LoaderCircle className="animate-spin motion-reduce:animate-none" size={14} aria-hidden="true" />
                : <Play size={13} aria-hidden="true" />}
            </button>
          )}
        </div>
      </div>
    </ComposerSurface.Host>
    <span className="sr-only" role="status">{state.phase === 'submitting' ? '正在提交消息' : findingReference ? '正在读取所选会话' :
      recording ? '正在录音' : speechPhase === 'transcribing' ? '正在转写' : speechPhase === 'preparing' ? '正在准备录音' : ''}</span>
  </ComposerSurface.Shell>
}

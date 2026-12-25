import { AlertTriangle, Check, ChevronLeft, ChevronRight, CircleHelp, FilePenLine, Paperclip, PenLine, ShieldAlert, ShieldOff, Terminal, X } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { Button, CopyMorphIcon, DisclosureGrid, Tooltip } from '@/my/ui'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import type { StagedConversationAttachment } from '@shared/conversation/attachments'
import type { ConversationRuntimeRequest } from '@shared/conversation/command-runtime'
import { stripShellWrapper } from '@shared/conversation/command-summary'
import type { RuntimeMode } from '@shared/conversation/providerPolicy'
import type { ConversationTaskLocator } from '@shared/conversation/task-scope'
import { assessApprovalRisk } from './approval-risk'
import { selectPendingRuntimeRequests } from './threadControlState'
import type { ConversationApplyResult, ConversationThreadController } from './useConversationThread'

function splitChoiceLabel(raw: string): { readonly text: string; readonly recommended: boolean } {
  const match = raw.match(/^(.*?)\s*[（(]\s*(?:recommended|推荐)\s*[)）]\s*$/i)
  if (!match || !match[1].trim()) return { text: raw, recommended: false }
  return { text: match[1].trim(), recommended: true }
}

export interface ConversationRuntimeRequestsProps {
  readonly controller: ConversationThreadController
  readonly requests: readonly ConversationRuntimeRequest[]
  readonly disabled: boolean
  readonly cwd: string
  readonly threadId: string
  readonly task?: ConversationTaskLocator
  readonly runtimeMode?: RuntimeMode
  readonly canUpgradeRuntimeMode?: boolean
  readonly onCommandResult?: (result: ConversationApplyResult) => void
}

type CommandFailure = Extract<ConversationApplyResult, { ok: false }>

const APPROVAL_COMMAND_PREFIX_RE = /^(运行命令|执行命令|读取文件|修改文件|写入文件|删除文件|网络请求|访问文件|调用工具|Run command|Execute command|Read file|Edit file|Write file)\s*[:：]\s*([\s\S]+)$/i
const APPROVAL_FILE_LINE_RE = /^(新增|修改|删除)\s{2,}(.+)$/

export interface ApprovalFileLine {
  readonly op: '新增' | '修改' | '删除'
  readonly path: string
}

export function formatApprovalPresentation(
  rawTitle?: string,
  rawDetails?: string,
): {
  readonly headline: string
  readonly detailText?: string
  readonly fileLines?: readonly ApprovalFileLine[]
  readonly noteText?: string
} {
  const title = rawTitle?.trim() ?? ''
  const details = rawDetails?.trim() ?? ''
  if (!title) return { headline: '请求执行操作', detailText: details || undefined }
  const matched = APPROVAL_COMMAND_PREFIX_RE.exec(title)
  if (matched) {
    const actionLabel = matched[1].trim()
    const rawCommandPart = matched[2].trim()
    const commandPart = stripShellWrapper(rawCommandPart) ?? rawCommandPart
    const noteText = details && details !== rawCommandPart && details !== commandPart ? details : undefined
    return { headline: actionLabel, detailText: commandPart, noteText }
  }
  if (details) {
    const [firstBlock, ...restBlocks] = details.split(/\n{2,}/)
    const lines = firstBlock.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const parsedFiles: ApprovalFileLine[] = []
    let allFileLines = lines.length > 0
    for (const line of lines) {
      const fileMatch = APPROVAL_FILE_LINE_RE.exec(line)
      if (fileMatch) {
        parsedFiles.push({ op: fileMatch[1] as ApprovalFileLine['op'], path: fileMatch[2].trim() })
      } else if (!line.startsWith('… 另有 ')) {
        allFileLines = false
        break
      }
    }
    if (allFileLines && parsedFiles.length > 0) {
      const overflowLine = lines.find(line => line.startsWith('… 另有 '))
      const extraNote = [overflowLine, ...restBlocks].filter(Boolean).join('\n')
      return {
        headline: title,
        fileLines: parsedFiles,
        noteText: extraNote || undefined,
      }
    }
  }
  const cleanDetail = details ? (stripShellWrapper(details) ?? details) : undefined
  return { headline: title, detailText: cleanDetail }
}

type ApprovalOption = Extract<ConversationRuntimeRequest['payload'], { readonly kind: 'approval' }>['options'][number]

export function partitionApprovalOptions(options: readonly ApprovalOption[]): {
  readonly secondary: readonly ApprovalOption[]
  readonly confirm: readonly ApprovalOption[]
} {
  const secondaryOrder: Readonly<Record<string, number>> = { cancel: 0, decline: 1 }
  const confirmOrder: Readonly<Record<string, number>> = { acceptAlways: 0, acceptForSession: 1, accept: 2 }
  const secondary = options
    .filter((option) => option.decision === 'cancel' || option.decision === 'decline')
    .sort((left, right) => (secondaryOrder[left.decision] ?? 9) - (secondaryOrder[right.decision] ?? 9))
  const confirm = options
    .filter((option) => option.decision !== 'cancel' && option.decision !== 'decline')
    .sort((left, right) => (confirmOrder[left.decision] ?? 9) - (confirmOrder[right.decision] ?? 9))
  return { secondary, confirm }
}

export function approvalButtonVariant(
  decision: ApprovalOption['decision'],
  highRisk = false,
  choices: readonly ApprovalOption[] = [],
): 'primary' | 'danger' | 'soft' | 'outline' | 'ghost' {
  if (decision === 'accept' && choices.filter(option => option.decision === decision).length > 1) return 'outline'
  if (decision === 'accept') return highRisk ? 'danger' : 'primary'
  if (decision === 'acceptForSession' || decision === 'acceptAlways') return highRisk ? 'outline' : 'soft'
  if (decision === 'decline') return 'outline'
  return 'ghost'
}

export function ConversationRuntimeRequests(props: ConversationRuntimeRequestsProps): JSX.Element {
  return <ScopedRuntimeRequests key={props.controller.scope} {...props} />
}

function ScopedRuntimeRequests({
  controller,
  requests,
  disabled,
  cwd,
  threadId,
  task,
  runtimeMode,
  canUpgradeRuntimeMode,
  onCommandResult,
}: ConversationRuntimeRequestsProps): JSX.Element | null {
  const [responding, setResponding] = useState<ReadonlySet<string>>(new Set())
  const [failures, setFailures] = useState<ReadonlyMap<string, CommandFailure>>(new Map())
  const inFlight = useRef(new Set<string>())
  const alive = useRef(true)
  const headingId = useId()
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  async function execute(
    key: string,
    invoke: () => Promise<ConversationApplyResult>,
  ): Promise<void> {
    if (disabled || inFlight.current.has(key)) return
    inFlight.current.add(key)
    setResponding((current) => new Set(current).add(key))
    try {
      const result = await invoke()
      if (!alive.current) return
      onCommandResult?.(result)
      setFailures((current) => {
        const next = new Map(current)
        if (result.ok) next.delete(key)
        else next.set(key, result)
        return next
      })
    } finally {
      inFlight.current.delete(key)
      if (alive.current) {
        setResponding((current) => {
          const next = new Set(current)
          next.delete(key)
          return next
        })
      }
    }
  }

  const pending = selectPendingRuntimeRequests(requests)
  const active = pending[0]
  const activeKey = active ? requestKey(active) : undefined
  const failuresToShow = [...failures].filter(([key, failure]) => key === activeKey || failure.uncertain)
  if (!active && failuresToShow.length === 0) return null

  function respond(request: ConversationRuntimeRequest, response: Parameters<ConversationThreadController['respond']>[1]): Promise<void> {
    const key = requestKey(request)
    if (failures.get(key)?.uncertain) return Promise.resolve()
    return execute(key, () => controller.respond(request, response))
  }

  function upgradeToFullAccess(request: ConversationRuntimeRequest): Promise<void> {
    const key = requestKey(request)
    if (failures.get(key)?.uncertain) return Promise.resolve()
    return execute(key, () => controller.setRuntimeMode('full-access'))
  }

  const responseDisabled = disabled || (activeKey !== undefined &&
    (responding.has(activeKey) || failures.get(activeKey)?.uncertain === true))
  const isApproval = active?.payload.kind === 'approval'
  const approvalRisk = active?.payload.kind === 'approval'
    ? assessApprovalRisk({
      title: active.payload.title,
      details: active.payload.details,
      requestKind: active.payload.requestKind,
    })
    : null

  return (
    <section
      className="conversation-request my-decision-enter"
      data-request-kind={isApproval ? 'approval' : 'user-input'}
      data-risk={approvalRisk?.level === 'high' ? 'high' : undefined}
      data-response-mode={active?.payload.kind === 'user-input' ? (active.payload.responseMode ?? 'live') : undefined}
      aria-labelledby={headingId}
    >
      {active ? (
        active.payload.kind === 'approval' ? (
          <ApprovalRequest
            headingId={headingId}
            request={active}
            pendingCount={pending.length}
            disabled={responseDisabled}
            canUpgradeFullAccess={Boolean(canUpgradeRuntimeMode && runtimeMode && runtimeMode !== 'full-access')}
            onRespond={respond}
            onUpgradeFullAccess={upgradeToFullAccess}
          />
        ) : (
          <UserInputRequest
            key={activeKey}
            headingId={headingId}
            request={active}
            pendingCount={pending.length}
            disabled={responseDisabled}
            onRespond={respond}
            cwd={cwd}
            threadId={threadId}
            task={task}
          />
        )
      ) : (
        <div className="conversation-request-header">
          <span id={headingId} className="conversation-request-eyebrow">请求结果待核对</span>
        </div>
      )}
      {failuresToShow.map(([key, failure]) => (
        <div key={key} className="conversation-request-footer-note">
          <p className="conversation-request-failure" role="status">
            {failure.uncertain ? '提交结果待核对。' : failure.reason}
          </p>
          {failure.uncertain && (
            <Button size="sm" variant="ghost" disabled={disabled || responding.has(key)}
              onClick={() => void execute(key, () => controller.checkCommand(failure.commandId))}>
              {responding.has(key) ? '正在查询…' : '查询原回复回执'}
            </Button>
          )}
        </div>
      ))}
    </section>
  )
}

function requestKey(request: ConversationRuntimeRequest): string {
  return JSON.stringify([request.requestId, request.generation])
}

function ApprovalRequest({
  headingId,
  request,
  pendingCount,
  disabled,
  canUpgradeFullAccess,
  onRespond,
  onUpgradeFullAccess,
}: {
  readonly headingId: string
  readonly request: ConversationRuntimeRequest
  readonly pendingCount: number
  readonly disabled: boolean
  readonly canUpgradeFullAccess?: boolean
  readonly onRespond: (
    request: ConversationRuntimeRequest,
    response: Parameters<ConversationThreadController['respond']>[1],
  ) => Promise<void>
  readonly onUpgradeFullAccess?: (request: ConversationRuntimeRequest) => Promise<void>
}): JSX.Element {
  const payload = request.payload
  const [confirmingOption, setConfirmingOption] = useState<ApprovalOption | null>(null)
  const confirmRegionRef = useRef<HTMLDivElement | null>(null)
  const reqIdentity = `${request.requestId}:${request.generation}`
  const presentation = payload.kind === 'approval'
    ? formatApprovalPresentation(payload.title, payload.details)
    : null
  const copySource = presentation?.detailText
    ?? (presentation?.fileLines?.length ? presentation.fileLines.map(item => item.path).join('\n') : '')
  const { status: copyStatus, copy } = useCopyFeedback(copySource)

  useEffect(() => {
    setConfirmingOption(null)
  }, [reqIdentity])

  useEffect(() => {
    if (!confirmingOption) return
    confirmRegionRef.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setConfirmingOption(null)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [confirmingOption])

  if (payload.kind !== 'approval' || !presentation) return <></>
  const { headline, detailText, fileLines, noteText } = presentation
  const { secondary, confirm } = partitionApprovalOptions(payload.options)
  const risk = assessApprovalRisk({
    title: payload.title,
    details: payload.details,
    requestKind: payload.requestKind,
  })
  const isHighRisk = risk.level === 'high'
  const expandsScope = confirmingOption?.decision === 'acceptForSession' || confirmingOption?.decision === 'acceptAlways'
  const KindIcon = isHighRisk
    ? ShieldAlert
    : payload.requestKind === 'command'
      ? Terminal
      : payload.requestKind === 'file-change'
        ? FilePenLine
        : ShieldAlert
  const hasBody = Boolean(detailText || fileLines?.length || noteText || (isHighRisk && risk.summary))
  const showUpgradeFullAccess = Boolean(canUpgradeFullAccess && !isHighRisk && onUpgradeFullAccess)
  // 当快捷升级「允许并本会话自动执行」已覆盖同会话范围且存在单次允许时，收敛重复的「本会话允许」按钮
  const visibleConfirm = showUpgradeFullAccess && confirm.some((option) => option.decision === 'accept')
    ? confirm.filter((option) => option.decision !== 'acceptForSession')
    : confirm

  return (
    <div
      className="conversation-request-approval"
      role="group"
      aria-label={isHighRisk ? `高危操作审批：${headline}` : headline}
    >
      <div className="conversation-request-approval-head">
        <div className="conversation-request-approval-identity">
          <span
            className={isHighRisk ? 'conversation-request-kind-badge is-high-risk' : 'conversation-request-kind-badge'}
            aria-hidden="true"
          >
            <KindIcon size={13} />
          </span>
          <span id={headingId} className="conversation-request-approval-headline">{headline}</span>
          {isHighRisk && (
            <span className="conversation-request-risk-tag">
              {risk.categoryLabel ? `高危 · ${risk.categoryLabel}` : '高危审批'}
            </span>
          )}
        </div>
        <div className="conversation-request-header-actions">
          {pendingCount > 1 && (
            <span className="conversation-request-count">1 / {pendingCount}</span>
          )}
          {copySource && (
            <Tooltip label={copyStatus === 'copied' ? '已复制' : '复制内容'}>
              <button
                type="button"
                className="conversation-request-icon-btn"
                aria-label={copyStatus === 'copied' ? '已复制审批内容' : '复制审批内容'}
                onClick={() => void copy(copySource)}
              >
                <CopyMorphIcon copied={copyStatus === 'copied'} error={copyStatus === 'error'} size={13} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {hasBody && (
        <div className="conversation-request-approval-body">
          {isHighRisk && risk.summary && (
            <div className="conversation-request-risk-banner" role="alert">
              <AlertTriangle size={14} className="conversation-request-risk-banner-icon" aria-hidden="true" />
              <div className="conversation-request-risk-banner-copy">
                <span>{risk.summary}</span>
                {risk.matchedSignals.length > 0 && (
                  <span className="conversation-request-risk-signals">
                    {risk.matchedSignals.map((signal) => (
                      <code key={signal} className="conversation-request-risk-code">{signal}</code>
                    ))}
                  </span>
                )}
              </div>
            </div>
          )}
          {fileLines && fileLines.length > 0 && (
            <ul className="conversation-request-file-list my-scrollbar">
              {fileLines.map((item, idx) => (
                <li key={`${item.op}:${item.path}:${idx}`} className="conversation-request-file-row">
                  <span className="conversation-request-file-op" data-op={item.op}>{item.op}</span>
                  <span className="conversation-request-file-path" title={item.path}>{item.path}</span>
                </li>
              ))}
            </ul>
          )}
          {detailText && <pre className="conversation-request-detail my-scrollbar">{detailText}</pre>}
          {noteText && <p className="conversation-request-note">{noteText}</p>}
        </div>
      )}

      <div className="conversation-request-approval-footer">
        {isHighRisk && confirmingOption ? (
          <div ref={confirmRegionRef} className="conversation-request-high-risk-confirm" role="region" aria-label="确认放行高危操作">
            <div className="conversation-request-high-risk-confirm-copy">
              <span className="conversation-request-high-risk-confirm-title">
                确认执行「{confirmingOption.label}」？操作可能不可撤销。
              </span>
              {expandsScope && (
                <span className="conversation-request-high-risk-confirm-hint">
                  此选项将扩大后续自动放行范围，高危命令建议优先仅允许本次。
                </span>
              )}
            </div>
            <div className="conversation-request-actions-group">
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled}
                onClick={() => setConfirmingOption(null)}
              >
                取消
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={disabled}
                onClick={() => {
                  const chosen = confirmingOption
                  setConfirmingOption(null)
                  void onRespond(request, chosen)
                }}
              >
                <ShieldAlert size={13} aria-hidden="true" />
                <span>确认放行</span>
              </Button>
            </div>
          </div>
        ) : (
          <div className="conversation-request-actions">
            <div className="conversation-request-actions-group">
              {secondary.map((option) => (
                <Button
                  key={JSON.stringify([option.decision, option.optionId])}
                  size="sm"
                  variant={approvalButtonVariant(option.decision, isHighRisk)}
                  disabled={disabled}
                  onClick={() => void onRespond(request, option)}
                >
                  {option.label}
                </Button>
              ))}
            </div>
            <div className="conversation-request-actions-group">
              {showUpgradeFullAccess && onUpgradeFullAccess && (
                <Tooltip label="切换本会话为完全访问，立即批准当前并自动放行后续操作">
                  <Button
                    size="sm"
                    variant="soft"
                    disabled={disabled}
                    onClick={() => void onUpgradeFullAccess(request)}
                  >
                    <ShieldOff size={12} aria-hidden="true" />
                    <span>允许并本会话自动执行</span>
                  </Button>
                </Tooltip>
              )}
              {visibleConfirm.map((option) => (
                <Button
                  key={JSON.stringify([option.decision, option.optionId])}
                  size="sm"
                  variant={approvalButtonVariant(option.decision, isHighRisk, visibleConfirm)}
                  disabled={disabled}
                  onClick={() => {
                    if (isHighRisk) {
                      setConfirmingOption(option)
                    } else {
                      void onRespond(request, option)
                    }
                  }}
                >
                  {option.label}
                </Button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function UserInputRequest({
  headingId,
  request,
  pendingCount,
  disabled,
  onRespond,
  cwd,
  threadId,
  task,
}: {
  readonly headingId: string
  readonly request: ConversationRuntimeRequest
  readonly pendingCount: number
  readonly disabled: boolean
  readonly cwd: string
  readonly threadId: string
  readonly task?: ConversationTaskLocator
  readonly onRespond: (
    request: ConversationRuntimeRequest,
    response: Parameters<ConversationThreadController['respond']>[1],
  ) => Promise<void>
}): JSX.Element {
  const payload = request.payload
  const [answers, setAnswers] = useState<Record<string, string | string[]>>({})
  const [customByQuestion, setCustomByQuestion] = useState<Record<string, string>>({})
  const [position, setPosition] = useState(0)
  const [collapsed, setCollapsed] = useState(false)
  const formId = useId()
  const [filesByQuestion, setFilesByQuestion] = useState<ReadonlyMap<string, readonly StagedConversationAttachment[]>>(new Map())
  const [attachmentError, setAttachmentError] = useState('')
  const [loadingFiles, setLoadingFiles] = useState(false)
  const editingFiles = useRef(false)
  const [busyFiles, setBusyFiles] = useState(false)

  const targets = useMemo(() => payload.kind === 'user-input'
    ? new Map(payload.questions.flatMap((question, index) => question.acceptsTextAttachments && !question.choices?.length
      ? [[question.id, { cwd, threadId, requestId: request.requestId, generation: request.generation,
        draftId: `${request.requestId}.${request.generation}.${index}`, ...(task && { task }) }] as const]
      : []))
    : new Map(), [cwd, payload, request.generation, request.requestId, task, threadId])

  useEffect(() => {
    if (!targets.size) return
    let current = true
    setLoadingFiles(true)
    void Promise.all([...targets].map(async ([id, target]) => {
      const result = await api.conversationAttachmentList(target)
      if (!result.ok) throw new Error(result.error)
      return [id, result.attachments] as const
    })).then(entries => { if (current) setFilesByQuestion(new Map(entries)) })
      .catch(error => { if (current) setAttachmentError(error instanceof Error ? error.message : '无法读取提问附件。') })
      .finally(() => { if (current) setLoadingFiles(false) })
    return () => { current = false }
  }, [targets])

  const questions = payload.kind === 'user-input' ? payload.questions : []
  const question = questions[position]
  const canAdvance = position < questions.length - 1
  const attachmentQuestion = [...filesByQuestion].find(([, items]) => items.length > 0)
  const attachmentTarget = attachmentQuestion && targets.get(attachmentQuestion[0])

  const submitAnswer = (): void => {
    if (disabled || loadingFiles || editingFiles.current || !question) return
    const merged: Record<string, string | string[]> = { ...answers }
    for (const item of questions) {
      const custom = customByQuestion[item.id]?.trim()
      if (custom) merged[item.id] = custom
    }
    const currentValue = merged[question.id]
    const currentAnswered = Array.isArray(currentValue) ? currentValue.length > 0 : Boolean(currentValue?.trim())
    if (!currentAnswered) return
    if (canAdvance) {
      setPosition((value) => value + 1)
    } else {
      void onRespond(request, {
        answers: merged,
        ...(attachmentTarget && attachmentQuestion && {
          draftId: attachmentTarget.draftId, attachmentQuestionId: attachmentQuestion[0],
          attachmentIds: attachmentQuestion[1].map(file => file.id),
        }),
      })
    }
  }

  const selectChoice = useCallback((value: string): void => {
    if (disabled || !question) return
    setCustomByQuestion((current) => ({ ...current, [question.id]: '' }))
    setAnswers((current) => ({ ...current, [question.id]: value }))
  }, [disabled, question])

  async function editFiles(questionId: string, attachmentId?: string): Promise<void> {
    const target = targets.get(questionId)
    if (!target || disabled || editingFiles.current || loadingFiles) return
    editingFiles.current = true
    setBusyFiles(true)
    setAttachmentError('')
    try {
      if (attachmentId) {
        const result = await api.conversationAttachmentRelease({ ...target, attachmentId })
        if (!result.ok) throw new Error(result.error)
        setFilesByQuestion(current => new Map(current)
          .set(questionId, (current.get(questionId) ?? []).filter(file => file.id !== attachmentId)))
      } else {
        const result = await api.conversationAttachmentPick(target)
        if (!result.ok) throw new Error(result.error)
        setFilesByQuestion(current => new Map(current)
          .set(questionId, [...(current.get(questionId) ?? []), ...result.attachments]))
      }
    } catch (error) {
      setAttachmentError(error instanceof Error ? error.message : '无法准备提问附件。')
    } finally {
      editingFiles.current = false
      setBusyFiles(false)
    }
  }

  if (payload.kind !== 'user-input' || !question) return <></>
  const files = filesByQuestion.get(question.id) ?? []
  const attachmentsAvailable = targets.has(question.id)
  const attachmentInOtherQuestion = attachmentQuestion && attachmentQuestion[0] !== question.id
  const customDraft = customByQuestion[question.id] ?? ''
  const selected = customDraft.trim() ? customDraft.trim() : answers[question.id]
  const answered = Array.isArray(selected) ? selected.length > 0 : Boolean(selected?.trim())
  const isDismissible = payload.responseMode === 'message'
  const headerLabel = question.header && question.header.toLowerCase() !== 'question'
    ? question.header
    : '问题'

  const editCustom = (value: string): void => {
    setCustomByQuestion((current) => ({ ...current, [question.id]: value }))
    if (value.trim()) {
      setAnswers((current) => ({ ...current, [question.id]: value }))
    } else if (question.choices?.length) {
      setAnswers((current) => {
        const next = { ...current }
        delete next[question.id]
        return next
      })
    } else {
      setAnswers((current) => ({ ...current, [question.id]: value }))
    }
  }

  const goBack = (): void => {
    setPosition((value) => Math.max(0, value - 1))
  }

  const dismissOrCollapse = (): void => {
    if (isDismissible) {
      void onRespond(request, { decision: 'cancel' })
    } else {
      setCollapsed((value) => !value)
    }
  }

  const hasChoices = Boolean(question.choices && question.choices.length > 0)

  return (
    <div className="conversation-request-card" style={{ gap: 0 }} role="group" aria-label={question.prompt}>
      <div className="conversation-request-header">
        {isDismissible ? (
          <span className="conversation-request-eyebrow">
            <CircleHelp size={14} className="conversation-request-eyebrow-icon" aria-hidden="true" />
            <span id={headingId}>{headerLabel}</span>
          </span>
        ) : (
          <button
            type="button"
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((value) => !value)}
          >
            <span className="conversation-request-eyebrow shrink-0">
              <CircleHelp size={14} className="conversation-request-eyebrow-icon" aria-hidden="true" />
              <span id={headingId}>{headerLabel}</span>
            </span>
            {collapsed && (
              <span className="conversation-request-collapsed-text ml-1 text-my-xs text-my-primary">
                {question.prompt}
              </span>
            )}
          </button>
        )}
        <div className="conversation-request-header-actions">
          {!collapsed && position > 0 && (
            <button
              type="button"
              className="conversation-request-icon-btn"
              title="上一题"
              aria-label="上一题"
              disabled={disabled}
              onClick={goBack}
            >
              <ChevronLeft size={14} aria-hidden="true" />
            </button>
          )}
          {questions.length > 1 && (
            <span className="conversation-request-count">
              {position + 1}/{questions.length}
            </span>
          )}
          {pendingCount > 1 && (
            <span className="conversation-request-count">+{pendingCount - 1}</span>
          )}
          <button
            type="button"
            className="conversation-request-icon-btn"
            title={isDismissible ? '关闭问题卡片' : collapsed ? '展开问题卡片' : '收起问题卡片'}
            aria-label={isDismissible ? '关闭问题卡片' : collapsed ? '展开问题卡片' : '收起问题卡片'}
            aria-expanded={isDismissible ? undefined : !collapsed}
            disabled={isDismissible && disabled}
            onClick={dismissOrCollapse}
          >
            {isDismissible ? (
              <X size={14} aria-hidden="true" />
            ) : (
              <ChevronRight size={14} className="my-disclosure-chevron" data-open={!collapsed || undefined} aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      <DisclosureGrid mode="flow" open={!collapsed} innerClassName="pt-2">
        <div className="flex min-w-0 flex-col gap-2">
      <fieldset className="conversation-request-question" disabled={disabled}>
        <legend className="conversation-request-prompt">{question.prompt}</legend>
        {hasChoices ? (
          <div className="conversation-request-choices" id={`${formId}-choices`}>
            {question.choices!.map((choice, index) => {
              const activeChoice = !customDraft.trim() &&
                (answers[question.id] === choice.value || (Array.isArray(answers[question.id]) && answers[question.id].includes(choice.value)))
              const parsedLabel = splitChoiceLabel(choice.label)
              return (
                <button
                  key={choice.value}
                  type="button"
                  className="conversation-request-choice"
                  aria-pressed={activeChoice}
                  onClick={() => selectChoice(choice.value)}
                >
                  <span className="conversation-request-choice-num" aria-hidden="true">
                    {activeChoice ? <Check size={14} /> : index + 1}
                  </span>
                  <span className="conversation-request-choice-copy">
                    <span className="conversation-request-choice-title-row">
                      <span className="conversation-request-choice-label">{parsedLabel.text}</span>
                      {parsedLabel.recommended && (
                        <span className="conversation-request-choice-recommended">推荐</span>
                      )}
                    </span>
                    {choice.description && (
                      <span className="conversation-request-choice-desc">{choice.description}</span>
                    )}
                  </span>
                </button>
              )
            })}
          </div>
        ) : (
          <div className="conversation-request-freeform">
            <textarea
              className="my-scrollbar conversation-request-answer"
              rows={2}
              value={Array.isArray(answers[question.id]) ? (answers[question.id] as string[]).join('\n') : (answers[question.id] as string | undefined) ?? ''}
              placeholder="输入回答…"
              aria-label={question.prompt}
              onChange={(event) => editCustom(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault()
                  submitAnswer()
                }
              }}
            />
            <div className="conversation-request-freeform-actions">
              {attachmentsAvailable && (
                <button type="button" className="my-icon-control" title="添加回答附件" aria-label="添加回答附件"
                  disabled={disabled || loadingFiles || busyFiles || Boolean(attachmentInOtherQuestion)}
                  onClick={() => void editFiles(question.id)}><Paperclip size={14} aria-hidden="true" /></button>
              )}
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={disabled || !answered || loadingFiles || busyFiles}
                onClick={submitAnswer}
              >
                {canAdvance ? '下一步' : '发送'}
              </Button>
            </div>
          </div>
        )}
      </fieldset>

      {hasChoices && (
        <div className="conversation-request-compose">
          {question.allowCustom ? (
            <label className="conversation-request-compose-field">
              <PenLine size={14} className="conversation-request-compose-icon" aria-hidden="true" />
              <input
                type="text"
                className="conversation-request-compose-input"
                value={customDraft}
                placeholder="或自行撰写回复"
                aria-label={`${question.prompt}（自定义回答）`}
                disabled={disabled}
                onChange={(event) => editCustom(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing && customDraft.trim()) {
                    event.preventDefault()
                    submitAnswer()
                  }
                }}
              />
            </label>
          ) : (
            <span className="conversation-request-compose-spacer" aria-hidden="true" />
          )}
          <div className="conversation-request-compose-actions">
            {isDismissible && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => {
                  void onRespond(request, { decision: 'cancel' })
                }}
              >
                跳过
              </Button>
            )}
            <Button type="button" size="sm" variant="primary"
              disabled={disabled || !answered || loadingFiles || busyFiles} onClick={submitAnswer}>
              {canAdvance ? '下一步' : '确认提交'}
            </Button>
          </div>
        </div>
      )}

      {attachmentsAvailable && files.length > 0 && (
        <div className="acp-source-references">
          {files.map(file => (
            <div className="acp-source-chip" key={file.id}>
              <span title={file.name}>{file.name}</span>
              <button type="button" className="my-icon-control" aria-label={`移除提问附件 ${file.name}`}
                disabled={disabled || loadingFiles || busyFiles} onClick={() => void editFiles(question.id, file.id)}>
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
      {attachmentError && <p className="conversation-request-failure" role="alert">{attachmentError}</p>}
        </div>
      </DisclosureGrid>
    </div>
  )
}

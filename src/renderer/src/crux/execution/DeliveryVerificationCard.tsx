import {
  Check,
  ChevronRight,
  Code2,
  Eye,
  FileCheck2,
  Play,
  Send,
  Share2,
  XCircle,
} from 'lucide-react'
import { lazy, useEffect, useRef, useState, type JSX } from 'react'
import { Select } from '@/components/Select'
import { externalVerification, manualVerificationRevision } from '@/external-work/delivery-receipts'
import { Button, ContentClamp, DisclosureGrid, LazyStage, ModalPresence } from '@/my/ui'
import { fmtBytes } from '@/utils/format'
import { useInteractionActive } from '@/utils/interaction-scope'
import type { CruxTask } from '@shared/crux'
import type {
  TaskExecutionCheckResult,
  TaskExecutionMessage,
  TaskExecutionResult,
  TaskExecutionSession,
  TaskExecutionSyncOutputsInput,
} from '@shared/task-execution-session'
import { deliveryRequirements } from '@shared/task-release'
import { formatClockTime, formatDurationCompact } from '@workspace/collaboration/execution/helpers'
import { TaskChangeList } from './TaskChangeList'
import { TaskCheckEvidence } from './TaskCheckEvidence'
import { LocalSessionReview, useTaskCollaboration } from './TaskCollaboration'
import { TaskDevelopmentActions } from './TaskDevelopmentActions'
import { taskExecutionApi } from './api'

const TaskExternalDeliveryAction = lazy(() => import('@/external-work/TaskExternalDeliveryAction'))

export interface DeliveryVerificationCardProps {
  task?: CruxTask
  session: TaskExecutionSession
  verificationRequest?: number
  onOpenGit?: () => void
  onContinueLatest?: () => Promise<TaskExecutionResult<TaskExecutionSession>>
  onRunChecks: (input: { sessionId: string; commands?: string[] }) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onRevertTurn: (sessionId: string) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onSyncOutputs: (input: TaskExecutionSyncOutputsInput) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onContinueFix?: () => Promise<TaskExecutionResult<TaskExecutionSession>>
  onLaunchImplementFromPlan?: (selected: TaskExecutionMessage) => Promise<void>
  onOpenSession?: (sessionId: string) => void
}

function ArtifactPreview({ sessionId, runId, path }: { sessionId: string; runId: string; path: string }): JSX.Element {
  const active = useInteractionActive()
  const [result, setResult] = useState<TaskExecutionResult<string>>()
  useEffect(() => {
    if (!active) return
    let current = true
    const client = taskExecutionApi()
    if (!client?.readArtifact) {
      setResult({ ok: false, error: '请在桌面端查看原目录中的文件。' })
      return
    }
    void client.readArtifact({ sessionId, runId, path }).then(value => {
      if (current) setResult(value)
    }).catch(() => {
      if (current) setResult({ ok: false, error: '读取文件失败，请重新展开。' })
    })
    return () => { current = false }
  }, [sessionId, runId, path, active])
  return <LazyStage layout="flow" loading={!result} label="核对文件">
    {result && (result.ok
      ? <pre className="te-pre-block my-scrollbar" tabIndex={0} aria-label={path}>{result.data || '文件为空'}</pre>
      : <p className="te-alert-inline" role="alert">{result.error}</p>)}
  </LazyStage>
}

function resultSummary(session: TaskExecutionSession): string {
  if (session.status === 'failed') return '本轮未完成'
  if (session.status === 'stopped') return '本轮已停止'
  if (session.intent === 'plan') return '规划结果'
  if (session.intent === 'review') return '审查结果'
  const delivery = session.delivery
  if (delivery?.files.length) return `累计改动 ${delivery.files.length} 个文件`
  if (delivery?.comparison === 'compared') return '无文件改动'
  if (delivery?.comparison === 'no-baseline') return '无 Git 基线'
  if (delivery?.comparison === 'unavailable') return '文件对比不可用'
  return '本轮结果'
}

function CheckResultRow({ check }: { check: TaskExecutionCheckResult }): JSX.Element {
  const [showOutput, setShowOutput] = useState(false)
  const hasOutput = check.output.trim().length > 0

  return (
    <div className="te-check-row">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {check.passed && check.exitCode === 0 ? (
            <span className="te-tone-pill" data-tone="success">
              <Check size={11} aria-hidden="true" />
              <span>退出码 {check.exitCode}</span>
            </span>
          ) : (
            <span className="te-tone-pill" data-tone="danger">
              <XCircle size={11} aria-hidden="true" />
              <span>退出码 {check.exitCode ?? '中断'}</span>
            </span>
          )}
          <span className="truncate font-mono text-my-xs text-my-primary">{check.command}</span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="font-mono text-my-2xs text-my-tertiary tabular-nums">
            {formatDurationCompact(check.durationMs)}
          </span>
          {hasOutput && (
            <button
              type="button"
              className="te-chip-btn"
              aria-expanded={showOutput}
              onClick={() => setShowOutput((prev) => !prev)}
            >
              <span>输出</span>
              <ChevronRight
                size={11}
                className="my-disclosure-chevron"
                data-open={showOutput || undefined}
                aria-hidden="true"
              />
            </button>
          )}
        </div>
      </div>

      {hasOutput && <DisclosureGrid mode="flow" open={showOutput}>
        <pre className="te-pre-block my-scrollbar">{check.output}</pre>
      </DisclosureGrid>}
    </div>
  )
}

export function DeliveryVerificationCard({
  task,
  session,
  verificationRequest,
  onOpenGit,
  onContinueLatest,
  onRunChecks,
  onRevertTurn,
  onSyncOutputs,
  onContinueFix,
  onLaunchImplementFromPlan,
  onOpenSession,
}: DeliveryVerificationCardProps): JSX.Element {
  const card = useRef<HTMLElement>(null)
  const [expanded, setExpanded] = useState(Boolean(verificationRequest))
  const [expandedFile, setExpandedFile] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [selection, setSelection] = useState<TaskExecutionMessage>()
  const [deliverySession, setDeliverySession] = useState<string>()
  const collaboration = useTaskCollaboration(task, session, busyAction !== null)

  useEffect(() => {
    if (!verificationRequest) return
    setExpanded(true)
    const frame = requestAnimationFrame(() => card.current?.scrollIntoView({ block: 'nearest' }))
    return () => cancelAnimationFrame(frame)
  }, [verificationRequest])

  const delivery = session.delivery
  const files = delivery?.files ?? []
  const checks = delivery?.checks ?? []
  const passed = checks.filter(check => check.passed && check.exitCode === 0).length
  const latestVerification = session.verifications?.at(-1)
  const currentVerification = latestVerification && manualVerificationRevision(session, 0) === latestVerification.revision
    ? latestVerification : undefined
  const verificationReturned = currentVerification?.result === 'failed'
  const verifiedArtifacts = (delivery?.artifacts ?? []).filter((item) => item.verifiedExists)
  const reviewSessionId = delivery?.reviewSessionId
  const syncTargetLabel = session.externalRef?.displayKey ?? '任务'
  const replies = session.messages.filter(message => message.role === 'assistant' && message.text.trim())
  const hasAssistantOutput = replies.length > 0
  const isPlan = session.intent === 'plan' && session.status === 'completed' && hasAssistantOutput
  const selected = isPlan && selection && replies.filter(reply => reply.id === selection.id).length === 1 &&
    replies.some(reply => reply.id === selection.id && reply.text === selection.text && reply.createdAt === selection.createdAt)
    ? selection : undefined

  const runAction = async (
    key: string,
    fn: () => Promise<TaskExecutionResult<TaskExecutionSession>>,
  ): Promise<TaskExecutionSession | null> => {
    setErrorText(null)
    setBusyAction(key)
    try {
      const result = await fn()
      if (result.ok) return result.data
      setErrorText(result.error)
      return null
    } catch {
      setErrorText('未收到操作结果，请刷新核对。')
      return null
    } finally {
      setBusyAction((current) => (current === key ? null : current))
    }
  }

  const handleImplementFromPlan = async (): Promise<void> => {
    if (!onLaunchImplementFromPlan || !selected || busyAction) return
    setErrorText(null)
    setBusyAction('implement')
    try {
      await onLaunchImplementFromPlan(selected)
    } finally {
      setBusyAction((current) => (current === 'implement' ? null : current))
    }
  }

  const planPicker = isPlan && (
    <div className="min-w-0 space-y-2">
      <Select ariaLabel="选择方案版本" className="w-full" size="sm" disabled={Boolean(busyAction)}
        placeholder="选择一版方案…" value={selected?.id ?? ''}
        options={replies.map((reply, index) => ({
          value: reply.id,
          label: `第 ${index + 1} 版 · ${formatClockTime(reply.createdAt)} · ${reply.text.trim().replace(/\s+/g, ' ').slice(0, 60)}`,
        }))}
        onChange={id => setSelection(replies.find(reply => reply.id === id))} />
      {selection && !selected && <p role="alert" className="text-my-xs text-my-warning-text">已选回复发生变化，请重新选择方案。</p>}
      {selected && <ContentClamp surface="canvas" key={selected.id}>
        <p className="whitespace-pre-wrap break-words text-my-xs text-my-secondary">{selected.text}</p>
      </ContentClamp>}
      {selected && collaboration.visible && <p className="text-my-xs text-my-warning-text">协作开发将使用团队已批准的方案。</p>}
      <div className="flex flex-wrap items-center gap-2">
        {onLaunchImplementFromPlan && (
          <Button size="sm" variant="primary" disabled={!selected || busyAction !== null} onClick={() => void handleImplementFromPlan()}>
            <Code2 size={13} aria-hidden="true" />
            <span>{busyAction === 'implement' ? '正在启动编码…' : '按此版在独立工作树开发'}</span>
          </Button>
        )}
        {collaboration.button('implement', selected)}
      </div>
    </div>
  )

  const canCheck = session.intent === 'implement' && !session.worktreeReclamation && session.workspace.isolation !== 'readonly'
  const canSubmit = session.intent === 'implement' && Boolean(session.externalRef)
  const canSync = !delivery?.syncedToTaskAt && (files.length > 0 || hasAssistantOutput || verifiedArtifacts.length > 0)
  const finished = session.status === 'completed' || session.status === 'awaiting_review'
  const verification = canSubmit ? externalVerification(session) : undefined
  const readyToSubmit = verification === 'passed' && deliveryRequirements(session).every(item => item.ready)
  const uncheckedChanges = !checks.length && files.length > 0 && !currentVerification && verification !== 'passed'

  function nextAction() {
    if (verificationReturned && onContinueFix) return 'fix'
    if (onContinueLatest) return 'latest'
    if (!finished || isPlan) return
    if (canCheck && (passed < checks.length || uncheckedChanges)) return 'checks'
    if (canSubmit) return 'submit'
    if (canSync) return 'sync'
  }

  const primary = nextAction()
  const busy = busyAction !== null
  const checkAction = canCheck && (
    <Button size="sm" variant={primary === 'checks' ? 'primary' : 'soft'} disabled={busy}
      onClick={() => void runAction('checks', () => onRunChecks({ sessionId: session.id }))}>
      <Play size={12} aria-hidden="true" />
      {busyAction === 'checks' ? '检查运行中…' : checks.length ? '重新检查' : '运行项目检查'}
    </Button>
  )
  const submitAction = canSubmit && (
    <Button size="sm" variant={primary === 'submit' ? 'primary' : 'ghost'} disabled={busy}
      onClick={() => setDeliverySession(session.id)}>
      <Send size={13} aria-hidden="true" />
      {primary === 'submit' && !readyToSubmit ? '核对交付' : '提测'}
    </Button>
  )
  const syncAction = canSync && (
    <Button size="sm" variant={primary === 'sync' ? 'primary' : 'ghost'} disabled={busy}
      onClick={() => void runAction('sync', () => onSyncOutputs({ sessionId: session.id }))}>
      <Share2 size={12} aria-hidden="true" />
      <span className="truncate">{busyAction === 'sync' ? '同步中…' : `同步${files.length || verifiedArtifacts.length ? '成果' : '结论'}到 ${syncTargetLabel}`}</span>
    </Button>
  )

  return (
    <section ref={card} className="te-delivery-card my-2 min-w-0" aria-label="本轮结果">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-my-xs text-my-secondary tabular-nums">
          <span className="my-item-title inline-flex items-center gap-1.5">
            <FileCheck2 size={14} className="text-my-icon-secondary" aria-hidden="true" />
            {resultSummary(session)}
          </span>
          {files.length > 0 && <span className="te-diff-stats">
            <span className="te-stat-add">+{files.reduce((sum, file) => sum + file.additions, 0)}</span>
            <span className="te-stat-del">-{files.reduce((sum, file) => sum + file.deletions, 0)}</span>
          </span>}
          {checks.length > 0 && <span className={passed === checks.length ? 'text-my-success-text' : 'text-my-danger-text'}>
            {passed === checks.length ? `检查通过 ${passed}/${checks.length}` : `检查失败 ${checks.length - passed}/${checks.length}`}
          </span>}
          {verifiedArtifacts.length > 0 && <span>已核实产物 {verifiedArtifacts.length}</span>}
          {currentVerification && <span className={verificationReturned ? 'text-my-danger-text' : 'text-my-success-text'}>
            {verificationReturned ? '人工验证退回' : '人工验证通过'}
          </span>}
          {delivery?.syncedToTaskAt && <span className="break-all" title={formatClockTime(delivery.syncedToTaskAt)}>已同步到 {syncTargetLabel}</span>}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {primary === 'fix' && onContinueFix && (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void runAction('fix', onContinueFix)}>
              {busyAction === 'fix' ? '正在继续修复…' : '继续修复'}
            </Button>
          )}
          {primary === 'latest' && onContinueLatest && (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void runAction('latest', onContinueLatest)}>
              按新要求继续
            </Button>
          )}
          {primary === 'checks' && checkAction}
          {primary === 'submit' && submitAction}
          {primary === 'sync' && syncAction}
          {onOpenGit ? (
            <TaskDevelopmentActions session={session} inline expanded={expanded}
              toggle={() => setExpanded(open => !open)} onOpenGit={onOpenGit} />
          ) : (
            <Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
              详情<ChevronRight size={12} className="my-disclosure-chevron" data-open={expanded} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>

      {verificationReturned && <div className="space-y-1 text-my-xs" role="status">
        {currentVerification.note && <ContentClamp surface="canvas">
          <p className="whitespace-pre-wrap break-words text-my-primary">{currentVerification.note}</p>
        </ContentClamp>}
        <p className="break-words text-my-secondary">{currentVerification.members.map(member =>
          [member.key === '.' ? session.workspace.repoName : member.key, ...member.services.map(service => service.appId)].join(' · ')
        ).join('、')}</p>
      </div>}
      {errorText && <div className="te-alert-inline" role="alert">{errorText}</div>}
      <TaskCheckEvidence
        session={session}
        retrying={busyAction === 'retry-checks'}
        onRetryChecks={commands => void runAction('retry-checks', () => onRunChecks({
          sessionId: session.id,
          commands,
        }))}
      />
      {planPicker}

      <DisclosureGrid mode="flow" open={expanded} animated={files.length + checks.length + verifiedArtifacts.length <= 40}>
        <div className="flex min-w-0 flex-col gap-3">
          {latestVerification && <div className="te-delivery-section text-my-xs text-my-secondary">
            <div className="flex flex-wrap items-center gap-2 tabular-nums">
              <span>{currentVerification ? '人工验证' : '上次验证'} · {latestVerification.result === 'passed' ? '通过' : '退回'}</span>
              <span>{formatClockTime(latestVerification.recordedAt)}</span>
              <span>{latestVerification.members.length} 个目录</span>
              <span>{latestVerification.members.reduce((sum, member) => sum + member.services.length, 0)} 个服务</span>
            </div>
            {!verificationReturned && latestVerification.note && <p className="break-words">{latestVerification.note}</p>}
          </div>}
          {(checks.length > 0 || canCheck && primary !== 'checks') && (
            <div className="te-delivery-section">
              <div className="te-section-head">
                <span>项目检查</span>
                {primary !== 'checks' && checkAction}
              </div>
              {checks.map((check, index) => <CheckResultRow key={`${check.command}-${check.ranAt}-${index}`} check={check} />)}
            </div>
          )}
          {(session.intent === 'implement' || files.length > 0) && (
            <TaskChangeList key={delivery?.turnChanges?.after ? 'turn' : 'current'} session={session} busy={busy}
              onRevert={() => void runAction('revert', () => onRevertTurn(session.id))} />
          )}
          {verifiedArtifacts.length > 0 && <div className="te-delivery-section">
            <div className="te-section-head">已核实产物</div>
            {verifiedArtifacts.map(({ path, sourceRunId, bytes }) => {
              const open = expandedFile === path
              const label = <span className="min-w-0 break-all font-mono text-my-xs">{path}</span>
              const size = bytes !== undefined && <span className="shrink-0 tabular-nums text-my-tertiary">{fmtBytes(bytes)}</span>
              if (!sourceRunId) return (
                <div key={path} title={path} className="flex items-center justify-between gap-2 text-my-xs">{label}{size}</div>
              )
              return (
                <div className="te-diff-row" key={`${sourceRunId}:${path}`}>
                  <button type="button" className="te-diff-trigger" aria-expanded={open} title={path}
                    aria-label={`查看产物 ${path}`} onClick={() => setExpandedFile(open ? null : path)}>
                    <span className="flex items-center min-w-0 gap-2">
                      <ChevronRight size={12} className="my-disclosure-chevron shrink-0" data-open={open || undefined} aria-hidden="true" />
                      {label}
                    </span>
                    {size}
                  </button>
                  <DisclosureGrid mode="flow" open={open} innerClassName="px-2.5 pb-2.5">
                    <ArtifactPreview sessionId={session.id} runId={sourceRunId} path={path} />
                  </DisclosureGrid>
                </div>
              )
            })}
          </div>}

          <div className="flex flex-wrap items-center gap-2">
            {primary !== 'submit' && submitAction}
            {primary !== 'sync' && syncAction}
            {reviewSessionId && onOpenSession && (
              <Button size="sm" variant="ghost" onClick={() => onOpenSession(reviewSessionId)}>
                <Eye size={12} aria-hidden="true" />打开独立复核
              </Button>
            )}
            {(isPlan || session.intent === 'implement' && (files.length > 0 || hasAssistantOutput)) && (
              session.workspaceKey === 'local'
                ? <LocalSessionReview session={session} selected={selected} disabled={busy} />
                : collaboration.button('review', selected)
            )}
            {collaboration.button('runs')}
          </div>
        </div>
      </DisclosureGrid>
      {collaboration.dialog}
      <ModalPresence value={deliverySession === session.id}>
        {() => <LazyStage layout="flow" label="读取工单">
          <TaskExternalDeliveryAction session={session} onClose={() => setDeliverySession(undefined)} />
        </LazyStage>}
      </ModalPresence>
    </section>
  )
}

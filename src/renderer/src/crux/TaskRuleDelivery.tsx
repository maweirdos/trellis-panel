import { useRef, useState, type JSX } from 'react'
import type { ProductTaskResults } from '@shared/product-task-entry'
import type { CruxWorkspaceContext } from '@shared/crux-remote'
import type { CruxTask } from '@shared/crux'
import type { TeamRuleDelivery } from '@shared/team-rule-delivery'
import { teamRuleDeliveryReviewCommandSchema, type TeamRuleDeliveryReview, type TeamRuleDeliveryReviewCommand } from '@shared/team-rule-delivery-history'
import type { ExecutionArtifactRef } from '@shared/team-execution-artifacts'
import { api } from '../api'
import { Button, LabeledDisclosure, Segmented, SummaryDisclosure } from '../my/ui'
import { Field, Select, textareaClass } from './ui'
import type { TaskSourceOwner } from './pages/task-detail/use-task-source'

const outcomes = {
  passed: '已对照检查通过', failed: '定向检查未通过', helpful: '有帮助', 'not-helpful': '无帮助', misleading: '造成误导',
} as const
const acceptanceQuickReasons: Record<'passed' | 'failed', string> = {
  passed: '按最新检查报告核对通过',
  failed: '对照最新检查报告未遵循该规则',
}
type ReviewKind = TeamRuleDeliveryReview['kind']
type Outcome = TeamRuleDeliveryReview['outcome']
type AttemptOptions = NonNullable<ProductTaskResults['ruleReviewOptions']>[number]['attempts'][number]
type ReviewEditor = { row: TeamRuleDelivery; kind: ReviewKind; options: AttemptOptions; prior?: TeamRuleDeliveryReview }

function ruleKey(item: Pick<TeamRuleDelivery, 'executionId' | 'generation' | 'nodeId' | 'attempt' | 'packageId' | 'versionId'>): string {
  return JSON.stringify([item.executionId, item.generation, item.nodeId, item.attempt, item.packageId, item.versionId])
}

function reviewStorageKey(context: CruxWorkspaceContext, task: CruxTask, row: TeamRuleDelivery, kind: ReviewKind): string {
  return `crux.rule-review.v1:${JSON.stringify([
    context.connectionId, context.actorId, context.instanceId, context.projectId, context.epoch,
    task.spaceId, task.id, task.createdAt, ruleKey(row), kind,
  ])}`
}

function readPendingReview(key: string): TeamRuleDeliveryReviewCommand | undefined {
  try { return teamRuleDeliveryReviewCommandSchema.parse(JSON.parse(localStorage.getItem(key) ?? 'null')) }
  catch { return undefined }
}

function clearPendingReview(key: string, commandId: string): void {
  try { if (readPendingReview(key)?.commandId === commandId) localStorage.removeItem(key) }
  catch { /* A retained command can be safely reconciled again. */ }
}

function deliveryLabel(item: TeamRuleDelivery): string {
  const content = item.content === 'full' || item.content === 'unmeasured' ? undefined : {
    partial: '部分正文', 'index-only': '仅索引', omitted: '已省略', unavailable: '规则不可用',
  }[item.content]
  switch (item.packet) {
    case 'written': return item.content === 'full' ? '已写入本次运行' : content ?? '规则正文待核对'
    case 'unknown': return content ? `${content} · 发送结果待核对` : '发送结果待核对'
    case 'not-sent': return '未发送'
    case 'admitted': return '已进入发送'
    case 'send-entered': return '正在发送'
    default: return content ? `已准备 · ${content}` : '已选上'
  }
}

export function TaskRuleDelivery({ value, task, context, source, loading, reload, openReport }: {
  value: ProductTaskResults; task: CruxTask; context: CruxWorkspaceContext; source: TaskSourceOwner
  loading: boolean; reload(): void; openReport(ref: ExecutionArtifactRef, title: string): void
}): JSX.Element | null {
  const [editor, setEditor] = useState<ReviewEditor>()
  const rows = value.ruleDelivery ?? []
  if (!rows.length && !value.ruleDeliveryReadError) return null
  const canReview = source.canWrite() && Boolean(api.teamDesktop?.ruleDeliveryReview)
  const reviewIndex = new Map<string, TeamRuleDeliveryReview[]>()
  for (const review of value.ruleDeliveryReviews ?? []) {
    const key = ruleKey(review)
    const replies = reviewIndex.get(key) ?? []
    replies.push(review)
    reviewIndex.set(key, replies)
  }
  return <section aria-label="规则送达与验收" className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="my-item-title">采用的规则</h4>
      <Button size="sm" variant="ghost" onClick={reload} disabled={loading || !source.available}>核对送达</Button>
    </div>
    <ul className="space-y-2">{rows.map(row => {
      const key = ruleKey(row)
      const reviews = reviewIndex.get(key) ?? []
      const permissions = value.ruleReviewOptions?.find(item => item.executionId === row.executionId)
      const options = permissions?.attempts.find(item => item.nodeId === row.nodeId && item.attempt === row.attempt)
      const current = editor && ruleKey(editor.row) === key ? editor : undefined
      const acceptEnabled = Boolean(options?.reports.length && options.codeRevisions.length)
      const pendingAcceptance = canReview && readPendingReview(reviewStorageKey(context, task, row, 'acceptance'))
      const pendingEffect = canReview && readPendingReview(reviewStorageKey(context, task, row, 'effect'))
      const open = (kind: ReviewKind): void => {
        if (!options || !source.canWrite()) return
        setEditor({ row, kind, options, prior: reviews.find(item => item.kind === kind && item.actorId === context.actorId) })
      }
      return <li key={key} className="min-w-0 space-y-1 pb-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <span className="my-item-title min-w-0 break-words">{row.title}{row.version === null ? '' : ` · v${row.version}`}</span>
          <span className="my-item-description tabular-nums">
            {deliveryLabel(row)} · {row.executionId === value.executionId ? '' : '既往执行 · '}第 {row.attempt} 次尝试
            {row.withdrawn ? ' · 版本已撤回' : ''}{row.shared ? '' : ' · 本机记录'}
          </span>
        </div>
        {reviews.length > 0 && <LabeledDisclosure label={`验收与反馈（${reviews.length}）`}>
          <ul className="mt-1 space-y-1 text-my-xs text-my-secondary">{reviews.map(review => <li key={review.reviewId} className="break-words">
            <span className="my-item-title">{outcomes[review.outcome]}</span>
            {review.reason && <span className="ml-2">{review.reason}</span>}
            {review.codeRevision && <span className="ml-2 my-item-description font-mono" title={review.codeRevision}>{review.codeRevision.slice(0, 12)}</span>}
            {review.evidence.map(reference => {
              const report = options?.reports.find(item => item.ref.versionId === reference.versionId && item.ref.bodyDigest === reference.digest)
              return report ? <Button key={reference.versionId} size="sm" variant="ghost"
                onClick={() => openReport(report.ref, report.title)}>阅读检查报告</Button> : null
            })}
          </li>)}</ul>
        </LabeledDisclosure>}
        {canReview && options && !editor && <div className="flex flex-wrap gap-2">
          {(permissions?.acceptance || pendingAcceptance) && <Button size="sm" variant="ghost" disabled={!acceptEnabled && !pendingAcceptance}
            onClick={() => open('acceptance')}>{pendingAcceptance ? '核对定向验收' : '记录定向验收'}</Button>}
          {permissions?.acceptance && !acceptEnabled && !pendingAcceptance && <span className="my-item-description self-center">待同步本次检查报告和 Git 提交</span>}
          {(permissions?.effect || pendingEffect) && <Button size="sm" variant="ghost" onClick={() => open('effect')}>
            {pendingEffect ? '核对规则反馈' : '反馈规则效果'}</Button>}
        </div>}
        {current && <RuleReviewForm key={reviewStorageKey(context, task, row, current.kind)} editor={current} task={task} context={context} source={source}
          onCancel={() => setEditor(undefined)} onSaved={() => { setEditor(undefined); reload() }} openReport={openReport} />}
      </li>
    })}</ul>
    {value.ruleDeliveryTruncated && <p role="status" className="my-item-description">此处显示最近的送达与验收记录。</p>}
    {value.ruleDeliveryReadError && <p role="status" className="my-item-description">{value.ruleDeliveryReadError}</p>}
  </section>
}

function RuleReviewForm({ editor, task, context, source, onSaved, onCancel, openReport }: {
  editor: ReviewEditor; task: CruxTask; context: CruxWorkspaceContext; source: TaskSourceOwner
  onSaved(): void; onCancel(): void; openReport(ref: ExecutionArtifactRef, title: string): void
}): JSX.Element {
  const { row, kind, prior, options } = editor
  const acceptance = kind === 'acceptance'
  const storageKey = reviewStorageKey(context, task, row, kind)
  const [original, setOriginal] = useState(() => readPendingReview(storageKey))
  const initial = original ?? prior
  const latestRevision = options.codeRevisions.at(-1) ?? ''
  const latestReportVersion = options.reports.at(-1)?.ref.versionId ?? ''
  const [outcome, setOutcome] = useState<Outcome | ''>(initial?.outcome ?? '')
  const [reason, setReason] = useState(initial?.reason ?? '')
  const [revision, setRevision] = useState(() => {
    if (initial?.codeRevision && options.codeRevisions.includes(initial.codeRevision)) return initial.codeRevision
    return acceptance ? latestRevision : ''
  })
  const [reportVersion, selectReport] = useState(() => {
    const existingVersion = initial?.evidence[0]?.versionId
    if (existingVersion && options.reports.some(item => item.ref.versionId === existingVersion)) return existingVersion
    return acceptance ? latestReportVersion : ''
  })
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const inFlight = useRef(false)
  const report = options.reports.find(item => item.ref.versionId === reportVersion)
  const canSave = Boolean(outcome && (!acceptance || reason.trim() && report && options.codeRevisions.includes(revision)))
  const choices: Outcome[] = acceptance ? ['passed', 'failed'] : ['helpful', 'not-helpful', 'misleading']
  const quickReason = outcome === 'passed' || outcome === 'failed' ? acceptanceQuickReasons[outcome] : ''
  const canSwitchEvidence = options.codeRevisions.length > 1 || options.reports.length > 1
  const usingCustomEvidence = (revision && revision !== latestRevision) || (reportVersion && reportVersion !== latestReportVersion)
  const submit = async (): Promise<void> => {
    const { connectionId, instanceId, projectId, epoch } = context
    const ticket = source.ticket()
    if (!connectionId || !instanceId || !projectId || !epoch || !row.generation || !outcome || !api.teamDesktop?.ruleDeliveryReview
      || inFlight.current || !source.canWrite(ticket) || (!canSave && !original)) return
    const taskRef = { instanceId, projectId, spaceId: task.spaceId, taskId: task.id, taskCreatedAt: task.createdAt }
    const command = original ?? {
      contractVersion: 1, commandId: crypto.randomUUID(), expectedEpoch: epoch, task: taskRef,
      reviewId: prior?.reviewId ?? crypto.randomUUID(), expectedRevision: prior?.revision ?? null,
      kind, outcome, reason: reason.trim(), codeRevision: acceptance ? revision : null,
      evidence: acceptance && report ? [{ versionId: report.ref.versionId, digest: report.ref.bodyDigest }] : [],
      executionId: row.executionId, generation: row.generation, nodeId: row.nodeId, attempt: row.attempt,
      packageId: row.packageId, versionId: row.versionId,
    } satisfies TeamRuleDeliveryReviewCommand
    try {
      const alreadyPending = readPendingReview(storageKey)
      if (alreadyPending && alreadyPending.commandId !== command.commandId) {
        setError('另一窗口有一笔提交待核对，请关闭并打开原提交。')
        return
      }
      localStorage.setItem(storageKey, JSON.stringify(teamRuleDeliveryReviewCommandSchema.parse(command)))
    } catch {
      setError('无法在本机保留原提交，请检查存储后再试。')
      return
    }
    inFlight.current = true
    setBusy(true); setError('')
    try {
      const reply = await api.teamDesktop.ruleDeliveryReview({ task: taskRef, connectionId, command })
      const pending = !reply.ok && (reply.outcomeUnknown !== false ||
        ['NETWORK_UNAVAILABLE', 'SERVICE_UNAVAILABLE', 'SERVICE_CLOSED', 'SCOPE_CHANGED'].includes(reply.code))
      if (!pending) clearPendingReview(storageKey, command.commandId)
      if (!source.owns(ticket)) return
      if (reply.ok) { onSaved(); return }
      setOriginal(pending ? command : undefined)
      setError(reply.error)
    } catch {
      if (source.owns(ticket)) {
        setOriginal(command)
        setError('提交结果待核对。')
      }
    } finally {
      inFlight.current = false
      if (source.owns(ticket)) setBusy(false)
    }
  }
  const blocked = busy || Boolean(original) || !source.canWrite()
  return <form className="space-y-2 pt-1" aria-label={acceptance ? '定向验收' : '规则效果反馈'}
    onSubmit={event => { event.preventDefault(); void submit() }}>
    <Field label={acceptance ? '检查结论' : '规则效果'}>
      <Segmented value={outcome} size="sm" ariaLabel={acceptance ? '检查结论' : '规则效果'} className="flex-wrap">
        {choices.map(value => <button
          key={value}
          type="button"
          disabled={blocked}
          aria-pressed={outcome === value}
          onClick={() => setOutcome(value)}
          className="my-segment my-segment-label"
        >{outcomes[value]}</button>)}
      </Segmented>
    </Field>
    {acceptance && <div className="space-y-2 rounded-my-base border border-my-line bg-my-panel-header px-3 py-2 text-my-xs text-my-secondary">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 break-words tabular-nums">
          已关联{revision === latestRevision ? '最新' : '所选'}提交 <code className="font-mono text-my-primary">{revision ? revision.slice(0, 12) : '未选'}</code>
          {report ? ` · ${report.title}` : ''}
        </span>
        {report && <Button size="sm" variant="ghost" onClick={() => openReport(report.ref, report.title)}>阅读检查报告</Button>}
      </div>
      {canSwitchEvidence && <SummaryDisclosure defaultOpen={Boolean(usingCustomEvidence)} summary="更换提交或检查报告">
        <div className="grid gap-2 sm:grid-cols-2">
          <Field label="检查的 Git 提交"><Select value={revision} onChange={setRevision} disabled={blocked} ariaLabel="检查的 Git 提交"
            options={options.codeRevisions.map((value, index) => ({ value, label: `${index === options.codeRevisions.length - 1 ? '最新 · ' : ''}${value.slice(0, 12)}` }))} size="sm" className="w-full" /></Field>
          <Field label="本次检查报告"><Select value={reportVersion} onChange={selectReport} disabled={blocked} ariaLabel="本次检查报告"
            options={options.reports.map((item, index) => ({ value: item.ref.versionId, label: `${index === options.reports.length - 1 ? '最新 · ' : ''}${item.title}` }))} size="sm" className="w-full" /></Field>
        </div>
      </SummaryDisclosure>}
    </div>}
    <Field label={acceptance ? '检查依据' : '理由（选填）'}>
      <div className="space-y-1.5">
        <textarea className={textareaClass} rows={2} maxLength={2000} disabled={blocked}
          aria-label={acceptance ? '检查依据' : '理由（选填）'} value={reason} onChange={event => setReason(event.target.value)} />
        {acceptance && quickReason && reason.trim() !== quickReason && !blocked && <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="outline" onClick={() => setReason(quickReason)}>填入常用依据：{quickReason}</Button>
        </div>}
      </div>
    </Field>
    {error && <p role="alert" className="break-words text-my-xs text-my-danger-text">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" size="sm" variant="soft" disabled={busy || (!canSave && !original) || !source.canWrite()}>
        {busy ? '正在提交…' : original ? '核对原提交' : '提交'}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>{original ? '稍后核对' : '取消'}</Button>
    </div>
  </form>
}

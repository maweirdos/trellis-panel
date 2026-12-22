import { Check, FileText, ScrollText } from 'lucide-react'
import { useRef, useState, type JSX, type ReactNode } from 'react'
import { Button, LabeledDisclosure, NumberTicker } from '@/my/ui'
import { isAcpPermissionReviewable } from '@shared/acp-permission-review'
import type { ProductTaskView } from '@shared/product-task-entry'

type Permission = ProductTaskView['permissions'][number]

export function TaskPermission({ request, disabled, respond }: {
  request: Permission
  disabled: boolean
  respond(request: Permission, optionId: string): Promise<void>
}): JSX.Element {
  const flight = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const review = request.reviewContext
  const reviewable = isAcpPermissionReviewable(review) && request.sessionId && request.turnId && request.connectionGeneration
  const answer = async (optionId: string): Promise<void> => {
    if (disabled || flight.current) return
    flight.current = true
    setPending(true)
    setError('')
    try { await respond(request, optionId) }
    catch (cause) { setError(cause instanceof Error ? cause.message : '确认结果待核对。') }
    finally { flight.current = false; setPending(false) }
  }
  const code = 'my-scrollbar max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-my-base bg-my-canvas p-2'
  return <fieldset className="min-w-0 space-y-2 text-my-xs text-my-primary" aria-label="操作确认">
    <legend className="my-item-title break-all">{request.tool || '操作确认'}</legend>
    {review?.command && <pre className={code} tabIndex={0}>{review.command}</pre>}
    {review?.cwd && <p className="break-all text-my-secondary">运行目录　{review.cwd}</p>}
    {review?.changes?.map((change, index) => <div key={`${change.path}:${index}`} className="min-w-0 space-y-1">
      <p className="break-all text-my-secondary">{change.path}</p>
      {change.patch !== undefined ? <pre className={code} tabIndex={0}>{change.patch}</pre> : <>
        <p className="text-my-secondary">变更前</p><pre className={code} tabIndex={0}>{change.oldText ?? '未提供'}</pre>
        <p className="text-my-secondary">变更后</p><pre className={code} tabIndex={0}>{change.newText ?? '未提供'}</pre>
      </>}
    </div>)}
    {!reviewable && <p className="text-my-warning-text">{review?.unavailable || '缺少完整的操作或会话信息，请拒绝或停止后核对。'}</p>}
    {review?.details && <LabeledDisclosure label="操作详情" defaultOpen={!review.command && !review.changes?.length}>
      <pre className={code} tabIndex={0}>{review.details}</pre>
    </LabeledDisclosure>}
    <div className="flex flex-wrap gap-2">{request.options.map(option => <Button size="sm" variant="outline"
      key={option.optionId} disabled={disabled || pending || !reviewable && !option.kind?.startsWith('reject')}
      onClick={() => void answer(option.optionId)}>{option.name}</Button>)}</div>
    {error && <p role="alert" className="text-my-danger-text">{error}</p>}
  </fieldset>
}

const inputLabels = { full: '全文', partial: '部分正文', 'index-only': '仅索引', omitted: '未带入', unavailable: '不可用' }
const deliveryLabels = { prepared: '已准备', admitted: '已受理', 'not-sent': '未发送', unknown: '发送结果待核对', written: '材料回执待核对' }

export function ProductTaskEvidence({ view, actor, reconcile }: { view: ProductTaskView; actor: string; reconcile?: ReactNode }): JSX.Element {
  const preflight = view.contextPreflight
  const evidence = view.evidence
  const session = evidence?.session
  const written = view.promptWritten && session?.promptWritten && evidence?.delivery === 'written' && session.turnId &&
    session.connectionGeneration && evidence.packetDigest && evidence.packetDigest === preflight?.packetDigest
  const reduced = !view.historical && view.state === 'prepared' && preflight?.needsConfirmation
  const preview = preflight?.entries.filter(item => item.status === 'full' || item.status === 'partial') ?? []
  const titles = preflight ? preview : view.materials
  const deliveredLabel = view.historical ? '原执行已送达' : '已送达本轮'
  const summary = reduced ? '部分材料需要确认' : written ? deliveredLabel
    : view.historical ? '原执行材料' : preflight ? '本轮材料' : '已采用'
  const hasMaterials = Boolean(preflight ? preflight.entries.length || reduced : !view.historical && view.materials.length)
  const delivery = written ? deliveredLabel : evidence?.delivery ? deliveryLabels[evidence.delivery]
    : view.promptWritten ? '已发送请求' : '等待发送回执'
  return <div className="min-w-0 space-y-2">
    {evidence && !(written && hasMaterials) && <div role="status" className="text-my-xs text-my-secondary">
      <span key={delivery} className="my-phase-swap">{delivery}</span>
    </div>}
    {hasMaterials && <LabeledDisclosure key={preflight?.reviewDigest} defaultOpen={reduced}
      label={<span className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 break-all">
        <span role="status" className="inline-flex items-center gap-1">
          {written && !view.historical && <Check size={13} className="my-check-draw text-my-success-text" aria-hidden="true" />}
          <span key={summary} className={reduced ? 'my-phase-swap text-my-warning-text' : 'my-phase-swap'}>{summary}</span>
        </span>
        {titles.slice(0, 2).map((item, index) => <span key={index} className="inline-flex min-w-0 items-center gap-1 text-my-primary">
          {'selection' in item && item.selection.source.kind === 'governance'
            ? <ScrollText size={13} className="shrink-0" /> : <FileText size={13} className="shrink-0" />}
          <span className="max-w-48 truncate" title={item.title}>{item.title}</span>
          {'status' in item && item.status === 'partial' && <span className="shrink-0 text-my-warning-text">部分正文</span>}
        </span>)}
        {titles.length > 2 && <NumberTicker value={`+${titles.length - 2}`} />}
      </span>}>
      <ul className="mt-2 min-w-0 space-y-2 text-my-xs text-my-secondary">
        {preflight ? preflight.entries.map(item => <li className="min-w-0" key={item.selection.id}>
          <div className="flex flex-wrap items-center gap-x-2">
            {item.selection.source.kind === 'governance' ? <ScrollText size={13} /> : <FileText size={13} />}
            <span className="min-w-0 flex-1 break-all text-my-primary">{item.title}</span>
            <span className={item.status !== 'full' ? 'text-my-warning-text' : undefined}>{item.selection.required ? '必需 · ' : ''}{inputLabels[item.status]}</span>
          </div>
        </li>) : view.materials.map((item, index) => <li key={index} className="break-all">{item.title} · {item.version}</li>)}
      </ul>
    </LabeledDisclosure>}
    {(view.executionId || preflight || reconcile) && <LabeledDisclosure label="执行依据">
      <dl className="mt-2 space-y-1 break-all text-my-xs text-my-secondary">
        <div>处理人　{actor}</div>
        {view.executionId && <div>执行　{view.executionId} · 第 {view.generation} 代{view.attempt && ` · 第 ${view.attempt} 次`}</div>}
        {preflight?.entries.map(item => <div key={item.selection.id}>{item.title} · {item.deliveredBytes} / {item.sourceBytes} B · {item.selection.source.kind === 'governance' || item.selection.source.kind === 'confirmed-document'
          ? `版本 ${item.selection.source.versionId} · ` : ''}正文摘要 {item.sourceDigest}</div>)}
        {view.preparationId && <div>准备　{view.preparationId}</div>}
        {preflight && <div>输入摘要　{preflight.inputDigest}</div>}
        {evidence && session && <>
          <div>派发　{evidence.dispatchId}</div>
          <div>引擎　{session.agentId} · {view.engine?.conversation ? '原生会话' : 'ACP'} {session.adapterVersion}</div>
          {session.modelId && <div>模型　{session.modelId}</div>}
          <div>会话　{session.sessionId}</div>
          {evidence.conversation && <div>会话记录　{evidence.conversation.threadId} · {evidence.conversation.runId}</div>}
          {session.backendSessionId && <div>原生会话　{session.backendSessionId}</div>}
          {session.turnId && <div>原生回合　{session.turnId}</div>}
          {session.connectionGeneration && <div>连接代次　{session.connectionGeneration}</div>}
          {session.configurationDigest && <div>配置摘要　{session.configurationDigest}</div>}
          {evidence.packetDigest && <div>控制包摘要　{evidence.packetDigest}</div>}
          {evidence.transportPromptDigest ? <div>发送内容摘要　{evidence.transportPromptDigest}</div>
            : session.promptDigest && <div>请求摘要　{session.promptDigest}</div>}
          {evidence.outputs.map(output => <div key={output.outputId}>{output.outputId} · {output.byteLength} B · {output.bodyDigest}</div>)}
        </>}
      </dl>
      {reconcile}
    </LabeledDisclosure>}
  </div>
}

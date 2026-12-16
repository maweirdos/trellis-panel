import { useState, type JSX } from 'react'
import { Check, Pause, Play, RefreshCw, RotateCcw, Send, Square } from 'lucide-react'
import { isCollaborationApi, validCollaborationFiles } from '@shared/collaboration-api-models'
import { evaluateFlow } from '@shared/workflow/dynamic'
import { matchingQuestions } from '@shared/workflow/dynamic-evidence'
import type {
  CollaborationControl, CollaborationItem, CollaborationPolicy, CollaborationRun, CollaborationTarget
} from '@shared/model-collaboration'
import { Field, textareaClass } from '../crux/ui'
import { Button, Checkbox, LabeledDisclosure, Modal, Tooltip } from '../my/ui'
import { dependsOn } from './StepFlow'
import { StepModel, usePlanCatalog } from './StepModel'
import { modelIssue } from './workbench-model'
import { stepDrafts } from './workbench-storage'

type Action = CollaborationControl['action']
type Request = Pick<CollaborationControl, 'action' | 'stepId' | 'target' | 'text' | 'answerQuestionIds' | 'scopeKeys'>
type Decision = { action: 'apply' | 'deliver' | 'stop' | 'retry' | 'message'; item?: CollaborationItem; revision: number }
export type ActionState = {
  run: CollaborationRun
  busy?: string
  restriction: string
  submit: (request: Request) => Promise<boolean>
  decide: (action: Decision['action'], item?: CollaborationItem) => void
}

export const actionNames: Record<Action, string> = {
  pause: '暂停', resume: '继续', confirm: '确认结果', stop: '停止协作', retry: '重试',
  message: '发送补充', apply: '应用到原工程', deliver: '交付到团队任务', reconcile: '核对回执', sync: '重新同步进度'
}

function canDeliver(run: CollaborationRun): boolean {
  return Boolean(run.team && run.status === 'completed' && !run.deliveredAt && !run.released && run.canDeliver)
}

function releasesWriter(run: CollaborationRun): boolean {
  return Boolean(run.team && run.requiresClaim && !run.deliveredAt && !run.released && (run.status === 'failed' || run.status === 'completed'))
}

function retryName(item?: CollaborationItem): string {
  return item?.status === 'completed' || item?.status === 'confirm' ? '退回返工' : '重试'
}

export function RunActions({ run, busy, restriction, submit, decide }: ActionState): JSX.Element | null {
  if (run.released || run.deliveredAt) return null
  if (run.pendingAction) {
    const label = { release: '重试释放执行权', apply: '核对应用结果', deliver: restriction ? '核对交付回执' : '核对并继续交付' }[run.pendingAction]
    return <Button size="sm" variant="outline" disabled={!!busy}
      onClick={() => void submit({ action: 'reconcile' })}><RefreshCw size={13} aria-hidden="true" />{label}</Button>
  }
  const active = ['preparing', 'running', 'waiting'].includes(run.status)
  const completed = run.status === 'completed'
  const uncertain = run.status === 'unknown' || run.items.some(item => item.status === 'unknown')
  return <div className="flex flex-wrap items-center gap-1.5">
    {!restriction && !uncertain && run.team && run.executionId && run.syncError && run.status !== 'stopping' &&
      <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void submit({ action: 'sync' })}>
        <RefreshCw size={13} aria-hidden="true" />重新同步进度
      </Button>}
    {!restriction && !uncertain && active && <Button size="sm" variant="outline" disabled={!!busy}
      onClick={() => void submit({ action: 'pause' })}><Pause size={13} aria-hidden="true" />暂停</Button>}
    {!restriction && !uncertain && run.status === 'paused' && <Button size="sm" variant="primary" disabled={!!busy}
      onClick={() => void submit({ action: 'resume' })}><Play size={13} aria-hidden="true" />继续</Button>}
    {uncertain && <Button size="sm" variant="outline" disabled={!!busy}
      onClick={() => void submit({ action: 'reconcile' })}><RefreshCw size={13} aria-hidden="true" />核对回执</Button>}
    {(active || run.status === 'paused' || uncertain || run.personal && run.status === 'failed') && run.status !== 'stopping' &&
      <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => decide('stop')}>
        <Square size={13} aria-hidden="true" />停止协作
      </Button>}
    {!restriction && !uncertain && completed && !run.appliedAt && Boolean(run.diff || run.files?.length) &&
      <Button size="sm" variant="outline" disabled={!!busy} onClick={() => decide('apply')}>应用到原工程</Button>}
    {releasesWriter(run) && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => decide('stop')}>释放执行权</Button>}
    {!restriction && !uncertain && canDeliver(run) &&
      <Button size="sm" variant="primary" disabled={!!busy} onClick={() => decide('deliver')}>交付到团队任务</Button>}
  </div>
}

function ScopeSelection({ item, state }: { item: CollaborationItem; state: ActionState }): JSX.Element {
  const [excluded, setExcluded] = useState<string[]>([])
  const source = state.run.items.find(step => step.id === item.flow?.source)
  const candidates = item.flow && evaluateFlow(item.flow, source?.observation)
  if (candidates?.kind !== 'expand' || source?.commandId !== item.decision?.sourceCommand) {
    return <p className="my-item-description" role="alert">候选范围已变化，请重新核对调查。</p>
  }
  const keys = candidates.objects.map(object => object.key).filter(key => !excluded.includes(key))
  return <div className="w-full min-w-0 space-y-2">
    <p className="my-item-description">本次检查 {keys.length} / {candidates.objects.length} 项，调整仅对本轮生效。</p>
    <ul className="space-y-2">
      {candidates.objects.map(object => <li key={object.key}>
        <label className="flex cursor-pointer items-start gap-2">
          <Checkbox checked={keys.includes(object.key)} ariaLabel={`检查${object.label} · ${object.key}`} disabled={!!state.busy}
            onChange={checked => setExcluded(current => checked ? current.filter(key => key !== object.key) : [...current, object.key])} />
          <span className="min-w-0 break-words">
            <span className="my-item-title">{object.label}</span>
            <span className="my-item-description block">{object.detail}{object.missing && ` · 待补充${object.missing}`}</span>
          </span>
        </label>
      </li>)}
    </ul>
    {!keys.length && <p role="status" className="my-item-description">至少保留一项，或返回调查步骤重新核对范围。</p>}
    <Button size="sm" variant="soft" disabled={!!state.busy || !keys.length} onClick={() => void state.submit({
      action: 'confirm', stepId: item.id, ...(excluded.length && { scopeKeys: keys }),
    })}><Check size={14} aria-hidden="true" />确认范围并开始检查</Button>
  </div>
}

export function StepActions({ item, state }: { item: CollaborationItem; state: ActionState }): JSX.Element | null {
  const { run, busy, restriction, submit, decide } = state
  if (run.released || run.pendingAction || run.deliveredAt || run.appliedAt || run.status === 'stopping' || run.status === 'stopped') return null
  const stop = !restriction && ['preparing', 'running', 'waiting', 'unknown'].includes(item.status)
  const writable = !restriction && run.status !== 'unknown' && !run.items.some(step => step.status === 'unknown')
  const retry = writable && !item.expanded && !item.awaitingScope && !item.decision?.skipped &&
    ['completed', 'confirm', 'failed', 'stopped'].includes(item.status)
  const message = writable && item.kind !== 'check' && (!item.flow || item.flow.type === 'when') &&
    ['input', 'waiting', 'running', 'pending'].includes(item.status) &&
    !['stopped', 'failed', 'completed'].includes(run.status)
  const messageIssue = item.status === 'waiting' && !item.question ? '当前请求不能用普通文本答复。'
    : !['pending', 'input'].includes(item.status) && isCollaborationApi((item.dispatched ?? item.target)?.instanceId)
    ? 'API 模型仅在步骤开始前支持补充指令。'
    : item.messages.length >= 32 ? '该步骤已达到 32 条补充指令上限。' : ''
  const exhausted = retry && run.items.find(step => !['pending', 'blocked', 'input'].includes(step.status) &&
    step.attempt > run.plan.maxRetries && (step.id === item.id || dependsOn(run.items, step, item.id)))
  const retryIssue = exhausted ? `“${exhausted.name}”已到重试上限，请检查结果后发起新协作。`
    : retry && run.items.some(step => ['preparing', 'running', 'waiting', 'stopping'].includes(step.status) &&
      dependsOn(run.items, step, item.id)) ? '请先停止依赖此结果的运行中步骤。' : ''
  if (!retry && !message && !stop && item.status !== 'confirm') return null
  return <div className="flex flex-wrap gap-1.5">
    {writable && item.status === 'confirm' && (item.awaitingScope
      ? <ScopeSelection key={item.commandId} item={item} state={state} />
      : <Button size="sm" variant="soft" disabled={!!busy}
      onClick={() => void submit({ action: 'confirm', stepId: item.id })}>
      <Check size={14} aria-hidden="true" />确认结果
    </Button>)}
    {message && <Tooltip label={messageIssue || `${item.question ? '回答问题' : '补充指令'} · ${item.name}`}>
      <Button size="sm" variant="ghost" disabled={!!busy || !!messageIssue} onClick={() => decide('message', item)}>
        <Send size={13} aria-hidden="true" />{item.question ? '回答问题' : '补充指令'}
      </Button>
    </Tooltip>}
    {retry && <Tooltip label={retryIssue || `${retryName(item)} · ${item.name}`}>
      <Button size="sm" variant="ghost" disabled={!!busy || !!retryIssue} onClick={() => decide('retry', item)}>
        <RotateCcw size={13} aria-hidden="true" />{retryName(item)}
      </Button>
    </Tooltip>}
    {stop && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => decide('stop', item)}>
      <Square size={13} aria-hidden="true" />停止步骤
    </Button>}
  </div>
}

export function RunDecision({ state, decision, owner, policy, onClose }: {
  state: ActionState
  decision: Decision
  owner: string
  policy?: CollaborationPolicy
  onClose: () => void
}): JSX.Element {
  const { run, submit, busy } = state
  const { action, item } = decision
  const release = action === 'stop' && !item && releasesWriter(run)
  const answering = action === 'message' && item?.question
  const [questions] = useState(() => answering && item ? matchingQuestions(run, item) : [])
  const [together, setTogether] = useState(questions.length > 1)
  const answers = together ? questions : questions.filter(question => question.id === item?.id)
  const liveQuestions = answering && item ? matchingQuestions(run, item) : []
  const stillWaiting = answers.length > 0 && answers.every(question =>
    liveQuestions.some(live => live.id === question.id && live.question?.id === question.question?.id))
  const title = answering ? '回答问题' : action === 'retry' ? retryName(item) : release ? '释放执行权'
    : action === 'stop' && item ? '停止步骤' : actionNames[action]
  const draftKey = JSON.stringify([owner, run.id, item?.id, item?.attempt, item?.commandId, action, item?.question?.id])
  const [draft, setDraft] = useState(() => {
    const saved = stepDrafts.get(draftKey)
    const received = saved?.submittedAtCount !== undefined && item?.messages.slice(saved.submittedAtCount)
      .some(message => message.attempt === item.attempt && message.text === saved.text.trim())
    return saved && !received ? saved : { text: '', target: undefined }
  })
  const retryModel = action === 'retry' && item && item.kind !== 'check'
  const target = draft.target ?? item?.target
  const catalog = usePlanCatalog(retryModel ? run.cwd : '', retryModel ? [{ ...item, target }] : [])
  const targetProblem = retryModel ? modelIssue(catalog, run.items, item, Boolean(run.team), target) : ''
  const fileSteps = action === 'retry' && item ? run.items.flatMap(step => {
    const destination = step.id === item.id ? target : step.target
    if (step.kind !== 'implement' || !destination || !isCollaborationApi(destination.instanceId) ||
      (step.id !== item.id && !dependsOn(run.items, step, item.id))) return []
    return [{ step, destination }]
  }) : []
  const missingFiles = fileSteps.find(({ step }) => !validCollaborationFiles(step.apiFiles))
  const stale = run.revision !== decision.revision && !stillWaiting || run.released || run.pendingAction || Boolean(run.deliveredAt) ||
    (action === 'deliver' && !canDeliver(run))
  const reason = stale ? '运行状态已更新，请返回核对后重新操作。'
    : missingFiles ? `“${missingFiles.step.name}”没有有效的 API 文件授权。请新建协作并指定文件。`
    : targetProblem ? targetProblem
    : action === 'message' && !draft.text.trim() ? '请填写补充指令。' : ''
  function change(next: typeof draft): void {
    const value = { text: next.text, target: next.target }
    setDraft(value)
    if (value.text || value.target) stepDrafts.set(draftKey, value)
    else stepDrafts.delete(draftKey)
  }
  async function send(): Promise<void> {
    if (reason || busy) return
    const submitted = action === 'message' && item ? { ...draft, submittedAtCount: item.messages.length } : draft
    if (action === 'message') stepDrafts.set(draftKey, submitted)
    const ok = await submit({
      action, stepId: item?.id, text: draft.text.trim() || undefined, target: draft.target,
      ...(answers.length && { answerQuestionIds: answers.map(answer => answer.question!.id) }),
    })
    if (ok && stepDrafts.get(draftKey) === submitted) stepDrafts.delete(draftKey)
    onClose()
  }
  return <Modal open placement="center" width={500} ariaLabel={title} onClose={onClose}>
    <div className="my-scrollbar flex max-h-[var(--my-modal-max-height)] flex-col gap-3.5 overflow-y-auto px-6 py-5 text-my-primary">
      <h3 className="break-words text-my-md font-semibold">{title}{item && ` · ${item.name}`}</h3>
      {action === 'stop' && <p className="my-item-title">{release
        ? '这次协作将结束，保留本机工作副本。未交付的成果不会发给团队，之后需要重新领取执行权。'
        : item ? '将停止这个步骤及正在执行的下游步骤。其他独立步骤可继续运行，已生成的工作副本会保留。'
        : '停止当前运行中的步骤，取消后续派发。已生成的工作副本会保留。'}</p>}
      {action === 'apply' && <>
        <p className="my-item-title">将在原工程写入本次协作的文件改动。请先核对差异，原工程必须没有未提交改动且基线一致。</p>
        <p className="break-all font-mono text-my-xs">{run.cwd}</p>
        {run.base && <p className="my-item-description break-all">基线 {run.base}</p>}
        {run.files?.length ? <div className="model-workbench-text my-scrollbar">{run.files.join('\n')}</div> : null}
        {run.diff && <LabeledDisclosure label="查看差异"><pre className="model-workbench-text my-scrollbar">{run.diff}</pre></LabeledDisclosure>}
      </>}
      {action === 'deliver' && <>
        <p className="my-item-title">任务成员将能查看步骤结果、各次尝试的状态、模型编号和参数，以及下方的检查报告与代码补丁。请核对内容中是否有敏感信息。</p>
        <div className="space-y-2">
          {run.items.map(step => <LabeledDisclosure key={step.id}
            label={`${step.kind === 'check' ? '检查报告' : '步骤结果'} · ${step.name} · 第 ${step.attempt} 次`}>
            {step.history.length > 0 && <p className="my-item-description mt-2">
              包含之前 {step.history.length} 次尝试的状态、模型编号和参数，不含原回复。
            </p>}
            <div className="model-workbench-text my-scrollbar mt-2">{step.output || '仅有执行记录'}</div>
            {step.scopeKeys && <p className="my-item-description break-all">本轮选中的对象 · {step.scopeKeys.join('、')}</p>}
            {step.observation?.items?.map(object => <p className="my-item-description break-words" key={object.key}>
              {object.key} · {object.label} · {object.detail}{object.missing && ` · ${object.missing}`}
            </p>)}
          </LabeledDisclosure>)}
          {run.diff && <>
            <p className="my-item-description break-all">集成检查报告包含 git diff --check 结果、基线 {run.base} 和补丁摘要。</p>
            <LabeledDisclosure label="源代码补丁">
              <pre className="model-workbench-text my-scrollbar mt-2">{run.diff}</pre>
            </LabeledDisclosure>
          </>}
        </div>
        <p className="my-item-description">私人对话不会随附。交付后释放执行权，提测和验收仍需单独办理。</p>
      </>}
      {action === 'retry' && <p className="my-item-title">重新执行这个步骤，依赖它的后续结果将失效。原尝试保留在记录中。
        {item?.output && '填写返工要求时，会将原结果的前 4,000 字和文件名一起发送给本次所选模型。'}</p>}
      {answering && <p className="my-item-title whitespace-pre-wrap break-words">{answering.text}</p>}
      {questions.length > 1 && <label className="my-item-description flex items-start gap-2 break-words">
        <Checkbox ariaLabel="相同问题一起回答" checked={together} disabled={!!busy} onChange={setTogether} />
        同一份回答也用于{questions.filter(question => question.id !== item?.id).map(question => `「${question.name}」`).join('、')}
      </label>}
      {(action === 'message' || action === 'retry') && <Field label={answering ? '你的回答' : action === 'message' ? '补充指令' : '返工要求（可选）'}>
        <textarea className={textareaClass} rows={4} maxLength={answering ? 4000 : 8000} autoFocus disabled={!!busy}
          value={draft.text} onChange={event => change({ ...draft, text: event.target.value })} />
      </Field>}
      {retryModel && <StepModel catalog={catalog} cwd={run.cwd} target={target} kind={item.kind} disabled={Boolean(busy || stale)}
        fixed={policy?.mode === 'locked' ? policy.steps.find(step => step.id === (item.instance?.stepId ?? item.id)) : undefined}
        onChange={next => change({ ...draft, target: next })} />}
      {!stale && !missingFiles && fileSteps.map(({ step, destination }) => <div className="min-w-0 space-y-1" key={step.id}>
        <p className="break-words text-my-xs text-my-warning-text">“{step.name}”执行时将向 {destination.providerId || destination.instanceId} 的 {destination.modelId} 重新发送下列文件内容。请先核对文件和接收方。</p>
        <div className="model-workbench-text my-scrollbar font-mono">{step.apiFiles?.join('\n')}</div>
        <p className="my-item-description">模型无法直接访问本机。改动只写入独立工作副本，仍需人工确认。</p>
      </div>)}
      {(stale || missingFiles || targetProblem) && <p role="status" className="break-words text-my-xs text-my-warning-text">{reason}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={onClose}>取消</Button>
        <Tooltip label={reason || title}>
          <Button variant={action === 'stop' || action === 'apply' ? 'danger' : 'primary'}
            disabled={!!reason || !!busy} onClick={() => void send()}>{busy ?? (together ? `回答这 ${answers.length} 项` : title)}</Button>
        </Tooltip>
      </div>
    </div>
  </Modal>
}

export type RunDecisionState = Decision
export type RunRequest = Request

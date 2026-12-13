import { useState, type JSX } from 'react'
import { CheckCircle2, Circle, CircleAlert, Clock3, History, RefreshCw } from 'lucide-react'
import { isCollaborationApi } from '@shared/collaboration-api-models'
import type {
  CollaborationAttempt, CollaborationItem, CollaborationList, CollaborationPolicy, CollaborationRun, CollaborationTarget
} from '@shared/model-collaboration'
import { api } from '../api'
import { FeedbackNotice } from '../my/FeedbackNotice'
import { Button, EmptyState, LabeledDisclosure, ModalPresence, SummaryDisclosure } from '../my/ui'
import {
  actionNames, RunActions, RunDecision, StepActions, type ActionState, type RunDecisionState, type RunRequest
} from './RunActions'
import { useCollaborationCommand, useCollaborationRuns } from './useCollaborationRuns'
import { matchesRun } from './workbench-scope'

type Status = CollaborationRun['status'] | CollaborationAttempt['status']
const statusNames: Record<Status, string> = {
  preparing: '准备中', pending: '待执行', running: '运行中', waiting: '等待处理', confirm: '待确认结果',
  paused: '已暂停', stopping: '正在停止', stopped: '已停止', completed: '已完成', failed: '执行失败',
  unknown: '待核对', blocked: '受阻'
}
const stepNames = { plan: '制定方案', implement: '隔离开发', review: '评审', check: '本机检查' }
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
})

function StatusLabel({ status }: { status: Status }): JSX.Element {
  const completed = status === 'completed'
  const warning = ['blocked', 'waiting', 'unknown', 'confirm'].includes(status)
  const failed = status === 'failed'
  const Icon = completed ? CheckCircle2 : warning || failed ? CircleAlert : status === 'pending' ? Circle : Clock3
  const tone = completed ? 'text-my-success-text' : failed ? 'text-my-danger-text' : warning ? 'text-my-warning-text' : 'text-my-secondary'
  return <span className={`inline-flex shrink-0 items-center gap-1 text-my-xs ${tone}`}>
    <Icon size={13} aria-hidden="true" />{statusNames[status]}
  </span>
}

function optionText(options: CollaborationTarget['options']): string {
  return (options ?? []).map(option => `${option.id} ${String(option.value)}`).join(' · ')
}

function targetText(target?: CollaborationTarget): string {
  return target ? [target.modelId, target.instanceId, target.providerId, optionText(target.options)].filter(Boolean).join(' · ') : '暂无记录'
}

function Changes({ files, diff }: Pick<CollaborationAttempt, 'files' | 'diff'>): JSX.Element | null {
  if (!files?.length && !diff) return null
  return <LabeledDisclosure label={`文件改动${files?.length ? ` · ${files.length} 个文件` : ''}`}>
    {files?.length ? <div className="model-workbench-text my-scrollbar mt-2 font-mono">{files.join('\n')}</div> : null}
    {diff && <pre className="model-workbench-text my-scrollbar mt-2">{diff}</pre>}
  </LabeledDisclosure>
}

function Attempt({ attempt, check, apiFiles }: {
  attempt: CollaborationAttempt; check: boolean; apiFiles?: string[]
}): JSX.Element {
  const confirmed = [attempt.confirmedModel ?? '模型未确认', optionText(attempt.confirmedOptions) ||
    (attempt.dispatched?.options?.length ? '参数未确认' : '')].filter(Boolean).join(' · ')
  return <div className="min-w-0 space-y-2">
    {!check && <dl className="model-workbench-evidence">
      <dt>指定</dt><dd>{targetText(attempt.target)}</dd>
      <dt>已发送</dt><dd>{targetText(attempt.dispatched)}</dd>
      {attempt.threadSelection && <><dt>线程配置</dt><dd>{[
        attempt.threadSelection.modelId, attempt.threadSelection.providerId, attempt.threadSelection.effort
      ].filter(Boolean).join(' · ')}</dd></>}
      <dt>回合确认</dt><dd>{confirmed}</dd>
    </dl>}
    {apiFiles?.length && isCollaborationApi((attempt.dispatched ?? attempt.target)?.instanceId) ? <>
      <p className="my-item-description">API 开发授权 · 限以下 {apiFiles.length} 个文件，工作副本中的改动需人工确认</p>
      <div className="model-workbench-text my-scrollbar font-mono">{apiFiles.join('\n')}</div>
    </> : null}
    {attempt.error && <FeedbackNotice variant="inline" title={statusNames[attempt.status]}
      diagnostic={attempt.error} announcement={false} />}
    {attempt.feedback && <LabeledDisclosure label="返工要求">
      <div className="model-workbench-text my-scrollbar mt-2">{attempt.feedback}</div>
    </LabeledDisclosure>}
    {attempt.output && <LabeledDisclosure label={attempt.outputExcerpt ? '步骤结果 · 前 4,000 字' : '步骤结果'} defaultOpen={attempt.status === 'confirm'}>
      <div className="model-workbench-text my-scrollbar mt-2">{attempt.output}</div>
    </LabeledDisclosure>}
    <Changes files={attempt.files} diff={attempt.diff} />
    <LabeledDisclosure label="回执详情">
      <dl className="model-workbench-evidence mt-2">
        <dt>命令</dt><dd>{attempt.commandId}</dd>
        {attempt.threadId && <><dt>会话</dt><dd>{attempt.threadId}</dd></>}
        {attempt.worktree && <><dt>工作副本</dt><dd>{attempt.worktree}</dd></>}
        {attempt.runId && <><dt>回合</dt><dd>{attempt.runId}</dd></>}
        {attempt.startedAt !== undefined && <><dt>开始</dt><dd>{dateFormat.format(attempt.startedAt)}</dd></>}
        {attempt.finishedAt !== undefined && <><dt>结束</dt><dd>{dateFormat.format(attempt.finishedAt)}</dd></>}
        {attempt.schedulingMs !== undefined && <><dt>调度等待</dt><dd>{attempt.schedulingMs} 毫秒</dd></>}
        {attempt.preparationMs !== undefined && <><dt>授权与副本准备</dt><dd>{attempt.preparationMs} 毫秒</dd></>}
        {attempt.dispatchMs !== undefined && <><dt>派发前总耗时</dt><dd>{attempt.dispatchMs} 毫秒</dd></>}
        {attempt.acceptedAt !== undefined && <><dt>收到受理回执</dt><dd>{dateFormat.format(attempt.acceptedAt)}</dd></>}
        {attempt.usage && <><dt>用量</dt><dd>输入 {attempt.usage.input} · 输出 {attempt.usage.output} tokens</dd></>}
      </dl>
    </LabeledDisclosure>
  </div>
}

function Step({ item, state }: { item: CollaborationItem; state: ActionState }): JSX.Element {
  const { run } = state
  const dependencies = item.dependsOn.map(parent => run.items.find(other => other.id === parent)?.name ?? parent)
  return <section className="min-w-0 space-y-2 border-t border-my-line py-3.5">
    <header className="flex flex-wrap items-center gap-2">
      <h4 className="my-item-title min-w-0 break-words">{item.name}</h4>
      <span className="my-item-description">{stepNames[item.kind]} · 第 {item.attempt} 次</span>
      <StatusLabel status={item.status} />
    </header>
    <LabeledDisclosure label={dependencies.length ? `依赖 ${dependencies.join('、')} · 步骤输入` : '步骤输入'}>
      <div className="model-workbench-text my-scrollbar mt-2">
        {item.agentId && <p>角色 {item.agentId}</p>}
        {item.instruction && <p>{item.instruction}</p>}
        {item.messages.map((message, index) => <p key={`${message.at}-${index}`}>
          第 {message.attempt} 次 · {dateFormat.format(message.at)} · {message.text}
        </p>)}
      </div>
    </LabeledDisclosure>
    <Attempt key={item.attempt} attempt={item} check={item.kind === 'check'} apiFiles={item.apiFiles} />
    {item.status === 'waiting' && <FeedbackNotice variant="compact" tone="warning"
      title={item.question ? '需要你回答' : '等待引擎处理'}
      description={item.question?.text ?? '没有可直接回答的单个文本问题。补充指令不能代替审批或多项选择。'} />}
    {item.history.length > 0 && <LabeledDisclosure label={`历史尝试 · ${item.history.length} 次`}>
      {item.history.map(entry => <SummaryDisclosure key={entry.commandId} className="mt-2 text-my-xs"
        summary={<><span>第 {entry.attempt} 次</span><StatusLabel status={entry.status} /></>}>
        <Attempt attempt={entry} check={item.kind === 'check'} apiFiles={run.plan.steps.find(step => step.id === item.id)?.apiFiles} />
      </SummaryDisclosure>)}
    </LabeledDisclosure>}
    <StepActions item={item} state={state} />
  </section>
}

interface PanelProps {
  scope: CollaborationList
  current: () => boolean
  owner: string
  restriction: string
  policy?: CollaborationPolicy
  selected?: string
  onSelect: (runId: string) => void
  onConfigure: () => void
}

function RunDetail({ scope, current, owner, restriction, policy, run, accept, refresh }: PanelProps & {
  run: CollaborationRun
  accept: (run: CollaborationRun) => void
  refresh: () => void
}): JSX.Element {
  const command = useCollaborationCommand(JSON.stringify([owner, run.id]), current)
  const [decision, setDecision] = useState<RunDecisionState>()
  const completed = run.items.filter(item => item.status === 'completed').length
  async function submit(request: RunRequest): Promise<boolean> {
    const bridge = api?.modelCollaboration
    if (!bridge || !current() || document.hidden || (restriction && !['stop', 'reconcile'].includes(request.action))) return false
    const input = { ...scope, ...request, runId: run.id, revision: run.revision }
    const updated = await command.submit(`正在${actionNames[request.action]}…`, input, async commandId => {
      const result = await bridge.control({ ...input, commandId }).catch(() => undefined)
      if (input.action === 'message' && (!result || !result.ok && result.unconfirmed) && current()) {
        const records = await bridge.list({ ...scope, runId: run.id })
        const accepted = records.ok && records.value.find(entry => entry.id === run.id && entry.items.some(item =>
          item.id === input.stepId && item.messages.some(message => message.commandId === commandId && message.text === input.text)))
        if (accepted) return { ok: true, value: accepted }
      }
      if (!result) throw new Error('未收到操作回执。')
      return result
    },
      result => matchesRun(result, scope.cwd, scope.team) && result.id === run.id && result.revision >= run.revision)
    if (current()) {
      if (updated) accept(updated)
      refresh()
    }
    return Boolean(updated)
  }
  const state: ActionState = { run, restriction, busy: command.busy, submit,
    decide: (action, item) => setDecision({ action, item, revision: run.revision }) }
  return <article className="my-scrollbar min-h-0 min-w-0 overflow-y-auto px-6 pb-3" aria-label="运行详情">
    <header className="flex flex-wrap items-center gap-2 pt-3">
      <h3 className="min-w-0 break-words text-my-sm font-medium">{run.plan.name}</h3>
      <StatusLabel status={run.status} />
      <span className="my-item-description mr-auto tabular-nums">已完成 {completed} / {run.items.length} 步</span>
      <RunActions {...state} />
    </header>
    <div className="space-y-2 py-3">
      <p className="my-item-title whitespace-pre-wrap break-words">{run.goal}</p>
      {run.source && <LabeledDisclosure label="本次采用的方案原文">
        <div className="model-workbench-text my-scrollbar mt-2">{run.source.text}</div>
      </LabeledDisclosure>}
      <LabeledDisclosure label="运行依据">
        <dl className="model-workbench-evidence mt-2">
          <dt>原工程</dt><dd>{run.cwd}</dd>
          {run.expectation && <>
            <dt>任务阶段</dt><dd>{run.expectation.stage === 'planning' ? '技术规划' : '开发'}</dd>
            <dt>固定输入</dt><dd>r{run.expectation.inputRevision} · {run.expectation.bundleDigest ?? '原任务摘要'}</dd>
            {run.expectation.approvalId && <><dt>批准事件</dt><dd>{run.expectation.approvalId}</dd></>}
          </>}
          {run.worktree && <><dt>工作副本</dt><dd>{run.worktree}</dd></>}
          {run.base && <><dt>基线</dt><dd>{run.base}</dd></>}
          <dt>运行</dt><dd>{run.id} · 版本 {run.revision}</dd>
          <dt>开始</dt><dd>{dateFormat.format(run.createdAt)}</dd>
          <dt>限制</dt><dd>并发 {run.plan.maxConcurrency} · 重试 {run.plan.maxRetries} 次</dd>
          {run.source && <><dt>来源</dt><dd>{run.source.threadId} · {run.source.messageId}</dd></>}
        </dl>
      </LabeledDisclosure>
      <Changes diff={run.diff} files={run.files} />
      {run.appliedAt && <p className="my-item-description">已应用到原工程 · {dateFormat.format(run.appliedAt)}</p>}
      {run.deliveredAt && <p className="my-item-description">已交付到团队任务 · {dateFormat.format(run.deliveredAt)}</p>}
      {run.team && run.requiresClaim && run.released && !run.deliveredAt && <p className="my-item-description">已释放执行权，未交付</p>}
      {run.team && run.requiresClaim && !run.released && run.status === 'completed' && run.base && !run.diff &&
        <FeedbackNotice variant="compact" tone="warning" title="没有可交付的代码改动" description="可退回开发岗位返工，或释放本次执行权。" />}
      {restriction && <FeedbackNotice variant="compact" tone="warning" title={restriction} />}
      {(run.syncError || run.pendingAction) && <FeedbackNotice variant="compact" tone="warning"
        title={run.pendingAction ? {
          apply: '原工程写入结果待核对', deliver: '团队交付尚未确认', release: '团队执行权尚未释放'
        }[run.pendingAction] : '进度尚未同步到团队'}
        description={run.syncError || run.error} announcement={false} />}
      {run.error && run.error !== run.syncError && (!run.pendingAction || run.syncError) &&
        <FeedbackNotice variant="compact" title="运行提示" description={run.error} announcement={false} />}
      {command.busy && <p role="status" className="my-item-description">{command.busy}</p>}
      {command.error && <FeedbackNotice variant="compact" title="操作未确认" description={command.error} />}
    </div>
    {run.items.map(item => <Step item={item} state={state} key={item.id} />)}
    <ModalPresence value={decision}>{pending => <RunDecision state={state} owner={owner} policy={policy}
      decision={pending} onClose={() => setDecision(undefined)} />}</ModalPresence>
  </article>
}

export function RunPanel(props: PanelProps): JSX.Element {
  const { scope, current, selected, onSelect, onConfigure } = props
  const { runs, detail, error, refresh, accept } = useCollaborationRuns(scope, selected, current)
  return <div className="model-workbench-history min-h-0 flex-1 border-t border-my-line">
    <nav className="model-workbench-sidebar flex min-h-0 min-w-0 flex-col bg-my-sidebar" aria-label="运行记录">
      <div className="flex shrink-0 items-center justify-between gap-2 px-4 py-2">
        <span className="my-item-description">本机运行记录</span>
        <button type="button" className="my-icon-control" aria-label="刷新协作记录" onClick={refresh}>
          <RefreshCw size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="model-workbench-list my-scrollbar min-h-0 overflow-y-auto px-2 pb-2">
        {runs?.map(run => <button type="button" key={run.id} onClick={() => onSelect(run.id)}
          aria-current={(selected ?? detail?.id) === run.id ? 'page' : undefined}
          className="my-nav-item flex w-full min-w-0 flex-col gap-1 rounded-my-base px-2 py-2 text-left">
          <span className="my-item-title w-full truncate" title={run.goal}>{run.goal}</span>
          <span className="my-item-description flex w-full flex-wrap items-center justify-between gap-1">
            <StatusLabel status={run.status} />{dateFormat.format(run.createdAt)}
          </span>
        </button>)}
      </div>
    </nav>
    {error ? <div className="my-scrollbar min-h-0 overflow-y-auto p-4">
      <FeedbackNotice title="无法读取协作记录" description={error}
        actions={<Button variant="outline" size="sm" onClick={refresh}>重新读取</Button>} />
    </div> : detail ? <RunDetail key={detail.id} {...props} run={detail} accept={accept} refresh={refresh} /> :
      runs?.length === 0 ? <EmptyState size="compact" title="当前工程暂无协作记录" icon={<History size={18} />}
        action={<Button variant="outline" onClick={onConfigure}>配置协作</Button>} /> :
        <p role="status" className="my-item-description p-6">正在读取协作记录…</p>}
  </div>
}

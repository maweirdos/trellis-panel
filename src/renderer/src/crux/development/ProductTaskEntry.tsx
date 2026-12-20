import { Code2, Play, RefreshCw, Square, TriangleAlert } from 'lucide-react'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { AgentActivityMark } from '@/acp/AgentActivityMark'
import { openLocalProviders } from '@/acp/runtime-settings'
import { TaskRemoteRuntime } from '@/applications/TaskRemoteRuntime'
import { TaskContinuation } from '@/crux/execution/TaskContinuation'
import { useTaskDraft, useTaskDraftField } from '@/crux/pages/task-detail/task-drafts'
import { useCrux } from '@/crux/store'
import { Field, inputClass, textareaClass } from '@/crux/ui'
import { Button, Checkbox, Dropdown, DropdownItem, LabeledDisclosure } from '@/my/ui'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import type { ProductTaskApi } from '@shared/product-task-entry'
import { ProductTaskEnginePicker, useProductTaskEngine } from './ProductTaskEngine'
import { ProductTaskEvidence, TaskPermission } from './ProductTaskEvidence'
import { executionLabel, isFileOutput, matchesPreparedLaunch, outputNames, selectOutputs, taskFileChoices } from './product-task-launch'
import { useProductTask } from './useProductTask'
import { TaskActivityContext, type TaskActivity } from './task-activity'

interface EntryProps {
  snapshot: CruxSnapshot
  task: CruxTask
  client: ProductTaskApi
  legacy: ReactNode
  compact?: 'rail' | 'inline'
  usesCollaboration?: boolean
  disabled?: boolean
  openRequest?: number
  resourceRefresh?: number
  planningOwnerRevision?: number
  onOpenWorkflow?(): void
  onOpenInputs?(): void
  onOpenAssignment?(): void
  onOpenResources?(): void
  onExecutionChanged?(): void
  autoStart?: { id: string; inputsReady: boolean }
  onAutoStartHandled?(): void
}

const corrections = {
  registered: '已登记', queued: '排队中', dispatching: '正在发送', running: '修改中',
  completed: '本轮已结束', failed: '修改失败', cancelled: '已取消', unknown: '结果待核对',
}

export function ProductTaskEntry({ snapshot, task, client, legacy, compact, disabled, usesCollaboration, openRequest, resourceRefresh = 0,
  planningOwnerRevision = 0, onOpenWorkflow, onOpenInputs, onOpenAssignment, onOpenResources, onExecutionChanged, autoStart,
  onAutoStartHandled }: EntryProps): JSX.Element | null {
  const context = useCrux(state => state.workspaceContext)
  const entry = useProductTask(client, task, resourceRefresh, planningOwnerRevision, onExecutionChanged)
  const { view, query, operation, stopping, loading, error, readError, act, canWrite } = entry
  const root = useRef<HTMLElement>(null)
  const agent = snapshot.agents.find(item => item.id === task.executor?.id && item.spaceId === task.spaceId && task.executor.kind === 'agent')
  const handler = snapshot.members.find(member => member.id === (view?.actorId ?? task.workflow?.handlerId))
  const draft = useTaskDraft(snapshot, context, { kind: 'workflow', spaceId: task.spaceId, task,
    creationContext: ['product-development', task.assigneeGeneration, task.workflow?.history.at(-1)?.id] })
  const [instruction, setInstruction] = useTaskDraftField(draft, 'instruction', '')
  const [paths, setPaths] = useTaskDraftField<Record<string, string>>(draft, 'paths', {})
  const [acknowledged, setAcknowledged] = useState<{ entryId: string; digest: string }>()
  const [correction, setCorrection] = useTaskDraftField(draft, `correction:${view?.entryId}`, '')
  const [correctionIntent, setCorrectionIntent] = useState<Parameters<ProductTaskApi['correct']>[0]>()
  const entryId = view?.entryId
  const collaboration = view?.collaboration || usesCollaboration && (!entryId || view?.successor)
  const prepare = Boolean(view?.owner === 'native' && !collaboration && (!entryId || view.successor) && !view.readOnly)
  const prepared = view?.state === 'prepared' && !view.historical
  const busy = Boolean(operation || stopping || disabled)
  const writable = Boolean(view && !view.readOnly && (!view.historical || view.successor) && canWrite())
  const engine = useProductTaskEngine(draft, agent, view, prepare && writable)
  const target = prepare ? engine.engine : view?.engine
  const modelName = target?.conversation?.model ?? (prepare ? engine.selectedAcp : view?.codexAcpModel)
  const isAcp = Boolean(target && !target.conversation && target.agentId === 'codex')
  const reviewDigest = view?.contextPreflight?.reviewDigest
  const confirmed = Boolean(entryId && reviewDigest && acknowledged?.entryId === entryId && acknowledged.digest === reviewDigest)
  const fixedPaths = Object.fromEntries((view?.outputSelections ?? []).flatMap(item =>
    item.source.kind === 'file' ? [[item.outputId, item.source.relativePath]] : []))
  const retry = Boolean(view?.retryOf && !view.successor)
  const selectedPaths = retry ? fixedPaths : { ...fixedPaths, ...paths }
  const selected = view ? selectOutputs(view, selectedPaths) : { outputs: [] }
  const changed = Boolean((prepare || prepared && !view?.retryOf) && view?.taskUpdatedAt && view.taskUpdatedAt !== task.updatedAt)
  const fileChoices = useMemo(() => writable && (prepare || prepared) && !changed && !retry && !readError &&
    view?.outputs.some(item => item.kind === 'selected-file') ? taskFileChoices(task) : [],
    [task, writable, prepare, prepared, changed, retry, readError, view?.outputs])
  const canLaunch = !busy && !loading && !readError && !changed && writable && !selected.issue &&
    (prepare ? Boolean(engine.engine && view?.sourceDigest && view.blockers.every(item => ['directory', 'runtime'].includes(item.target)))
      : prepared && !view?.blockers.length && !view?.contextPreflightError && (!view?.contextPreflight?.needsConfirmation || confirmed))
  const feedback = view?.successor?.feedback ?? view?.feedback
  const canStop = Boolean(entryId && !view?.readOnly && !view?.cleanupConfirmed &&
    (operation === 'start' || !['preparing', 'prepared'].includes(view?.state ?? '')))
  const inProgress = operation === 'prepare' ? '正在准备工程' : operation === 'start' ? '正在启动'
    : operation === 'share' ? '正在同步成果' : operation === 'retry' ? '正在重新准备' : operation === 'reconcile' ? '正在核对原操作' : ''
  const reportActivity = useContext(TaskActivityContext)
  const label = readError || changed ? '状态待核对' : stopping ? '正在停止' : view?.permissions.length ? '等待操作确认'
    : inProgress || (error ? '操作未完成' : view ? executionLabel(view) : loading ? '正在核对开发条件' : '暂时无法读取')
  const activity: TaskActivity['kind'] | undefined =
    readError || changed || error || view?.permissions.length ? 'attention'
    : stopping || inProgress ? 'working'
    : !view || view.readOnly || view.successor ? undefined
    : view.awaitingOutputReview ? 'review'
    : view.outputSharePending || view.state === 'unknown' || view.state === 'failed' || view.outcome === 'failed' ? 'attention'
    : view.preparationPending || ['starting', 'running', 'stop-requested'].includes(view.state) ? 'working'
    : view.state === 'idle' || view.state === 'stopped' ? 'finished' : undefined
  useLayoutEffect(() => {
    if (!reportActivity || compact || collaboration || view?.owner === 'legacy' || view?.historical || !activity) return
    reportActivity({ label, kind: activity })
    return () => reportActivity()
  }, [reportActivity, compact, collaboration, view?.owner, view?.historical, activity, label])

  useEffect(() => {
    if (openRequest) { root.current?.focus({ preventScroll: true }); root.current?.scrollIntoView({ block: 'nearest' }) }
  }, [openRequest])
  useEffect(() => {
    if (correctionIntent && view?.entryId === correctionIntent.entryId && view.corrections?.some(item => item.commandId === correctionIntent.commandId)) {
      setCorrectionIntent(undefined)
      if (correction.trim() === correctionIntent.text) setCorrection('')
    }
  }, [view, correctionIntent, correction, setCorrection])

  const launch = async (automatic: boolean): Promise<void> => {
    if (!view || !canLaunch) return
    const acknowledge = automatic ? undefined : draft.acknowledge(['instruction', 'paths', 'engine'])
    await act(prepare ? 'prepare' : 'start', async (accept, starting) => {
      let ready = view
      if (prepare) {
        const selection = engine.engine
        if (!selection) return
        const successor = view.successor
        const reply = await client.prepare({ ...query, engine: selection, expectedSource: view.sourceDigest,
          ...(engine.selectedAcp && { expectedCodexAcpModel: engine.selectedAcp }),
          ...(!successor && view.continuation && { continuation: view.continuation.selection }),
          ...(successor && { successor: { predecessorEntryId: successor.predecessorEntryId,
            returnEventId: successor.returnEventId, expectedInputBundle: successor.expectedInputBundle } }) })
        if (reply.ok && !reply.value.entryId && (successor || view.continuation) &&
          reply.value.sourceDigest === view.sourceDigest && reply.value.blockers.length &&
          reply.value.blockers.every(item => item.target === 'directory' || item.target === 'runtime')) {
          accept({ ok: true, value: { ...view, blockers: reply.value.blockers } })
          return
        }
        const next = accept(reply)
        if (!next || !matchesPreparedLaunch(view, next, selection, engine.selectedAcp)) return
        ready = next
      }
      if (!ready.entryId || !canWrite()) return
      starting(ready.entryId)
      const waiting = ready.outputReviewMode && selected.outputs.length > 0
      const reply = await client.start({ entryId: ready.entryId, instruction: automatic || ready.retryOf ? '' : instruction,
        outputs: selected.outputs, ...(waiting && { waitForOutputReview: true }),
        ...(confirmed && { acknowledgeReducedInput: reviewDigest }) })
      if (reply.ok && reply.value.entryId === ready.entryId && reply.value.evidence) acknowledge?.()
      return reply
    })
  }
  const handledStart = useRef<string>()
  useEffect(() => {
    if (!autoStart || handledStart.current === autoStart.id) return
    // A refresh retains the old view for display only. A confirmed blocker consumes
    // the click even if the independent task-input read is still in flight.
    if (!busy && loading) return
    const blocked = busy || readError || changed || collaboration || view?.blockers.length || selected.issue ||
      instruction.trim() || draft.snapshot()?.has('engine') || selected.outputs.some(item => item.source.kind === 'file')
    const resolvingModel = prepare && writable && !target && !engine.issue &&
      (engine.catalog.status === 'idle' || engine.catalog.status === 'loading' || engine.model)
    if (!blocked && (!autoStart.inputsReady || resolvingModel)) return
    handledStart.current = autoStart.id
    onAutoStartHandled?.()
    if (!blocked && canLaunch) void launch(true)
  }, [autoStart, loading, busy, prepare, writable, readError, changed, selected, target, engine.issue,
    engine.catalog.status, engine.model, view, canLaunch, collaboration, instruction, draft, onAutoStartHandled])
  if (collaboration) return compact
    ? <Button size="sm" variant="soft" disabled={disabled} onClick={onOpenWorkflow}>查看协作分工</Button>
    : null
  if (view?.owner === 'legacy') return <>{legacy}</>
  const launchButton = <Button size="sm" variant="primary" disabled={!canLaunch} onClick={() => launch(false)} data-task-start>
    <Play size={13} />
    {inProgress || (view?.successor ? '开始返工' : prepare && view?.continuation ? view.continuation.label : '开始开发')}
  </Button>
  const stopButton = canStop && <Button size="sm" variant="ghost" disabled={stopping} onClick={() => void entry.stop()}>
    <Square size={13} />{stopping ? '正在停止' : '停止'}
  </Button>
  const agentName = prepare ? agent?.name : view?.agentName
  const targetLine = !readError && !changed && <div className="flex min-w-0 flex-wrap gap-x-3 gap-y-1 break-all text-my-xs text-my-secondary">
    {context.projectName && <span>团队项目 {context.projectName}</span>}
    {view?.resourceName && <span>仓库 {view.resourceName}</span>}
    {view?.directoryName && <span>工程目录 {view.directoryName}</span>}
    {agentName && (compact || view?.historical && !view.successor) && <span>Agent {agentName}</span>}
    {target && modelName && (compact || !prepare) && <span>{isAcp ? 'Codex' : target.conversation?.instanceId} · {modelName}</span>}
  </div>
  const fileOutputs = view?.outputs.filter(item => isFileOutput(item.kind)) ?? []
  const fields = fileOutputs.map(item => <div key={item.id} className="min-w-0 space-y-1">
    <Field label={`${outputNames[item.kind]}相对路径${item.required ? '' : '（选填）'}`}>
      <input className={inputClass} aria-label={`${outputNames[item.kind]}的工程相对路径`}
        maxLength={4096} value={selectedPaths[item.id] ?? ''} readOnly={retry} disabled={busy}
        onChange={event => setPaths({ ...paths, [item.id]: event.target.value })} />
    </Field>
    {item.kind === 'selected-file' && fileChoices.length > 0 && <Dropdown disabled={busy} width={320} trigger={({ open, toggle }) =>
      <Button size="sm" variant="ghost" disabled={busy} aria-expanded={open} onClick={toggle}>从需求与方案选取</Button>}>
      {close => fileChoices.map(path => <DropdownItem key={path} selected={selectedPaths[item.id] === path}
        onClick={() => { setPaths({ ...paths, [item.id]: path }); close() }}>
        <span className="whitespace-normal break-all">{path}</span>
      </DropdownItem>)}
    </Dropdown>}
  </div>)
  const fileFields = fileOutputs.length && fileOutputs.every(item => !item.required)
    ? <LabeledDisclosure label="指定交付文件（选填）" defaultOpen={fileOutputs.some(item => Boolean(selectedPaths[item.id]))}>{fields}</LabeledDisclosure>
    : fields
  const sharedOutputs = selected.outputs.map(item => item.source.kind === 'file' ? item.source.relativePath
    : outputNames[view?.outputs.find(output => output.id === item.outputId)?.kind ?? ''] ?? '最终答复')
  const shareNotice = isAcp && selected.outputs.length > 0 && !view?.outputReviewMode &&
    <p className="my-item-description break-all">开发结束后自动同步到团队任务 · {sharedOutputs.join('、')}</p>
  if (compact) {
    const direct = compact === 'rail' && writable && (prepare || prepared) && target && !feedback && !retry && !view?.continuation &&
      !instruction && !view?.blockers.length && !view?.contextPreflightError && !view?.contextPreflight?.needsConfirmation &&
      !readError && !changed && fileOutputs.length <= 1
    const action = view?.permissions.length ? '确认操作' : view?.awaitingOutputReview ? '查看成果' :
      view?.successor ? '查看退回问题' : canStop ? '查看进度' :
        prepare && view?.continuation ? view.continuation.selection.mode === 'device' ? '查看设备交接' : '查看需求变化' :
        view?.state === 'stopped' ? '查看执行结果' :
        view?.state === 'preparing' || readError ? '核对原操作' : view?.blockers.length ? '补齐开发条件' :
          prepare && !target && engine.catalog.status === 'ready' ? '选择开发模型' : view ? '进入开发' : '查看工作记录'
    return <div className="min-w-0 space-y-1">
      {compact === 'rail' && view && targetLine}
      {direct && fileFields}
      {direct && !selected.issue && shareNotice}
      {compact === 'rail' && view?.blockers[0] && <p role="status" className="my-item-description break-words">{view.blockers[0].message}</p>}
      {direct && selected.issue && fileOutputs.some(item => selectedPaths[item.id]) && <p role="status" className="my-item-description">{selected.issue}</p>}
      <div className="flex flex-wrap items-center gap-1">
        {direct && launchButton}
        <Button size="sm" variant={direct ? 'ghost' : 'soft'} disabled={Boolean(disabled || operation === 'prepare')}
          onClick={onOpenWorkflow}>{direct ? '调整' : view?.permissions.length || canStop ? action : inProgress || action}</Button>
        {stopButton}
      </div>
      {(error || readError) && <p role="alert" className="break-words text-my-xs text-my-danger-text">{error || readError}</p>}
    </div>
  }
  const showLaunch = writable && (prepare || prepared)
  const pendingCorrection = view?.corrections?.some(item => !['completed', 'failed', 'cancelled'].includes(item.state))
  const correctionText = view?.correctionPending?.text ?? correction
  const respondDisabled = !writable || stopping || Boolean(readError || changed || view?.blockers.length)
  const canRetry = !view?.historical && view?.cleanupConfirmed && view.state === 'stopped' && (view.canRetry || view.canRestart)
  const requiredOutputFields = fileOutputs.some(item => item.required)
  const showOutputFields = requiredOutputFields || Boolean(selected.issue)
  const reconcile = entryId && !view?.readOnly && !view?.successor && <Button size="sm" variant="ghost" disabled={busy || loading}
    onClick={() => void act('reconcile', () => client.reconcile({ entryId }))}>核对原操作</Button>
  return <section ref={root} tabIndex={-1} className="min-w-0 space-y-3" aria-label="团队任务开发">
    <header className="flex flex-wrap items-center gap-2">
      <h3 className="my-item-title min-w-0 truncate">{view?.historical && !view.successor ? '开发记录' : agentName || '任务开发'}</h3>
      {activity === 'working' || view?.permissions.length
        ? <span className={activity === 'working' ? 'my-page-loading-indicator inline-flex' : 'inline-flex'}>
            <AgentActivityMark phase={view?.permissions.length ? 'waiting' : view?.promptWritten ? 'thinking' : undefined}
              active={activity === 'working'} className="shrink-0 text-my-primary" />
          </span>
        : activity === 'attention' ? <TriangleAlert size={16} className="text-my-warning-text" />
        : !agent && <Code2 size={16} className="text-my-icon-secondary" />}
      <span role="status" className="mr-auto text-my-xs text-my-secondary">
        <span key={label} className="my-phase-swap">{label}</span>
      </span>
      {stopButton}
      <Button size="sm" variant="ghost" aria-label="刷新开发状态" aria-busy={loading} onClick={entry.refresh}>
        <RefreshCw size={13} />
      </Button>
    </header>
    <TaskRemoteRuntime query={{ workspaceKey: context.key, taskId: task.id }}
      expected={{ spaceId: task.spaceId, taskCreatedAt: task.createdAt }} />
    {view && <>
      {targetLine}
      {prepare && view.continuation && !view.successor && <TaskContinuation value={view.continuation} />}
      {feedback && <LabeledDisclosure defaultOpen label="退回问题">
        <p className="my-scrollbar mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words text-my-sm" tabIndex={0}>{feedback.body}</p>
      </LabeledDisclosure>}
      {view.blockers.map(({ target, message }, index) => <div key={`${target}-${index}`} className="flex flex-wrap items-center gap-1 text-my-xs text-my-warning-text">
        <span className="min-w-0 break-words">{message}</span>
        {target === 'assignment' && writable && onOpenAssignment && <Button size="sm" variant="ghost" onClick={onOpenAssignment}>选择执行配置</Button>}
        {['inputs', 'workflow'].includes(target) && onOpenInputs && <Button size="sm" variant="ghost" onClick={onOpenInputs}>选择流程与材料</Button>}
        {target === 'resource' && onOpenResources && <Button size="sm" variant="ghost" onClick={onOpenResources}>选择代码资源</Button>}
        {target === 'runtime' && <Button size="sm" variant="ghost" onClick={openLocalProviders}>模型设置</Button>}
      </div>)}
      {changed && <p role="alert" className="text-my-xs text-my-warning-text">任务内容已更新，请刷新原任务后核对。</p>}
      {view.contextPreflightError && !view.successor && <p role="alert" className="text-my-xs text-my-warning-text">{view.contextPreflightError}</p>}
      {!stopping && view.permissions.map(request => <TaskPermission key={`${entryId}:${request.requestId}:${request.requestDigest}`}
        request={request} disabled={respondDisabled} respond={entry.respond} />)}
      {!view.successor && <ProductTaskEvidence view={view} actor={handler?.name ?? view.actorId ?? '待核对'}
        reconcile={activity === 'working' ? reconcile : null} />}
      {showLaunch && !inProgress && <>
        {prepare && !target && <ProductTaskEnginePicker selection={engine} disabled={busy || loading} />}
        {showOutputFields && fileFields}
        {prepared && view.contextPreflight?.needsConfirmation && entryId && reviewDigest && <label className="flex items-center gap-2 text-my-xs">
          <Checkbox checked={confirmed} disabled={busy} ariaLabel="按所示范围带入建议材料"
            onChange={checked => setAcknowledged(checked ? { entryId, digest: reviewDigest } : undefined)} />
          按所示范围带入建议材料
        </label>}
        <LabeledDisclosure label="更多选项" defaultOpen={Boolean(instruction)}>
          <div className="mt-2 space-y-2">
            {prepare && target && <ProductTaskEnginePicker selection={engine} disabled={busy || loading} />}
            {!showOutputFields && fileFields}
            {!retry && <LabeledDisclosure label="补充要求（选填）" defaultOpen={Boolean(instruction)}>
              <textarea className={textareaClass} aria-label="补充要求" rows={2} value={instruction} disabled={busy}
                maxLength={view.instructionRemaining ?? 32000} onChange={event => setInstruction(event.target.value)} />
            </LabeledDisclosure>}
          </div>
        </LabeledDisclosure>
        {shareNotice}
        <div className="flex flex-wrap items-center gap-2">{launchButton}
          {selected.issue && <span className="my-item-description">{selected.issue}</span>}
        </div>
      </>}
      {view.outputReview && <LabeledDisclosure label="查看本次答复" defaultOpen>
        <p className="my-scrollbar mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words text-my-sm" tabIndex={0}>
          {view.outputReview.reply}{view.outputReview.truncated && '\n\n此处预览前 8,000 个字符。'}
        </p>
      </LabeledDisclosure>}
      {view.corrections?.map(item => <p key={item.commandId} className="my-item-description break-words">
        {corrections[item.state]} · {item.text}{item.detail && ` · ${item.detail}`}
      </p>)}
      {entryId && view.canCorrect && writable && <form className="space-y-2" onSubmit={event => {
        event.preventDefault()
        const text = correctionText.trim()
        if (!text || pendingCorrection || respondDisabled || busy) return
        const original = view.correctionPending ?? correctionIntent
        const commandId = original?.text === text ? original.commandId : crypto.randomUUID()
        const command = { entryId, commandId, text }
        setCorrectionIntent(command)
        void act('correct', () => client.correct(command))
      }}>
        <textarea aria-label="继续修改" className={textareaClass} rows={2} maxLength={32000} placeholder="补充需要调整的地方"
          disabled={busy || Boolean(view.correctionPending)} value={correctionText} onChange={event => setCorrection(event.target.value)} />
        <Button size="sm" variant="outline" type="submit" disabled={busy || respondDisabled || pendingCorrection || !correctionText.trim() || (view.corrections?.length ?? 0) >= 16}>
          {view.correctionPending ? '核对并重试原要求' : '继续修改'}
        </Button>
      </form>}
      {entryId && !view.readOnly && <div className="flex flex-wrap items-center gap-2">
        {(view.awaitingOutputReview || view.outputSharePending) && <Button size="sm" variant="soft"
          disabled={busy || respondDisabled || pendingCorrection || Boolean(view.correctionPending)}
          onClick={() => void act('share', () => client.shareOutputs({ entryId }))}>
          {view.outputSharePending ? '核对并继续同步' : '确认并同步成果到此任务'}
        </Button>}
        {canRetry && <Button size="sm" variant="soft" disabled={busy || !writable || loading}
          onClick={() => void act('retry', () => client.retryPrepare({ entryId, ...(view.canRestart && { afterCompleted: true }) }))}>
          {view.canRestart ? '准备再次执行' : '重新准备'}
        </Button>}
        {activity !== 'working' && reconcile}
      </div>}
    </>}
    {(error || readError) && <p role="alert" className="break-words text-my-xs text-my-danger-text">{error || readError}</p>}
  </section>
}

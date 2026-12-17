import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type JSX } from 'react'
import { ArrowRight, Box, Check, ChevronRight, CircleAlert, Clock3, ExternalLink, GitPullRequest, Loader2, RefreshCw, Server } from 'lucide-react'
import type { CodeDeliveryRecord } from '@shared/task-code-delivery'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import {
  pendingPlatformRecords, releaseStatus, sameBinding, taskReleaseRequestSchema,
  type ReleaseBinding, type TaskReleaseRecord, type TaskReleaseRequest, type TaskReleaseResult,
} from '@shared/task-release'
import { api } from '../../api'
import { Select } from '../../components/Select'
import { Button, DisclosureGrid, LazyStage, SummaryDisclosure } from '../../my/ui'
import { useInteractionGuard, useInteractionSignal } from '../../utils/interaction-scope'
import { taskExecutionApi } from './api'
import { JenkinsReceipt, releaseOptions, TaskJenkins } from './TaskJenkins'
import './TaskRelease.css'

type Build = NonNullable<TaskReleaseRecord['build']>
const states = [
  { value: 'unknown', label: '待核对' }, { value: 'running', label: '进行中' },
  { value: 'passed', label: '成功' }, { value: 'failed', label: '失败' },
] as const
const reviewStates = { open: '审核中', merged: '已合入', closed: '已关闭', locked: '已锁定' }
const reachability = { unknown: '待访问', confirmed: '已访问', failed: '访问失败' }

function ReleaseEvidence({ record }: { record: TaskReleaseRecord }): JSX.Element {
  const { review, build, deployment, jenkins } = record
  return <div className="te-release-evidence my-subview-stage">
    <div className="te-dev-bar justify-between">
      {jenkins ? <Button size="sm" variant="ghost" onClick={() => void api.openExternal(jenkins.url)}>
        Jenkins <ExternalLink size={12} />
      </Button> : <span className="my-item-title">{{ manual: '人工记录', gitlab: 'GitLab', jenkins: 'Jenkins' }[record.source]}</span>}
      <time dateTime={record.at}>{new Date(record.at).toLocaleString()}</time>
    </div>
    {review && <div className="te-release-row">
      <GitPullRequest size={14} />
      <span>{reviewStates[review.state]} · {{ approved: '已批准', pending: '待批准', unknown: '审批待核对' }[review.approval]}</span>
      <span data-result={review.checks}>检查{states.find(item => item.value === review.checks)?.label}</span>
      <Button size="sm" variant="ghost" onClick={() => void api.openExternal(review.url)}>!{review.iid}<ExternalLink size={12} /></Button>
    </div>}
    {[build, deployment].map(item => {
      if (!item) return null
      const isBuild = 'job' in item
      const url = item.url
      return <div key={isBuild ? 'build' : 'deployment'} className="te-release-row">
        {isBuild ? <Box size={14} /> : <Server size={14} />}
        <span>{isBuild ? item.job : item.environment} #{item.id} <code title={item.head}>{item.head.slice(0, 8)}</code></span>
        <span data-result={item.state}>
          {isBuild ? '构建' : '部署'}{states.find(state => state.value === item.state)?.label}
          {!isBuild && <> · <span data-result={item.reachable}>{reachability[item.reachable]}</span></>}
        </span>
        {url && <Button size="sm" variant="ghost" onClick={() => void api.openExternal(url)}>
          {isBuild ? '查看构建' : '测试入口'}<ExternalLink size={12} />
        </Button>}
      </div>
    })}
    {record.source === 'jenkins' && <JenkinsReceipt record={record} current />}
    {record.source !== 'jenkins' && (review || build || deployment) && <SummaryDisclosure summary="提交与产物">
      <div className="grid gap-1 select-text">
        {review && <span>审核源　<code>{review.head}</code></span>}
        {review?.mergedHead && <span>合入　<code>{review.mergedHead}</code></span>}
        {build && <span>检出　<code>{build.head}</code>　{build.artifact}</span>}
        {deployment && <span>运行　<code>{deployment.head}</code>　{deployment.artifact}</span>}
      </div>
    </SummaryDisclosure>}
  </div>
}

function ReleaseForm({ record, disabled, save }: {
  record?: TaskReleaseRecord
  disabled: boolean
  save: (build: Build, deployment?: TaskReleaseRecord['deployment']) => void
}): JSX.Element {
  const { build, deployment } = record ?? {}
  const [include, setInclude] = useState(!!deployment)
  const [built, setBuilt] = useState<Build['state']>(build?.state ?? 'unknown')
  const [deployed, setDeployed] = useState<Build['state']>(deployment?.state ?? 'unknown')
  const [reachable, setReachable] = useState<NonNullable<TaskReleaseRecord['deployment']>['reachable']>('unknown')
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const read = (key: string) => String(data.get(key) ?? '').trim()
    save({
      job: read('job'), id: read('build'), head: read('checkout').toLowerCase(), state: built,
      url: read('jobUrl') || undefined, artifact: read('artifact') || undefined,
    }, include ? {
      environment: read('environment'), id: read('deployment'), head: read('running').toLowerCase(), state: deployed,
      url: read('url') || undefined, artifact: read('runningArtifact') || undefined, reachable,
    } : undefined)
  }
  const field = (name: string, title: string, initial?: string, type: 'text' | 'url' | 'sha' = 'text', optional = false) =>
    <label className="grid min-w-0 gap-1">{title}
    <input name={name} aria-label={title} className="my-input min-w-0 w-full" autoFocus={!disabled && name === 'job'}
      defaultValue={initial} type={type === 'url' ? type : 'text'} maxLength={type === 'url' ? 2048 : 255}
      required={!optional} pattern={type === 'sha' ? '[a-fA-F0-9]{40}([a-fA-F0-9]{24})?' : undefined}
      title={type === 'sha' ? '完整提交号（40 或 64 位）' : title} /></label>
  return <form onSubmit={submit}>
    <fieldset disabled={disabled} className="grid min-w-0 gap-2">
      <div className="te-release-fields">
        {field('job', '构建作业', build?.job)}
        {field('build', '构建编号', build?.id)}
        <div className="grid gap-1">构建结果<Select size="sm" ariaLabel="构建结果" options={[...states]} value={built} onChange={setBuilt} /></div>
      </div>
      {field('checkout', '检出提交（完整 SHA）', build?.head, 'sha')}
      <div className="te-release-fields">
        {field('artifact', '构建产物标识', build?.artifact, 'text', true)}
        {field('jobUrl', '构建链接（选填）', build?.url, 'url', true)}
      </div>
      <button type="button" className="te-dev-trigger" aria-expanded={include} onClick={() => setInclude(!include)}>
        <ChevronRight size={13} className="my-disclosure-chevron" data-open={include} />关联部署
      </button>
      <DisclosureGrid open={include} mode="flow">
        <fieldset disabled={!include} className="grid min-w-0 gap-2">
          <div className="te-release-fields">
            {field('environment', '环境名称', deployment?.environment)}
            {field('deployment', '部署编号', deployment?.id)}
            <div className="grid gap-1">部署结果<Select size="sm" ariaLabel="部署结果" options={[...states]} value={deployed} onChange={setDeployed} /></div>
          </div>
          {field('running', '环境实际提交（完整 SHA）', deployment?.head, 'sha')}
          {field('runningArtifact', '实际运行产物标识', deployment?.artifact, 'text', true)}
          <div className="te-release-fields">
            {field('url', '测试入口', deployment?.url, 'url', reachable !== 'confirmed')}
            <div className="grid gap-1">入口可用性<Select size="sm" ariaLabel="入口可用性" value={reachable} onChange={setReachable} options={[
              { value: 'unknown', label: '待访问' }, { value: 'confirmed', label: '已访问' }, { value: 'failed', label: '访问失败' },
            ]} /></div>
          </div>
        </fieldset>
      </DisclosureGrid>
      <Button type="submit" size="sm" variant="outline" className="justify-self-end">保存人工记录</Button>
    </fieldset>
  </form>
}

export function TaskRelease({ session, push, disabled, historical }: {
  session: TaskExecutionSession
  push: CodeDeliveryRecord
  disabled: boolean
  historical?: boolean
}): JSX.Element | null {
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [catalog, setCatalog] = useState<TaskReleaseResult>()
  const [catalogError, setCatalogError] = useState('')
  const [revision, setRevision] = useState(0)
  const [selected, setSelected] = useState('')
  const [pending, setPending] = useState<TaskReleaseRequest['action']>()
  const [uncertainJob, setUncertainJob] = useState<ReleaseBinding>()
  const [uncertainReview, setUncertainReview] = useState<ReleaseBinding>()
  const [needsRead, setNeedsRead] = useState(false)
  const [error, setError] = useState('')
  const [local, setLocal] = useState<TaskReleaseRecord[]>([])
  const rule = session.deliveryRules?.find(item => item.memberKey === push.key)
  const [environment, setEnvironment] = useState(rule?.environment ?? '')
  const [pipeline, setPipeline] = useState('')
  const [title, setTitle] = useState('')
  const busy = useRef(false)
  const section = useRef<HTMLElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const active = useInteractionGuard()
  const signal = useInteractionSignal()
  const saved = session.releaseHistory?.filter(item => item.pushId === push.id) ?? []
  const last = saved.at(-1)
  const unsaved = local.filter(item => !last || item.at >= last.at && !saved.some(row => row.id === item.id))
  const history = saved.concat(unsaved)
  const record = history.at(-1)
  const gitlab = history.filter(item => item.source === 'gitlab').at(-1)
  const unresolved = pendingPlatformRecords(history)
  const jobs = unresolved.filter(item => item.source === 'jenkins')
  const reviewBinding = uncertainReview ?? gitlab?.binding
  const reviewPending = !!uncertainReview || !!gitlab?.pending
  const jobPending = !!uncertainJob || !!jobs.length
  const recovering = !!historical || jobPending || reviewPending
  const waiting = jobs.some(item => item.jenkins?.status === 'queued' || item.jenkins?.status === 'running')
  const status = reviewPending && jobPending ? { ready: false, message: 'GitLab 和 Jenkins 待核对' }
    : uncertainJob ? { ready: false, message: 'Jenkins 请求待核对' }
    : uncertainReview ? { ready: false, message: '审核请求待核对' }
    : releaseStatus(push, unresolved.at(-1) ?? record, rule?.environment)
  const review = record?.review
  const deploymentAllowed = push.mode === 'direct' || (push.mode === 'review' && review?.head === push.head &&
    (review?.state === 'merged' ? !!review.mergedHead && !!record?.equivalentMerge
      : review?.state === 'open' && rule?.mode === 'review' && !rule.environment))
  const params = { sessionId: session.id, pushId: push.id }
  const connections = catalog?.connections?.filter(({ binding }) => !reviewBinding ||
    binding.bindingId === reviewBinding.bindingId && binding.connectionId === reviewBinding.connectionId)
  const selectedId = reviewBinding?.bindingId ?? (connections?.length === 1 ? connections[0].binding.bindingId : selected)
  const connection = connections?.find(item => item.binding.bindingId === selectedId)
  const binding = connection?.binding
  const locked = disabled || !!pending
  const reload = () => setRevision(value => value + 1)
  useLayoutEffect(() => {
    if (pending || !returnFocus.current) return
    const origin = returnFocus.current
    returnFocus.current = null
    if (!open || document.activeElement !== document.body) return
    const target = origin.isConnected && !origin.closest('[inert]') && !origin.matches(':disabled')
      ? origin : section.current?.querySelector<HTMLButtonElement>('[data-manual]:enabled')
        ?? section.current?.querySelector<HTMLButtonElement>(':scope > button')
    target?.focus()
  }, [pending, open])
  useEffect(() => {
    if (open) return api.integrations?.onChanged?.(reload)
  }, [open])
  useEffect(() => {
    if (!open || signal?.aborted) return
    setCatalog(undefined)
    setCatalogError('')
    let alive = true
    const client = taskExecutionApi()
    if (!client?.release) return
    void client.release({ ...params, action: 'connections' }).then(result => {
      if (!alive || signal?.aborted) return
      if (!result.ok) { setCatalogError(result.error); return }
      setCatalog(result.data)
    }).catch(() => { if (alive && !signal?.aborted) setCatalogError('读取项目连接失败。') })
    return () => { alive = false }
  }, [open, session.id, push.id, signal, revision])
  if (!taskExecutionApi()?.release) return null

  async function run(request: TaskReleaseRequest): Promise<void> {
    if (busy.current || locked || !active()) return
    const input = taskReleaseRequestSchema.safeParse(request)
    if (!input.success) {
      setError('请核对编号、完整提交号和链接，链接需去掉凭据和参数。')
      return
    }
    busy.current = true
    if (document.activeElement instanceof HTMLElement && section.current?.contains(document.activeElement)) {
      returnFocus.current = document.activeElement
    }
    setPending(request.action)
    setError('')
    const jenkins = request.action === 'jenkinsRead' || request.action === 'jenkinsTrigger'
    function failed(): void {
      if (jenkins) setNeedsRead(true)
      if (request.action === 'jenkinsTrigger') setUncertainJob(request.binding)
      if (request.action === 'create') setUncertainReview(request.binding)
    }
    try {
      const result = await taskExecutionApi()?.release(input.data)
      if (!result?.ok) failed()
      if (!active() || signal?.aborted) return
      if (!result?.ok) { setError(result?.error ?? '请重新打开会话。'); return }
      const next = result.data.record
      if (next) {
        if (next.source === 'jenkins') {
          setNeedsRead(false)
          if (uncertainJob && sameBinding(uncertainJob, next.binding)) setUncertainJob(undefined)
        }
        if (next.source === 'gitlab') setUncertainReview(undefined)
        setLocal([...unsaved, next])
        setEditing(false)
      }
    } catch {
      failed()
      if (!signal?.aborted) setError(jenkins ? '请核对 Jenkins 原作业。' : '请刷新核对上次操作结果。')
    } finally {
      busy.current = false
      setPending(undefined)
    }
  }
  return <section ref={section} className="te-release grid min-w-0">
    <button type="button" className="te-dev-trigger flex-wrap" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <ChevronRight size={13} className="my-disclosure-chevron" data-open={open} />
        {historical ? <><RefreshCw size={14} />核对上次交付 <code>{push.head?.slice(0, 8)}</code></> : <>
          {push.mode === 'review' && <><GitPullRequest size={14} />{review ? reviewStates[review.state] : '审核'}<ArrowRight size={12} /></>}
          <Box size={14} />构建<ArrowRight size={12} /><Server size={14} />部署
        </>}
      </span>
      {(record || recovering) && <span className="ml-auto inline-flex min-w-0 items-center gap-1" key={record?.id} role="status">
        {status.ready ? <Check className="my-check-draw text-my-success-text" size={14} />
          : waiting ? <Clock3 size={14} /> : <CircleAlert size={14} className="text-my-warning-text" />}
        <span className="my-phase-swap break-all">{status.message}</span>
      </span>}
    </button>
    <DisclosureGrid open={open} mode="flow" innerClassName="grid min-w-0 gap-2">
      {record && !(uncertainJob && record.source === 'jenkins') && <ReleaseEvidence key={record.id} record={record} />}
      {catalogError && <div className="te-dev-bar">
        <p className="break-words text-my-danger-text" role="alert">{catalogError}</p>
        <Button size="sm" variant="ghost" onClick={reload}><RefreshCw size={14} />重新读取连接</Button>
      </div>}
      <LazyStage layout="flow" loading={!catalog && !catalogError} label="读取项目连接" contentClassName="gap-2">
        {reviewPending && catalog && !binding && <p role="status" className="text-my-warning-text">审核请求待核对，请检查原 GitLab 连接。</p>}
        {!!connections?.length && (!recovering || reviewPending) && <div className="te-release-provider my-subview-stage">
          <div className="te-release-controls">
            <span className="my-item-title">GitLab</span>
            {reviewPending ? <span className="my-item-title min-w-0 flex-1 break-all">{connections[0].name}</span> :
            <Select className="min-w-0 flex-1" ariaLabel="GitLab 项目连接" placeholder="选择项目连接" size="sm" disabled={locked}
              title={connection?.name}
              value={selectedId} onChange={setSelected} options={releaseOptions(connections)} />}
            <Button size="sm" variant="outline" disabled={!binding || locked} onClick={() => binding && void run({
              ...params, action: 'refresh', binding,
              ...(!reviewPending && { environment: environment.trim() || undefined, pipelineId: pipeline.trim() || undefined }),
            })}>{pending === 'refresh' ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <RefreshCw size={14} />}
              {reviewPending ? '核对审核请求' : '核对平台'}</Button>
          </div>
          {!reviewPending && <SummaryDisclosure summary={['流水线与环境', pipeline, environment].filter(Boolean).join(' · ')}>
            <div className="te-release-fields">
              <input className="my-input" aria-label="流水线编号" placeholder="流水线编号" value={pipeline} onChange={event => setPipeline(event.target.value)} />
              <input className="my-input" aria-label="目标环境" placeholder="环境名称" value={environment} onChange={event => setEnvironment(event.target.value)} />
            </div>
          </SummaryDisclosure>}
          {!recovering && binding && record?.source === 'gitlab' && record.canCreate && sameBinding(binding, record.binding) && <div className="te-dev-bar">
            <input className="my-input min-w-0 flex-1" aria-label="审核标题" placeholder="审核标题" value={title} maxLength={255} onChange={event => setTitle(event.target.value)} />
            <Button size="sm" variant="soft" title={!title.trim() ? '请输入审核标题' : undefined}
              disabled={locked || !title.trim()} onClick={() => void run({ ...params, action: 'create', binding, title })}>
              创建合并请求
            </Button>
          </div>}
        </div>}
        <TaskJenkins {...params} jobs={catalog && (catalog.jenkins ?? [])} history={history}
          recovering={recovering} unresolved={jobs} uncertainJob={uncertainJob}
          locked={locked} pending={pending} run={run} needsRead={needsRead} deploymentAllowed={deploymentAllowed} />
      </LazyStage>
      {error && <div className="te-dev-bar">
        <p className="my-decision-enter break-words text-my-danger-text" role="alert">{error}</p>
        {needsRead && <Button size="sm" variant="ghost" disabled={locked} onClick={reload}><RefreshCw size={14} />刷新连接</Button>}
      </div>}
      {!recovering && <Button data-manual size="sm" variant="ghost" className="justify-self-start" disabled={locked}
        aria-expanded={editing} onClick={() => { setEditing(!editing); setError('') }}>
        <ChevronRight size={13} className="my-disclosure-chevron" data-open={editing} />手动关联构建
      </Button>}
      <DisclosureGrid mode="flow" open={editing && !recovering}>
        <ReleaseForm key={record?.id} record={record} disabled={locked || recovering || !editing}
          save={(build, deployment) => void run({ ...params, action: 'record', build, deployment, previousId: record?.id ?? null })} />
      </DisclosureGrid>
    </DisclosureGrid>
  </section>
}

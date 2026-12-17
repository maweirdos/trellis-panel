import { useState, type JSX } from 'react'
import { Box, Check, CircleAlert, Clock3, ExternalLink, Loader2, Play, RefreshCw, Server } from 'lucide-react'
import { sameBinding, type ReleaseBinding, type ReleaseConnection, type TaskReleaseRecord, type TaskReleaseRequest, type TaskReleaseResult } from '@shared/task-release'
import { api } from '../../api'
import { Select } from '../../components/Select'
import { Button, DisclosureGrid, SummaryDisclosure } from '../../my/ui'

const jobStates = {
  idle: '已核对', queued: '排队中', running: '执行中', passed: '作业成功', failed: '作业失败', unknown: '结果待核对',
}

export function releaseOptions(items: ReleaseConnection[]) {
  return items.map(({ binding, label, name, accountName }) => ({
    value: binding.bindingId, label: label || name,
    icon: accountName && items.some(row => row.binding.bindingId !== binding.bindingId && row.label === label)
      ? <span className="te-release-source my-item-description" title={accountName}>{accountName}</span>
      : undefined,
  }))
}

export function JenkinsReceipt({ record, current }: { record: TaskReleaseRecord; current?: boolean }): JSX.Element {
  const job = record.jenkins
  const status = job?.status ?? 'unknown'
  const waiting = status === 'queued' || status === 'running'
  const warning = job?.warnings[0]
  return <div className="grid min-w-0 gap-1">
    <div className="te-dev-bar">
      <span role="status" className="inline-flex items-center gap-1 whitespace-nowrap">
        {waiting ? <Clock3 size={14} /> : record.pending || status === 'unknown' || status === 'failed'
          ? <CircleAlert size={14} className={status === 'failed' ? 'text-my-danger-text' : 'text-my-warning-text'} />
          : <Check size={14} className="my-check-draw text-my-success-text" />}
        <span className="my-phase-swap">{record.pending && !waiting ? '触发待核对' : jobStates[status]}</span>
      </span>
      {job && <>
        {(!current || !record.build) && <span>{job.job} · {job.environment}</span>}
        {job.buildNumber ? (!current || record.build?.id !== String(job.buildNumber)) && <span>#{job.buildNumber}</span>
          : job.queueId && <span>队列 #{job.queueId}</span>}
        {!current && <Button size="sm" className="ml-auto" variant="ghost" onClick={() => void api.openExternal(job.url)}>
          Jenkins <ExternalLink size={12} />
        </Button>}
      </>}
    </div>
    {warning && <p className="text-my-warning-text">{warning}</p>}
    <SummaryDisclosure summary="回执详情">
      <div className="grid gap-1 select-text">
        {job && <span>作业　{job.job} · {job.environment}</span>}
        {record.jenkinsBranch && <span>分支　{record.jenkinsBranch}</span>}
        {job && <span>请求提交　<code>{job.sha}</code></span>}
        {job?.queueId && <span>队列　#{job.queueId}</span>}
        {job?.build && <span>检出　<code>{job.build.head}</code>　{job.build.artifact}</span>}
        {job?.deployment && <span>运行　<code>{job.deployment.head}</code>　{job.deployment.artifact}</span>}
        {record.commandId && <span>请求　<code>{record.commandId}</code></span>}
        {job?.warnings.slice(1).map((text, index) => <p key={index} className="text-my-warning-text">{text}</p>)}
      </div>
    </SummaryDisclosure>
  </div>
}

export function TaskJenkins({ jobs, history, sessionId, pushId, recovering, unresolved, uncertainJob, locked, pending, run, needsRead, deploymentAllowed }: {
  jobs: TaskReleaseResult['jenkins']
  history: TaskReleaseRecord[]
  sessionId: string
  pushId: string
  recovering: boolean
  unresolved: TaskReleaseRecord[]
  uncertainJob?: ReleaseBinding
  locked: boolean
  pending?: TaskReleaseRequest['action']
  run: (request: TaskReleaseRequest) => Promise<void>
  needsRead: boolean
  deploymentAllowed: boolean
}): JSX.Element | null {
  const [selected, setSelected] = useState('')
  const [number, setNumber] = useState('')
  const record = history.at(-1)
  const entries = history.filter(item => item.source === 'jenkins')
  const choices = recovering ? undefined : jobs
  if (!entries.length && !choices?.length && !uncertainJob) return null

  const previous = entries.at(-1)
  const selectedId = selected || previous?.binding?.bindingId
  const job = choices?.find(item => item.binding.bindingId === selectedId) ??
    (!selectedId && choices?.length === 1 ? choices[0] : undefined)
  const receipt = record?.source === 'jenkins' ? record.jenkins : undefined
  const canTrigger = job && !job.readOnly && !needsRead && !number &&
    record && sameBinding(job.binding, record.binding) && receipt?.canTrigger &&
    receipt.job === job.job && receipt.environment === job.environment && receipt.mode === job.mode &&
    receipt.status === 'idle' && (job.mode !== 'deploy' || deploymentAllowed)
  const invalid = !!number && (!/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number)))
  const archived = entries.filter(item => (item !== record || uncertainJob) && !unresolved.includes(item)).reverse()
  function reconcile(binding?: ReleaseBinding) {
    if (!jobs) return null
    const original = jobs.find(option => sameBinding(option.binding, binding))
    if (!original) return <p role="status" className="text-my-warning-text">原作业绑定已变化，请检查 Jenkins 连接。</p>
    return <div className="te-dev-bar">
      <span className="my-item-title min-w-0 flex-1 break-all">{original.name}</span>
      <Button size="sm" variant="outline" disabled={locked} onClick={() => void run({
        sessionId, pushId, action: 'jenkinsRead', binding: original.binding,
      })}>
        {pending === 'jenkinsRead' ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <RefreshCw size={14} />}
        核对原作业
      </Button>
    </div>
  }
  return <div className="grid min-w-0 gap-2 my-subview-stage">
    {unresolved.map(item => <div key={item.id} className="te-release-receipt my-subview-stage">
      {(record !== item || uncertainJob) && <JenkinsReceipt record={item} />}
      {reconcile(item.binding)}
    </div>)}
    {uncertainJob && !unresolved.some(item => sameBinding(uncertainJob, item.binding)) && reconcile(uncertainJob)}
    {!!choices?.length && <div className="te-release-provider">
      <div className="te-release-controls">
        <span className="my-item-title">Jenkins</span>
        <Select ariaLabel="Jenkins 作业" className="min-w-0 flex-1" size="sm" disabled={locked}
          placeholder="选择作业" value={job?.binding.bindingId ?? ''}
          title={job?.name} options={releaseOptions(choices)}
          onChange={value => { setSelected(value); setNumber('') }} />
        {job && <div className="te-release-query">
          <input aria-label="Jenkins 构建编号" className="my-input min-w-0 w-full" inputMode="numeric" maxLength={16}
            disabled={locked} placeholder="构建编号（选填）" value={number} aria-invalid={invalid}
            onChange={event => setNumber(event.target.value.trim())} />
          <Button size="sm" variant="outline" disabled={locked || invalid} onClick={() => void run({
            sessionId, pushId, action: 'jenkinsRead', binding: job.binding,
            ...(number && { buildNumber: Number(number) }),
          })}>
            {pending === 'jenkinsRead' ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <RefreshCw size={14} />}
            核对作业
          </Button>
        </div>}
      </div>
      {job && <div key={job.binding.bindingId} className="my-subview-stage grid min-w-0 gap-1">
        <div className="te-dev-bar">
          {job.mode === 'deploy' ? <Server size={14} /> : <Box size={14} />}
          <span>{job.job} · {job.environment} · {job.mode === 'deploy' ? '部署' : '仅构建'}</span>
          {job.readOnly && <span className="my-item-description">只读</span>}
          {canTrigger && <Button size="sm" className="ml-auto" variant="soft" disabled={locked} onClick={() => void run({
            sessionId, pushId, action: 'jenkinsTrigger', binding: job.binding, previousId: record.id,
          })}>
            {pending === 'jenkinsTrigger' ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <Play size={14} />}
            {job.mode === 'deploy' ? '触发部署' : '触发构建'}
          </Button>}
        </div>
        <DisclosureGrid mode="flow" open={invalid}>
          <p role="alert" className="text-my-danger-text">请输入有效的正整数编号。</p>
        </DisclosureGrid>
      </div>}
    </div>}
    {!!archived.length && <SummaryDisclosure summary={`Jenkins 历史 · ${archived.length}`}>
      <div className="my-scrollbar grid max-h-56 min-w-0 gap-2 overflow-y-auto">
        {archived.map(item => <div key={item.id}>
          <time className="my-item-description">{new Date(item.at).toLocaleString()}</time>
          <JenkinsReceipt record={item} />
        </div>)}
      </div>
    </SummaryDisclosure>}
  </div>
}

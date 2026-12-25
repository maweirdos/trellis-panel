import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import type { TaskSourceOwner } from '@/crux/pages/task-detail/use-task-source'
import { memberOf } from '@/crux/store'
import { Button, SummaryDisclosure } from '@/my/ui'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import type { TeamExecutionRecord } from '@shared/team-task-execution'
import type { TaskInputBundle } from '@shared/team-task-inputs'
import { TASK_MATERIAL_LABELS, taskMaterialTime } from '@workspace/collaboration/task-materials/material-presentation'
import { readLocalDispatches } from './execution-dispatches'
import {
  readExecution, readExecutionBundle, readExecutionDocument, type ExecutionDocument, type ExecutionLink, type ExecutionScope,
} from './execution-documents'

type Props = Omit<ExecutionScope, 'scope'> & {
  source: TaskSourceOwner
  task: CruxTask
  snapshot: CruxSnapshot
  revision?: number
}

/** The caller keys each read by the selected execution, bundle or document. */
function Evidence<T>({ source, read, children }: {
  source: TaskSourceOwner
  read(current: () => boolean): Promise<T>
  children(value: T): ReactNode
}): JSX.Element {
  const [result, setResult] = useState<{ value: T } | { error: string }>()
  const [retry, setRetry] = useState(0)
  const request = useRef(read)
  request.current = read
  useEffect(() => {
    let active = true
    const ticket = source.ticket()
    const current = (): boolean => active && source.owns(ticket)
    if (current()) void request.current(current).then(value => {
      if (current()) setResult({ value })
    }).catch(cause => {
      if (current()) setResult({ error: cause instanceof Error ? cause.message : '暂时无法核对原记录。' })
    })
    return () => { active = false }
  }, [retry])
  if (!result) return <p role="status" className="my-item-description">正在核对原记录…</p>
  if ('error' in result) return <div className="flex flex-wrap items-center gap-2">
    <p role="alert" className="break-words text-my-xs text-my-warning-text">{result.error}</p>
    <Button size="sm" variant="outline" onClick={() => { setResult(undefined); setRetry(value => value + 1) }}>重试</Button>
  </div>
  return <>{children(result.value)}</>
}

function DocumentBody({ reference, bundle, owner, snapshot, source }: {
  reference: ExecutionDocument; bundle: TaskInputBundle; owner: ExecutionScope; snapshot: CruxSnapshot; source: TaskSourceOwner
}): JSX.Element {
  return <Evidence source={source} read={current => readExecutionDocument(owner, bundle, reference, current)}>
    {({ text, number, approval, withdrawn }) => <div className="min-w-0 space-y-2">
      <p className="break-words text-my-xs text-my-secondary">
        {number && `v${number} · `}
        {approval?.decidedBy && approval.decidedAt !== null
          ? `${memberOf(snapshot, approval.decidedBy)?.name ?? approval.decidedBy} 于 ${taskMaterialTime(approval.decidedAt)} 批准`
          : '原审批详情暂不可查'}
        {withdrawn && <span className="text-my-warning-text"> · 批准已撤回</span>}
      </p>
      <div tabIndex={0} role="region" aria-label={`${TASK_MATERIAL_LABELS[reference.kind]}原文`}
        className="my-scrollbar max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-my-base bg-my-layer-1 p-3 text-my-sm text-my-primary">{text}</div>
      <SummaryDisclosure summary="查看版本依据">
        <div className="space-y-1 break-all tabular-nums">
          <p>版本 {reference.versionId}</p>
          <p>原文 {reference.byteLength} 字节 · SHA-256 {reference.bodyDigest}</p>
          {approval && <><p>提交 {approval.submissionId}</p>
            <p>{memberOf(snapshot, approval.submittedBy)?.name ?? approval.submittedBy} 于 {taskMaterialTime(approval.submittedAt)} 提交</p>
            <p>批准人账号 {approval.decidedBy}</p></>}
        </div>
      </SummaryDisclosure>
    </div>}
  </Evidence>
}

function AdoptedDocuments({ owner, record, bundle, task, source, snapshot, revision }: Pick<Props, 'task' | 'source' | 'snapshot' | 'revision'> & {
  owner: ExecutionScope; record: TeamExecutionRecord; bundle: TaskInputBundle
}): JSX.Element {
  const brief = bundle.requirement?.brief
  return <div className="min-w-0 space-y-3">
    <p className="my-item-description break-words">
      {memberOf(snapshot, bundle.adoptedBy)?.name ?? bundle.adoptedBy} 于 {taskMaterialTime(bundle.adoptedAt)} 采用第 {bundle.revision} 版
    </p>
    {brief && <SummaryDisclosure summary="任务正文与验收项" className="text-my-sm text-my-secondary">
      <div className="my-scrollbar max-h-64 space-y-1 overflow-auto whitespace-pre-wrap break-words">
        <h4 className="my-item-title">{brief.title}</h4>
        <p>{brief.description}</p>
        <ul className="list-disc pl-5">{brief.acceptanceCriteria.map((text, index) =>
          <li key={bundle.requirement?.criterionIds[index]}>{text}</li>)}</ul>
      </div>
    </SummaryDisclosure>}
    {bundle.documents.map(reference => <SummaryDisclosure key={reference.versionId} className="text-my-sm text-my-secondary"
      summary={<span className="min-w-0 break-words">{TASK_MATERIAL_LABELS[reference.kind]} · {reference.title}</span>}>
      <DocumentBody key={revision} reference={reference} bundle={bundle} owner={owner} snapshot={snapshot} source={source} />
    </SummaryDisclosure>)}
    {!bundle.documents.length && <p className="my-item-description">这次执行未采用正式文档。</p>}
    {record.collaboration && record.actorId === owner.context.actorId &&
      <SummaryDisclosure summary="核对本机岗位派发">
        <Evidence source={source} read={current => readLocalDispatches(owner.scope, task, record, bundle, current)}>
          {entries => entries.length ? <ul className="space-y-2 break-words">
            {entries.map(entry => <li key={entry.commandId} className="space-y-1">
              <p className="text-my-secondary">{entry.name} · 第 {entry.attempt} 次 · {taskMaterialTime(entry.acceptedAt)} 受理</p>
              <p>{entry.documents.length ? `选用${entry.documents.join('、')}` : '此岗位未选用正式文档'}</p>
              <p className="break-all tabular-nums">提示 {entry.byteLength} 字节 · SHA-256 {entry.promptDigest}</p>
            </li>)}
          </ul> : <p>本机最近的协作中没有匹配的岗位受理记录。</p>}
        </Evidence>
      </SummaryDisclosure>}
  </div>
}

export function TaskExecutionDocuments(props: Props): JSX.Element {
  const { context, governance, task, source, snapshot } = props
  const owner = { context, governance, scope: { workspaceKey: context.key, spaceId: task.spaceId, taskId: task.id, taskCreatedAt: task.createdAt } }
  const [links, setLinks] = useState<ExecutionLink[]>([])
  const [refresh, setRefresh] = useState(0)
  const panel = useRef<HTMLElement>(null)
  const link = links.at(-1)
  function navigate(next: ExecutionLink[]): void {
    panel.current?.focus({ preventScroll: true })
    setLinks(next)
    if (!next.length) setRefresh(value => value + 1)
  }
  function previous(record: TeamExecutionRecord): void {
    const { executionId, generation, predecessorExecutionId } = record
    if (!predecessorExecutionId) return
    // Pin the return path even if a new execution starts while the user reads an older one.
    navigate([...links.slice(0, -1), { executionId, generation }, { executionId: predecessorExecutionId, before: generation }])
  }
  return <section ref={panel} tabIndex={-1} className="min-w-0 space-y-2" aria-label="执行时的文档">
    <div className="flex flex-wrap items-center gap-2">
      {links.length > 1 && <Button size="sm" variant="ghost" onClick={() => navigate(links.slice(0, -1))}>下一次执行</Button>}
      <Button size="sm" variant="ghost" onClick={() => navigate([])}>
        {link ? '回到最新执行' : '刷新执行记录'}
      </Button>
    </div>
    <Evidence key={`${refresh}:${link?.executionId}`} source={source} read={() => readExecution(owner, link)}>
      {record => record ? <div className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h4 aria-live="polite" className="my-item-title break-words">第 {record.generation} 代执行 · {taskMaterialTime(record.createdAt)} · {memberOf(snapshot, record.actorId)?.name ?? record.actorId}</h4>
          {record.predecessorExecutionId && <Button size="sm" variant="outline" onClick={() => previous(record)}>上一次执行</Button>}
        </div>
        {record.inputBundle ? <Evidence source={source} read={() => readExecutionBundle(owner, record)}>
          {bundle => <AdoptedDocuments {...props} owner={owner} record={record} bundle={bundle} />}
        </Evidence> : <p className="my-item-description">这次执行没有固定采用记录。</p>}
        <SummaryDisclosure summary="查看执行编号与摘要">
          <div className="space-y-1 break-all tabular-nums">
            <p>执行 {record.executionId}</p>
            {record.inputBundle && <p>采用包 {record.inputBundle.bundleId} · SHA-256 {record.inputBundle.digest}</p>}
            {record.collaboration && <p>协作输入 SHA-256 {record.collaboration.inputDigest}</p>}
          </div>
        </SummaryDisclosure>
      </div> : <p className="my-item-description">这个任务还没有正式执行记录。</p>}
    </Evidence>
  </section>
}

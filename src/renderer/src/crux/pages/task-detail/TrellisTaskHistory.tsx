import { useEffect, useState, type JSX } from 'react'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import { importTaskSourceSchema, type ImportHistoryEntry, type ImportTaskSource } from '@shared/team-import'
import { personalImportMappingSchema, type TaskHistoryReader } from '@shared/trellis-task-history'
import { bodyDigest } from '@workspace/collaboration/intake/requirements'
import { api } from '../../../api'
import { Button } from '../../../my/ui'
import { useCrux } from '../../store'
import type { TaskSourceOwner } from './use-task-source'

type Props = { task: CruxTask; source: TaskSourceOwner }
type HistoryScope = Omit<Parameters<TaskHistoryReader>[0], 'action' | 'entry' | 'cursor'>
const summarySchema = importTaskSourceSchema.pick({ sourceTaskKey: true, originalId: true, localStatus: true, authors: true, title: true })
type Summary = Pick<ImportTaskSource, 'originalId' | 'localStatus' | 'authors'>
type Document = { title: string; text: string; summary?: Summary }

function sourceLabel(history: Summary, archived: boolean): string {
  const { originalId, localStatus, authors } = history
  const statuses = new Map([['completed', '已完成'], ['in_progress', '进行中'], ['planning', '规划中'], ['pending', '待处理']])
  return [originalId && `原编号 ${originalId}`, archived && '原任务已归档',
    localStatus && `原状态 ${statuses.get(localStatus) ?? localStatus}`, authors.length && `原作者 ${authors.join('、')}`].filter(Boolean).join(' · ')
}

function Original({ document }: { document: Document }): JSX.Element {
  return <>
    {document.summary && <p className="my-item-description break-all">
      {sourceLabel(document.summary, document.title.startsWith('.trellis/tasks/archive/'))}
    </p>}
    <details open>
      <summary className="cursor-pointer break-all text-my-sm">{document.title}</summary>
      <pre className="my-scrollbar mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words text-my-sm text-my-secondary">{document.text}</pre>
    </details>
  </>
}

export function PersonalTaskHistory({ snapshot, task, source }: Props & { snapshot: CruxSnapshot }): JSX.Element | null {
  const [document, setDocument] = useState<Document>()
  const [error, setError] = useState('')
  const mappings = (snapshot as CruxSnapshot & { trellisMappings?: unknown }).trellisMappings
  if (!Array.isArray(mappings)) return null
  const match = personalImportMappingSchema.safeParse(mappings.find(item => item?.task?.taskId === task.id &&
    item.task.spaceId === task.spaceId && item.task.taskCreatedAt === task.createdAt))
  if (!match.success) return null
  const { location, history } = match.data
  const open = async (item: NonNullable<typeof history>['context'][number]): Promise<void> => {
    const ticket = source.ticket()
    const digest = await bodyDigest(item.text)
    if (!source.owns(ticket)) return
    setError(digest === item.digest ? '' : '原始引用校验失败，请核对迁移记录。')
    setDocument(digest === item.digest ? { title: item.path, text: item.text } : undefined)
  }
  return <section aria-label="Trellis 历史" className="min-w-0 space-y-2">
    <h3 className="my-item-title">Trellis 历史</h3>
    <p className="my-item-description break-all">{[location, history && sourceLabel(history, history.archived)].filter(Boolean).join(' · ')}</p>
    {history?.context.map(item => <Button key={item.itemKey + item.digest} size="sm" variant="ghost"
      onClick={() => void open(item)}>{item.path.split('/').pop()} · {item.digest.slice(0, 8)}</Button>)}
    {document && <Original key={document.title} document={document} />}
    {error && <p role="alert" className="collab-inline-error">{error}</p>}
  </section>
}

export function TeamTaskHistory({ task, source }: Props): JSX.Element | null {
  const context = useCrux(state => state.workspaceContext)
  const [items, setItems] = useState<ImportHistoryEntry[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [document, setDocument] = useState<Document>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const reader = api.trellisTaskHistory
  const { key, projectId, instanceId, actorId, epoch, authorizationRevision } = context
  const scope: HistoryScope | undefined = projectId && instanceId && actorId && epoch && authorizationRevision !== undefined ? {
    workspaceKey: key, actorId, epoch, authorizationRevision,
    task: { projectId, instanceId, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt }
  } : undefined
  const load = async (entry?: ImportHistoryEntry, next?: string): Promise<void> => {
    if (!reader || !scope || !source.owns()) return
    const ticket = source.ticket()
    setBusy(true)
    setError('')
    try {
      const result = await reader(entry ? { ...scope, action: 'read', entry } : { ...scope, action: 'list', cursor: next })
      if (!source.owns(ticket)) return
      if (!result.ok) throw Error(result.error)
      if ('page' in result) {
        setItems(previous => next ? [...previous, ...result.page.items] : result.page.items)
        setCursor(result.page.nextCursor)
      } else if (entry) {
        const summary = entry.asset.representation === 'task-summary' ? summarySchema.parse(JSON.parse(result.text)) : undefined
        setDocument({ title: entry.asset.relativePath, text: result.text, summary })
      }
    } catch {
      if (source.owns(ticket)) {
        setItems([])
        setCursor(null)
        setDocument(undefined)
        setError('暂时无法读取历史材料，请核对当前任务和空间权限。')
      }
    } finally { if (source.owns(ticket)) setBusy(false) }
  }
  // The parent remounts this reader on task incarnation, account or permission changes.
  useEffect(() => { void load() }, [source.signal])
  if (!scope || !reader || !source.available || context.state !== 'connected' || (!items.length && !error)) return null
  return <section aria-label="Trellis 历史" className="min-w-0 space-y-2">
    <h3 className="my-item-title">Trellis 历史</h3>
    <p className="my-item-description">以下是迁移时保存的历史版本。当前任务依据请查看「需求与文档」。</p>
    <div className="flex flex-wrap gap-2">
      {items.map(entry => <Button key={entry.candidateId} size="sm" variant="ghost" disabled={busy}
        onClick={() => void load(entry)}>
        {entry.asset.representation === 'task-summary' ? '原任务摘要' : entry.asset.relativePath.split('/').pop()} · {entry.asset.bodyDigest.slice(0, 8)}
      </Button>)}
      {(cursor || error) && <Button size="sm" variant="outline" disabled={busy} onClick={() => void load(undefined, cursor ?? undefined)}>{error ? '重新核对' : '更多历史版本'}</Button>}
    </div>
    {error && <p role="alert" className="collab-inline-error">{error}</p>}
    {document && <Original key={document.title} document={document} />}
  </section>
}

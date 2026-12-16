import { useEffect, useRef, useState, type JSX } from 'react'
import type { CruxMaterialScope, CruxTaskMaterialsApi } from '@shared/crux-task-materials'
import type { TeamTaskMaterialVersion, TeamTaskMaterialView } from '@shared/team-task-materials'
import { Button, DisclosureGrid } from '../../my/ui'
import { Select } from '../../components/Select'
import { taskMaterialTime } from '@workspace/collaboration/task-materials/material-presentation'

export function TaskMaterialHistory({ bridge, scope, view, busy, onSelect, onMerge }: {
  bridge: CruxTaskMaterialsApi; scope: CruxMaterialScope; view: TeamTaskMaterialView; busy: boolean
  onSelect(versionId: string): void
  onMerge?(version: TeamTaskMaterialView): void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const [versions, setVersions] = useState<TeamTaskMaterialVersion[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [comparison, setComparison] = useState<TeamTaskMaterialView>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const ticket = useRef(0)
  const documentId = view.document.documentId
  const valid = (source: { instanceId: string; epoch: string; authorizationRevision: number }): boolean =>
    source.instanceId === view.instanceId && source.epoch === view.epoch && source.authorizationRevision === view.authorizationRevision
  useEffect(() => () => { ticket.current++ }, [])

  async function compare(versionId: string): Promise<void> {
    const request = ++ticket.current
    setLoading(true)
    setComparison(undefined)
    setError('')
    try {
      const reply = await bridge.read({ ...scope, documentId, versionId })
      if (request !== ticket.current) return
      if (!reply.ok) throw Error(reply.error)
      if (!valid(reply.value) || reply.value.document.revision !== view.document.revision ||
          reply.value.selected.versionId !== versionId || reply.value.document.documentId !== documentId) {
        throw Error('文档或读取权限已变化，请重新读取原版本。')
      }
      setComparison(reply.value)
    } catch (cause) {
      if (request === ticket.current) setError(cause instanceof Error ? cause.message : '暂时无法读取所选版本。')
    } finally {
      if (request === ticket.current) setLoading(false)
    }
  }

  async function load(next?: string): Promise<void> {
    const request = ++ticket.current
    setLoading(true)
    setError('')
    try {
      const result = await bridge.versions({ ...scope, documentId, limit: 40, cursor: next })
      if (request !== ticket.current) return
      if (!result.ok) throw Error(result.error)
      if (!valid(result.value)) throw Error('版本目录的读取权限已变化，请重新核对。')
      const page = result.value.page
      const rows = [...(next ? versions : []), ...page.items].sort((a, b) => b.number - a.number)
      setVersions(rows)
      setCursor(page.hasMore ? page.nextCursor : null)
      if (next) return
      const first = [view.document.draft.versionId, view.document.approved?.versionId, ...rows.map(item => item.versionId)]
        .find(id => id && id !== view.selected.versionId)
      if (first) await compare(first)
    } catch (cause) {
      if (request === ticket.current) setError(cause instanceof Error ? cause.message : '版本目录暂不可用。')
    } finally {
      if (request === ticket.current) setLoading(false)
    }
  }
  const choices = versions.filter(item => item.versionId !== view.selected.versionId)
  if (comparison && !choices.some(item => item.versionId === comparison.selected.versionId)) choices.unshift(comparison.selected)
  return <div className="min-w-0">
    <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => {
      setOpen(value => !value)
      if (!open) void load()
    }}>比较历史版本</Button>
    <DisclosureGrid open={open} innerClassName="space-y-2">
      {error && <p role="alert" className="text-my-xs text-my-warning-text">{error}</p>}
      {loading && <p role="status" className="my-item-description">读取历史版本…</p>}
      {!loading && !error && !choices.length && !cursor && <p className="my-item-description">目前只有一个版本。</p>}
      <div className="flex flex-wrap items-center gap-2">
        {!!choices.length && <Select size="sm" ariaLabel="选择比较版本" value={comparison?.selected.versionId ?? ''} disabled={loading}
          onChange={id => void compare(id)} options={choices.map(item => ({
            value: item.versionId,
            label: `v${item.number} · ${item.disposition === 'conflict' ? '并发副本' : item.versionId === view.document.draft.versionId ? '当前草稿' : taskMaterialTime(item.createdAt)}`
          }))} />}
        {cursor && <Button size="sm" variant="ghost" disabled={loading} onClick={() => void load(cursor)}>更多版本</Button>}
        {comparison && <Button size="sm" variant="outline" disabled={busy || loading} onClick={() => onSelect(comparison.selected.versionId)}>阅读 v{comparison.selected.number}</Button>}
        {comparison && onMerge && comparison.selected.disposition === 'conflict' &&
          <Button size="sm" variant="outline" disabled={busy || loading} onClick={() => onMerge(comparison)}>以副本继续编辑</Button>}
      </div>
      {comparison && <div className="task-material-comparison">
        {[view, comparison].map(item => <div key={item.selected.versionId} className="min-w-0 space-y-1">
          <h4 className="my-item-title break-words">v{item.selected.number} · {item.selected.title}</h4>
          <pre className="my-scrollbar max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-my-base bg-my-layer-1 p-3 text-my-xs text-my-secondary">{item.text}</pre>
        </div>)}
      </div>}
    </DisclosureGrid>
  </div>
}

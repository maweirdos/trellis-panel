import { ChevronRight, FileText, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { useTaskSource } from '@/crux/pages/task-detail/use-task-source'
import { useCrux } from '@/crux/store'
import { Field, Select } from '@/crux/ui'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { BrandLoader, Button, DisclosureGrid, SummaryDisclosure } from '@/my/ui'
import { TeamMarkdown } from '@/team/TeamMarkdown'
import { useInteractionActive } from '@/utils/interaction-scope'
import type { CruxTask } from '@shared/crux'
import type { TeamTaskMaterialMetadata, TeamTaskMaterialView } from '@shared/team-task-materials'
import { matchesDesignReference, type DesignReference } from '@workspace/collaboration/workflow-stage/design-reference'

export function DesignRevisionPicker({ task, purpose, value, onChange, disabled = false }: {
  task: CruxTask
  purpose: 'submit' | 'approve' | 'read'
  value: DesignReference | null
  onChange?(value: DesignReference | null): void
  disabled?: boolean
}): JSX.Element | null {
  const context = useCrux((state) => state.workspaceContext)
  const source = useTaskSource({ spaceId: task.spaceId, taskId: task.id })
  const latest = useRef(source); latest.current = source
  const active = useInteractionActive()
  const bridge = api && Object.hasOwn(api, 'cruxMaterials') ? api.cruxMaterials : undefined
  const scope = useMemo(() => ({ workspaceKey: context.key, spaceId: task.spaceId, taskId: task.id, taskCreatedAt: task.createdAt }), [context.key, task.spaceId, task.id, task.createdAt])
  const [documents, setDocuments] = useState<TeamTaskMaterialMetadata[] | null>(null)
  const [loaded, setLoaded] = useState<{ key: string; view: TeamTaskMaterialView } | null>(null)
  const [error, setError] = useState(''), [loading, setLoading] = useState(true), [refresh, setRefresh] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const requests = useRef(0)
  const selectedKey = value ? JSON.stringify(value) : ''
  const previewKey = JSON.stringify([scope, context.epoch, context.authorizationRevision, context.state, purpose, selectedKey])
  const view = source.available && loaded?.key === previewKey ? loaded.view : null
  useEffect(() => {
    if (!active || !bridge || context.state === 'local' || !latest.current.owns()) return
    const ticket = ++requests.current
    let cancelled = false
    setLoading(true); setError('')
    void (async () => {
      try {
        if (purpose === 'read' && !value) return
        if (purpose !== 'read') {
          const result = await bridge.list({ ...scope, limit: 100 })
          if (cancelled || ticket !== requests.current || !latest.current.owns()) return
          if (!result.ok) throw Error(result.error)
          if (result.value.taskId !== task.id || result.value.taskCreatedAt !== task.createdAt || result.value.spaceId !== task.spaceId || result.value.epoch !== context.epoch) throw Error('材料目录不属于原任务，请重新核对。')
          setDocuments(result.value.page.items.filter((item) => item.kind === 'design')); setHasMore(result.value.page.hasMore)
        }
        if (value) {
          const result = await bridge.read({ ...scope, documentId: value.documentId, versionId: value.versionId })
          if (cancelled || ticket !== requests.current || !latest.current.owns()) return
          if (!result.ok) throw Error(result.error)
          if (!matchesDesignReference(result.value, task, value) || result.value.epoch !== context.epoch) throw Error('设计版本或正文摘要不匹配，请重新选择。')
          setLoaded({ key: previewKey, view: result.value })
        }
      } catch (cause) {
        if (!cancelled && ticket === requests.current && latest.current.owns()) {
          setLoaded(null)
          setDocuments(null)
          setHasMore(false)
          setError(cause instanceof Error ? cause.message : '设计材料未能读取。')
        }
      } finally {
        if (!cancelled && ticket === requests.current && latest.current.owns()) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [active, bridge, previewKey, refresh, task.updatedAt])
  if (context.state === 'local' || !bridge || purpose === 'read' && !value) return null
  const options = (documents ?? []).flatMap((document) => {
    const candidates = purpose === 'approve' ? (document.approved ? [document.approved] : []) : [document.draft, document.latestSubmission, document.approved].filter((item) => item !== null)
    const unique = new Map(candidates.map((item) => [item.versionId, item]))
    return [...unique.values()].map((item) => ({ reference: { documentId: document.documentId, versionId: item.versionId, bodyDigest: item.bodyDigest },
      label: `${document.draft.title} · ${'number' in item ? `v${item.number}` : '固定评审版'} · ${document.approved?.versionId === item.versionId ? '已批准' : document.latestSubmission?.versionId === item.versionId ? document.latestSubmission.status === 'rejected' ? '已退回' : '待评审' : '草稿'}` }))
  })
  return <section className="workflow-design-reference space-y-3" aria-label="共享设计固定版本">
    {purpose !== 'read' && <Field label={purpose === 'approve' ? '关联已批准的共享设计版本（选填）' : '选择共享设计固定版本（选填）'}><Select className="w-full" value={selectedKey} disabled={disabled || loading} onChange={(val) => { if (!latest.current.owns()) return; const selected = options.find((option) => JSON.stringify(option.reference) === val); onChange?.(selected?.reference ?? null) }} options={[{ value: '', label: '使用人工设计说明' }, ...(value && !options.some((option) => JSON.stringify(option.reference) === selectedKey) ? [{ value: selectedKey, label: '原选定固定版本 · 请核对正文' }] : []), ...options.map((option) => ({ value: JSON.stringify(option.reference), label: option.label }))]} /></Field>}
    <div className="flex min-w-0 items-center gap-2 text-my-xs text-my-tertiary">
      <span className="min-w-0 flex-1" role="status">
        {purpose === 'read' ? '交接采用的固定设计版本' : hasMore ? '设计目录未完整载入'
          : documents && options.length === 0 ? (purpose === 'approve' ? '暂无已批准设计' : '暂无共享设计') : null}
      </span>
      {loading && <span className="my-page-loading-indicator" role="status">
        <BrandLoader size={15} variant="grid" /><span className="sr-only">核对设计版本</span>
      </span>}
      <Button size="sm" variant="ghost" disabled={loading || disabled} aria-label="刷新设计版本" aria-busy={loading}
        onClick={() => setRefresh(current => current + 1)}><RefreshCw size={13} /></Button>
    </div>
    {error && <FeedbackNotice variant="bar-compact" title="设计版本核对失败" description={error} />}
    {view && <DesignPreview key={previewKey} view={view} initialOpen={purpose === 'read'} />}
  </section>
}

function DesignPreview({ view, initialOpen }: { view: TeamTaskMaterialView; initialOpen: boolean }): JSX.Element {
  const [open, setOpen] = useState(initialOpen)
  const { selected } = view
  return <div className="my-subview-stage min-w-0 rounded-my-base border border-my-line p-3">
    <button type="button" className="my-disclosure-trigger flex w-full cursor-pointer items-center gap-1.5 text-left text-my-sm font-medium text-my-primary"
      aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <ChevronRight size={12} className="my-disclosure-chevron shrink-0 text-my-tertiary" data-open={open} />
      <FileText size={14} className="shrink-0 text-my-icon-secondary" />
      <span className="min-w-0 flex-1 break-words">{selected.title} · v{selected.number}{view.document.approved?.versionId === selected.versionId ? ' · 已批准' : ' · 未批准'}</span>
    </button>
    <DisclosureGrid mode="flow" open={open}>
      <div className="my-scrollbar mt-3 max-h-64 overflow-auto">
        <TeamMarkdown text={view.text} identity={`${view.document.documentId}:${selected.versionId}:${selected.bodyDigest}`} />
      </div>
      <SummaryDisclosure className="mt-2 text-my-2xs text-my-tertiary" summary="版本核对信息">
        <p className="break-all">版本：{selected.versionId} · SHA-256：{selected.bodyDigest}</p>
      </SummaryDisclosure>
    </DisclosureGrid>
  </div>
}

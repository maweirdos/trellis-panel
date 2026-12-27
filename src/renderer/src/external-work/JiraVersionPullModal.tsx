import { Download, Loader2, RefreshCw, SlidersHorizontal } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { Select } from '@/components/Select'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { Button, Checkbox, DisclosureGrid, EmptyState, Modal } from '@/my/ui'
import { useApp } from '@/store'
import type { CruxIteration, CruxSnapshot, CruxSpace } from '@shared/crux'
import { hasExternalWorkApi, type ExternalWorkItem } from '@shared/external-work'
import { linkedIssue } from './delivery-task'
import {
  buildSpaceVersionJql,
  promoteExternalItemToSpace,
  resolveEffectiveJiraMilestones
} from './jira-space-routing'
import { useExternalWorkSources } from './useExternalWorkSources'

export interface JiraVersionPullModalProps {
  open: boolean
  onClose: () => void
  snapshot: CruxSnapshot
  space: CruxSpace
  iteration: CruxIteration
}

/**
 * 方案 C+ 版本按需拉单弹窗：
 * 按当前空间的 Jira 映射规则 + 目标 fixVersion 查询未纳入本迭代的工单，
 * 勾选后一键幂等升格并加入当前迭代，避免全量同步历史工单污染看板。
 */
export function JiraVersionPullModal({
  open,
  onClose,
  snapshot,
  space,
  iteration
}: JiraVersionPullModalProps): JSX.Element {
  return (
    <Modal open={open} onClose={onClose} width={600} placement="center" ariaLabel={`从 Jira 拉取 ${iteration.name} 版本工单`}>
      {open && (
        <JiraVersionPullBody
          snapshot={snapshot}
          space={space}
          iteration={iteration}
          onClose={onClose}
        />
      )}
    </Modal>
  )
}

function JiraVersionPullBody({
  snapshot,
  space,
  iteration,
  onClose
}: Omit<JiraVersionPullModalProps, 'open'>): JSX.Element {
  const { sources } = useExternalWorkSources()
  const jiraSources = useMemo(
    () => sources.filter((s) => s.scope.providerId === 'jira'),
    [sources]
  )
  const spaceMapping = useCollaborationPlatform((s) => s.spaceSettings[space.id]?.jiraMapping)
  const updateSpaceJiraMapping = useCollaborationPlatform((s) => s.updateSpaceJiraMapping)
  const jiraGlobalDefaults = useCollaborationPlatform((s) => s.jiraGlobalDefaults)

  const defaultSourceId = useMemo(() => {
    if (spaceMapping?.connectionId && jiraSources.some((s) => s.scope.connectionId === spaceMapping.connectionId)) {
      return spaceMapping.connectionId
    }
    return jiraSources[0]?.scope.connectionId ?? ''
  }, [jiraSources, spaceMapping?.connectionId])

  const [sourceId, setSourceId] = useState(defaultSourceId)
  const [fixVersion, setFixVersion] = useState(iteration.name)
  const [extraJql, setExtraJql] = useState(spaceMapping?.extraJql ?? '')
  const [filterOpen, setFilterOpen] = useState(Boolean(spaceMapping?.extraJql?.trim()))
  const [items, setItems] = useState<ExternalWorkItem[]>([])
  const [activeJql, setActiveJql] = useState('')
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({})

  const activeSource = useMemo(
    () => jiraSources.find((s) => s.scope.connectionId === sourceId) ?? jiraSources[0] ?? null,
    [jiraSources, sourceId]
  )

  const iterationTaskIds = useMemo(() => new Set(iteration.taskIds), [iteration.taskIds])

  const { pendingItems, existingInIteration } = useMemo(() => {
    const pending: Array<{ item: ExternalWorkItem; existingSpaceTaskId?: string }> = []
    const already: Array<{ item: ExternalWorkItem; taskId: string }> = []
    for (const item of items) {
      const matched = snapshot.tasks.find((t) => linkedIssue(t, item.ref))
      if (matched && iterationTaskIds.has(matched.id)) {
        already.push({ item, taskId: matched.id })
      } else {
        pending.push({ item, existingSpaceTaskId: matched?.id })
      }
    }
    return { pendingItems: pending, existingInIteration: already }
  }, [items, iterationTaskIds, snapshot.tasks])

  const queryVersion = useCallback(async (versionOverride?: string) => {
    const targetVer = (versionOverride ?? fixVersion).trim()
    if (!activeSource) {
      setError('当前没有已启用的 Jira 连接，请先在「应用集成 → Jira」中配置。')
      return
    }
    if (!hasIpc || !hasExternalWorkApi(api.externalWork)) {
      setError('外部任务源桥接未就绪，请重启应用后再试。')
      return
    }
    const jql = buildSpaceVersionJql(spaceMapping?.enabled ? spaceMapping : null, targetVer, extraJql)
    setActiveJql(jql)
    if (extraJql !== (spaceMapping?.extraJql ?? '')) {
      updateSpaceJiraMapping(space.id, { extraJql })
    }
    setLoading(true)
    setError(null)
    try {
      const res = await api.externalWork.listItems({
        ...activeSource.scope,
        rawQuery: jql,
        maxItems: 50
      })
      if (!res.ok) {
        setError(res.error)
        setItems([])
        return
      }
      setItems(res.data.items)
      const initialSelected: Record<string, boolean> = {}
      for (const item of res.data.items) {
        const matched = snapshot.tasks.find((t) => linkedIssue(t, item.ref))
        if (!matched || !iterationTaskIds.has(matched.id)) {
          initialSelected[item.ref.remoteId] = true
        }
      }
      setSelectedIds(initialSelected)
    } finally {
      setLoading(false)
    }
  }, [activeSource, extraJql, fixVersion, iterationTaskIds, snapshot.tasks, space.id, spaceMapping, updateSpaceJiraMapping])

  useEffect(() => {
    if (activeSource) {
      void queryVersion(iteration.name)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSource?.scope.connectionId])

  const checkedPending = useMemo(
    () => pendingItems.filter((entry) => selectedIds[entry.item.ref.remoteId]),
    [pendingItems, selectedIds]
  )

  const toggleAllPending = (checked: boolean): void => {
    const next: Record<string, boolean> = {}
    for (const entry of pendingItems) {
      next[entry.item.ref.remoteId] = checked
    }
    setSelectedIds(next)
  }

  const handleAdoptSelected = async (): Promise<void> => {
    if (submitting || checkedPending.length === 0) return
    setSubmitting(true)
    setError(null)
    try {
      const milestones = resolveEffectiveJiraMilestones(jiraGlobalDefaults, spaceMapping)
      let okCount = 0
      let failCount = 0
      for (const entry of checkedPending) {
        const res = await promoteExternalItemToSpace({
          item: entry.item,
          spaceId: space.id,
          spaceName: space.name,
          iterationId: iteration.id,
          milestones
        })
        if (res.ok) okCount += 1
        else failCount += 1
      }
      useApp.getState().pushToast({
        kind: failCount > 0 ? 'warn' : 'success',
        title: `已纳入 ${okCount} 条 Jira 工单至「${iteration.name}」`,
        body: failCount > 0 ? `另有 ${failCount} 条未能纳入（可能已归属其他空间），请检查冲突项。` : undefined
      })
      onClose()
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="flex max-h-[var(--my-modal-max-height)] min-w-0 flex-col gap-4 px-6 py-5">
      <div className="shrink-0">
        <h2 className="text-my-md font-medium text-my-primary">从 Jira 拉取版本工单 · {iteration.name}</h2>
      </div>

      <div className="shrink-0 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          {jiraSources.length > 1 && (
            <Select
              ariaLabel="选择 Jira 实例"
              value={activeSource?.scope.connectionId ?? ''}
              onChange={setSourceId}
              disabled={loading || submitting}
              options={jiraSources.map((src) => ({
                value: src.scope.connectionId,
                label: src.label
              }))}
            />
          )}
          <input
            type="text"
            className="my-input min-w-0 flex-1"
            value={fixVersion}
            disabled={loading || submitting}
            onChange={(e) => setFixVersion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void queryVersion()
            }}
            placeholder="Jira 修复版本（fixVersion）"
            aria-label="Jira 修复版本名称"
          />
          <Button
            size="sm"
            variant={extraJql.trim() ? 'surface' : 'ghost'}
            disabled={loading || submitting}
            aria-expanded={filterOpen}
            onClick={() => setFilterOpen((v) => !v)}
          >
            <SlidersHorizontal size={12} aria-hidden="true" />
            <span>JQL 筛选</span>
          </Button>
          <Button size="sm" variant="outline" disabled={loading || submitting || !activeSource} onClick={() => void queryVersion()}>
            <RefreshCw size={12} className={loading ? 'animate-spin motion-reduce:animate-none' : undefined} />
            <span>查询</span>
          </Button>
        </div>

        <DisclosureGrid open={filterOpen}>
          <div className="pt-1">
            <input
              type="text"
              className="my-input w-full font-mono text-my-xs"
              value={extraJql}
              disabled={loading || submitting}
              onChange={(e) => setExtraJql(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void queryVersion()
              }}
              placeholder='附加 JQL，如 issuetype in ("需求", "缺陷")'
              aria-label="版本拉单附加 JQL 筛选条件"
            />
          </div>
        </DisclosureGrid>
      </div>

      {activeJql && (
        <p className="shrink-0 truncate font-mono text-my-2xs text-my-tertiary" title={activeJql}>
          JQL：{activeJql}
        </p>
      )}

      {error && (
        <p role="alert" className="shrink-0 rounded-my-base bg-my-danger-subtle px-3 py-2 text-my-xs text-my-danger-text">
          {error}
        </p>
      )}

      <div className="my-scrollbar min-h-0 flex-1 space-y-3 overflow-y-auto pr-1" style={{ scrollbarGutter: 'stable' }}>
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-my-xs text-my-tertiary" role="status">
            <Loader2 size={16} className="animate-spin motion-reduce:animate-none" />
            <span>正在查询 Jira 版本工单…</span>
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            size="compact"
            title="未查询到匹配的 Jira 工单"
            description="请确认版本名称与 Jira 中的 fixVersion 完全一致，或留空按空间映射规则检索。"
          />
        ) : (
          <>
            {pendingItems.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-my-xs text-my-secondary">
                  <label className="flex cursor-pointer items-center gap-2">
                    <Checkbox
                      checked={checkedPending.length === pendingItems.length}
                      onChange={toggleAllPending}
                      ariaLabel="全选待纳入工单"
                    />
                    <span>待纳入本版本（{checkedPending.length}/{pendingItems.length}）</span>
                  </label>
                </div>
                <div className="divide-y divide-my-line rounded-my-base border border-my-line bg-my-canvas">
                  {pendingItems.map(({ item, existingSpaceTaskId }) => {
                    const checked = Boolean(selectedIds[item.ref.remoteId])
                    return (
                      <label
                        key={item.ref.remoteId}
                        className="flex cursor-pointer items-start gap-2.5 px-3 py-2 hover:bg-my-layer-1"
                      >
                        <div className="mt-0.5">
                          <Checkbox
                            checked={checked}
                            onChange={(next) => setSelectedIds((prev) => ({ ...prev, [item.ref.remoteId]: next }))}
                            ariaLabel={`选择 ${item.ref.displayKey}`}
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 text-my-xs">
                            <span className="shrink-0 font-mono text-my-secondary">{item.ref.displayKey}</span>
                            <span className="min-w-0 flex-1 truncate font-medium text-my-primary">{item.title}</span>
                          </div>
                          <p className="mt-0.5 text-my-2xs text-my-tertiary">
                            {item.statusName} · {item.assigneeName} · {item.priorityName}
                            {existingSpaceTaskId ? ` · 已存在空间任务 ${existingSpaceTaskId}（将直接挂载到本版本）` : ''}
                          </p>
                        </div>
                      </label>
                    )
                  })}
                </div>
              </div>
            )}

            {existingInIteration.length > 0 && (
              <div className="space-y-1">
                <p className="text-my-2xs text-my-tertiary">
                  已在本版本中（自动跳过 · {existingInIteration.length} 条）
                </p>
                <div className="divide-y divide-my-line rounded-my-base border border-my-line bg-my-layer-1 opacity-75">
                  {existingInIteration.slice(0, 8).map(({ item, taskId }) => (
                    <div key={item.ref.remoteId} className="flex items-center gap-2 px-3 py-1.5 text-my-xs text-my-tertiary">
                      <span className="shrink-0 font-mono">{item.ref.displayKey}</span>
                      <span className="min-w-0 flex-1 truncate">{item.title}</span>
                      <span className="shrink-0 font-mono text-my-2xs">{taskId}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-my-line pt-3">
        <Button size="sm" variant="ghost" disabled={submitting} onClick={onClose}>
          取消
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={submitting || checkedPending.length === 0}
          onClick={() => void handleAdoptSelected()}
        >
          {submitting ? <Loader2 size={13} className="animate-spin motion-reduce:animate-none" /> : <Download size={13} />}
          <span>{submitting ? '正在纳入…' : `一键纳入（${checkedPending.length} 条）`}</span>
        </Button>
      </div>
    </div>
  )
}

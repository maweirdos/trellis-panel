import { Check, Cloud, ExternalLink, ShieldAlert, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { Select } from '@/components/Select'
import { useCrux } from '@/crux/store'
import { KnowledgeScopeControl } from '@/knowledge/KnowledgeScopeControl'
import { Button, DisclosureGrid, EmptyState, Modal, SearchInput, Segmented, ShimmerText, Switch, Tabs, useRetainedValue } from '@/my/ui'
import { useApp } from '@/store'
import { LazyStage } from '@workspace/controls/PageLoading'
import {
  kbScopeLabel,
  type KbAvailableTask,
  type KbCollection,
  type KbDocument,
  type KbEmbeddingSettings,
  type KbScope,
  type KbVisibility
} from '@shared/kb-v2'
import { useKbV2Ui } from './kb-v2-store'

/* ---------------- 1. 新建 / 重命名知识合集 ---------------- */

export function KbCollectionModal({
  open,
  editing,
  defaultScope,
  activeSpaceId,
  onClose,
  onDone
}: {
  open: boolean
  editing: KbCollection | null
  defaultScope: KbScope
  activeSpaceId?: string
  onClose: () => void
  onDone: (collection: KbCollection) => void
}): JSX.Element {
  const pushToast = useApp((s) => s.pushToast)
  const [name, setName] = useState('')
  const [scope, setScope] = useState<KbScope>(defaultScope)
  const [visibility, setVisibility] = useState<KbVisibility>('personal')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    if (editing) {
      setName(editing.name)
      setScope(editing.scope)
      setVisibility(editing.visibility)
    } else {
      setName('')
      setScope(defaultScope)
      setVisibility(defaultScope === 'team' ? 'team' : 'personal')
    }
  }, [open, editing, defaultScope])

  const submit = async (): Promise<void> => {
    const trimmed = name.trim()
    if (!trimmed || !api?.kbV2 || busy) return
    setBusy(true)
    try {
      const res = editing
        ? await api.kbV2.updateCollection({ id: editing.id, name: trimmed, visibility })
        : await api.kbV2.createCollection({
            name: trimmed,
            scope,
            spaceId: scope === 'team' ? activeSpaceId : undefined,
            visibility
          })
      if (res.ok) {
        onDone(res.data)
        onClose()
      } else {
        pushToast({ kind: 'error', title: '操作失败', body: res.error })
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} width={440} placement="center" ariaLabel={editing ? '重命名合集' : '新建知识合集'}>
      <header className="kb2-modal-head">
        <h2 className="kb2-modal-title">{editing ? '重命名合集' : '新建知识合集'}</h2>
        <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
          <X size={15} />
        </button>
      </header>

      <div className="kb2-modal-body">
        <div className="kb2-field">
          <label htmlFor="kb2-col-name" className="kb2-field-label">名称</label>
          <input
            id="kb2-col-name"
            autoFocus
            className="my-input"
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit()
            }}
          />
        </div>

        {!editing && (
          <div className="grid grid-cols-2 gap-3">
            <div className="kb2-field">
              <span className="kb2-field-label">归属</span>
              <Segmented size="sm" value={scope} ariaLabel="归属范围">
                <button
                  type="button"
                  className="my-segment my-segment-label flex-1"
                  aria-pressed={scope === 'personal'}
                  onClick={() => { setScope('personal'); setVisibility('personal') }}
                >
                  个人
                </button>
                <button
                  type="button"
                  className="my-segment my-segment-label flex-1"
                  aria-pressed={scope === 'team'}
                  onClick={() => { setScope('team'); setVisibility('team') }}
                >
                  团队
                </button>
              </Segmented>
            </div>

            <div className="kb2-field">
              <span className="kb2-field-label">可见性</span>
              <Select
                size="sm"
                className="w-full"
                ariaLabel="可见范围"
                value={visibility}
                onChange={(v) => setVisibility(v as KbVisibility)}
                options={[
                  { value: 'personal', label: '仅自己' },
                  { value: 'project', label: '工作区' },
                  { value: 'team', label: '团队' }
                ]}
              />
            </div>
          </div>
        )}
      </div>

      <footer className="kb2-modal-foot">
        <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
        <Button size="sm" variant="primary" aria-busy={busy} disabled={busy || !name.trim()} onClick={() => void submit()}>
          <ShimmerText active={busy}>{editing ? '保存' : '创建'}</ShimmerText>
        </Button>
      </footer>
    </Modal>
  )
}

/* ---------------- 2. 快速新建笔记 / 网页剪藏 ---------------- */

export function KbQuickCaptureModal({
  open,
  initialMode,
  collections,
  defaultCollectionId,
  onClose,
  onCreated
}: {
  open: boolean
  initialMode: 'note' | 'url'
  collections: readonly KbCollection[]
  defaultCollectionId: string | null
  onClose: () => void
  onCreated: (doc: KbDocument) => void
}): JSX.Element {
  const pushToast = useApp((s) => s.pushToast)
  const [mode, setMode] = useState<'note' | 'url'>(initialMode)
  const [collectionId, setCollectionId] = useState('')
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [url, setUrl] = useState('')
  const [tagsRaw, setTagsRaw] = useState('')
  const [busy, setBusy] = useState(false)

  const writableCollections = collections.filter((c) => !c.readonly)
  const fallbackCol = defaultCollectionId && writableCollections.some((c) => c.id === defaultCollectionId)
    ? defaultCollectionId
    : writableCollections[0]?.id ?? collections[0]?.id ?? ''

  useEffect(() => {
    if (!open) return
    setMode(initialMode)
    setCollectionId(fallbackCol)
    setTitle('')
    setContent('')
    setUrl('')
    setTagsRaw('')
  }, [open, initialMode, fallbackCol])

  const submit = async (): Promise<void> => {
    if (!api?.kbV2 || busy) return
    const targetCol = collectionId || fallbackCol
    const tags = tagsRaw.split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean)
    setBusy(true)
    try {
      if (mode === 'note') {
        if (!title.trim() || !content.trim()) return
        const res = await api.kbV2.ingestNote({
          collectionId: targetCol,
          title: title.trim(),
          content,
          tags
        })
        if (res.ok) {
          pushToast({ kind: 'success', title: '已保存' })
          onCreated(res.data)
          onClose()
        } else {
          pushToast({ kind: 'error', title: '保存失败', body: res.error })
        }
      } else {
        if (!url.trim()) return
        const res = await api.kbV2.ingestUrl({
          collectionId: targetCol,
          url: url.trim(),
          title: title.trim() || undefined,
          tags
        })
        if (res.ok) {
          pushToast({ kind: 'success', title: '已剪藏' })
          onCreated(res.data)
          onClose()
        } else {
          pushToast({ kind: 'error', title: '剪藏失败', body: res.error })
        }
      }
    } finally {
      setBusy(false)
    }
  }

  const canSubmit = mode === 'note'
    ? Boolean(title.trim() && content.trim())
    : Boolean(url.trim())

  return (
    <Modal open={open} onClose={onClose} width={560} placement="center" ariaLabel="快速录入">
      <header className="kb2-modal-head">
        <Segmented size="sm" value={mode} ariaLabel="录入类型">
          <button
            type="button"
            className="my-segment my-segment-label"
            aria-pressed={mode === 'note'}
            onClick={() => setMode('note')}
          >
            新建笔记
          </button>
          <button
            type="button"
            className="my-segment my-segment-label"
            aria-pressed={mode === 'url'}
            onClick={() => setMode('url')}
          >
            网页剪藏
          </button>
        </Segmented>
        <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
          <X size={15} />
        </button>
      </header>

      <div className="kb2-modal-body">
        <div className="grid grid-cols-2 gap-3">
          <div className="kb2-field">
            <span className="kb2-field-label">目标合集</span>
            <Select
              size="sm"
              className="w-full"
              ariaLabel="目标合集"
              value={collectionId}
              onChange={setCollectionId}
              options={(writableCollections.length > 0 ? writableCollections : collections).map((c) => ({
                value: c.id,
                label: c.name
              }))}
            />
          </div>

          <div className="kb2-field">
            <label htmlFor="kb2-cap-tags" className="kb2-field-label">标签</label>
            <input
              id="kb2-cap-tags"
              className="my-input h-[var(--my-control-height-sm)] py-0 text-my-xs"
              value={tagsRaw}
              placeholder="逗号分隔"
              onChange={(e) => setTagsRaw(e.target.value)}
            />
          </div>
        </div>

        <div>
          <DisclosureGrid open={mode === 'url'}>
            <div className="kb2-field pb-3.5">
              <label htmlFor="kb2-cap-url" className="kb2-field-label">网址</label>
              <input
                id="kb2-cap-url"
                autoFocus
                className="my-input font-mono text-my-sm"
                value={url}
                placeholder="https://..."
                onChange={(e) => setUrl(e.target.value)}
              />
            </div>
          </DisclosureGrid>

          <div className="kb2-field">
            <label htmlFor="kb2-cap-title" className="kb2-field-label">标题</label>
            <input
              id="kb2-cap-title"
              autoFocus={mode === 'note'}
              className="my-input"
              value={title}
              maxLength={160}
              placeholder={mode === 'url' ? '自动提取' : undefined}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          <DisclosureGrid open={mode === 'note'}>
            <div className="kb2-field pt-3.5">
              <label htmlFor="kb2-cap-body" className="kb2-field-label">正文</label>
              <textarea
                id="kb2-cap-body"
                className="my-input my-scrollbar resize-none font-mono text-my-sm"
                rows={9}
                value={content}
                onChange={(e) => setContent(e.target.value)}
              />
            </div>
          </DisclosureGrid>
        </div>
      </div>

      <footer className="kb2-modal-foot">
        <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
        <Button size="sm" variant="primary" aria-busy={busy} disabled={busy || !canSubmit} onClick={() => void submit()}>
          <ShimmerText active={busy}>{mode === 'note' ? '保存' : '剪藏'}</ShimmerText>
        </Button>
      </footer>
    </Modal>
  )
}

/* ---------------- 3. 关联到 Crux 任务 ---------------- */

export function KbAdoptTaskModal({
  target,
  onClose,
  onAdopted
}: {
  target: { doc: KbDocument; chunkSeq?: number; note?: string } | null
  onClose: () => void
  onAdopted: (docId: string, linkedTaskIds: string[]) => void
}): JSX.Element {
  const pushToast = useApp((s) => s.pushToast)
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const [query, setQuery] = useState('')
  const [tasks, setTasks] = useState<KbAvailableTask[] | 'failed' | null>(null)
  const [selectedTaskId, setSelectedTaskId] = useState('')
  const [note, setNote] = useState('')
  const [retry, setRetry] = useState(0)
  const [busy, setBusy] = useState(false)
  const keyword = query.trim()
  const title = useRetainedValue(target?.doc.title)
  const currentTarget = useRef(target)

  useLayoutEffect(() => {
    currentTarget.current = target
    if (!target) return
    setQuery('')
    setNote(target.note ?? '')
  }, [target, currentSpaceId])

  useLayoutEffect(() => {
    if (!target) return
    setSelectedTaskId('')
    setTasks(null)
    let current = true
    const load = async (): Promise<void> => {
      if (!api?.kbV2) {
        setTasks('failed')
        return
      }
      try {
        const res = await api.kbV2.listAvailableTasks({
          spaceId: currentSpaceId ?? undefined,
          query: keyword || undefined,
          limit: 40
        })
        if (current) setTasks(res.ok ? res.data : 'failed')
      } catch {
        if (current) setTasks('failed')
      }
    }
    const timer = keyword ? window.setTimeout(() => void load(), 180) : undefined
    if (!keyword) void load()
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [keyword, target, currentSpaceId, retry])

  const submit = async (): Promise<void> => {
    if (!target || !selectedTaskId || !api?.kbV2 || busy) return
    setBusy(true)
    try {
      const res = await api.kbV2.adoptToTask({
        documentId: target.doc.id,
        taskId: selectedTaskId,
        chunkSeq: target.chunkSeq,
        note: note.trim() || undefined,
        spaceId: currentSpaceId ?? undefined
      })
      if (res.ok) {
        pushToast({ kind: 'success', title: '已关联任务' })
        onAdopted(target.doc.id, res.data.linkedTaskIds)
        if (currentTarget.current === target) onClose()
      } else {
        pushToast({ kind: 'error', title: '关联失败', body: res.error })
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={Boolean(target)} onClose={onClose} width={480} placement="center" ariaLabel="关联到任务">
      <header className="kb2-modal-head">
        <h2 className="kb2-modal-title shrink-0">关联任务</h2>
        <span className="min-w-0 flex-1 truncate text-my-xs text-my-tertiary" title={title}>{title}</span>
        <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
          <X size={15} />
        </button>
      </header>

      <div className="kb2-modal-body">
        <SearchInput size="sm" value={query} onChange={setQuery} placeholder="搜索任务…" autoFocus />

        <div className="kb2-task-list">
          <LazyStage
            loading={tasks === null}
            variant="subview"
            contentClassName="my-scrollbar gap-0.5 overflow-y-auto"
          >
            {tasks === 'failed' ? (
              <EmptyState
                size="compact"
                title="任务读取失败"
                action={<Button size="sm" variant="outline" onClick={() => setRetry((count) => count + 1)}>重试</Button>}
              />
            ) : tasks?.length === 0 ? (
              <EmptyState size="compact" title={keyword ? '无匹配任务' : '暂无任务'} />
            ) : tasks?.map((task) => {
              const selected = selectedTaskId === task.id
              return (
                <button
                  key={task.id}
                  type="button"
                  disabled={busy}
                  aria-pressed={selected}
                  className={`kb2-nav-row my-nav-item ${selected ? 'is-selected' : ''}`}
                  onClick={() => setSelectedTaskId(task.id)}
                >
                  <span className="kb2-nav-label">{task.title}</span>
                  {task.statusName && <span className="kb2-format-chip">{task.statusName}</span>}
                  <span className="kb2-task-check" aria-hidden="true">
                    {selected && <Check size={14} className="my-check-draw text-my-primary" />}
                  </span>
                </button>
              )
            })}
          </LazyStage>
        </div>

        <div className="kb2-field">
          <label htmlFor="kb2-adopt-note" className="kb2-field-label">备注</label>
          <input
            id="kb2-adopt-note"
            className="my-input"
            value={note}
            placeholder="可选"
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
      </div>

      <footer className="kb2-modal-foot">
        <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
        <Button size="sm" variant="primary" aria-busy={busy} disabled={busy || !selectedTaskId} onClick={() => void submit()}>
          <ShimmerText active={busy}>关联</ShimmerText>
        </Button>
      </footer>
    </Modal>
  )
}

/* ---------------- 4. 共享到团队空间（兼容单篇共享与跨范围拖拽确认） ---------------- */

export function KbShareTeamModal({
  owner,
  docs,
  targetCollection,
  isTeamConnected,
  onClose,
  onShared,
  onConfirmLocalMove
}: {
  owner: symbol
  docs: readonly KbDocument[]
  targetCollection: KbCollection | null
  isTeamConnected: boolean
  onClose: () => void
  onShared: (updated: KbDocument) => void
  onConfirmLocalMove: (
    movingDocs: readonly KbDocument[],
    targetCol: KbCollection,
    summary: string
  ) => Promise<void>
}): JSX.Element {
  const pushToast = useApp((s) => s.pushToast)
  const snapshot = useCrux((s) => s.snapshot)
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const spaces = snapshot?.spaces.filter((s) => !s.archived) ?? []
  const isOpen = docs.length > 0
  const isCrossScopeDrag = Boolean(targetCollection)
  const useRemoteShare = isTeamConnected && spaces.length > 0
  const workspaceKey = useCrux((s) => s.workspaceContext.key)
  const pendingShares = useKbV2Ui((s) => s.pendingShares)

  const [spaceId, setSpaceId] = useState('')
  const [visibility, setVisibility] = useState<'project' | 'team'>('team')
  const [publishFixed, setPublishFixed] = useState(false)
  const [summary, setSummary] = useState('')
  const submitting = Array.from(pendingShares.values()).includes(owner)
  const shareKeys = docs.map((doc) => JSON.stringify([
    workspaceKey, doc.id, useRemoteShare ? spaceId : null, targetCollection?.id
  ]))
  const busy = submitting || shareKeys.some((key) => pendingShares.has(key))
  const canSubmit = useRemoteShare ? Boolean(spaceId) : Boolean(targetCollection)

  useLayoutEffect(() => {
    if (!isOpen) return
    const preferredSpace = targetCollection?.spaceId && spaces.some((s) => s.id === targetCollection.spaceId)
      ? targetCollection.spaceId
      : currentSpaceId && spaces.some((s) => s.id === currentSpaceId)
        ? currentSpaceId
        : spaces[0]?.id ?? ''
    setSpaceId(preferredSpace)
    setVisibility(targetCollection?.visibility === 'project' ? 'project' : 'team')
    setPublishFixed(false)
    setSummary('')
  }, [owner, isOpen, targetCollection, currentSpaceId])

  const submit = async (): Promise<void> => {
    if (!isOpen || !api?.kbV2 || busy || !canSubmit) return
    const { beginShare, endShare } = useKbV2Ui.getState()
    if (!beginShare(owner, shareKeys)) return
    try {
      if (!useRemoteShare && targetCollection) {
        await onConfirmLocalMove(docs, targetCollection, summary.trim())
        onClose()
        return
      }
      let lastDoc: KbDocument | null = null
      let failedCount = 0
      let firstError = ''
      for (const item of docs) {
        const res = await api.kbV2.shareToTeam({
          documentId: item.id,
          spaceId,
          visibility,
          publishFixedVersion: publishFixed,
          collectionId: targetCollection?.id,
          summary: summary.trim() || undefined
        })
        if (res.ok) {
          lastDoc = res.data.document
        } else {
          failedCount += 1
          if (!firstError) firstError = res.error
        }
      }
      if (lastDoc) {
        const okCount = docs.length - failedCount
        pushToast({
          kind: failedCount > 0 ? 'warn' : 'success',
          title: failedCount > 0
            ? `已共享 ${okCount} 份，${failedCount} 份失败`
            : publishFixed
              ? `已发布并共享 ${okCount > 1 ? `${okCount} 份文档` : ''}`.trim()
              : targetCollection
                ? `已共享到「${targetCollection.name}」`
                : '已共享到空间',
          body: failedCount > 0 ? firstError : undefined
        })
        onShared(lastDoc)
        onClose()
      } else {
        pushToast({ kind: 'error', title: '共享失败', body: firstError || '未能完成团队共享' })
      }
    } catch (error) {
      pushToast({ kind: 'error', title: useRemoteShare ? '共享失败' : '移动失败', body: error instanceof Error ? error.message : String(error) })
    } finally {
      endShare(owner)
    }
  }

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      width={isCrossScopeDrag ? 480 : 440}
      placement="center"
      ariaLabel={isCrossScopeDrag ? '共享个人文档到团队合集' : '共享到空间'}
    >
      <header className="kb2-modal-head">
        <h2 className="kb2-modal-title">
          {isCrossScopeDrag ? '共享个人文档到团队合集' : '共享到空间'}
        </h2>
        <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
          <X size={15} />
        </button>
      </header>

      <div className="kb2-modal-body">
        {isCrossScopeDrag && targetCollection && (
          <>
            <div className="kb2-guard-banner" role="note">
              <ShieldAlert size={15} className="shrink-0 mt-0.5" aria-hidden="true" />
              <div className="min-w-0">
                <div className="break-words">{docs.length} 份文档 → {targetCollection.name}</div>
                <div>{useRemoteShare ? '所选空间成员可见' : '团队未连接 · 仅移入本机合集'}</div>
              </div>
            </div>

            <div className="kb2-share-summary">
              {docs.slice(0, 4).map((item) => (
                <div key={item.id} className="kb2-share-summary-row">
                  <span className="truncate text-my-primary">{item.title}</span>
                  <span className="shrink-0 text-my-tertiary">{kbScopeLabel(item.scope)}</span>
                </div>
              ))}
              {docs.length > 4 && (
                <div className="text-my-2xs text-my-tertiary">以及其余 {docs.length - 4} 份文档</div>
              )}
            </div>
          </>
        )}

        {useRemoteShare && (
          <>
            <div className="kb2-field">
              <span className="kb2-field-label">目标空间</span>
              <Select
                size="sm"
                className="w-full"
                ariaLabel="目标空间"
                value={spaceId}
                disabled={submitting}
                onChange={setSpaceId}
                options={spaces.map((s) => ({ value: s.id, label: s.name }))}
              />
            </div>

            <div className="kb2-field">
              <span className="kb2-field-label">可见范围</span>
              <Segmented size="sm" value={visibility} ariaLabel="可见范围">
                <button
                  type="button"
                  className="my-segment my-segment-label flex-1"
                  aria-pressed={visibility === 'project'}
                  disabled={submitting}
                  onClick={() => setVisibility('project')}
                >
                  工作区
                </button>
                <button
                  type="button"
                  className="my-segment my-segment-label flex-1"
                  aria-pressed={visibility === 'team'}
                  disabled={submitting}
                  onClick={() => setVisibility('team')}
                >
                  团队
                </button>
              </Segmented>
            </div>

            <div className="kb2-kv-row">
              <span className="kb2-kv-key">同时发布固定版本</span>
              <Switch label="同时发布固定版本" checked={publishFixed} disabled={submitting} onChange={setPublishFixed} />
            </div>
          </>
        )}

        {isCrossScopeDrag && (
          <div className="kb2-field">
            <label htmlFor="kb2-share-summary" className="kb2-field-label">变更说明（可选）</label>
            <input
              id="kb2-share-summary"
              disabled={submitting}
              className="my-input"
              value={summary}
              maxLength={200}
              onChange={(e) => setSummary(e.target.value)}
            />
          </div>
        )}
      </div>

      <footer className="kb2-modal-foot">
        <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
        <Button size="sm" variant="primary" aria-busy={busy} disabled={busy || !canSubmit} onClick={() => void submit()}>
          <ShimmerText active={busy}>{isCrossScopeDrag ? (useRemoteShare ? '确认共享并移入' : '确认移入团队合集') : '共享'}</ShimmerText>
        </Button>
      </footer>
    </Modal>
  )
}

/* ---------------- 5. 数据源与向量配置 ---------------- */

export function KbConnectorsModal({
  open,
  projectRoot,
  onClose,
  onSaved
}: {
  open: boolean
  projectRoot?: string
  onClose: () => void
  onSaved: () => void
}): JSX.Element {
  const pushToast = useApp((s) => s.pushToast)
  const setPage = useApp((s) => s.setPage)
  const [tab, setTab] = useState<'embedding' | 'external'>('embedding')
  const [settings, setSettings] = useState<KbEmbeddingSettings>({ mode: 'local' })
  const [apiKey, setApiKey] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open || !api?.kbV2) return
    setApiKey('')
    void api.kbV2.getEmbeddingSettings().then((res) => {
      if (res.ok) setSettings(res.data)
    })
  }, [open])

  const saveEmbedding = async (): Promise<void> => {
    if (!api?.kbV2 || saving) return
    setSaving(true)
    try {
      const res = await api.kbV2.updateEmbeddingSettings({
        mode: settings.mode,
        provider: settings.provider,
        baseUrl: settings.baseUrl,
        model: settings.model,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        rerankModel: settings.rerankModel,
        rerankBaseUrl: settings.rerankBaseUrl
      })
      if (res.ok) {
        setSettings(res.data)
        setApiKey('')
        pushToast({ kind: 'success', title: '已保存' })
        onSaved()
        onClose()
      } else {
        pushToast({ kind: 'error', title: '保存失败', body: res.error })
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} width={540} placement="center" ariaLabel="数据源与检索引擎">
      <header className="kb2-modal-head">
        <Tabs<'embedding' | 'external'>
          ariaLabel="数据源配置"
          active={tab}
          onChange={setTab}
          tabs={[
            { id: 'embedding', label: '向量与重排' },
            { id: 'external', label: '外部知识库' }
          ]}
        />
        <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
          <X size={15} />
        </button>
      </header>

      {tab === 'embedding' ? (
        <>
          <div className="kb2-modal-body my-subview-stage">
            <div className="kb2-field">
              <span className="kb2-field-label">向量引擎</span>
              <Segmented size="sm" value={settings.mode} ariaLabel="向量模式">
                <button
                  type="button"
                  className="my-segment my-segment-label flex-1"
                  aria-pressed={settings.mode === 'local'}
                  onClick={() => setSettings((prev) => ({ ...prev, mode: 'local' }))}
                >
                  本地混合
                </button>
                <button
                  type="button"
                  className="my-segment my-segment-label flex-1"
                  aria-pressed={settings.mode === 'remote'}
                  onClick={() => setSettings((prev) => ({ ...prev, mode: 'remote' }))}
                >
                  远端 Embedding
                </button>
              </Segmented>
            </div>

            <DisclosureGrid open={settings.mode === 'remote'} className="-mt-3.5" innerClassName="flex flex-col gap-3.5">
                <div className="grid grid-cols-2 gap-3 pt-3.5">
                  <div className="kb2-field">
                    <label htmlFor="kb2-emb-url" className="kb2-field-label">Base URL</label>
                    <input
                      id="kb2-emb-url"
                      className="my-input font-mono text-my-xs"
                      value={settings.baseUrl ?? ''}
                      placeholder="https://api.openai.com/v1"
                      onChange={(e) => setSettings((prev) => ({ ...prev, baseUrl: e.target.value }))}
                    />
                  </div>
                  <div className="kb2-field">
                    <label htmlFor="kb2-emb-model" className="kb2-field-label">Embedding 模型</label>
                    <input
                      id="kb2-emb-model"
                      className="my-input font-mono text-my-xs"
                      value={settings.model ?? ''}
                      placeholder="text-embedding-3-small"
                      onChange={(e) => setSettings((prev) => ({ ...prev, model: e.target.value }))}
                    />
                  </div>
                </div>

                <div className="kb2-field">
                  <label htmlFor="kb2-emb-key" className="kb2-field-label">
                    API Key{settings.apiKeyConfigured ? '（已配置）' : ''}
                  </label>
                  <input
                    id="kb2-emb-key"
                    type="password"
                    className="my-input font-mono text-my-xs"
                    value={apiKey}
                    placeholder={settings.apiKeyConfigured ? '留空保持原密钥' : 'sk-...'}
                    onChange={(e) => setApiKey(e.target.value)}
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="kb2-field">
                    <label htmlFor="kb2-rr-url" className="kb2-field-label">Rerank URL</label>
                    <input
                      id="kb2-rr-url"
                      className="my-input font-mono text-my-xs"
                      value={settings.rerankBaseUrl ?? ''}
                      placeholder="可选"
                      onChange={(e) => setSettings((prev) => ({ ...prev, rerankBaseUrl: e.target.value }))}
                    />
                  </div>
                  <div className="kb2-field">
                    <label htmlFor="kb2-rr-model" className="kb2-field-label">Rerank 模型</label>
                    <input
                      id="kb2-rr-model"
                      className="my-input font-mono text-my-xs"
                      value={settings.rerankModel ?? ''}
                      placeholder="可选"
                      onChange={(e) => setSettings((prev) => ({ ...prev, rerankModel: e.target.value }))}
                    />
                  </div>
                </div>
            </DisclosureGrid>
          </div>

          <footer className="kb2-modal-foot">
            <Button size="sm" variant="ghost" disabled={saving} onClick={onClose}>取消</Button>
            <Button size="sm" variant="primary" aria-busy={saving} disabled={saving} onClick={() => void saveEmbedding()}>
              <ShimmerText active={saving}>保存</ShimmerText>
            </Button>
          </footer>
        </>
      ) : (
        <div className="kb2-modal-body my-subview-stage">
          {projectRoot ? (
            <KnowledgeScopeControl key={projectRoot} root={projectRoot} />
          ) : (
            <EmptyState
              size="compact"
              icon={<Cloud size={18} />}
              title="外部知识库连接"
              action={
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => {
                    onClose()
                    setPage('integrations')
                  }}
                >
                  <ExternalLink size={13} />
                  前往应用集成
                </Button>
              }
            />
          )}
        </div>
      )}
    </Modal>
  )
}

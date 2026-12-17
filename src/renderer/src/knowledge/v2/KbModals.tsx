import { useEffect, useState, type JSX } from 'react'
import { Check, Cloud, ExternalLink, Loader2, ShieldAlert, X } from 'lucide-react'
import type {
  KbAvailableTask,
  KbCollection,
  KbDocument,
  KbEmbeddingSettings,
  KbScope,
  KbVisibility
} from '@shared/kb-v2'
import { api } from '../../api'
import { useApp } from '../../store'
import { useCrux } from '../../crux/store'
import { Button, EmptyState, Modal, SearchInput, Segmented, Switch, Tabs } from '../../my/ui'
import { Select } from '../../components/Select'
import { KnowledgeScopeControl } from '../KnowledgeScopeControl'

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
            placeholder="例如：架构规范、产品需求"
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
        <Button size="sm" variant="primary" disabled={busy || !name.trim()} onClick={() => void submit()}>
          {busy && <Loader2 size={13} className="animate-spin" />}
          {editing ? '保存' : '创建'}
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

        {mode === 'url' && (
          <div className="kb2-field">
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
        )}

        <div className="kb2-field">
          <label htmlFor="kb2-cap-title" className="kb2-field-label">标题</label>
          <input
            id="kb2-cap-title"
            autoFocus={mode === 'note'}
            className="my-input"
            value={title}
            maxLength={160}
            placeholder={mode === 'note' ? '输入标题' : '留空自动提取'}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>

        {mode === 'note' && (
          <div className="kb2-field">
            <label htmlFor="kb2-cap-body" className="kb2-field-label">正文</label>
            <textarea
              id="kb2-cap-body"
              className="my-input my-scrollbar resize-none font-mono text-my-sm"
              rows={9}
              value={content}
              placeholder="# 标题"
              onChange={(e) => setContent(e.target.value)}
            />
          </div>
        )}
      </div>

      <footer className="kb2-modal-foot">
        <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
        <Button size="sm" variant="primary" disabled={busy || !canSubmit} onClick={() => void submit()}>
          {busy && <Loader2 size={13} className="animate-spin" />}
          {mode === 'note' ? '保存' : '剪藏'}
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
  const [tasks, setTasks] = useState<KbAvailableTask[]>([])
  const [selectedTaskId, setSelectedTaskId] = useState('')
  const [note, setNote] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!target || !api?.kbV2) return
    setQuery('')
    setSelectedTaskId('')
    setNote(target.note ?? '')
    setLoading(true)
    void api.kbV2
      .listAvailableTasks({ spaceId: currentSpaceId ?? undefined, limit: 40 })
      .then((res) => {
        if (res.ok) setTasks(res.data)
      })
      .finally(() => setLoading(false))
  }, [target, currentSpaceId])

  useEffect(() => {
    if (!target || !api?.kbV2) return
    const timer = window.setTimeout(() => {
      void api.kbV2?.listAvailableTasks({
        spaceId: currentSpaceId ?? undefined,
        query: query.trim() || undefined,
        limit: 40
      }).then((res) => {
        if (res.ok) setTasks(res.data)
      })
    }, 180)
    return () => window.clearTimeout(timer)
  }, [query, target, currentSpaceId])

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
        onClose()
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
        <h2 className="kb2-modal-title">关联任务</h2>
        <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
          <X size={15} />
        </button>
      </header>

      <div className="kb2-modal-body">
        <SearchInput size="sm" value={query} onChange={setQuery} placeholder="搜索任务…" autoFocus />

        <div className="my-scrollbar max-h-56 overflow-y-auto flex flex-col gap-0.5">
          {loading ? (
            <EmptyState size="compact" icon={<Loader2 size={15} className="animate-spin" />} title="读取任务…" />
          ) : tasks.length === 0 ? (
            <EmptyState size="compact" title="暂无任务" />
          ) : (
            tasks.map((task) => {
              const selected = selectedTaskId === task.id
              return (
                <button
                  key={task.id}
                  type="button"
                  aria-pressed={selected}
                  className={`kb2-nav-row my-nav-item ${selected ? 'is-selected' : ''}`}
                  onClick={() => setSelectedTaskId(task.id)}
                >
                  <span className="kb2-nav-label">{task.title}</span>
                  {task.statusName && <span className="kb2-format-chip">{task.statusName}</span>}
                  {selected && <Check size={14} className="shrink-0 text-my-primary" />}
                </button>
              )
            })
          )}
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
        <Button size="sm" variant="primary" disabled={busy || !selectedTaskId} onClick={() => void submit()}>
          {busy && <Loader2 size={13} className="animate-spin" />}
          关联
        </Button>
      </footer>
    </Modal>
  )
}

/* ---------------- 4. 共享到团队空间（兼容单篇共享与跨范围拖拽确认） ---------------- */

export function KbShareTeamModal({
  doc,
  docs,
  targetCollection,
  isTeamConnected,
  onClose,
  onShared,
  onConfirmLocalMove
}: {
  doc?: KbDocument | null
  docs?: readonly KbDocument[] | null
  targetCollection?: KbCollection | null
  isTeamConnected?: boolean
  onClose: () => void
  onShared: (updated: KbDocument) => void
  onConfirmLocalMove?: (
    movingDocs: readonly KbDocument[],
    targetCol: KbCollection,
    summary: string
  ) => Promise<void>
}): JSX.Element {
  const pushToast = useApp((s) => s.pushToast)
  const snapshot = useCrux((s) => s.snapshot)
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const workspaceContext = useCrux((s) => s.workspaceContext)
  const spaces = snapshot?.spaces.filter((s) => !s.archived) ?? []
  const connected = isTeamConnected ?? workspaceContext.state === 'connected'

  const targetDocs: readonly KbDocument[] = docs && docs.length > 0 ? docs : doc ? [doc] : []
  const isOpen = targetDocs.length > 0
  const isCrossScopeDrag = Boolean(targetCollection)
  const useRemoteShare = connected && spaces.length > 0

  const [spaceId, setSpaceId] = useState('')
  const [visibility, setVisibility] = useState<'project' | 'team'>('team')
  const [publishFixed, setPublishFixed] = useState(false)
  const [summary, setSummary] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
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
  }, [isOpen, targetCollection?.id, targetCollection?.spaceId, targetCollection?.visibility, currentSpaceId])

  const submit = async (): Promise<void> => {
    if (!isOpen || !api?.kbV2 || busy) return
    setBusy(true)
    try {
      if (!useRemoteShare && targetCollection && onConfirmLocalMove) {
        await onConfirmLocalMove(targetDocs, targetCollection, summary.trim())
        onClose()
        return
      }
      if (!spaceId) return
      let lastDoc: KbDocument | null = null
      let failedCount = 0
      let firstError = ''
      for (const item of targetDocs) {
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
        const okCount = targetDocs.length - failedCount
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
    } finally {
      setBusy(false)
    }
  }

  const canSubmit = useRemoteShare ? Boolean(spaceId) : Boolean(targetCollection && onConfirmLocalMove)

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
              <span>
                {useRemoteShare
                  ? `个人资料不会在拖拽后静默共享。确认后，所选 ${targetDocs.length} 份文档将共享至「${targetCollection.name}」并对所选空间成员可见。`
                  : `个人资料不会在拖拽后静默改变范围。当前未连接远端团队空间，确认后将仅移入本机团队合集「${targetCollection.name}」。`}
              </span>
            </div>

            <div className="kb2-share-summary">
              {targetDocs.slice(0, 4).map((item) => (
                <div key={item.id} className="kb2-share-summary-row">
                  <span className="truncate text-my-primary">{item.title}</span>
                  <span className="shrink-0 text-my-tertiary">个人 → {targetCollection.name}</span>
                </div>
              ))}
              {targetDocs.length > 4 && (
                <div className="text-my-2xs text-my-tertiary">以及其余 {targetDocs.length - 4} 份文档</div>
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
                  onClick={() => setVisibility('project')}
                >
                  工作区
                </button>
                <button
                  type="button"
                  className="my-segment my-segment-label flex-1"
                  aria-pressed={visibility === 'team'}
                  onClick={() => setVisibility('team')}
                >
                  团队
                </button>
              </Segmented>
            </div>

            <div className="kb2-kv-row">
              <span className="kb2-kv-key">同时发布固定版本</span>
              <Switch label="同时发布固定版本" checked={publishFixed} onChange={setPublishFixed} />
            </div>
          </>
        )}

        {isCrossScopeDrag && (
          <div className="kb2-field">
            <label htmlFor="kb2-share-summary" className="kb2-field-label">变更说明（可选）</label>
            <input
              id="kb2-share-summary"
              className="my-input"
              value={summary}
              maxLength={200}
              placeholder="例如：同步给评审组作为本周需求基线"
              onChange={(e) => setSummary(e.target.value)}
            />
          </div>
        )}
      </div>

      <footer className="kb2-modal-foot">
        <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
        <Button size="sm" variant="primary" disabled={busy || !canSubmit} onClick={() => void submit()}>
          {busy && <Loader2 size={13} className="animate-spin" />}
          {isCrossScopeDrag ? (useRemoteShare ? '确认共享并移入' : '确认移入团队合集') : '共享'}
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
          <div className="kb2-modal-body">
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

            {settings.mode === 'remote' && (
              <>
                <div className="grid grid-cols-2 gap-3">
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
              </>
            )}
          </div>

          <footer className="kb2-modal-foot">
            <Button size="sm" variant="ghost" disabled={saving} onClick={onClose}>取消</Button>
            <Button size="sm" variant="primary" disabled={saving} onClick={() => void saveEmbedding()}>
              {saving && <Loader2 size={13} className="animate-spin" />}
              保存
            </Button>
          </footer>
        </>
      ) : (
        <div className="kb2-modal-body">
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

import './creation-workspace.css'
import { ArrowLeft, ArrowUpRight, Check, ChevronDown, ChevronRight, Code2, FileText, Grid2X2, LineChart, Link2, List, Loader2, LockKeyhole, MessageSquare, Monitor, MousePointer2, Pencil, Plus, RefreshCw, Save, X } from 'lucide-react'
import { memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX, type ReactNode } from 'react'
import { api, hasIpc } from '@/api'
import { Select } from '@/components/Select'
import { useCrux } from '@/crux/store'
import { DesignLibraryCard, DesignNewTypes, formatRelativeTime } from '@/designs/DesignLibrary'
import { DesignTurnDialog, type DesignMedium } from '@/designs/DesignTurnDialog'
import { DesignWorkspace } from '@/designs/DesignWorkspace'
import { designClient } from '@/designs/client'
import { useDesignLibrary } from '@/designs/hooks'
import { closeDesign, openDesign, useDesignNavigation } from '@/designs/navigation'
import { PageBody, PageHeader, PageLayout, PageToolbar } from '@/my/layout/PageLayout'
import { Button, DisclosureGrid, Dropdown, DropdownHeader, DropdownItem, EmptyState, LazyStage, ModalPresence, PageLoading, SearchInput, Segmented, Tabs, useFlipList } from '@/my/ui'
import { OpenArtifactCard } from '@/open-artifact/OpenArtifactCard'
import { OpenArtifactCreateModal } from '@/open-artifact/OpenArtifactCreateModal'
import { OpenArtifactDeleteModal, OpenArtifactRenameModal } from '@/open-artifact/OpenArtifactManageModals'
import { useOpenArtifacts } from '@/open-artifact/useOpenArtifacts'
import { useApp } from '@/store'
import { creationTargetToPreviewTarget, previewTargetToCreationTarget, type PreviewAnchorStatus, type PreviewTarget } from '@shared/creation-preview'
import { WHITEBOARD_V2_CAPABILITIES } from '@shared/creation-whiteboard-v2'
import { creationTargetSchema, type CreationComment, type CreationSummary, type CreationView } from '@shared/creations'
import type { OpenArtifactBuiltinTypeId, OpenArtifactSummary, OpenArtifactViewTarget } from '@shared/open-artifact'
import { CreationCardShell, CreationStageSchematic } from '@workspace/creations/CreationCardShell'
import { canAccessCreationForms, creationFormsVersion, listCreationForms, subscribeCreationForms, type CreationFormIdentity } from '@workspace/creations/creation-form-memory'
import { bodySize, draftFromView, readRetainedDraft, retainDraft, sameDraftContents, validateDraft, type CreationDraft, type CreationTarget } from '@workspace/creations/creation-state'
import { WorkspaceHostContext } from '@workspace/workspace-host'
import { AdoptCreationDialog, CreateCreationDialog, OperationError, PublishCreationDialog } from './CreationDialogs'
import { CreationSource } from './CreationSource'
import { GenerationPanel } from './GenerationPanel'
import { PrototypePreview } from './PrototypePreview'
import { ReviewPanel } from './ReviewPanel'
import { ScenarioEditor } from './ScenarioEditor'
import { creationApi, useCreationCommands, useCreationList, useCreationOwner, useCreationView } from './hooks'
import { LibraryTitleRef, useLibraryHandoff } from './library-handoff'
import { clearCreationTarget, openCreation, useCreationNavigation, type CreationLocation } from './navigation'

function CreationDisclosure({ label, className = '', children, rows }: { label: ReactNode; className?: string; children: ReactNode; rows: number }): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className={className}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="inline-flex cursor-pointer items-center gap-1.5 text-left text-my-xs font-medium text-my-secondary transition-colors hover:text-my-primary">
        <ChevronRight size={12} className="my-disclosure-chevron" data-open={open} />
        <span className="inline-flex items-center gap-1">{label}</span>
      </button>
      <DisclosureGrid open={open} animated={rows <= 40}>{children}</DisclosureGrid>
    </div>
  )
}

type WorkspaceTab = 'edit' | 'preview' | 'review'
type CreationCategory = 'all' | 'design' | 'document' | 'slides' | 'chart' | 'whiteboard' | 'table' | 'image'

function RevisionPicker({ view, onChange, disabled }: { view: CreationView; onChange: (revisionId?: string) => void; disabled?: boolean }): JSX.Element {
  return <Dropdown trigger={({ toggle, open }) => <Button size="sm" onClick={toggle} disabled={disabled} aria-expanded={open}>{view.selected.published ? `R${view.selected.number}` : '当前草稿'}<ChevronDown size={13} /></Button>}>
    {(close) => <><DropdownHeader>修订</DropdownHeader>
      {view.draft && <DropdownItem selected={view.selected.revisionId === view.draft.revisionId} icon={<Pencil size={14} />} onClick={() => { onChange(); close() }}>当前草稿</DropdownItem>}
      {[...view.revisions].reverse().map((revision) => <DropdownItem key={revision.revisionId} selected={revision.revisionId === view.selected.revisionId} onClick={() => { onChange(revision.revisionId); close() }}>R{revision.number} · {revision.title}</DropdownItem>)}
    </>}
  </Dropdown>
}

function TextPreview({ body, annotate, onSelect }: { body: string; annotate?: boolean; onSelect?: (target: CreationTarget) => void }): JSX.Element {
  const content = useRef<HTMLDivElement>(null)
  const select = (): void => {
    if (!annotate || !onSelect || !content.current) return
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return
    const range = selection.getRangeAt(0)
    if (!content.current.contains(range.startContainer) || !content.current.contains(range.endContainer)) return
    const prefix = range.cloneRange()
    prefix.selectNodeContents(content.current)
    prefix.setEnd(range.startContainer, range.startOffset)
    const start = prefix.toString().length
    const quote = range.toString().slice(0, 1000)
    if (quote && body.slice(start, start + quote.length) === quote) onSelect({ kind: 'text', start, end: start + quote.length, quote })
  }
  return <div ref={content} className="creation-document" tabIndex={0} aria-label={annotate ? '文档正文，选择文字添加批注' : '文档正文'} onMouseUp={select} onKeyUp={select}>{body || <span className="creation-meta">暂无正文</span>}</div>
}

function CandidateComparison({ view, onClose }: { view: CreationView; onClose: () => void }): JSX.Element {
  const [side, setSide] = useState<'original' | 'candidate'>('candidate')
  const revisionId = side === 'candidate' ? view.candidate?.candidateId : view.draft?.revisionId
  const query = useCreationView(view.summary.creationId, revisionId)
  const content = query.view?.selected
  return <section className="creation-comparison">
    <div className="creation-row creation-comparison-toolbar">
      <span className="my-item-title">修订对比</span>
      <Segmented size="sm" ariaLabel="比较版本切换" value={side}>
        <button type="button" className="my-segment my-segment-label" aria-pressed={side === 'original'} onClick={() => setSide('original')}>当前草稿</button>
        <button type="button" className="my-segment my-segment-label" aria-pressed={side === 'candidate'} onClick={() => setSide('candidate')}>AI 候选</button>
      </Segmented>
      <span className="creation-grow" />
      <Button variant="ghost" size="sm" onClick={onClose}><X size={14} />收起比较</Button>
    </div>
    {view.candidate && view.draft && view.candidate.baseDraftRevision !== view.draft.serial && <div className="creation-notice">候选生成后草稿已变化，请核对后重新生成</div>}
    <div className="creation-preview-frame">
      <LazyStage layout="flow" variant="page" loading={query.busy && !content} showFallback={!query.error}
        label={side === 'candidate' ? '正在读取候选' : '正在读取草稿'}>
        {query.error && <div className="creation-error my-subview-stage" role="alert">
          <span>{query.error.error}</span><Button size="sm" onClick={() => void query.refresh()}>重试</Button>
        </div>}
        {content && (view.summary.kind === 'prototype'
          ? <PrototypePreview body={content.body} mode="browse" selectedTarget={null} markers={[]} onSelect={() => undefined} />
          : <TextPreview body={content.body} />)}
      </LazyStage>
    </div>
  </section>
}

function CreationDetail({ location, onBack, onRevision }: { location: CreationLocation; onBack: () => void; onRevision: (revisionId?: string) => void }): JSX.Element {
  const titleRef = useContext(LibraryTitleRef)
  const { principalKey, capture, actorId } = useCreationOwner(`editor:${location.creationId}:${location.revisionId ?? 'draft'}`)
  const query = useCreationView(location.creationId, location.revisionId)
  const view = query.view
  const commands = useCreationCommands(location.creationId, view?.summary.revision ?? null, view?.selected.revisionId ?? location.revisionId ?? 'draft')
  const draftKey = `${principalKey}:${location.creationId}`
  const [draft, setDraft] = useState<CreationDraft | null>(() => readRetainedDraft(draftKey) ?? null)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const [tab, setTab] = useState<WorkspaceTab>('preview')
  const initialTabChosen = useRef(false)
  const [annotationTarget, setAnnotationTarget] = useState<CreationTarget | null>(null)
  const [selectedTarget, setSelectedTarget] = useState<CreationTarget | null>(null)
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [missingAnchors, setMissingAnchors] = useState<Set<string>>(new Set())
  const [previewBody, setPreviewBody] = useState<string | null>(null)
  const [publishOpen, setPublishOpen] = useState(false)
  const [adoptOpen, setAdoptOpen] = useState(false)
  const [comparing, setComparing] = useState(false)
  const [validation, setValidation] = useState('')
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)
  const [generating, setGenerating] = useState(false)
  const selectedRevision = view?.selected.revisionId
  useEffect(() => {
    if (!view) return
    if (!initialTabChosen.current) {
      initialTabChosen.current = true
      setTab(view.summary.kind === 'document' && view.summary.canEdit && view.draft?.revisionId === view.selected.revisionId ? 'edit' : 'preview')
    }
    const incoming = draftFromView(view)
    if (incoming) setDraft((current) => current?.dirty && !sameDraftContents(current, incoming) ? current : incoming)
  }, [view])
  useEffect(() => { if (draft) retainDraft(draftKey, draft) }, [draftKey, draft])
  useLayoutEffect(() => {
    setAnnotationTarget(null); setSelectedTarget(null); setActiveCommentId(null); setSelectedIds([]); setMissingAnchors(new Set()); setPreviewBody(null); setComparing(false)
  }, [selectedRevision])
  useEffect(() => {
    if (view?.selected.published || (view && !view.summary.canEdit)) setTab((current) => current === 'edit' ? 'preview' : current)
  }, [view?.selected.published, view?.summary.canEdit])
  useEffect(() => {
    if (!view) return
    setMissingAnchors((current) => {
      const next = new Set(current)
      for (const comment of view.comments) {
        const target = comment.target
        if (target.kind === 'text') {
          if (view.selected.body.slice(target.start, target.end) !== target.quote) next.add(comment.commentId)
          else next.delete(comment.commentId)
        } else if (target.kind === 'scenario') {
          if (!view.selected.scenarios.some((scenario) => scenario.id === target.scenarioId)) next.add(comment.commentId)
          else next.delete(comment.commentId)
        }
      }
      return next
    })
  }, [view?.comments, view?.selected.body, view?.selected.scenarios])
  const changeDraft = (patch: Partial<CreationDraft>): void => { setSaved(false); setDraft((current) => current ? { ...current, ...patch, dirty: true } : current) }
  const reload = useCallback(async (): Promise<void> => { await query.refresh() }, [query.refresh])
  const selectTarget = (target: CreationTarget): void => { setSelectedTarget(target); setAnnotationTarget(target); setActiveCommentId(null) }
  const save = async (): Promise<void> => {
    const submitted = draftRef.current
    if (!submitted || !view) return
    const issue = validateDraft(submitted)
    if (issue) { setValidation(issue); return }
    if (submitted.baseSerial !== view.draft?.serial) { setValidation('草稿已更新，请先刷新并核对'); return }
    const valid = capture()
    setValidation(''); setSaving(true)
    const savedInput = { ...submitted, title: submitted.title.trim(), scenarios: submitted.scenarios.map((scenario) => ({ ...scenario, preconditions: scenario.preconditions.filter((line) => line.trim()) })) }
    const result = await commands.run({ action: 'saveDraft', title: savedInput.title, body: savedInput.body, scenarios: savedInput.scenarios,
      ...(view.summary.ownerId === actorId && submitted.privateNotes !== undefined ? { privateNotes: submitted.privateNotes } : {}) })
    if (!valid()) return
    if (result) {
      const fresh = await query.refresh()
      if (!valid()) return
      const incoming = fresh ? draftFromView(fresh) : null
      const exact = incoming && sameDraftContents(incoming, savedInput)
      if (incoming && exact) setDraft((current) => current === submitted ? incoming : current ? { ...current, baseSerial: incoming.baseSerial, baseRevisionId: incoming.baseRevisionId } : incoming)
      setSaved(Boolean(exact))
    }
    setSaving(false)
  }
  const reviewCommand: typeof commands.run = async (payload) => {
    const result = await commands.run(payload)
    if (result) await query.refresh()
    return result
  }
  const markers = useMemo(() => view?.comments.flatMap((comment, index) => {
    const target = creationTargetToPreviewTarget(comment.target)
    return target ? [{ id: comment.commentId, label: String(index + 1), target }] : []
  }) ?? [], [view?.comments])
  if (!view) return <PageLayout variant="full" className="creation-workspace"><PageHeader><Button variant="ghost" size="sm" aria-label="返回产物列表" onClick={onBack}><ArrowLeft size={16} /></Button></PageHeader><PageBody>
    {query.error ? <div className="creation-error" role="alert"><span className="creation-grow">{query.error.error}</span><Button onClick={() => void query.refresh()}>重试</Button></div> : <PageLoading label="正在读取产物" />}
  </PageBody></PageLayout>
  const selectedDraft = view.draft?.revisionId === view.selected.revisionId
  const editable = selectedDraft && view.summary.canEdit
  const canAnnotate = (selectedDraft && view.summary.canEdit) || (view.selected.published && (view.summary.canManageReview || view.revisions.find((revision) => revision.revisionId === view.selected.revisionId)?.reviewerIds.includes(actorId ?? '') === true))
  const conflict = Boolean(draft?.dirty && view.draft && draft.baseSerial !== view.draft.serial)
  const blocked = commands.busy || commands.recoveryRequired || saving || generating
  const dirty = Boolean(draft?.dirty)
  const body = tab === 'edit' ? previewBody ?? view.selected.body : view.selected.body
  const noteOwner = actorId === view.summary.ownerId && view.privateNotes !== undefined
  const takeTarget = (value: PreviewTarget): void => {
    const parsed = creationTargetSchema.safeParse(previewTargetToCreationTarget(value))
    if (parsed.success) selectTarget(parsed.data)
  }
  const selectComment = (comment: CreationComment): void => {
    setActiveCommentId(comment.commentId); setSelectedTarget(comment.target); setAnnotationTarget(null)
    document.getElementById(`creation-comment-${comment.commentId}`)?.scrollIntoView({ block: 'nearest' })
  }
  const readAnchorStatus = (status: PreviewAnchorStatus): void => {
    if (!activeCommentId) return
    setMissingAnchors((current) => {
      const next = new Set(current)
      if (status === 'missing' || status === 'ambiguous') next.add(activeCommentId)
      else next.delete(activeCommentId)
      return next
    })
  }
  return <PageLayout variant="full" className="creation-workspace" data-creation-id={location.creationId}>
    <PageHeader><Button variant="ghost" size="sm" aria-label="返回产物列表" onClick={onBack}><ArrowLeft size={16} /></Button>
      <div className="creation-title"><h1 ref={titleRef} className="creation-detail-title">{view.selected.title}</h1><span className="creation-meta">{view.summary.home === 'personal' ? <LockKeyhole size={12} /> : <Monitor size={12} />}{view.summary.home === 'personal' ? '个人产物' : '团队产物'}{view.selected.published ? ` · 评审版 R${view.selected.number}` : ' · 草稿'}</span></div>
      <span className="creation-grow" /><span className="creation-save-state" role="status">{saving ? <><Loader2 size={13} className="creation-spinner" />正在保存…</> : dirty ? '未保存' : saved ? <><Check className="my-check-draw" size={13} aria-label="已保存" /></> : null}</span>
      {view.summary.canEdit && <>{editable && <Button size="sm" disabled={blocked || !dirty || conflict || query.changed} onClick={() => void save()}><Save size={14} />保存</Button>}<Button size="sm" variant="primary" disabled={blocked || dirty || !view.draft || query.changed} onClick={() => setPublishOpen(true)}><ArrowUpRight size={14} />发布评审版</Button></>}
    </PageHeader>
    <PageToolbar><Tabs<WorkspaceTab> tabs={[...(view.summary.canEdit ? [{ id: 'edit' as const, label: view.summary.kind === 'prototype' ? '源码' : '编辑' }] : []), { id: 'preview', label: '预览' }, { id: 'review', label: '评审' }]} active={tab} onChange={(next) => {
      if (next === 'edit' && !selectedDraft) { onRevision(); setTab('edit') } else setTab(next)
    }} /><span className="creation-grow" /><RevisionPicker view={view} onChange={onRevision} disabled={blocked} />
      {view.selected.published && view.summary.canManageReview && <Button size="sm" disabled={blocked || query.changed} onClick={() => setAdoptOpen(true)}><Link2 size={14} />采纳到任务</Button>}
      {tab === 'review' && !canAnnotate && <span className="creation-meta"><MessageSquare size={13} />只读评审</span>}
    </PageToolbar>
    {(query.changed || conflict) && <div className="creation-notice" role="status"><RefreshCw size={14} /><span className="creation-grow">{conflict ? '服务端草稿已更新，本地输入已保留' : '创作有更新'}</span><Button size="sm" disabled={blocked || query.busy} onClick={() => void query.refresh()}>刷新</Button>
      {conflict && draft && view.draft && <Button size="sm" disabled={blocked} onClick={() => changeDraft({ baseSerial: view.draft?.serial ?? draft.baseSerial, baseRevisionId: view.draft?.revisionId ?? draft.baseRevisionId })}>用本地内容继续编辑</Button>}
    </div>}
    {query.error && <div className="creation-error" role="alert"><span className="creation-grow">{query.error.error}</span><Button size="sm" onClick={() => void query.refresh()}>重试</Button></div>}
    {!publishOpen && !adoptOpen && <OperationError commands={commands} onRecovered={() => void query.refresh()} onRefresh={() => { commands.clearError(); void query.refresh() }} />}
    {validation && <div className="creation-error" role="alert"><span className="creation-grow">{validation}</span><Button size="sm" variant="ghost" aria-label="收起提示" onClick={() => setValidation('')}><X size={14} /></Button></div>}
    <PageBody className="creation-detail-body"><div className="creation-detail-grid my-subview-stage">
      <main className="creation-content my-scrollbar">
        {view.privateSource && <CreationSource key={`${location.creationId}:${view.privateSource.conversationId}:${view.privateSource.fileId}`} source={view.privateSource} disabled={dirty || blocked} />}
        {comparing && view.candidate ? <CandidateComparison view={view} onClose={() => setComparing(false)} /> : <>
          <DisclosureGrid open={tab === 'edit' && Boolean(draft) && editable}>
            {draft && editable && <div className="creation-source-editor">
              <label>标题<input className="my-input" aria-label="创作标题" value={draft.title} maxLength={200} onChange={(event) => changeDraft({ title: event.target.value })} /></label>
              <div className="creation-section-heading"><h2><Code2 size={15} />{view.summary.kind === 'prototype' ? 'HTML 源码' : '文档正文'}</h2><span className="creation-meta">{bodySize(draft.body)}</span><Button size="sm" variant="ghost" onClick={() => setPreviewBody(draft.body)}><RefreshCw size={13} />刷新预览</Button></div>
              <textarea className={`my-input creation-source ${view.summary.kind === 'prototype' ? 'creation-code' : ''}`} aria-label={view.summary.kind === 'prototype' ? 'HTML 源码' : '文档正文'} spellCheck={view.summary.kind !== 'prototype'} value={draft.body} onChange={(event) => changeDraft({ body: event.target.value })} />
              {noteOwner && <CreationDisclosure rows={1} className="creation-private-notes" label={<><LockKeyhole size={12} />私人备注</>}><textarea className="my-input mt-2" aria-label="私人备注，仅自己可见" value={draft.privateNotes ?? ''} maxLength={4000} rows={3} onChange={(event) => changeDraft({ privateNotes: event.target.value })} /></CreationDisclosure>}
            </div>}
          </DisclosureGrid>
          <div className="creation-preview-caption">
            <span><Monitor size={13} />{view.selected.published ? `评审版 R${view.selected.number}` : '草稿预览'}</span>
            <span key={tab === 'review' && canAnnotate ? 'annotate' : 'browse'} className="my-subview-stage"><MousePointer2 size={12} />{tab === 'review' && canAnnotate ? '批注模式' : view.summary.kind === 'prototype' ? '可交互预览' : '文档'}</span>
          </div>
          <div className="creation-preview-frame">{view.summary.kind === 'prototype' ? <PrototypePreview body={body} mode={tab === 'review' && canAnnotate ? 'annotate' : 'browse'} selectedTarget={selectedTarget ? creationTargetToPreviewTarget(selectedTarget) : null}
            markers={markers} onSelect={takeTarget} onMarkerClick={(id) => { const comment = view.comments.find((entry) => entry.commentId === id); if (comment) selectComment(comment) }} onAnchorStatus={readAnchorStatus} onExitAnnotate={() => setTab('preview')} />
            : <TextPreview body={body} annotate={tab === 'review' && canAnnotate} onSelect={selectTarget} />}</div>
          <ScenarioEditor scenarios={tab === 'edit' && draft && editable ? draft.scenarios : view.selected.scenarios} editable={tab === 'edit' && editable} onChange={(scenarios) => changeDraft({ scenarios })} onAnnotate={canAnnotate ? (scenarioId) => { setTab('review'); selectTarget({ kind: 'scenario', scenarioId }) } : undefined} />
        </>}
        {view.summary.adoptions.length > 0 && <CreationDisclosure rows={view.summary.adoptions.length} className="creation-adoptions" label={<><Link2 size={13} />已被 {new Set(view.summary.adoptions.map((entry) => entry.taskId)).size} 个任务采用</>}><div className="mt-2 space-y-1">{view.summary.adoptions.map((adoption) => <div className="creation-row" key={adoption.adoptionId}><Button size="sm" variant="ghost" onClick={() => { useCrux.getState().setModule('tasks'); useCrux.getState().openTask(adoption.taskId); useApp.getState().setPage('crux') }}>{useCrux.getState().snapshot?.tasks.find((task) => task.id === adoption.taskId)?.title ?? adoption.taskId}</Button><span className="my-chip">R{adoption.revisionNumber}</span><span className="creation-meta">{adoption.confirmedRules.length} 条规则</span></div>)}</div></CreationDisclosure>}
      </main>
      <div className="creation-review-column">
        <ReviewPanel key={`review:${view.selected.revisionId}`} view={view} target={annotationTarget} activeCommentId={activeCommentId} missingAnchors={missingAnchors} canAnnotate={canAnnotate && !query.changed} busy={blocked || query.changed} selectedIds={selectedIds} loadingMore={query.loadingMore}
          onTarget={(target) => { setAnnotationTarget(target); if (target) { setSelectedTarget(target); setActiveCommentId(null) } }} onSelectComment={selectComment} onSelection={setSelectedIds} onCommand={reviewCommand} onLoadMore={query.loadMore} onOpenOrigin={onRevision} />
        {view.summary.canEdit && <GenerationPanel key={`generation:${view.selected.revisionId}`} view={view} selectedIds={selectedIds} dirty={dirty || query.changed} commands={commands} onUpdated={reload} onCompare={() => setComparing(true)} onBusyChange={setGenerating} />}
      </div>
    </div></PageBody>
    <ModalPresence value={publishOpen}>{() => <PublishCreationDialog view={view} commands={commands} onClose={() => setPublishOpen(false)} onPublished={(revisionId) => { setPublishOpen(false); setTab('review'); onRevision(revisionId) }} onRefresh={() => { commands.clearError(); void query.refresh() }} />}</ModalPresence>
    <ModalPresence value={adoptOpen}>{() => <AdoptCreationDialog view={view} commands={commands} onClose={() => setAdoptOpen(false)} onAdopted={() => { setAdoptOpen(false); void query.refresh() }} onLoadMore={query.loadMore} loadingMore={query.loadingMore} onRefresh={() => { commands.clearError(); void query.refresh() }} />}</ModalPresence>
  </PageLayout>
}

const CreationSummaryCard = memo(function CreationSummaryCard({
  item,
  onOpen,
  workspaceName = 'local'
}: {
  item: CreationSummary
  onOpen(): void
  workspaceName?: string
}): JSX.Element {
  const relativeTime = formatRelativeTime(item.updatedAt)
  const isDoc = item.kind === 'document'
  const tone = isDoc ? 'document' : 'chart'

  return (
    <CreationCardShell
      title={item.title}
      description={`${workspaceName} · ${relativeTime}`}
      icon={isDoc ? <FileText size={15} /> : <LineChart size={15} />}
      badgeTone={tone}
      stage={<CreationStageSchematic kind={tone} tone={tone} />}
      onOpen={onOpen}
    />
  )
})

const CreationListRow = memo(function CreationListRow({
  item,
  onOpen,
  workspaceName = 'local'
}: {
  item: CreationSummary
  onOpen: () => void
  workspaceName?: string
}): JSX.Element {
  const relativeTime = formatRelativeTime(item.updatedAt)
  const isDoc = item.kind === 'document'

  return (
    <button type="button" className="creation-list-row" onClick={onOpen}>
      <div
        className={`creation-icon-badge ${
          isDoc ? 'creation-icon-badge--document' : 'creation-icon-badge--chart'
        }`}
        aria-hidden="true"
      >
        {isDoc ? <FileText size={14} /> : <LineChart size={14} />}
      </div>
      <span className="creation-list-title">
        <span className="my-item-title creation-truncate">{item.title}</span>
        <span className="my-item-description creation-truncate">{`${workspaceName} · ${relativeTime}`}</span>
      </span>
      <span className="creation-list-kind creation-meta">
        {item.kind === 'prototype' ? '交互原型' : '文档'} · {item.home === 'personal' ? '个人' : '空间'}
      </span>
      <span className="creation-list-revision creation-meta">
        {item.latestPublished ? `已发布 R${item.latestPublished.number}` : '未发布'}
      </span>
      <span className="creation-list-date creation-meta">
        更新于 {new Date(item.updatedAt).toLocaleDateString()}
      </span>
      <ArrowUpRight className="creation-list-arrow" size={14} aria-hidden="true" />
    </button>
  )
})

const INITIAL_RENDER_BATCH = 24
const RENDER_BATCH_STEP = 24

function artifactCategoryOf(artifactType: string): CreationCategory {
  if (artifactType === 'docs') return 'document'
  if (artifactType === 'design' || artifactType === 'design-system') return 'design'
  if (artifactType === 'slides' || artifactType === 'motion') return 'slides'
  if (artifactType === 'whiteboard') return 'whiteboard'
  return 'chart'
}

export function CreationWorkspace({
  scope = 'personal',
  embedded = false,
  showSpacePicker = true
}: {
  scope?: 'personal' | 'team'
  embedded?: boolean
  showSpacePicker?: boolean
}): JSX.Element {
  const context = useCrux((state) => state.workspaceContext)
  const snapshot = useCrux((state) => state.snapshot)
  const bootstrap = useCrux((state) => state.bootstrap)
  const loadError = useCrux((state) => state.loadError)
  const currentSpaceId = useCrux((state) => state.currentSpaceId)
  const setCurrentSpace = useCrux((state) => state.setCurrentSpace)
  const target = useCreationNavigation((state) => state.target)
  const matching = target && target.workspaceKey === context.key && target.actorId === context.actorId && target.scope === scope && (scope === 'personal' || target.spaceId === currentSpaceId) ? target : null
  const { OpenArtifactFrame, WhiteboardEntry } = useContext(WorkspaceHostContext)
  const activeScope = matching?.scope ?? scope
  const spaceId = activeScope === 'team' ? matching?.spaceId ?? currentSpaceId ?? undefined : undefined
  const [creating, setCreating] = useState(false)
  const [resuming, setResuming] = useState<{ identity: CreationFormIdentity; creationId: string } | null>(null)
  useSyncExternalStore(subscribeCreationForms, creationFormsVersion)
  const [search, setSearch] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [category, setCategory] = useState<CreationCategory>('all')
  const [sort, setSort] = useState<'updated' | 'name'>('updated')
  const [layout, setLayout] = useState<'grid' | 'list'>('grid')
  const [showWhiteboard, setShowWhiteboard] = useState(false)
  const [accessDenied, setAccessDenied] = useState(false)
  const [newDesign, setNewDesign] = useState<DesignMedium>()
  const [activeArtifact, setActiveArtifact] = useState<OpenArtifactViewTarget | null>(null)
  const [createArtifactType, setCreateArtifactType] = useState<OpenArtifactBuiltinTypeId | null>(null)
  const [openingArtifactError, setOpeningArtifactError] = useState<string | null>(null)
  const [renamingArtifact, setRenamingArtifact] = useState<{ id: string; title: string } | null>(null)
  const [deletingArtifact, setDeletingArtifact] = useState<{ id: string; title: string; root?: string } | null>(null)
  const [renderLimit, setRenderLimit] = useState(INITIAL_RENDER_BATCH)
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null)
  const designDocumentId = useDesignNavigation(state => state.documentId)
  const designVersion = useDesignNavigation(state => state.versionRequest)
  const designs = useDesignLibrary(scope === 'personal' && !designDocumentId && !activeArtifact)
  const hasOpenArtifact = Boolean(OpenArtifactFrame && hasIpc && api.openArtifact)
  const openArtifacts = useOpenArtifacts(activeScope === 'personal' && !matching && !designDocumentId && !activeArtifact)
  const identity = JSON.stringify([context.key, context.actorId, context.epoch, context.authorizationRevision, context.state, activeScope, spaceId])
  const showingDesign = scope === 'personal' && Boolean(designDocumentId)
  const detail = activeArtifact ? `artifact:${activeArtifact.id}`
    : showingDesign ? `design:${designDocumentId}`
    : matching ? `creation:${matching.creationId}`
    : showWhiteboard ? 'whiteboard' : null
  const openRequest = useRef<{ id: string } | null>(null)
  useLayoutEffect(() => () => { openRequest.current = null }, [identity, detail])
  const listRef = useRef<HTMLDivElement>(null)
  const query = useCreationList({ scope: activeScope, spaceId, query: searchQuery, sort, enabled: !matching && !showingDesign && !activeArtifact })
  useEffect(() => { if (!showingDesign && !useCrux.getState().snapshot) void bootstrap() }, [bootstrap, showingDesign])
  useEffect(() => { const timer = setTimeout(() => setSearchQuery(search.trim()), 250); return () => clearTimeout(timer) }, [search])
  useEffect(() => { setRenderLimit(INITIAL_RENDER_BATCH) }, [searchQuery, category, sort, layout, identity])
  useLayoutEffect(() => { setCreating(false); setResuming(null); setSearch(''); setSearchQuery(''); setCategory('all'); setSort('updated'); setAccessDenied(false); setShowWhiteboard(false); setActiveArtifact(null); setCreateArtifactType(null); setOpeningArtifactError(null); setRenamingArtifact(null); setDeletingArtifact(null); setRenderLimit(INITIAL_RENDER_BATCH) }, [identity])
  const deniedByQuery = Boolean(query.error && /FORBIDDEN|REVOKED|UNAUTHORIZED/.test(query.error.code))
  useEffect(() => {
    if (deniedByQuery) setAccessDenied(true)
    else if (!query.busy && !query.error && query.data) setAccessDenied(false)
  }, [deniedByQuery, query.busy, query.error, query.data])
  const selectedSpace = snapshot?.spaces.find((space) => space.id === spaceId)
  const accessLost = context.state === 'access-revoked' || deniedByQuery || accessDenied
  const data = accessLost ? null : query.data
  const pendingSearch = search.trim() !== searchQuery
  const loaded = data?.items ?? []
  const items = useMemo(() => {
    if (pendingSearch) return []
    if (query.mode !== 'fallback') return loaded
    const needle = searchQuery.toLocaleLowerCase()
    return loaded
      .filter((item) => item.title.toLocaleLowerCase().includes(needle))
      .sort((a, b) => sort === 'name'
        ? a.title.localeCompare(b.title, 'zh-CN') || b.updatedAt - a.updatedAt
        : b.updatedAt - a.updatedAt || a.title.localeCompare(b.title, 'zh-CN'))
  }, [pendingSearch, query.mode, loaded, searchQuery, sort])
  const designItems = useMemo(() => {
    if (activeScope !== 'personal' || pendingSearch) return []
    if (!searchQuery) return designs.items
    const needle = searchQuery.toLocaleLowerCase()
    return designs.items.filter((item) => item.title.toLocaleLowerCase().includes(needle))
  }, [activeScope, pendingSearch, designs.items, searchQuery])
  const artifactItems = useMemo(() => {
    if (activeScope !== 'personal' || pendingSearch) return []
    if (!searchQuery) return openArtifacts.items
    const needle = searchQuery.toLocaleLowerCase()
    return openArtifacts.items.filter((item) => item.title.toLocaleLowerCase().includes(needle))
  }, [activeScope, pendingSearch, openArtifacts.items, searchQuery])
  const combined = useMemo(() => [
    ...artifactItems.map((item) => ({ type: 'artifact' as const, item, sortTime: Date.parse(item.updatedAt) || 0 })),
    ...items.map((item) => ({ type: 'creation' as const, item, sortTime: item.updatedAt })),
    ...designItems.map((item) => ({ type: 'design' as const, item, sortTime: item.updatedAt }))
  ].sort((a, b) => sort === 'name'
    ? a.item.title.localeCompare(b.item.title, 'zh-CN') || b.sortTime - a.sortTime
    : b.sortTime - a.sortTime || a.item.title.localeCompare(b.item.title, 'zh-CN')), [artifactItems, items, designItems, sort])
  const displayedCombined = useMemo(() => {
    if (category === 'all') return combined
    return combined.filter((entry) => {
      if (entry.type === 'artifact') return artifactCategoryOf(entry.item.type) === category
      if (category === 'design') return entry.type === 'design'
      if (category === 'document') return entry.type === 'creation' && entry.item.kind === 'document'
      if (category === 'chart') return entry.type === 'creation' && entry.item.kind === 'prototype'
      return false
    })
  }, [combined, category])
  const visibleCombined = useMemo(
    () => (displayedCombined.length <= renderLimit ? displayedCombined : displayedCombined.slice(0, renderLimit)),
    [displayedCombined, renderLimit]
  )
  const entryIds = useMemo(() => visibleCombined.map(entry =>
    entry.type === 'creation' ? `creation:${entry.item.creationId}` : `${entry.type}:${entry.item.id}`
  ), [visibleCombined])
  const library = useLibraryHandoff(identity, detail, entryIds)
  const animateOrder = !detail && entryIds.length <= 40
  useFlipList(listRef, animateOrder ? JSON.stringify([identity, layout, entryIds]) : '', { enabled: animateOrder })
  const hasMoreRendered = displayedCombined.length > renderLimit
  useEffect(() => {
    if (!hasMoreRendered || matching || showingDesign || activeArtifact || showWhiteboard) return
    const sentinel = loadMoreSentinelRef.current
    if (!sentinel || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setRenderLimit((prev) => Math.min(prev + RENDER_BATCH_STEP, displayedCombined.length))
        }
      },
      { rootMargin: '360px' }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hasMoreRendered, displayedCombined.length, matching, showingDesign, activeArtifact, showWhiteboard])
  const categoryCounts = useMemo(() => {
    let design = designItems.length
    let doc = 0
    let slides = 0
    let whiteboard = 0
    let chart = 0
    for (const item of loaded) {
      if (item.kind === 'document') doc++
      else if (item.kind === 'prototype') chart++
    }
    for (const item of artifactItems) {
      const cat = artifactCategoryOf(item.type)
      if (cat === 'design') design++
      else if (cat === 'document') doc++
      else if (cat === 'slides') slides++
      else if (cat === 'whiteboard') whiteboard++
      else chart++
    }
    return {
      all: loaded.length + designItems.length + artifactItems.length,
      design,
      doc,
      slides,
      whiteboard,
      chart
    }
  }, [loaded, designItems, artifactItems])
  const canCreate = Boolean(context.actorId && creationApi() && !accessLost && (activeScope === 'personal' || (selectedSpace && !selectedSpace.archived && selectedSpace.memberIds.includes(context.actorId))))
  const canResume = canAccessCreationForms({ state: context.state, actorId: context.actorId, epoch: context.epoch, hasAccess: canCreate,
    listAuthorized: Boolean(query.data && (!query.error || (query.mode === 'fallback' && query.error.code === query.queryError?.code))) })
  const retainedForms = canResume && context.actorId ? listCreationForms({ workspaceKey: context.key, actorId: context.actorId,
    epoch: context.epoch ?? null, scope: activeScope, spaceId: activeScope === 'team' ? spaceId ?? null : null }) : []
  const open = (item: Pick<CreationSummary, 'creationId' | 'canEdit' | 'latestPublished'>): void => {
    if (!context.actorId) return
    openCreation({ workspaceKey: context.key, actorId: context.actorId, creationId: item.creationId, ...(item.canEdit ? {} : { revisionId: item.latestPublished?.revisionId }), scope: activeScope, ...(spaceId ? { spaceId } : {}) })
  }
  const openArtifactItem = async (item: OpenArtifactSummary): Promise<void> => {
    if (!api.openArtifact) return
    const request = { id: item.id }
    openRequest.current = request
    setOpeningArtifactError(null)
    const res = await api.openArtifact.open({ urlOrId: item.url })
    if (request !== openRequest.current) return
    openRequest.current = null
    if (res.ok) {
      library.remember(`artifact:${item.id}`)
      setActiveArtifact(res.artifact)
    } else {
      setOpeningArtifactError(res.error)
    }
  }
  const onArtifactDeleted = (id: string): void => {
    if (openRequest.current?.id === id) openRequest.current = null
    library.afterRemoval(`artifact:${id}`)
    openArtifacts.forgetRemoved(id)
    setDeletingArtifact(current => current?.id === id ? null : current)
    setActiveArtifact(current => current?.id === id ? null : current)
    // Returning from a canvas re-enables the list hook, which refreshes on entry.
    if (!activeArtifact) void openArtifacts.refresh(true)
  }
  const openArtifactExternal = async (item: OpenArtifactSummary): Promise<void> => {
    if (!api.openArtifact) return
    setOpeningArtifactError(null)
    const res = await api.openArtifact.open({ urlOrId: item.url })
    if (!res.ok) {
      setOpeningArtifactError(res.error)
      return
    }
    if (api.openExternal) void api.openExternal(res.artifact.viewUrl)
    else window.open(res.artifact.viewUrl, '_blank', 'noopener,noreferrer')
  }
  if (activeArtifact && OpenArtifactFrame) {
    const matchedSummary = openArtifacts.items.find((entry) => entry.id === activeArtifact.id)
    const backToArtifactList = (): void => {
      setActiveArtifact(null)
      void openArtifacts.refresh(true)
    }
    return (
      <PageLayout variant="full" className="creation-workspace" data-artifact-id={activeArtifact.id}>
        <Suspense fallback={
          <div className="oa-frame-root">
            <div className="oa-frame-header">
              <Button size="sm" variant="ghost" onClick={backToArtifactList} aria-label="返回列表">
                <ArrowLeft size={14} aria-hidden="true" />返回
              </Button>
            </div>
            <PageLoading label="正在加载产物画布" />
          </div>
        }>
          <LibraryTitleRef.Provider value={library.titleRef}>
            <OpenArtifactFrame
              artifactId={activeArtifact.id}
              title={activeArtifact.title}
              artifactType={activeArtifact.type}
              viewUrl={activeArtifact.viewUrl}
              showBack
              onBack={backToArtifactList}
              onRenamed={(nextTitle) => {
                setActiveArtifact((current) => (current ? { ...current, title: nextTitle } : current))
                void openArtifacts.refresh(false)
              }}
              onRequestDelete={() => {
                setDeletingArtifact({
                  id: activeArtifact.id,
                  title: activeArtifact.title,
                  ...(matchedSummary?.root ? { root: matchedSummary.root } : {})
                })
              }}
            />
          </LibraryTitleRef.Provider>
        </Suspense>
        <ModalPresence value={deletingArtifact}>
          {(deleting) => (
            <OpenArtifactDeleteModal
              artifactId={deleting.id}
              title={deleting.title}
              rootPath={deleting.root}
              onClose={() => setDeletingArtifact(null)}
              onDeleted={() => onArtifactDeleted(deleting.id)}
            />
          )}
        </ModalPresence>
      </PageLayout>
    )
  }
  if (scope === 'personal' && designDocumentId) return (
    <LibraryTitleRef.Provider value={library.titleRef}>
      <DesignWorkspace key={designDocumentId} documentId={designDocumentId} versionRequest={designVersion} onClose={closeDesign} />
    </LibraryTitleRef.Provider>
  )
  if (matching) return (
    <LibraryTitleRef.Provider value={library.titleRef}>
      <CreationDetail key={`${identity}:${matching.creationId}`} location={matching} onBack={clearCreationTarget} onRevision={(revisionId) => useCreationNavigation.setState({ target: { ...matching, revisionId } })} />
    </LibraryTitleRef.Provider>
  )
  const whiteboardAvailable = WhiteboardEntry && Boolean(WHITEBOARD_V2_CAPABILITIES.read && WHITEBOARD_V2_CAPABILITIES.create && hasIpc && api?.whiteboardV2 && activeScope === 'personal' && context.state === 'local' && context.actorId && snapshot)
  if (showWhiteboard && whiteboardAvailable) return <LazyStage variant="page" label="正在加载白板"><WhiteboardEntry onBack={() => setShowWhiteboard(false)} /></LazyStage>
  const filtered = Boolean(searchQuery || category !== 'all')
  const hasDesignSupport = activeScope === 'personal' && (hasOpenArtifact || Boolean(designClient()))

  const categoryTabs: { id: CreationCategory; label: string; count: number }[] = [
    { id: 'all', label: '全部', count: categoryCounts.all },
    { id: 'document', label: '文档', count: categoryCounts.doc },
    ...(hasDesignSupport ? [{ id: 'design' as const, label: '设计稿', count: categoryCounts.design }] : []),
    ...(activeScope === 'personal' && (hasOpenArtifact || categoryCounts.slides > 0) ? [{ id: 'slides' as const, label: '幻灯片', count: categoryCounts.slides }] : []),
    ...(activeScope === 'personal' && (hasOpenArtifact || categoryCounts.whiteboard > 0) ? [{ id: 'whiteboard' as const, label: '白板', count: categoryCounts.whiteboard }] : []),
    { id: 'chart', label: '图表与交互', count: categoryCounts.chart }
  ]

  const initiallyLoading = pendingSearch || (!combined.length && ((query.busy && !data) || (activeScope === 'personal' && ((designs.busy && !designs.items.length) || (openArtifacts.busy && !openArtifacts.items.length)))))
  const accessibleSpaces = snapshot?.spaces.filter(
    (space) => !space.archived && (!context.actorId || space.memberIds.includes(context.actorId))
  ) ?? []
  const workspaceName =
    activeScope === 'team'
      ? selectedSpace?.name ?? '空间文档'
      : '个人草稿'
  const pageTitle =
    activeScope === 'team'
      ? selectedSpace
        ? `${selectedSpace.name} · 文档与产物`
        : '空间文档与产物'
      : '我的文档与产物'

  const startDesign = (): void => {
    if (hasOpenArtifact) setCreateArtifactType('design')
    else setNewDesign('web')
  }
  const startDocument = (): void => {
    if (hasOpenArtifact) setCreateArtifactType('docs')
    else setCreating(true)
  }
  const startSlides = (): void => {
    if (hasOpenArtifact) setCreateArtifactType('slides')
    else setCreating(true)
  }
  const startChart = (): void => {
    if (hasOpenArtifact) setCreateArtifactType('data')
    else setCreating(true)
  }
  const startWhiteboard = (): void => {
    if (hasOpenArtifact) setCreateArtifactType('whiteboard')
    else setShowWhiteboard(true)
  }
  const documentCreateDisabled = !hasOpenArtifact && !canCreate
  const showQuickCreateCards = activeScope === 'personal' && (hasOpenArtifact || Boolean(designClient()))

  const searchField = (
    <SearchInput
      size="sm"
      value={search}
      onChange={setSearch}
      ariaLabel="搜索文档或产物名称"
      placeholder={activeScope === 'team' ? '搜索空间文档' : '搜索文档与产物'}
      className="creation-search-input"
    />
  )

  return (
    <PageLayout variant="full" className="creation-workspace">
      {!embedded && (
        <PageHeader>
          <h1 className="creation-header-title">{pageTitle}</h1>
          {activeScope === 'team' && showSpacePicker && accessibleSpaces.length > 0 && (
            <Select
              size="sm"
              ariaLabel="切换空间"
              value={spaceId ?? ''}
              onChange={(nextSpaceId) => {
                if (nextSpaceId) setCurrentSpace(nextSpaceId)
              }}
              options={accessibleSpaces.map((s) => ({ value: s.id, label: `${s.name} (${s.key})` }))}
            />
          )}
          <div className="creation-header-actions">
            {searchField}
            <Button
              size="sm"
              variant="ghost"
              aria-label="刷新产物列表"
              disabled={query.busy || designs.busy || openArtifacts.busy}
              onClick={() => {
                void query.refresh()
                void designs.refresh()
                if (activeScope === 'personal' && hasOpenArtifact) void openArtifacts.refresh(false)
              }}
            >
              <RefreshCw size={14} />
            </Button>
            {!showQuickCreateCards && canCreate && (
              <>
                <span className="my-toolbar-divider" aria-hidden="true" />
                <Button size="sm" variant="soft" onClick={() => setCreating(true)}>
                  <Plus size={14} />
                  {activeScope === 'team' ? '新建空间文档' : '新建文档'}
                </Button>
              </>
            )}
          </div>
        </PageHeader>
      )}

      {/* Frozen upper band: 5 quick-create cards + category/sort/view controls stay pinned while cards scroll below */}
      <div className="creation-frozen-band">
        <div className="creation-container creation-frozen-inner">
          {showQuickCreateCards && (
            <DesignNewTypes
              busy={Boolean(newDesign)}
              onStartDesign={startDesign}
              onDocument={startDocument}
              onSlides={startSlides}
              onChart={startChart}
              onWhiteboard={startWhiteboard}
              documentDisabled={documentCreateDisabled}
            />
          )}
          <div className="creation-frozen-toolbar">
            <div className="creation-toolbar-tabs my-fade-scroll-x">
              <Tabs<CreationCategory>
                tabs={categoryTabs}
                active={category}
                onChange={setCategory}
                ariaLabel="产物分类筛选"
              />
            </div>
            <div className="creation-toolbar-controls">
              {embedded && searchField}
              <Select
                size="sm"
                ariaLabel="排序方式"
                value={sort}
                onChange={setSort}
                options={[
                  { value: 'updated', label: '最近编辑' },
                  { value: 'name', label: '名称' }
                ]}
              />
              <Segmented size="sm" value={layout} ariaLabel="视图切换">
                <button
                  type="button"
                  className="my-segment"
                  aria-label="网格视图"
                  aria-pressed={layout === 'grid'}
                  onClick={() => setLayout('grid')}
                >
                  <Grid2X2 size={14} />
                </button>
                <button
                  type="button"
                  className="my-segment"
                  aria-label="列表视图"
                  aria-pressed={layout === 'list'}
                  onClick={() => setLayout('list')}
                >
                  <List size={14} />
                </button>
              </Segmented>
              {embedded && (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="刷新列表"
                    disabled={query.busy || designs.busy}
                    onClick={() => {
                      void query.refresh()
                      void designs.refresh()
                    }}
                  >
                    <RefreshCw size={14} />
                  </Button>
                  {canCreate && (
                    <>
                      <span className="my-toolbar-divider" aria-hidden="true" />
                      <Button size="sm" variant="soft" onClick={() => setCreating(true)}>
                        <Plus size={14} />
                        新建空间文档
                      </Button>
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      <PageBody
        className="creation-list-body"
        ref={library.scroller}
        onScroll={(event) => {
          if (event.currentTarget.clientHeight > 0) library.scrollTop.current = event.currentTarget.scrollTop
        }}
      >
        <div className="creation-container">

          {retainedForms.length > 0 && (
            <CreationDisclosure rows={retainedForms.length} className="mb-4" label={`继续未完成 · ${retainedForms.length}`}>
              <div className="creation-list creation-list--list">
                {retainedForms.map((form) => (
                  <button
                    type="button"
                    className="creation-list-row"
                    key={form.creationId}
                    onClick={() => setResuming({ identity: form.identity, creationId: form.creationId })}
                  >
                    <div className="creation-icon-badge creation-icon-badge--document" aria-hidden="true">
                      <FileText size={14} />
                    </div>
                    <span className="creation-list-title">
                      <span className="my-item-title creation-truncate">{form.title || '未命名表单'}</span>
                      <span className="my-item-description creation-truncate">
                        {form.identity.source
                          ? `${form.identity.source.fileName} · ${form.identity.source.revision.slice(0, 10)}`
                          : '新建产物'}
                      </span>
                    </span>
                    <span className="creation-meta">
                      {form.receipt ? '已创建' : form.pending ? '结果待确认' : '未提交'}
                    </span>
                    <ArrowUpRight className="creation-list-arrow" size={14} aria-hidden="true" />
                  </button>
                ))}
              </div>
            </CreationDisclosure>
          )}

          {!context.actorId && (
            <div className="creation-notice" role="status">
              {loadError ?? '正在读取工作区身份…'}
              {loadError && <Button size="sm" onClick={() => void bootstrap()}>重试</Button>}
            </div>
          )}

          {context.state === 'access-revoked' && (
            <div className="creation-error" role="alert">当前工作区访问权限已失效</div>
          )}

          {activeScope === 'team' && !spaceId && <EmptyState title="请选择一个空间" />}

          {query.error && (
            <div className="creation-error" role="alert">
              <span className="creation-grow">
                {query.mode === 'fallback' && query.error.code === query.queryError?.code && data
                  ? '完整查询不可用，筛选与排序仅针对已加载产物。'
                  : `${query.error.error}${data ? ' · 显示上次已加载的结果' : ''}`}
              </span>
              <Button size="sm" onClick={() => void query.refresh()}>重试</Button>
            </div>
          )}

          {activeScope === 'personal' && (openArtifacts.error || openingArtifactError) && (
            <div className="creation-error" role="alert">
              <span className="creation-grow">{openingArtifactError ?? openArtifacts.error}</span>
              <Button size="sm" onClick={() => { setOpeningArtifactError(null); void openArtifacts.refresh(false) }}>重试</Button>
            </div>
          )}

          {activeScope === 'personal' && designs.error && (
            <div className="creation-error" role="alert">
              <span className="creation-grow">{designs.error}</span>
              <Button size="sm" onClick={() => void designs.refresh()}>重新读取设计</Button>
            </div>
          )}

          <LazyStage layout="flow" variant="page" label="正在读取产物" loading={initiallyLoading} revealKey={layout}>
            {(data || activeScope === 'personal') && (
              <>
                {displayedCombined.length === 0 && !designs.error && (activeScope !== 'personal' || !openArtifacts.error) && (
                  <EmptyState
                    title={
                      filtered
                        ? '无匹配结果'
                        : activeScope === 'team'
                          ? '暂无空间文档'
                          : '暂无个人产物'
                    }
                    action={
                      !filtered && !showQuickCreateCards && canCreate ? (
                        <Button variant="soft" size="sm" onClick={() => setCreating(true)}>
                          <Plus size={14} />
                          {activeScope === 'team' ? '新建空间文档' : '新建文档'}
                        </Button>
                      ) : undefined
                    }
                  />
                )}
                {displayedCombined.length > 0 && (
                  <div ref={listRef} className={`creation-list creation-list--${layout}`}>
                    {visibleCombined.map((entry, index) => {
                      const id = entryIds[index]
                      return <div key={id} data-library-id={id} data-flip-id={`${layout}:${id}`} className="creation-library-entry">
                        {entry.type === 'artifact' ? (
                          <OpenArtifactCard
                            item={entry.item}
                            layout={layout}
                            onOpen={() => { void openArtifactItem(entry.item) }}
                            onRename={() => setRenamingArtifact({ id: entry.item.id, title: entry.item.title })}
                            onOpenExternal={() => { void openArtifactExternal(entry.item) }}
                            onDelete={() => setDeletingArtifact({ id: entry.item.id, title: entry.item.title, root: entry.item.root })}
                          />
                        ) : entry.type === 'design' ? (
                          <DesignLibraryCard
                            item={entry.item}
                            layout={layout}
                            workspaceName={workspaceName}
                            onOpen={() => {
                              library.remember(id)
                              clearCreationTarget()
                              openDesign(entry.item.id)
                            }}
                          />
                        ) : layout === 'grid' ? (
                          <CreationSummaryCard
                            item={entry.item}
                            workspaceName={workspaceName}
                            onOpen={() => { library.remember(id); open(entry.item) }}
                          />
                        ) : (
                          <CreationListRow
                            item={entry.item}
                            workspaceName={workspaceName}
                            onOpen={() => { library.remember(id); open(entry.item) }}
                          />
                        )}
                      </div>
                    })}
                  </div>
                )}
                {hasMoreRendered && (
                  <div ref={loadMoreSentinelRef} className="creation-list-more">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setRenderLimit((prev) => Math.min(prev + RENDER_BATCH_STEP, displayedCombined.length))}
                    >
                      展开更多产物（已显示 {visibleCombined.length} / {displayedCombined.length}）
                    </Button>
                  </div>
                )}
                {data?.hasMore && (
                  <div className="creation-list-more">
                    <Button disabled={query.busy} onClick={() => void query.loadMore()}>
                      {query.busy ? '正在加载…' : '加载更多创作'}
                    </Button>
                  </div>
                )}
              </>
            )}
          </LazyStage>
        </div>
      </PageBody>

      <ModalPresence value={createArtifactType}>
        {(artifactType) => (
          <OpenArtifactCreateModal
            initialType={artifactType}
            onClose={() => setCreateArtifactType(null)}
            onCreated={(artifact) => {
              setCreateArtifactType(null)
              setActiveArtifact(artifact)
              void openArtifacts.refresh(false)
            }}
          />
        )}
      </ModalPresence>
      <ModalPresence value={renamingArtifact}>
        {(renaming) => (
          <OpenArtifactRenameModal
            artifactId={renaming.id}
            currentTitle={renaming.title}
            onClose={() => setRenamingArtifact(null)}
            onRenamed={() => {
              setRenamingArtifact(null)
              void openArtifacts.refresh(true)
            }}
          />
        )}
      </ModalPresence>
      <ModalPresence value={deletingArtifact}>
        {(deleting) => (
          <OpenArtifactDeleteModal
            artifactId={deleting.id}
            title={deleting.title}
            rootPath={deleting.root}
            onClose={() => setDeletingArtifact(null)}
            onDeleted={() => onArtifactDeleted(deleting.id)}
          />
        )}
      </ModalPresence>
      <ModalPresence value={newDesign}>
        {(medium) => <DesignTurnDialog medium={medium} onClose={() => setNewDesign(undefined)} />}
      </ModalPresence>
      <ModalPresence value={creating}>
        {() => (
          <CreateCreationDialog
            key={identity}
            scope={activeScope}
            spaceId={spaceId}
            onClose={() => setCreating(false)}
            onCreated={(creationId) => {
              setCreating(false)
              open({ creationId, canEdit: true, latestPublished: null })
            }}
          />
        )}
      </ModalPresence>

      <ModalPresence value={canResume ? resuming : null}>
        {(target) => (
          <CreateCreationDialog
            key={`resume:${target.creationId}:${identity}`}
            scope={activeScope}
            spaceId={spaceId}
            resume={target}
            onClose={() => setResuming(null)}
            onCreated={(creationId) => {
              setResuming(null)
              open({ creationId, canEdit: true, latestPublished: null })
            }}
          />
        )}
      </ModalPresence>
    </PageLayout>
  )
}

export default CreationWorkspace

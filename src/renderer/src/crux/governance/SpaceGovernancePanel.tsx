import { BookOpen, ChevronRight, FolderGit2, GitBranch, Plus, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { productTaskApi } from '@/crux/development/product-task-api'
import { useCrux } from '@/crux/store'
import { Field, inputClass, textareaClass, Select } from '@/crux/ui'
import { Button, Checkbox, DisclosureGrid, EmptyState, LazyStage, Modal, ModalPresence, SearchInput, Segmented, SummaryDisclosure } from '@/my/ui'
import { TeamMarkdown } from '@/team/TeamMarkdown'
import { useInteractionGuard } from '@/utils/interaction-scope'
import { BoundedMap } from '@shared/collections/bounded-map'
import { cruxTaskStageSchema } from '@shared/crux-schema'
import { workflowRoleIssue } from '@shared/team-collaboration-policy'
import { GOVERNANCE_PRESETS, createEngineeringImplementationPreset, createTaskBriefPreset, supportsCorrectionLessons, type GovernanceCommand, type GovernanceLessonOrigin, type GovernancePackage, type GovernanceSettings, type GovernanceVersion, type TeamGovernanceApi } from '@shared/team-governance'
import { RULE_TREE_AUTO_GROUP_THRESHOLD, RULE_TREE_MANUAL_TOGGLE_THRESHOLD, buildRuleTree, detectRuleOverlaps, filterRuleItems, type RuleOverlapHint } from '@shared/team-rule-tree'
import { workflowDraftFields, type WorkflowFields } from '@shared/workflow/draft'
import { CollaborationPolicyEditor, CollaborationPolicySummary, collaborationPolicyError } from './CollaborationPolicyEditor'
import { CorrectionLessonQueue } from './CorrectionLessonQueue'
import { ExecutionDefinitionPreview, WorkflowAction, WorkflowDifferences } from './WorkflowComposer'
import { GovernanceActivity, GovernanceRecovery, useGovernanceCommands } from './governance-state'

export type GovernanceLessonSource = Pick<GovernanceLessonOrigin, 'task' | 'artifact'> & { title: string }
export type GovernanceEditorDraft = { base: GovernancePackage | null; epoch: string; title: string; text: string; settings: GovernanceSettings; maintainerIds: string[]; approverIds: string[]; localId?: string; generated?: WorkflowFields; description?: string;
  compared?: { version: GovernanceVersion; text: string }; lessonOrigin?: GovernanceLessonOrigin; promoting?: boolean }
type Editor = GovernanceEditorDraft
const workflowDrafts = new BoundedMap<string, Editor>({
  maxEntries: 12, maxBytes: 8 * 1024 * 1024, sizeOf: draft => JSON.stringify(draft).length * 2,
})
export type SpaceGovernancePanelProps = { api: TeamGovernanceApi; workspaceKey: string; spaceId: string; actorId: string; people: { id: string; name: string }[]; canManage: boolean;
  lessonSource?: GovernanceLessonSource; lessonDraft?: Editor | null; onLessonDraftChange?(draft: Editor | null): void; active?: boolean }
const statusLabel: Record<GovernancePackage['status'], string> = { draft: '草稿', review: '待评审', published: '已发布', disabled: '已停用' }
const stageLabel: Record<string, string> = { accepted: '已接受', needs_info: '待补充', design_ready: '待设计', designing: '设计中', design_review: '设计评审', dev_ready: '待开发', planning: '技术规划', developing: '开发中', testing: '测试中', acceptance: '验收中', done: '完成' }
const emptyRule = (): GovernanceSettings => ({ kind: 'rule', applicability: { modules: [], paths: [], stages: [], taskTypeIds: [], repos: [], actions: [], exclusions: [] }, obligation: 'required', priority: 100, conflictKey: '' })
const preset = (key: 'small-change' | 'standard'): GovernanceSettings => ({ kind: 'workflow-template', preset: key, nodes: GOVERNANCE_PRESETS[key].map(node => ({ ...node, inputs: [...node.inputs], outputs: [...node.outputs] })) })
const split = (value: string): string[] => [...new Set(value.split(/[,，\n]/).map(part => part.trim()).filter(Boolean))]

export function SpaceGovernancePanel(props: SpaceGovernancePanelProps): JSX.Element { return <SpaceGovernance key={`${props.workspaceKey}:${props.spaceId}:${props.actorId}`} {...props} /> }
function SpaceGovernance({ api, workspaceKey, spaceId, actorId, people, canManage, lessonSource, lessonDraft, onLessonDraftChange, active = true }: SpaceGovernancePanelProps): JSX.Element {
  const [packages, setPackages] = useState<GovernancePackage[]>([]), [epoch, setEpoch] = useState(''), [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [localEditor, setLocalEditor] = useState<Editor | null>(null), [accessLocked, setAccessLocked] = useState(false)
  const editor = onLessonDraftChange ? lessonDraft ?? null : localEditor
  const workflow = editor?.settings.kind === 'workflow-template' ? editor.settings : undefined
  const workflowTitle = editor?.base ? `编辑流程 · v${editor.base.draft.number}` : '新建流程'
  const roleError = useCrux(state => workflow?.collaboration && state.snapshot ? workflowRoleIssue(workflow.collaboration, spaceId, state.snapshot) : '')
  const policyError = collaborationPolicyError(workflow?.collaboration) || roleError
  const localKey = JSON.stringify([workspaceKey, spaceId, actorId, epoch]) + '/'
  const drafts = !lessonSource && !accessLocked && !loading && epoch
    ? [...workflowDrafts].filter(([key, draft]) => key.startsWith(localKey) && (draft.base ? packages.some(pkg =>
      pkg.packageId === draft.base?.packageId && (canManage || pkg.maintainerIds.includes(actorId))) : canManage)) : []
  const [discarded, setDiscarded] = useState<Editor>()
  const setEditor = (value: Editor | null): void => {
    if (onLessonDraftChange) { onLessonDraftChange(value); return }
    if (value?.settings.kind === 'workflow-template') {
      const localId = value.localId ?? value.base?.packageId ?? crypto.randomUUID()
      const key = localKey + localId
      const savedVersion = value.compared?.version
      const pristine = savedVersion && value.title === savedVersion.title && value.text === value.compared?.text &&
        value.settings === savedVersion.settings
      const empty = !value.base && !value.title && !value.text && !value.settings.collaboration && !value.settings.execution &&
        JSON.stringify(value.settings.nodes) === JSON.stringify(createTaskBriefPreset().nodes) &&
        value.maintainerIds.length === 1 && value.approverIds.length === 1 &&
        value.maintainerIds[0] === actorId && value.approverIds[0] === actorId
      value = { ...value, localId }
      if (!value.description?.trim() && (pristine || empty)) workflowDrafts.delete(key)
      else workflowDrafts.set(key, value)
      setDiscarded(undefined)
    }
    setLocalEditor(value)
  }
  const [preview, setPreview] = useState<{ version: GovernanceVersion; text: string; pkg: GovernancePackage; epoch: string;
    versions?: { versionId: string; number: number }[] } | null>(null)
  const [withdraw, setWithdraw] = useState<{ packageId: string; revision: number; published: GovernanceVersion; epoch: string } | null>(null)
  const [reason, setReason] = useState('')
  const [selecting, setSelecting] = useState(false), [sourceReady, setSourceReady] = useState(false)
  const [lessonRefresh, setLessonRefresh] = useState(0)
  const [query, setQuery] = useState(''), [viewMode, setViewMode] = useState<'auto' | 'flat' | 'tree'>('auto')
  const [collapsedRepos, setCollapsedRepos] = useState<Record<string, boolean>>({})
  const [collapsedModules, setCollapsedModules] = useState<Record<string, boolean>>({})
  const sourceAvailability = useCallback((ready: boolean): void => setSourceReady(ready), [])
  const canInteract = useInteractionGuard(), activeRef = useRef(active); activeRef.current = active
  const form = useRef<HTMLFormElement>(null)
  const owns = (): boolean => activeRef.current && canInteract()
  const alive = useRef(0), loadId = useRef(0), selectId = useRef(0)
  const load = async (more = false): Promise<void> => {
    if (!owns()) return
    const generation = alive.current, requestId = ++loadId.current
    setLoading(true); setError('')
    try {
      const reply = await api.list({ workspaceKey, spaceId, limit: 100, ...(more && cursor ? { cursor } : {}) })
      if (generation !== alive.current || requestId !== loadId.current || !owns()) return
      if (!reply.ok) { setError(reply.error); if (/FORBIDDEN|UNAUTHORIZED|OWNER|BINDING|GOVERNANCE_UNAVAILABLE|ACCESS_LOCKED/.test(reply.code)) { setPackages([]); setPreview(null); setAccessLocked(true) }; return }
      setPackages(old => more ? [...old, ...reply.value.page.items.filter(pkg => !old.some(prior => prior.packageId === pkg.packageId))] : reply.value.page.items)
      setEpoch(reply.value.epoch); setCursor(reply.value.page.nextCursor); setAccessLocked(false)
    } catch { if (generation === alive.current) setError('空间规则暂不可用，请重试。') }
    finally { if (generation === alive.current && requestId === loadId.current) setLoading(false) }
  }
  const commands = useGovernanceCommands(api, { workspaceKey, spaceId, lane: 'governance' }, () => { void load(); setWithdraw(null) })
  useEffect(() => { alive.current++; void load(); return () => { alive.current++; selectId.current++ } }, [api, workspaceKey, spaceId, active])
  const editing = !!editor && active && !accessLocked
  const focusEditor = useRef(false)
  useEffect(() => { focusEditor.current = editing }, [editing])
  useEffect(() => {
    if (!focusEditor.current || selecting) return
    const target = form.current?.querySelector<HTMLElement>('[aria-label="描述流程"]') ?? form.current?.querySelector('input')
    target?.focus()
    focusEditor.current = false
  }, [editing, selecting])
  const stale = Boolean(editor && (editor.epoch !== epoch || editor.base && packages.find(pkg => pkg.packageId === editor.base?.packageId)?.revision !== editor.base.revision))
  const select = async (pkg: GovernancePackage, editing: boolean, versionId?: string): Promise<void> => {
    if (!owns() || commands.busy || selecting || editing && (editor || lessonSource && pkg.kind !== 'rule')) return
    const draft = drafts.find(([, item]) => item.base?.packageId === pkg.packageId)?.[1]
    if (editing && draft) {
      setEditor(draft)
      setPreview(null)
      return
    }
    const generation = alive.current, selected = ++selectId.current
    setError(''); setSelecting(true)
    try {
    const reply = await api.read({ workspaceKey, spaceId, packageId: pkg.packageId, ...(versionId ? { versionId } : {}),
      includeHistory: !editing && pkg.kind === 'workflow-template' })
    if (generation !== alive.current || selected !== selectId.current || !owns()) return
    if (!reply.ok) { setError(reply.error); setPreview(null); if (/FORBIDDEN|UNAUTHORIZED|OWNER|BINDING|GOVERNANCE_UNAVAILABLE|ACCESS_LOCKED/.test(reply.code)) { setPackages([]); setAccessLocked(true) }; return }
    const value = reply.value
    if (editing && (value.selected.versionId !== value.package.draft.versionId || value.selected.bodyDigest !== value.package.draft.bodyDigest || lessonSource && value.selected.settings.kind !== 'rule')) { setError('目标草稿已变化，请重新选择当前规范。'); return }
    setPackages(old => old.map(item => item.packageId === value.package.packageId ? value.package : item)); setEpoch(value.epoch)
    if (editing) {
      const origin = lessonSource ? { task: lessonSource.task, artifact: lessonSource.artifact, base: { packageId: value.package.packageId, versionId: value.selected.versionId, bodyDigest: value.selected.bodyDigest, revision: value.package.revision } } : value.selected.lessonOrigin
      setEditor({ base: value.package, epoch: value.epoch, title: value.selected.title, text: value.text, settings: value.selected.settings,
        maintainerIds: value.package.maintainerIds, approverIds: value.package.approverIds, compared: { version: value.selected, text: value.text },
        ...(origin ? { lessonOrigin: origin } : {}), ...(lessonSource ? { promoting: true } : {}) }); setPreview(null)
    } else setPreview({ version: value.selected, text: value.text, pkg: value.package, epoch: value.epoch, versions: value.versions })
    } catch (cause) { if (generation === alive.current && owns()) setError(cause instanceof Error ? cause.message : '当前草稿读取失败，请重试。') }
    finally { if (generation === alive.current) setSelecting(false) }
  }
  const create = (kind: 'rule' | 'workflow-template'): void => {
    setEditor({
      base: null, epoch, title: '', text: '', settings: kind === 'rule' ? emptyRule() : createTaskBriefPreset(),
      maintainerIds: [actorId], approverIds: [actorId],
    })
    setPreview(null)
  }
  const locked = !active || loading || selecting || commands.locked || Boolean(error) || accessLocked
  const confirmWithdrawal = (): void => {
    if (!owns() || locked || !withdraw || !reason.trim()) return
    void commands.submit({
      action: 'withdrawVersion', commandId: crypto.randomUUID(), expectedEpoch: withdraw.epoch, spaceId,
      packageId: withdraw.packageId, expectedRevision: withdraw.revision, versionId: withdraw.published.versionId, reason
    })
  }
  const saveIssue = ((): string => {
    if (!editor) return ''
    if (stale) return '请先比较当前版本'
    if (commands.busy || selecting || loading) return '正在同步空间版本'
    if (commands.locked) return '请先核对原操作'
    if (error || accessLocked || !active) return '请刷新空间版本'
    if (lessonSource && (!sourceReady || !editor.base || editor.settings.kind !== 'rule' || !editor.lessonOrigin)) return '请核对原成果'
    if (policyError) return policyError
    if (workflow?.nodes.some(node => !node.label.trim())) return '请填写正式阶段名称'
    if (!editor.title.trim()) return '请填写名称'
    if (!editor.text.trim()) return '请填写正文'
    if (!editor.maintainerIds.length) return '请选择维护人'
    if (!editor.approverIds.length) return '请选择发布审批人'
    return ''
  })()
  const readyForReview = workflow && editor?.base?.status === 'draft' && editor.compared &&
    editor.compared.version.versionId === editor.base.draft.versionId && editor.title === editor.compared.version.title &&
    editor.text === editor.compared.text && editor.settings === editor.compared.version.settings &&
    (canManage || editor.base.maintainerIds.includes(actorId))
  const save = async (): Promise<void> => {
    if (!owns() || !editor || saveIssue || readyForReview) return
    const generation = alive.current, selected = ++selectId.current
    const base = { commandId: crypto.randomUUID(), expectedEpoch: editor.epoch, spaceId, title: editor.title, text: editor.text, settings: editor.settings }
    const command: GovernanceCommand = editor.base ? { ...base, action: 'saveDraft', packageId: editor.base.packageId, expectedRevision: editor.base.revision,
      ...(editor.promoting && editor.lessonOrigin ? { lessonOrigin: editor.lessonOrigin } : {}) } : { ...base, action: 'create', maintainerIds: editor.maintainerIds, approverIds: editor.approverIds }
    const receipt = await commands.submit(command)
    if (receipt && 'packageId' in receipt && generation === alive.current && selected === selectId.current && owns()) {
      setSelecting(true)
      try {
        const reply = await api.read({ workspaceKey, spaceId, packageId: receipt.packageId, ...(receipt.versionId ? { versionId: receipt.versionId } : {}) })
        if (generation !== alive.current || selected !== selectId.current || !owns()) return
        if (!reply.ok) { setError('草稿已保存，版本暂未读回。请刷新并比较，编辑内容仍保留。'); return }
        const { selected: saved, package: pkg, text, epoch } = reply.value
        if (saved.versionId !== pkg.draft.versionId) {
          setError('草稿保存后又有新修订，请比较当前版本。编辑内容仍保留。')
          return
        }
        if (editor.localId) workflowDrafts.delete(localKey + editor.localId)
        setEditor({ base: pkg, epoch, title: saved.title, text, settings: saved.settings,
          maintainerIds: pkg.maintainerIds, approverIds: pkg.approverIds, localId: editor.localId,
          compared: { version: saved, text }, lessonOrigin: saved.lessonOrigin, promoting: false })
      } catch { if (owns()) setError('草稿已保存，版本暂未读回。请刷新并比较，编辑内容仍保留。') }
      finally { if (generation === alive.current) setSelecting(false) }
    }
  }
  const mutate = (pkg: GovernancePackage, action: 'submit' | 'publish' | 'disable'): void => {
    if (!owns() || commands.locked || !epoch) return
    const base = { commandId: crypto.randomUUID(), expectedEpoch: epoch, spaceId, packageId: pkg.packageId, expectedRevision: pkg.revision }
    const versionId = action === 'publish' ? pkg.submittedVersionId ?? pkg.draft.versionId : pkg.draft.versionId
    void commands.submit(action === 'disable' ? { ...base, action } : { ...base, action, versionId }).then(receipt => {
      if (receipt && action === 'submit' && editor?.base === pkg && owns()) {
        setEditor(null)
        setPreview(null)
      }
    })
  }
  const updateSettings = (settings: GovernanceSettings): void => {
    if (!editor) return
    setEditor({ ...editor, settings: settings.kind === 'workflow-template' && workflow?.collaboration
      ? { ...settings, collaboration: workflow.collaboration }
      : settings })
  }
  const visiblePackages = useMemo(
    () => packages.filter(pkg => !lessonSource || pkg.kind === 'rule' && (!editor || pkg.packageId === editor.base?.packageId)),
    [packages, lessonSource, editor]
  )
  const overlaps = useMemo(() => (lessonSource ? new Map<string, RuleOverlapHint>() : detectRuleOverlaps(visiblePackages)), [lessonSource, visiblePackages])
  const filteredPackages = useMemo(
    () => filterRuleItems(visiblePackages, query, pkg => ({ title: pkg.draft.title, settings: pkg.draft.settings })),
    [visiblePackages, query]
  )
  const ruleTree = useMemo(
    () => buildRuleTree(filteredPackages, pkg => ({
      id: pkg.packageId,
      title: pkg.draft.title,
      settings: pkg.draft.settings,
      required: pkg.draft.settings.kind === 'rule' && pkg.draft.settings.obligation === 'required',
      priority: pkg.draft.settings.kind === 'rule' ? pkg.draft.settings.priority : 0,
    })),
    [filteredPackages]
  )
  const showToolbar = visiblePackages.length >= RULE_TREE_MANUAL_TOGGLE_THRESHOLD || Boolean(query.trim())
  const effectiveViewMode: 'flat' | 'tree' = viewMode === 'auto'
    ? (visiblePackages.length >= RULE_TREE_AUTO_GROUP_THRESHOLD ? 'tree' : 'flat')
    : viewMode
  const searching = Boolean(query.trim())
  const isRepoExpanded = (repoKey: string): boolean => searching || !collapsedRepos[repoKey]
  const isModuleExpanded = (repoKey: string, moduleKey: string): boolean => searching || !collapsedModules[`${repoKey}\0${moduleKey}`]
  const toggleAllGroups = (expand: boolean): void => {
    if (expand) { setCollapsedRepos({}); setCollapsedModules({}); return }
    const nextRepos: Record<string, boolean> = {}
    for (const repo of ruleTree.repos) nextRepos[repo.repoKey] = true
    setCollapsedRepos(nextRepos)
  }
  const renderPackageRow = (pkg: GovernancePackage): JSX.Element => {
    const editable = canManage || pkg.maintainerIds.includes(actorId), publisher = pkg.approverIds.includes(actorId)
    const overlap = overlaps.get(pkg.packageId)
    const scopePaths = pkg.draft.settings.kind === 'rule' ? pkg.draft.settings.applicability.paths.slice(0, 2).join('、') : ''
    return <li key={pkg.packageId} className="flex min-w-0 flex-wrap items-center gap-3 py-3"><span className="text-my-tertiary">{pkg.kind === 'rule' ? <BookOpen size={17} /> : <GitBranch size={17} />}</span><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><span className="my-item-title min-w-0 break-words">{pkg.draft.title}</span><span className="my-chip text-my-secondary">{statusLabel[pkg.status]}</span>{pkg.draft.settings.kind === 'rule' && <span className="text-my-xs tabular-nums text-my-tertiary">{pkg.draft.settings.obligation === 'required' ? '必需' : '建议'} · 优先级 {pkg.draft.settings.priority}</span>}{overlap && <span title={overlap.reason} className="my-chip text-my-warning-text">{overlap.kind === 'conflict-key' ? '同冲突键' : '疑似重叠'}</span>}</div><p className="mt-1 truncate text-my-xs text-my-tertiary">草稿 v{pkg.draft.number}{pkg.published ? ` · 已发布 v${pkg.published.number}` : ' · 尚未发布'}{scopePaths ? ` · ${scopePaths}` : ''}</p></div><div className="flex w-full flex-wrap gap-1 sm:w-auto"><Button size="sm" variant="ghost" disabled={commands.busy} onClick={() => void select(pkg, false)}>查看草稿</Button>{pkg.published && <Button size="sm" variant="ghost" disabled={commands.busy} onClick={() => void select(pkg, false, pkg.published?.versionId)}>已发布正文</Button>}{editable && <><Button size="sm" disabled={locked || !!editor} onClick={() => void select(pkg, true)}>{lessonSource ? '选择此规范' : '编辑'}</Button>{pkg.status === 'draft' && <Button size="sm" disabled={locked || !!editor} onClick={() => mutate(pkg, 'submit')}>提交评审</Button>}</>}{publisher && pkg.status === 'review' && <Button size="sm" variant="soft" disabled={locked || !!editor} onClick={() => mutate(pkg, 'publish')}>批准并发布</Button>}{!lessonSource && (canManage || pkg.ownerId === actorId) && pkg.published && pkg.status !== 'disabled' && <Button size="sm" variant="ghost" disabled={locked || !!editor} onClick={() => mutate(pkg, 'disable')}>停用</Button>}{!lessonSource && (canManage || pkg.ownerId === actorId) && pkg.published && !pkg.withdrawnVersionIds.includes(pkg.published.versionId) && <Button size="sm" variant="ghost" disabled={locked || !!editor} aria-haspopup="dialog" onClick={() => {
      if (!pkg.published || !owns()) return
      setWithdraw({ packageId: pkg.packageId, revision: pkg.revision, published: pkg.published, epoch })
      setReason('')
    }}>撤回版本</Button>}</div></li>
  }
  return <section aria-label={lessonSource ? '从任务成果沉淀规范' : '空间规则与流程模板'} className="my-card min-w-0 shrink-0 space-y-4 p-4">
    <header className="flex flex-wrap items-center gap-2">
      <h3 className="my-item-title min-w-0 flex-1">{lessonSource ? '选择现有规范' : workflow ? workflowTitle : '规则与流程模板'}</h3>
      <Button size="sm" variant="ghost" disabled={loading || commands.busy || selecting} onClick={() => {
        void load()
        void commands.refreshPending()
        setLessonRefresh(value => value + 1)
      }}><RefreshCw size={14} />刷新</Button>
      {canManage && !lessonSource && !editor && <>
        <Button size="sm" variant="ghost" disabled={locked} onClick={() => create('rule')}><Plus size={14} />新建规则</Button>
        <Button size="sm" variant="soft" disabled={locked} onClick={() => create('workflow-template')}><GitBranch size={14} />新建流程</Button>
      </>}
    </header>
    {!lessonSource && !workflow && active && !accessLocked && supportsCorrectionLessons(api) && <CorrectionLessonQueue api={api} workspaceKey={workspaceKey}
      spaceId={spaceId} actorId={actorId} canManage={canManage} refreshRevision={lessonRefresh} onPublished={() => void load()} />}
    {lessonSource && <div className={editor?.compared ? 'grid min-w-0 gap-3 md:grid-cols-2' : ''}><LessonEvidence origin={lessonSource} workspaceKey={workspaceKey} title={lessonSource.title} active={active && !accessLocked} autoRead onAvailability={sourceAvailability} />
      {editor?.compared && <section aria-label="比较基线" className="min-w-0 space-y-2 rounded-my-base border border-my-line bg-my-layer-1 p-3"><h4 className="my-item-title">比较基线 · {editor.compared.version.title} · v{editor.compared.version.number}</h4><div className="my-scrollbar max-h-56 overflow-auto"><TeamMarkdown text={editor.compared.text} identity={`${spaceId}:${editor.compared.version.versionId}:base`} /></div><SummaryDisclosure className="text-my-xs text-my-secondary" summary="基线版本"><p className="break-all">{editor.compared.version.versionId}</p><p className="break-all">{editor.compared.version.bodyDigest}</p></SummaryDisclosure></section>}
    </div>}
    {!active && <p role="status" className="text-my-xs text-my-warning-text">原任务来源已不可操作，请返回原任务核对。编辑内容仍按原来源保留。</p>}
    {error && <p role="alert" className="text-my-xs text-my-danger-text">{error}<Button size="sm" variant="ghost" onClick={() => void load()}>重试</Button></p>}
    <LazyStage layout="flow" revealKey={workflow ? 'workflow' : 'catalog'} loading={loading && !packages.length && !editor}
      contentClassName="min-w-0 space-y-3" label="读取空间版本">
    <DisclosureGrid mode="flow" open={!workflow} animated={visiblePackages.length <= 40} innerClassName="min-w-0 space-y-3">
    {!loading && !error && !editor && !lessonSource && !packages.length && <EmptyState size="compact" title="暂无规则或流程模板" />}
    {showToolbar && <div className="flex flex-wrap items-center gap-2">
      <SearchInput size="sm" value={query} onChange={setQuery} placeholder="按标题、仓库、目录或动作筛选规则…" className="min-w-48 flex-1" />
      {visiblePackages.length >= RULE_TREE_MANUAL_TOGGLE_THRESHOLD && <Segmented value={effectiveViewMode} size="sm" ariaLabel="规则列表视图">
        <button type="button" aria-pressed={effectiveViewMode === 'flat'} onClick={() => setViewMode('flat')} className="my-segment my-segment-label">平铺</button>
        <button type="button" aria-pressed={effectiveViewMode === 'tree'} onClick={() => setViewMode('tree')} className="my-segment my-segment-label">分组</button>
      </Segmented>}
      {effectiveViewMode === 'tree' && ruleTree.repos.length > 0 && !searching && <div className="flex items-center gap-1">
        <Button size="sm" variant="ghost" onClick={() => toggleAllGroups(true)}>全部展开</Button>
        <Button size="sm" variant="ghost" onClick={() => toggleAllGroups(false)}>全部收起</Button>
      </div>}
    </div>}
    {overlaps.size > 0 && <p role="status" className="text-my-xs text-my-warning-text tabular-nums">
      {overlaps.size} 条规则疑似重叠
    </p>}
    {searching && !filteredPackages.length && <p className="text-my-xs text-my-tertiary">没有匹配“{query}”的规则或流程模板。</p>}
    {effectiveViewMode === 'flat' ? (
      <ul className="divide-y divide-my-line">{filteredPackages.map(renderPackageRow)}</ul>
    ) : (
      <div className="space-y-2">{ruleTree.repos.map(repo => {
        const repoOpen = isRepoExpanded(repo.repoKey)
        const animateTree = filteredPackages.length <= 40
        return <section key={repo.repoKey} className="overflow-hidden rounded-my-base border border-my-line">
          <button
            type="button"
            aria-expanded={repoOpen}
            onClick={() => setCollapsedRepos(prev => ({ ...prev, [repo.repoKey]: repoOpen }))}
            className="flex w-full cursor-pointer items-center gap-2 bg-my-panel-header px-3 py-2 text-left transition-colors hover:bg-[var(--my-bg-layer-transparent-hover)]"
          >
            <ChevronRight size={13} className="my-disclosure-chevron shrink-0 text-my-tertiary" data-open={repoOpen || undefined} />
            <FolderGit2 size={14} className="shrink-0 text-my-icon-secondary" />
            <span className="min-w-0 flex-1 truncate text-my-sm font-medium text-my-primary">{repo.repoLabel}</span>
            <span className="text-my-xs tabular-nums text-my-tertiary">{repo.totalCount} 项</span>
          </button>
          <DisclosureGrid open={repoOpen} animated={animateTree} innerClassName="space-y-2 border-t border-my-line bg-my-panel px-3 py-2">
            {repo.modules.map(mod => {
              const modId = `${repo.repoKey}\0${mod.moduleKey}`
              const modOpen = isModuleExpanded(repo.repoKey, mod.moduleKey)
              const onlySingleModule = repo.modules.length === 1 && mod.moduleKey === '__general__'
              if (onlySingleModule) {
                return <ul key={mod.moduleKey} className="divide-y divide-my-line">{mod.items.map(renderPackageRow)}</ul>
              }
              return <div key={mod.moduleKey} className="space-y-1">
                <button
                  type="button"
                  aria-expanded={modOpen}
                  onClick={() => setCollapsedModules(prev => ({ ...prev, [modId]: modOpen }))}
                  className="flex w-full cursor-pointer items-center gap-1.5 rounded-my-base px-1.5 py-1 text-left text-my-xs text-my-secondary hover:bg-[var(--my-bg-layer-transparent-hover)] hover:text-my-primary"
                >
                  <ChevronRight size={12} className="my-disclosure-chevron shrink-0 text-my-tertiary" data-open={modOpen || undefined} />
                  <span className="min-w-0 flex-1 truncate font-medium">{mod.moduleLabel}</span>
                  <span className="tabular-nums text-my-tertiary">{mod.items.length}</span>
                </button>
                <DisclosureGrid open={modOpen} animated={animateTree} innerClassName="pl-4">
                  <ul className="divide-y divide-my-line">{mod.items.map(renderPackageRow)}</ul>
                </DisclosureGrid>
              </div>
            })}
          </DisclosureGrid>
        </section>
      })}</div>
    )}
    {cursor && <Button size="sm" disabled={loading || commands.busy} onClick={() => void load(true)}>加载更多</Button>}
    {lessonSource && !loading && !packages.some(pkg => pkg.kind === 'rule') && <p role="status" className="text-my-sm text-my-secondary">此空间尚无可更新的规范，请先在空间设置中建立规则。</p>}
    {!editor && drafts.map(([key, saved]) => <div key={key} className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={locked} onClick={() => { setEditor(saved); setPreview(null) }}>
        继续编辑{saved.title || '未命名流程'}
      </Button>
      <Button size="sm" variant="ghost" disabled={locked} onClick={() => {
        workflowDrafts.delete(key)
        setDiscarded(saved)
      }}>放弃本次编辑</Button>
    </div>)}
    {!editor && discarded && !accessLocked && !lessonSource && discarded.epoch === epoch &&
      (canManage || packages.some(pkg => pkg.packageId === discarded.base?.packageId && pkg.maintainerIds.includes(actorId))) &&
      <Button size="sm" variant="ghost" disabled={locked} onClick={() => setEditor(discarded)}>撤销放弃编辑</Button>}
    </DisclosureGrid>
    {preview && <div className="space-y-2 rounded-my-base border border-my-line p-4"><header className="flex items-center gap-2"><h4 className="flex-1 text-my-sm font-medium text-my-primary">{preview.version.title} · v{preview.version.number}</h4><Button size="sm" variant="ghost" onClick={() => setPreview(null)}>关闭预览</Button></header>
      {preview.version.settings.kind === 'workflow-template' && <>
        {preview.versions && preview.versions.length > 1 && <div className="flex flex-wrap items-center gap-2">
          <Select ariaLabel="流程历史版本" value={preview.version.versionId} disabled={locked}
            options={preview.versions.map(version => ({ value: version.versionId, label: `v${version.number}` }))}
            onChange={versionId => void select(preview.pkg, false, versionId)} />
          {!editor && preview.version.versionId !== preview.pkg.draft.versionId &&
            (canManage || preview.pkg.maintainerIds.includes(actorId)) &&
            <Button size="sm" variant="outline" disabled={locked} onClick={() => {
              setEditor({ base: preview.pkg, localId: crypto.randomUUID(), epoch: preview.epoch, title: preview.version.title, text: preview.text,
                settings: preview.version.settings, maintainerIds: preview.pkg.maintainerIds, approverIds: preview.pkg.approverIds })
              setPreview(null)
            }}>用此版起草</Button>}
        </div>}
        {preview.version.settings.collaboration && <CollaborationPolicySummary policy={preview.version.settings.collaboration}
          spaceId={spaceId} previous={preview.pkg.draft.settings.kind === 'workflow-template' ? preview.pkg.draft.settings.collaboration : undefined} />}
        {preview.version.settings.execution && <ExecutionDefinitionPreview definition={preview.version.settings.execution}
          collaboration={!!preview.version.settings.collaboration} />}
      </>}
      <div className="my-scrollbar max-h-96 overflow-auto"><TeamMarkdown text={preview.text} identity={`${spaceId}:${preview.version.packageId}:${preview.version.versionId}`} /></div><>{preview.version.lessonOrigin && <LessonEvidence origin={preview.version.lessonOrigin} workspaceKey={workspaceKey} active={active && !accessLocked} />}</><SummaryDisclosure summary="固定版本信息"><p className="break-all">{preview.version.bodyDigest}</p><p>{preview.version.byteLength} 字节</p></SummaryDisclosure></div>}
    {editor && !accessLocked && <form ref={form} aria-label={editor.base ? '编辑规则或流程' : '创建规则或流程'} className="crux-governance-editor min-w-0 space-y-3 border-t border-my-line pt-4" onSubmit={event => { event.preventDefault(); void save() }}>
      <fieldset disabled={commands.busy || selecting || !active} className="min-w-0 space-y-3">
        {workflow && <CollaborationPolicyEditor policy={workflow.collaboration} spaceId={spaceId}
          prompt={{ text: editor.description ?? '', change: description => setEditor({ ...editor, description }) }}
          change={(collaboration, description = editor.description) => {
            const settings = { ...workflow }
            if (collaboration) settings.collaboration = collaboration
            else delete settings.collaboration
            setEditor({ ...editor, settings, description, ...workflowDraftFields(editor, collaboration) })
          }}
          preset={!editor.base && !workflow.execution && JSON.stringify(workflow.nodes) === JSON.stringify(createTaskBriefPreset().nodes) &&
            <Button size="sm" variant="ghost" onClick={() => setEditor({
              ...editor, settings: createEngineeringImplementationPreset(),
              title: editor.title.trim() ? editor.title : '工程实施',
              text: editor.text.trim() ? editor.text : '由任务指定的 Agent 根据批准方案开发，交付所选工程文件与实施记录，再由测试人员复核。',
            })}><FolderGit2 size={14} />用单岗位「工程实施」起草</Button>} />}
        {workflow?.execution && <ExecutionDefinitionPreview definition={workflow.execution} collaboration={!!workflow.collaboration} />}
        {workflow?.collaboration && editor.base?.draft.settings.kind === 'workflow-template' &&
          <WorkflowDifferences previous={editor.base.draft.settings.collaboration} next={workflow.collaboration} />}
        <Field label={workflow ? '流程名称' : '名称'}>
          <input className={inputClass} aria-label="规则或流程名称" required maxLength={300} value={editor.title}
            onChange={event => setEditor({ ...editor, title: event.target.value })} />
        </Field>
        {editor.settings.kind === 'rule' && <RuleSettings settings={editor.settings} change={updateSettings} />}
        {workflow && <SummaryDisclosure summary={`正式阶段与材料 · ${workflow.nodes.map(node => node.label).join(' → ')}`}>
          <WorkflowSettings settings={workflow} change={updateSettings} />
        </SummaryDisclosure>}
        {!editor.base && <SummaryDisclosure defaultOpen={!workflow} summary={`维护人 · ${editor.maintainerIds.length}　发布审批人 · ${editor.approverIds.length}`}>
          <div className="workflow-fields">
            <PeoplePicker label="维护人" people={people} selected={editor.maintainerIds} change={maintainerIds => setEditor({ ...editor, maintainerIds })} />
            <PeoplePicker label="发布审批人" people={people} selected={editor.approverIds} change={approverIds => setEditor({ ...editor, approverIds })} />
          </div>
        </SummaryDisclosure>}
        {!lessonSource && editor.lessonOrigin && <LessonEvidence origin={editor.lessonOrigin} workspaceKey={workspaceKey} active={active && !accessLocked} />}
        <Field label={lessonSource ? '规范修订建议' : '正文'}><textarea className={workflow ? textareaClass : `${textareaClass} min-h-48 font-mono`} aria-label={lessonSource ? '规范修订建议' : '规则或流程正文'} required maxLength={1024 * 1024} rows={workflow ? 3 : 10} value={editor.text} onChange={event => setEditor({ ...editor, text: event.target.value })} /></Field>
        {stale && <div role="alert" className="space-y-2 text-my-xs text-my-warning-text"><p>共享版本已变化，编辑内容仍保留。请先比较当前版本。</p>{editor.base && <Button size="sm" onClick={() => { const pkg = packages.find(item => item.packageId === editor.base?.packageId); if (pkg) void select(pkg, false) }}>比较当前草稿</Button>}{preview && editor.base && preview.version.packageId === editor.base.packageId && preview.version.versionId === preview.pkg.draft.versionId && preview.version.versionId === packages.find(pkg => pkg.packageId === editor.base?.packageId)?.draft.versionId && preview.pkg.revision === packages.find(pkg => pkg.packageId === editor.base?.packageId)?.revision && <Button disabled={commands.locked || !active} size="sm" onClick={() => { if (!owns() || commands.locked) return; setEditor({ ...editor, base: preview.pkg, epoch: preview.epoch, compared: { version: preview.version, text: preview.text }, ...(editor.promoting && editor.lessonOrigin ? { lessonOrigin: { ...editor.lessonOrigin, base: { packageId: preview.pkg.packageId, versionId: preview.version.versionId, bodyDigest: preview.version.bodyDigest, revision: preview.pkg.revision } } } : {}) }) }}>已核对，保留编辑并使用当前修订</Button>}</div>}
        <div className="flex flex-wrap items-center gap-2">
          {readyForReview && editor.base ? <WorkflowAction size="sm" variant="primary" reason={saveIssue}
            onClick={() => { if (editor.base) mutate(editor.base, 'submit') }}>提交评审</WorkflowAction>
            : <WorkflowAction size="sm" variant="primary" reason={saveIssue} onClick={() => void save()}>
              {commands.busy ? '保存中…' : '保存共享草稿'}
            </WorkflowAction>}
          <Button size="sm" variant="ghost" disabled={commands.busy} onClick={() => { setEditor(null); setPreview(null) }}>
            {lessonSource && editor.promoting ? '放弃编辑，重新选择' : '关闭编辑'}
          </Button>
        </div>
      </fieldset>
    </form>}
    </LazyStage>
    {!withdraw && <fieldset disabled={!active}><GovernanceRecovery commands={commands} /></fieldset>}
    <ModalPresence value={withdraw}>{target => <Modal open={!!withdraw} placement="center" width={460}
      ariaLabel="撤回已发布版本" onClose={() => { if (!commands.busy) setWithdraw(null) }}>
      <div className="my-scrollbar max-h-[var(--my-modal-max-height)] min-w-0 space-y-3 overflow-auto p-4">
        <h3 className="break-words text-my-title font-medium">撤回「{target.published.title}」v{target.published.number}</h3>
        {/* craft-ok: risk task-inputs.ts 将采用已撤回规则或流程版本的任务标为需要重审 */}
        <p className="text-my-sm text-my-warning-text">采用该版的任务将要求重新审阅。</p>
        <Field label="撤回原因">
          <textarea className={textareaClass} aria-label="撤回原因" value={reason} rows={3} maxLength={2000}
            disabled={commands.busy} onChange={event => setReason(event.target.value)} />
        </Field>
        <GovernanceRecovery commands={commands} />
        <div className="flex items-center justify-end gap-2">
          <div className="flex min-w-0 flex-1">
            {commands.activity?.action === 'withdrawVersion' && <GovernanceActivity label="撤回中" />}
          </div>
          <Button size="sm" variant="ghost" disabled={commands.busy} onClick={() => setWithdraw(null)}>取消</Button>
          <Button size="sm" variant="danger" disabled={locked || !reason.trim()} aria-busy={commands.activity?.action === 'withdrawVersion'}
            onClick={confirmWithdrawal}>确认撤回</Button>
        </div>
      </div>
    </Modal>}</ModalPresence>
  </section>
}

function LessonEvidence({ origin, workspaceKey, title, active, autoRead = false, onAvailability }: {
  origin: Pick<GovernanceLessonOrigin, 'task' | 'artifact'> & Partial<Pick<GovernanceLessonOrigin, 'base'>>; workspaceKey: string; title?: string; active: boolean; autoRead?: boolean; onAvailability?(ready: boolean): void
}): JSX.Element {
  const [text, setText] = useState<string | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const sequence = useRef(0), canInteract = useInteractionGuard()
  const identity = JSON.stringify([workspaceKey, origin.task, origin.artifact])
  useEffect(() => {
    const ticket = ++sequence.current
    setText(null); setError(''); onAvailability?.(false)
    if (!active || !autoRead && !refresh) return
    const client = productTaskApi()
    if (!client) { setError('当前客户端无法读取原成果。'); return }
    setLoading(true)
    void client.artifact({ workspaceKey, spaceId: origin.task.spaceId, taskId: origin.task.taskId, taskCreatedAt: origin.task.taskCreatedAt, ref: origin.artifact })
      .then(reply => {
        if (ticket !== sequence.current || !canInteract()) return
        if (!reply.ok) { setError(reply.error); return }
        const artifact = reply.value.artifact, ref = origin.artifact
        if (artifact.executionId !== ref.executionId || artifact.artifactId !== ref.artifactId || artifact.versionId !== ref.versionId || artifact.bodyDigest !== ref.bodyDigest || artifact.disposition !== 'confirmed') {
          setError('原成果版本不一致，请返回任务核对。'); return
        }
        setText(reply.value.text); onAvailability?.(true)
      }).catch(cause => { if (ticket === sequence.current) setError(cause instanceof Error ? cause.message : '原成果暂不可读。') })
      .finally(() => { if (ticket === sequence.current) setLoading(false) })
    return () => { sequence.current++ }
  }, [identity, active, autoRead, refresh, onAvailability])
  return <section aria-label="规范来源" className="space-y-2 rounded-my-base border border-my-line bg-my-layer-1 p-3">
    <header className="flex flex-wrap items-center gap-2"><h4 className="my-item-title min-w-0 flex-1 break-words">{title ?? `来源任务 ${origin.task.taskId}`}</h4>
      <Button size="sm" variant="ghost" disabled={!active || loading} onClick={() => setRefresh(value => value + 1)}>{loading ? '正在读取…' : text === null ? '阅读原固定成果' : '核对原成果'}</Button>
    </header>
    {text !== null && active && <div className="my-scrollbar max-h-56 overflow-auto"><TeamMarkdown text={text} identity={identity} /></div>}
    {error && <p role="alert" className="text-my-xs text-my-danger-text">{error}</p>}
    <SummaryDisclosure className="text-my-xs text-my-secondary" summary="来源版本">
      <dl className="space-y-1 break-all">
        <div>任务：{origin.task.taskId}</div><div>执行：{origin.artifact.executionId}</div><div>版本：{origin.artifact.versionId}</div><div>摘要：{origin.artifact.bodyDigest}</div>{origin.base && <><div>比较规则版本：{origin.base.versionId}</div><div>比较修订：{origin.base.revision}</div><div>比较摘要：{origin.base.bodyDigest}</div></>}
      </dl>
    </SummaryDisclosure>
  </section>
}

function PeoplePicker({ label, people, selected, change }: { label: string; people: SpaceGovernancePanelProps['people']; selected: string[]; change(ids: string[]): void }): JSX.Element {
  return <fieldset className="min-w-0"><legend className="px-1 text-my-xs text-my-secondary">{label}</legend><div className="flex flex-wrap gap-3">{people.map(person => <label key={person.id} className="flex cursor-pointer items-center gap-2 text-my-xs text-my-secondary"><Checkbox checked={selected.includes(person.id)} ariaLabel={`${label} ${person.name}`} onChange={checked => change(checked ? [...selected, person.id] : selected.filter(id => id !== person.id))} /><span>{person.name}</span></label>)}</div></fieldset>
}
function RuleSettings({ settings, change }: { settings: Extract<GovernanceSettings, { kind: 'rule' }>; change(settings: GovernanceSettings): void }): JSX.Element {
  const [repos, setRepos] = useState(settings.applicability.repos?.join(', ') ?? ''), [actions, setActions] = useState(settings.applicability.actions?.join(', ') ?? ''), [exclusions, setExclusions] = useState(settings.applicability.exclusions?.join(', ') ?? '')
  const updateApplicability = (part: Partial<Extract<GovernanceSettings, { kind: 'rule' }>['applicability']>): void => change({ ...settings, applicability: { ...settings.applicability, ...part } })
  const [modules, setModules] = useState(settings.applicability.modules.join(', ')), [paths, setPaths] = useState(settings.applicability.paths.join(', '))
  return <div className="grid gap-3 md:grid-cols-2"><Field label="约束级别"><Select ariaLabel="约束级别" value={settings.obligation} onChange={val => change({ ...settings, obligation: val === 'required' ? 'required' : 'recommended' })} options={[{ value: 'required', label: '必需' }, { value: 'recommended', label: '建议' }]} /></Field><Field label="优先级"><input className={inputClass} aria-label="规则优先级" type="number" min={0} max={1000} value={settings.priority} onChange={event => change({ ...settings, priority: Number(event.target.value) })} /></Field><Field label="所属仓库（逗号分隔）"><input className={inputClass} aria-label="所属仓库" value={repos} onChange={event => setRepos(event.target.value)} onBlur={() => updateApplicability({ repos: split(repos) })} /></Field><Field label="适用动作（逗号分隔）"><input className={inputClass} aria-label="适用动作" value={actions} onChange={event => setActions(event.target.value)} onBlur={() => updateApplicability({ actions: split(actions) })} /></Field><Field label="明确排除（逗号分隔）"><input className={inputClass} aria-label="明确排除" value={exclusions} onChange={event => setExclusions(event.target.value)} onBlur={() => updateApplicability({ exclusions: split(exclusions) })} /></Field><Field label="仓库内代码路径（逗号分隔）"><input className={inputClass} aria-label="仓库内代码路径" value={paths} onChange={event => setPaths(event.target.value)} onBlur={() => updateApplicability({ paths: split(paths) })} /></Field><Field label="适用模块（逗号分隔）"><input className={inputClass} aria-label="适用模块" value={modules} onChange={event => setModules(event.target.value)} onBlur={() => updateApplicability({ modules: split(modules) })} /></Field><Field label="同类约束标识"><input className={inputClass} aria-label="同类约束标识" maxLength={100} value={settings.conflictKey} onChange={event => change({ ...settings, conflictKey: event.target.value })} /></Field><fieldset className="space-y-2"><legend className="text-my-xs text-my-secondary">适用阶段（未选则适用全程）</legend><div className="flex flex-wrap gap-2">{cruxTaskStageSchema.options.map(stage => <label key={stage} className="flex cursor-pointer items-center gap-1.5 text-my-xs text-my-secondary"><Checkbox checked={settings.applicability.stages.includes(stage)} ariaLabel={`适用阶段 ${stageLabel[stage]}`} onChange={checked => updateApplicability({ stages: checked ? [...settings.applicability.stages, stage] : settings.applicability.stages.filter(item => item !== stage) })} /><span>{stageLabel[stage]}</span></label>)}</div></fieldset></div>
}
function WorkflowSettings({ settings, change }: { settings: Extract<GovernanceSettings, { kind: 'workflow-template' }>; change(settings: GovernanceSettings): void }): JSX.Element {
  const engineering = createEngineeringImplementationPreset()
  const engineeringExecution = JSON.stringify(settings.execution) === JSON.stringify(engineering.execution)
  const usingBrief = !settings.execution && JSON.stringify(settings.nodes) === JSON.stringify(createTaskBriefPreset().nodes)
  const selectedPreset = engineeringExecution && settings.preset === 'custom' && JSON.stringify(settings.nodes) === JSON.stringify(engineering.nodes)
    ? 'engineering-implementation' : usingBrief ? 'task-brief' : settings.execution ? 'custom' : settings.preset
  const editNode = (index: number, patch: Partial<typeof settings.nodes[number]>): void => change({ ...settings, preset: 'custom', nodes: settings.nodes.map((node, i) => i === index ? { ...node, ...patch } : node).sort((a, b) => cruxTaskStageSchema.options.indexOf(a.stage) - cruxTaskStageSchema.options.indexOf(b.stage)) })
  return <div className="space-y-3">
    <Field label="预设流程">
      <Select ariaLabel="预设流程" value={selectedPreset} onChange={val => {
        if (val === 'task-brief') change(createTaskBriefPreset())
        else if (val === 'engineering-implementation') change(createEngineeringImplementationPreset())
        else if (val === 'small-change' || val === 'standard') change(preset(val))
      }} options={[
        { value: 'task-brief', label: settings.execution ? '任务正文（移除工程实施）' : '任务正文' },
        { value: 'small-change', label: settings.execution ? '小改动（移除工程实施）' : '小改动' },
        { value: 'standard', label: settings.execution ? '标准流程（移除工程实施）' : '标准流程' },
        { value: 'engineering-implementation', label: '工程实施' },
        { value: 'custom', label: '自定义节点', disabled: true },
      ]} />
    </Field>
    {engineeringExecution && <p className="my-item-description">代码文件 · 实施报告 · Codex / Claude</p>}
    <ol className="space-y-3">{settings.nodes.map((node, index) => <li key={`${node.stage}:${index}`} className="space-y-2 rounded-my-base border border-my-line p-3"><div className="flex flex-wrap items-center gap-2"><span className="text-my-xs text-my-tertiary">{index + 1}</span><Select ariaLabel={`节点 ${index + 1} 正式阶段`} className="max-w-40" value={node.stage} onChange={val => editNode(index, { stage: cruxTaskStageSchema.parse(val) })} options={cruxTaskStageSchema.options.map(stage => ({ value: stage, label: stageLabel[stage], disabled: settings.nodes.some((other, i) => i !== index && other.stage === stage) }))} /><input className={`${inputClass} min-w-28 flex-1`} aria-label={`节点 ${index + 1} 名称`} value={node.label} maxLength={100} onChange={event => editNode(index, { label: event.target.value })} /><Button size="sm" variant="ghost" disabled={settings.nodes.length <= 1} onClick={() => change({ ...settings, preset: 'custom', nodes: settings.nodes.filter((_, i) => i !== index) })}>移除</Button></div><div className="workflow-fields">{(['inputs', 'outputs'] as const).map(field => <fieldset key={field}><legend className="mb-1 text-my-xs text-my-tertiary">{field === 'inputs' ? '固定输入' : '必需产物'}</legend><div className="flex flex-wrap gap-2">{(['prd', 'design', 'implement', 'delivery-note'] as const).map(kind => {
    const label = { prd: 'PRD', design: '设计', implement: '实施计划', 'delivery-note': '交付说明' }[kind]
    return <label key={kind} className="flex cursor-pointer items-center gap-1.5 text-my-xs text-my-secondary"><Checkbox checked={node[field].includes(kind)} ariaLabel={`${field === 'inputs' ? '固定输入' : '必需产物'} ${label}`} onChange={checked => editNode(index, { [field]: checked ? [...node[field], kind] : node[field].filter(item => item !== kind) })} /><span>{label}</span></label>
  })}</div></fieldset>)}<Field label="审批角色"><Select ariaLabel={`节点 ${index + 1} 审批角色`} value={node.approvalRole} onChange={val => editNode(index, { approvalRole: val as typeof node.approvalRole })} options={Object.entries({ none: '无需额外审批', product: '产品', design: '设计', development: '开发', testing: '测试', 'space-owner': '空间负责人' }).map(([id, label]) => ({ value: id, label }))} /></Field></div></li>)}</ol><Button size="sm" disabled={settings.nodes.length >= cruxTaskStageSchema.options.length} onClick={() => { const stage = cruxTaskStageSchema.options.find(item => !settings.nodes.some(node => node.stage === item)); if (stage) change({ ...settings, preset: 'custom', nodes: [...settings.nodes, { stage, label: stageLabel[stage], inputs: [], outputs: [], approvalRole: 'none' as const }].sort((a, b) => cruxTaskStageSchema.options.indexOf(a.stage) - cruxTaskStageSchema.options.indexOf(b.stage)) }) }}>添加正式阶段节点</Button></div>
}

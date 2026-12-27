import { Check, ChevronRight, FolderGit2, RefreshCw } from 'lucide-react'
import { useContext, useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { Select } from '@/components/Select'
import { useCrux } from '@/crux/store'
import { TaskAdoptionReview, TaskCriteriaEditor } from '@/crux/task-materials/TaskAdoptionReview'
import { TaskDocumentScope } from '@/crux/task-materials/task-document-scope'
import { criteriaFromDescription, taskBriefChanged } from '@/crux/task-materials/task-document-suggestions'
import { textareaClass } from '@/crux/ui'
import { Button, Checkbox, ContentClamp, DisclosureGrid, LazyStage, SearchInput, SummaryDisclosure, useRetainedValue } from '@/my/ui'
import { TeamMarkdown } from '@/team/TeamMarkdown'
import type { CruxTaskMaterialsApi } from '@shared/crux-task-materials'
import type { TaskMaterialInputReference } from '@shared/task-material-inputs'
import { taskInputCanonical } from '@shared/team-canonical'
import { workflowRoleIssue } from '@shared/team-collaboration-policy'
import { isBuiltInEngineering, type GovernanceVersion, type TeamGovernanceApi } from '@shared/team-governance'
import { RULE_TREE_AUTO_GROUP_THRESHOLD, buildRuleTree, filterRuleItems } from '@shared/team-rule-tree'
import { requiresWorkflowCodeDelivery, taskAdoptionImpact, type TaskInputBundle, type TaskInputCandidates, type TaskInputRead } from '@shared/team-task-inputs'
import { CollaborationPolicySummary } from './CollaborationPolicyEditor'
import { ExecutionDefinitionPreview } from './WorkflowComposer'
import { GovernanceActivity, GovernanceRecovery, useGovernanceCommands } from './governance-state'

export type TaskInputPreparation = 'loading' | 'ready' | 'manual'
export type TaskInputPanelProps = {
  api: TeamGovernanceApi; workspaceKey: string; spaceId: string; taskId: string; taskCreatedAt: string; canAdopt: boolean;
  actorId?: string; materialsApi?: CruxTaskMaterialsApi; onAdopted?(bundle: TaskInputBundle): void | Promise<void>
  onRead?(inputs: TaskInputRead | null): void
  onCommitted?(): void | Promise<void>
  refreshRevision?: number
  workspaceRevision?: number
  onPreparationChange?(state: TaskInputPreparation): void
}
type Selection = { documents: { documentId: string; versionId: string }[]; rules: { packageId: string; versionId: string }[]; template: { packageId: string; versionId: string } | null }

function suggestedTemplate(read: TaskInputRead, available: TaskInputCandidates, workspaceKey: string) {
  if (read.current || !read.adoption?.canAdopt) return null
  const { snapshot, workspaceContext } = useCrux.getState()
  if (!snapshot || !workspaceContext.actorId || workspaceContext.key !== workspaceKey || workspaceContext.state !== 'connected' ||
    workspaceContext.instanceId !== read.instanceId || workspaceContext.projectId !== read.projectId ||
    workspaceContext.epoch !== read.epoch || workspaceContext.authorizationRevision !== read.authorizationRevision) return null
  const task = snapshot.tasks.find(item => item.id === read.taskId && item.createdAt === read.taskCreatedAt && item.spaceId === read.spaceId)
  if (!task || task.completedAt || task.updatedAt !== read.adoption.fence.taskUpdatedAt) return null
  const eligible = available.templates.filter(template => {
    const { settings } = template
    if (settings.kind !== 'workflow-template' || settings.collaboration && workflowRoleIssue(settings.collaboration, task.spaceId, snapshot)) return false
    if (task.workKind === 'general' && requiresWorkflowCodeDelivery({ template })) return false
    const first = settings.nodes.find(node => node.stage === task.workflow?.stage) ?? settings.nodes[0]
    const hasPrd = available.documents.some(doc => doc.kind === 'prd')
    return first.inputs.every(kind => kind === 'prd' && hasPrd) &&
      (hasPrd || !settings.nodes.some(node => node.inputs.includes('prd')))
  })
  if (eligible.length !== 1) return null
  const [template] = eligible
  return { packageId: template.packageId, versionId: template.versionId }
}
type Preview = { title: string; previous: { title: string; text: string } | null; selected: { title: string; text: string }; withdrawal: { documentId: string; versionId: string } | null }
const docName = { prd: 'PRD', design: '设计', implement: '实施计划', 'delivery-note': '交付说明' }
const short = (digest: string): string => digest.slice(0, 10)
const recommendationReasonLabel: Record<string, string> = { repository: '仓库匹配', path: '目录匹配', action: '动作匹配', 'unknown-scope': '范围待定', excluded: '命中排除',
  'unmatched-repository': '仓库不同', 'unmatched-path': '目录不同', 'unmatched-action': '动作待确认', 'unmatched-stage': '阶段不同' }
const same = (a: Selection, b: Selection): boolean => JSON.stringify({ documents: [...a.documents].sort((x, y) => x.documentId.localeCompare(y.documentId)), rules: [...a.rules].sort((x, y) => x.packageId.localeCompare(y.packageId)), template: a.template }) === JSON.stringify({ documents: [...b.documents].sort((x, y) => x.documentId.localeCompare(y.documentId)), rules: [...b.rules].sort((x, y) => x.packageId.localeCompare(y.packageId)), template: b.template })

export function TaskInputPanel(props: TaskInputPanelProps): JSX.Element { return <TaskInputs key={`${props.workspaceKey}:${props.spaceId}:${props.taskId}:${props.taskCreatedAt}`} {...props} /> }
function TaskInputs({ api, workspaceKey, spaceId, taskId, taskCreatedAt, canAdopt, actorId, materialsApi, onAdopted, onCommitted, onRead, refreshRevision = 0, workspaceRevision = 0, onPreparationChange }: TaskInputPanelProps): JSX.Element {
  const documents = useContext(TaskDocumentScope)
  const request = documents?.request
  const [criteriaDraft, setCriteriaDraft] = useState<string[] | null>(null)
  const [draftSource, setDraftSource] = useState<string>()
  const [inputs, setInputs] = useState<TaskInputRead | null>(null), [candidates, setCandidates] = useState<TaskInputCandidates | null>(null)
  const [selection, setSelection] = useState<Selection>({ documents: [], rules: [], template: null }), [selectionRevision, setSelectionRevision] = useState<number | null>(null)
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [review, setReview] = useState(false), [preview, setPreview] = useState<Preview | null>(null), [previewing, setPreviewing] = useState(false)
  const reviewId = useId()
  const reviewTriggerId = useId()
  const [ruleQuery, setRuleQuery] = useState(''), [collapsedRepos, setCollapsedRepos] = useState<Record<string, boolean>>({})
  const [templateChosen, setTemplateChosen] = useState(false)
  useEffect(() => { onRead?.(loading || error ? null : inputs) }, [inputs, loading, error, onRead])
  const alive = useRef(0), loadId = useRef(0), previewId = useRef(0), initialized = useRef(false), edited = useRef(false)
  const seenRefresh = useRef([refreshRevision, workspaceRevision])
  const scope = { workspaceKey, spaceId, taskId, taskCreatedAt }
  const load = async (resetSelection = false): Promise<void> => {
    const generation = alive.current, requestId = ++loadId.current
    if (resetSelection) initialized.current = false
    previewId.current++
    setPreviewing(false); setPreview(null); setReview(false)
    setLoading(true); setError('')
    try {
      const results = await Promise.allSettled([api.inputs(scope), api.candidates(scope)])
      if (generation !== alive.current || requestId !== loadId.current) return
      const a = results[0], b = results[1]
      if (a.status !== 'fulfilled' || b.status !== 'fulfilled') { setInputs(null); setCandidates(null); setError('任务输入暂不可用，请重试。'); return }
      if (!a.value.ok || !b.value.ok) {
        const failure = !a.value.ok ? a.value : !b.value.ok ? b.value : null
        setError(failure?.error ?? '任务输入暂不可用。')
        // A failed authority check must not leave old body content presented as readable.
        setInputs(null); setCandidates(null); setPreview(null)
        return
      }
      const read = a.value.value, available = b.value.value
      if (read.instanceId !== available.instanceId || read.epoch !== available.epoch || read.authorizationRevision !== available.authorizationRevision ||
        read.projectId !== available.projectId || read.spaceId !== spaceId || available.spaceId !== spaceId ||
        read.taskId !== taskId || available.taskId !== taskId || read.taskCreatedAt !== taskCreatedAt || available.taskCreatedAt !== taskCreatedAt) {
        setInputs(null); setCandidates(null)
        setError('任务或访问权限已变化，请重新核对。')
        return
      }
      setInputs(read); setCandidates(available)
      const suggestedRules = available.rules.filter(rule => rule.settings.kind === 'rule' && (rule.settings.obligation === 'required' ||
        available.ruleRecommendations.some(item => item.recommended && item.packageId === rule.packageId && item.versionId === rule.versionId)))
        .map(rule => ({ packageId: rule.packageId, versionId: rule.versionId }))
      if (!initialized.current || resetSelection || !edited.current && !request && !read.current) {
        setCriteriaDraft(null); setDraftSource(undefined)
        setTemplateChosen(false)
        setSelection(read.current ? {
          documents: read.current.documents.map(doc => ({ documentId: doc.documentId, versionId: doc.versionId })),
          rules: read.current.rules.map(rule => ({ packageId: rule.packageId, versionId: rule.versionId })),
          template: read.current.template ? { packageId: read.current.template.packageId, versionId: read.current.template.versionId } : null,
        } : {
          documents: available.documents.filter(doc => doc.kind === 'prd').map(doc => ({ documentId: doc.documentId, versionId: doc.versionId })),
          rules: suggestedRules,
          template: suggestedTemplate(read, available, workspaceKey),
        })
        setSelectionRevision(read.revision); initialized.current = true
        edited.current = false
      }
    } catch {
      if (generation === alive.current && requestId === loadId.current) {
        setInputs(null)
        setCandidates(null)
        setError('任务输入暂不可用，请重试。')
      }
    }
    finally { if (generation === alive.current && requestId === loadId.current) setLoading(false) }
  }
  const commands = useGovernanceCommands(api, { ...scope, lane: 'inputs' }, () => {
    setReview(false)
    void load(true)
    void onCommitted?.()
  })
  useEffect(() => { alive.current++; void load(); return () => { alive.current++; previewId.current++ } }, [api, workspaceKey, spaceId, taskId, taskCreatedAt])
  useEffect(() => {
    if (seenRefresh.current[0] === refreshRevision && seenRefresh.current[1] === workspaceRevision) return
    seenRefresh.current = [refreshRevision, workspaceRevision]
    setReview(false)
    // Recheck approval/candidates while retaining the original input selection.
    void load()
  }, [refreshRevision, workspaceRevision])
  const current = inputs?.current
  const adoption = inputs?.adoption
  const comparison = useRetainedValue(preview)
  const selectedView = request?.document
  const pending = selectedView?.document.latestSubmission
  const approval = pending?.status === 'pending' && pending.versionId === selectedView?.selected.versionId && pending.bodyDigest === selectedView.selected.bodyDigest
    ? { documentId: pending.documentId, submissionId: pending.submissionId, bodyDigest: pending.bodyDigest, expectedRevision: selectedView.document.revision }
    : undefined
  const provisional: TaskMaterialInputReference | undefined = selectedView && {
    documentId: selectedView.document.documentId, versionId: selectedView.selected.versionId, kind: selectedView.document.kind,
    title: selectedView.selected.title, bodyDigest: selectedView.selected.bodyDigest, byteLength: selectedView.selected.byteLength,
    spaceId: selectedView.document.spaceId, taskCreatedAt: selectedView.document.taskCreatedAt
  }
  useEffect(() => {
    if (!request || !provisional) return
    setSelection(value => ({
      ...value, documents: [...value.documents.filter(doc => doc.documentId !== provisional.documentId),
        { documentId: provisional.documentId, versionId: provisional.versionId }]
    }))
    setPreview(null)
    setReview(true)
  }, [request])
  const priorSelection: Selection = { documents: current?.documents.map(doc => ({ documentId: doc.documentId, versionId: doc.versionId })) ?? [], rules: current?.rules.map(rule => ({ packageId: rule.packageId, versionId: rule.versionId })) ?? [], template: current?.template ? { packageId: current.template.packageId, versionId: current.template.versionId } : null }
  const limit = adoption?.fence.baselineId ? 4000 : 10000
  const suggestions = useMemo(() => {
    if (!adoption?.canRevise || current || adoption.brief.acceptanceCriteria.length) return []
    const explicit = criteriaFromDescription(adoption.brief.description, limit)
    return explicit.length ? explicit : adoption.suggestedCriteria ?? []
  }, [adoption, current, limit])
  const criteriaValues = criteriaDraft ?? (suggestions.length ? suggestions : adoption?.brief.acceptanceCriteria ?? [])
  const criteria = criteriaValues.map(value => value.trim())
  const criteriaChanged = Boolean(adoption && taskInputCanonical(adoption.brief.acceptanceCriteria) !== taskInputCanonical(criteria))
  const dirty = !same(selection, priorSelection) || criteriaChanged || Boolean(adoption && adoption.brief.sourceDigest !== current?.requirement?.brief.sourceDigest)
  const staleRequest = Boolean(request && inputs && (!adoption || request.inputs.revision !== inputs.revision ||
    request.inputs.instanceId !== inputs.instanceId || request.inputs.epoch !== inputs.epoch || request.inputs.projectId !== inputs.projectId ||
    request.document.authorizationRevision !== inputs.authorizationRevision || request.document.document.taskId !== taskId ||
    request.document.document.spaceId !== spaceId || request.document.document.taskCreatedAt !== taskCreatedAt ||
    taskInputCanonical(request.inputs.adoption?.fence ?? null) !== taskInputCanonical(adoption.fence)))
  const stale = inputs !== null && (selectionRevision !== inputs.revision || !!draftSource && draftSource !== adoption?.brief.sourceDigest)
  const mayAdopt = canAdopt && (adoption?.canAdopt ?? true)
  const locked = loading || commands.locked || !mayAdopt || !!error
  const docs = [...(provisional && !staleRequest ? [provisional] : []), ...(candidates?.documents ?? []), ...(current?.documents ?? [])].filter((doc, i, all) => all.findIndex(other => other.documentId === doc.documentId && other.versionId === doc.versionId) === i)
  const rules = [...(candidates?.rules ?? []), ...(current?.rules ?? [])].filter((rule, i, all) => all.findIndex(other => other.packageId === rule.packageId && other.versionId === rule.versionId) === i)
  const templates = [...(candidates?.templates ?? []), ...(current?.template ? [current.template] : [])].filter((template, i, all) => all.findIndex(other => other.packageId === template.packageId && other.versionId === template.versionId) === i)
  const selectedDocs = selection.documents.map(ref => docs.find(doc => doc.documentId === ref.documentId && doc.versionId === ref.versionId)).filter((doc): doc is TaskMaterialInputReference => Boolean(doc))
  const selectedRules = selection.rules.map(ref => rules.find(rule => rule.packageId === ref.packageId && rule.versionId === ref.versionId)).filter((rule): rule is GovernanceVersion => Boolean(rule))
  const selectedTemplate = templates.find(template => template.packageId === selection.template?.packageId && template.versionId === selection.template.versionId)
  const needsTemplateChoice = !current && !templateChosen && !selection.template && templates.length > 1
  const policy = selectedTemplate?.settings.kind === 'workflow-template' ? selectedTemplate.settings.collaboration : undefined
  const roleIssue = useCrux(state => policy && state.snapshot ? workflowRoleIssue(policy, spaceId, state.snapshot) : '')
  const approving = approval && selectedDocs.some(doc => doc.versionId === pending?.versionId) ? approval : undefined
  const blockers = [...new Set(candidates?.blockers ?? [])].filter(message => !(approving && provisional?.kind === 'prd' && message.startsWith('PRD ')))
  if (needsTemplateChoice && mayAdopt) blockers.push('有多个流程，请选择本轮流程。')
  if (isBuiltInEngineering(selectedTemplate) && !candidates?.templates.some(isBuiltInEngineering)) {
    blockers.push('内置流程已不可选，请切换流程。')
  }
  if (selectedDocs.some(doc => inputs?.withdrawnVersions?.includes(doc.versionId))) blockers.push('已选版本的批准已撤回，请改选有效版本。')
  const impact = adoption && taskAdoptionImpact(current ?? null, adoption, selectedDocs, criteria)
  if (adoption) {
    if (['testing', 'acceptance'].includes(adoption.fence.stage ?? '')) blockers.push('调整本轮依据前，请先退回处理中。')
    if (adoption.fence.stage === 'done') blockers.push('请先重新打开任务。')
    if (adoption.fence.stage === 'needs_info') blockers.push('请先完成待补充的问题。')
    if (impact?.baseline && !adoption.canRevise) blockers.push('修订基线需要产品负责人确认。')
    if (!selectedDocs.some(doc => doc.kind === 'prd') && !adoption.brief.description.trim() && !adoption.jiraTitleOnly) blockers.push('请先补充任务描述。')
    if (!criteria.length || criteria.some(item => !item)) blockers.push(adoption.canRevise ? '请补充预期结果。' : '请由产品负责人补充验收项。')
    if (criteria.some(item => item.length > limit)) blockers.push(`每条验收项最多 ${limit} 字，请拆分。`)
    if (new Set(criteria).size !== criteria.length) blockers.push('请合并重复的验收项。')
    if (selectedDocs.length !== selection.documents.length || selectedRules.length !== selection.rules.length || selection.template && !selectedTemplate) {
      blockers.push('已选版本有变化，请重新核对选择。')
    }
  }
  const ruleEntries = useMemo(() => {
    return [...new Map(rules.map(rule => [rule.packageId, rule])).entries()].map(([packageId, packageRule]) => {
      const versions = rules.filter(rule => rule.packageId === packageId)
      const chosen = selection.rules.find(rule => rule.packageId === packageId)
      const latest = versions[0]
      const selected = versions.find(rule => rule.versionId === chosen?.versionId) ?? latest
      const ruleRecommendation = candidates?.ruleRecommendations.find(item => item.packageId === packageRule.packageId && item.versionId === packageRule.versionId)
      const isPrimary = Boolean(
        (latest.settings.kind === 'rule' && latest.settings.obligation === 'required')
        || chosen
        || ruleRecommendation?.recommended
      )
      return { packageId, versions, chosen, latest, selected, ruleRecommendation, isPrimary }
    })
  }, [rules, selection.rules, candidates?.ruleRecommendations])
  const primaryRules = useMemo(() => ruleEntries.filter(entry => entry.isPrimary), [ruleEntries])
  const secondaryRules = useMemo(() => ruleEntries.filter(entry => !entry.isPrimary), [ruleEntries])
  const filteredSecondaryRules = useMemo(
    () => filterRuleItems(secondaryRules, ruleQuery, entry => ({ title: entry.latest.title, settings: entry.latest.settings })),
    [secondaryRules, ruleQuery]
  )
  const shouldGroupSecondary = ruleEntries.length >= RULE_TREE_AUTO_GROUP_THRESHOLD || secondaryRules.length >= 12
  const secondaryRuleTree = useMemo(
    () => buildRuleTree(filteredSecondaryRules, entry => ({
      id: entry.packageId,
      title: entry.latest.title,
      settings: entry.latest.settings,
      required: entry.latest.settings.kind === 'rule' && entry.latest.settings.obligation === 'required',
      priority: entry.latest.settings.kind === 'rule' ? entry.latest.settings.priority : 0,
    })),
    [filteredSecondaryRules]
  )
  const adoptionMissing = (candidates?.documents.some(doc => doc.kind === 'prd') && !selectedDocs.some(doc => doc.kind === 'prd')) || candidates?.rules.some(rule => rule.settings.kind === 'rule' && rule.settings.obligation === 'required' && !selectedRules.some(selected => selected.packageId === rule.packageId && selected.settings.kind === 'rule' && selected.settings.obligation === 'required'))
  const quick = Boolean(adoption && !current && !request && !selection.documents.length && !adoption.fence.activeExecutionId && !adoption.fixedPostChanged &&
    !adoption.approvedPlan && !adoption.currentDelivery && !adoption.passedTest && !adoption.fence.baselineId)
  const blocked = locked || stale || staleRequest || Boolean(roleIssue) || blockers.length > 0 || Boolean(adoptionMissing) || !dirty ||
    !adoption && !selectedDocs.length && !selectedRules.length && !selectedTemplate
  const change = (value: Selection): void => {
    edited.current = true
    if (!draftSource) setDraftSource(adoption?.brief.sourceDigest)
    setSelection(value); setReview(false); setPreview(null); setPreviewing(false); previewId.current++
  }
  const showDocument = async (doc: TaskMaterialInputReference): Promise<void> => {
    if (typeof api.readDocument !== 'function') { setError('当前客户端尚不支持固定正文比较，请更新客户端后重试。'); return }
    const generation = alive.current, requestId = ++previewId.current, previous = current?.documents.find(item => item.documentId === doc.documentId)
    setPreviewing(true); setPreview(null); setError('')
    const proposed = selectedView && doc.versionId === provisional?.versionId && !staleRequest
      ? Promise.resolve({ ok: true as const, value: { text: selectedView.text, canWithdraw: false } })
      : api.readDocument({ ...scope, reference: doc })
    const [a, b] = await Promise.allSettled([proposed, previous && previous.versionId !== doc.versionId ? api.readDocument({ ...scope, reference: previous }) : Promise.resolve(null)])
    if (generation !== alive.current || requestId !== previewId.current) return
    setPreviewing(false)
    if (a.status !== 'fulfilled' || !a.value.ok || b.status === 'rejected' || b.value && !b.value.ok) { setError(a.status === 'fulfilled' && !a.value.ok ? a.value.error : '固定正文无法读取，请核对访问权限。'); return }
    setPreview({ title: doc.title, selected: { title: `${docName[doc.kind]} · ${short(doc.bodyDigest)}`, text: a.value.value.text }, previous: b.value?.ok ? { title: `当前采用 · ${short(previous?.bodyDigest ?? '')}`, text: b.value.value.text } : null, withdrawal: actorId && a.value.value.canWithdraw && previous?.versionId === doc.versionId ? { documentId: doc.documentId, versionId: doc.versionId } : null })
  }
  const showRule = async (ref: GovernanceVersion, previous?: GovernanceVersion): Promise<void> => {
    const generation = alive.current, requestId = ++previewId.current
    setPreviewing(true); setPreview(null); setError('')
    const read = (version: GovernanceVersion) => api.read({ workspaceKey, spaceId, packageId: version.packageId, versionId: version.versionId })
    const [a, b] = await Promise.allSettled([read(ref), previous && previous.versionId !== ref.versionId ? read(previous) : null])
    if (generation !== alive.current || requestId !== previewId.current) return
    setPreviewing(false)
    if (a.status !== 'fulfilled' || !a.value.ok || b.status === 'rejected' || b.value && !b.value.ok) { setError(a.status === 'fulfilled' && !a.value.ok ? a.value.error : '固定正文无法读取，请核对访问权限。'); return }
    setPreview({ title: ref.title, selected: { title: `选择版本 v${ref.number}`, text: a.value.value.text }, previous: b.value?.ok ? { title: `当前采用 v${previous?.number}`, text: b.value.value.text } : null, withdrawal: null })
  }
  const adopt = async (): Promise<void> => {
    if (!inputs || blocked || (!review && !quick)) return
    const generation = alive.current
    const receipt = await commands.submit({
      commandId: crypto.randomUUID(), expectedEpoch: inputs.epoch, expectedRevision: inputs.revision, action: 'adopt', spaceId, taskCreatedAt, ...selection,
      ...(adoption ? { adoption: { fence: adoption.fence, ...(criteriaChanged ? { criteria } : {}), ...(approving ? { approve: approving } : {}) } } : {})
    })
    if (!receipt || !('taskId' in receipt) || generation !== alive.current) return
    try {
      const read = await api.inputs(scope)
      if (generation !== alive.current) return
      if (read.ok && read.value.current && read.value.current.bundleId === receipt.bundleId && read.value.current.digest === receipt.digest) {
        await onAdopted?.(read.value.current)
      }
    } catch {
      if (generation === alive.current) setError('采用结果未能同步，请重新核对。')
    }
  }
  const canPrepare = Boolean(inputs && !current && adoption?.canAdopt && !adoption.fence.activeExecutionId &&
    !adoption.fixedPostChanged && !adoption.currentDelivery && !adoption.passedTest && !adoption.fence.baselineId &&
    selectedTemplate && !request && !edited.current && !review && !previewing && !blocked && !commands.error && !commands.pendingError)
  const ready = Boolean(inputs && current && inputs.admission.status === 'ready' && !taskBriefChanged(inputs))
  const preparation: TaskInputPreparation = loading || commands.busy ? 'loading' : ready || canPrepare ? 'ready' : 'manual'
  useEffect(() => { onPreparationChange?.(preparation) }, [preparation, onPreparationChange])
  const renderRuleRow = (entry: typeof ruleEntries[number]): JSX.Element => {
    const { packageId, versions, chosen, latest, selected, ruleRecommendation } = entry
    const reasons = ruleRecommendation?.reasons.map(reason => {
      const condition = reason === 'action' ? ruleRecommendation.matchedAction : reason === 'excluded' ? ruleRecommendation.matchedExclusion : undefined
      return condition ? `${recommendationReasonLabel[reason]}「${condition}」` : recommendationReasonLabel[reason]
    })
    return <div key={packageId} className="flex min-w-0 flex-wrap items-center gap-2 border-b border-my-line py-2">
      <label className={`flex min-w-0 flex-auto flex-wrap items-center gap-2 text-my-sm text-my-primary ${locked ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
        <Checkbox disabled={locked} checked={!!chosen} ariaLabel={latest.title} onChange={checked => change({ ...selection, rules: checked ? [...selection.rules, { packageId, versionId: latest.versionId }] : selection.rules.filter(rule => rule.packageId !== packageId) })} />
        <span className="my-item-title min-w-0">{selected.title}</span><span className="text-my-xs text-my-tertiary">{latest.settings.kind === 'rule' && latest.settings.obligation === 'required' ? '必需' : ruleRecommendation?.recommended ? '推荐' : '可选'}</span>
        {!!reasons?.length && <span className="w-full break-words text-my-xs text-my-tertiary">{reasons.join(' · ')}</span>}
      </label>
      <Select ariaLabel={`${latest.title} 固定版本`} size="sm" className="max-w-full text-my-xs sm:w-auto" value={selected.versionId} disabled={locked || !chosen}
        onChange={val => change({ ...selection, rules: selection.rules.map(rule => rule.packageId === packageId ? { packageId, versionId: val } : rule) })}
        options={versions.map(version => ({ value: version.versionId, label: `v${version.number}${current?.rules.some(rule => rule.versionId === version.versionId) ? ' · 当前采用' : ' · 已发布候选'}` }))} />
      <Button size="sm" variant="ghost" disabled={commands.busy || previewing} onClick={() => void showRule(selected, current?.rules.find(rule => rule.packageId === packageId))}>比较正文</Button>
    </div>
  }
  const templateName = selectedTemplate ? `${selectedTemplate.title} · v${selectedTemplate.number}` : needsTemplateChoice ? '待选择' : '沿用任务阶段'
  const setupLabel = [templates.length && `流程 · ${templateName}`, rules.length && `规则 ${selectedRules.length}/${ruleEntries.length}`,
    docs.length && `文档 ${selectedDocs.length}`].filter(Boolean).join(' · ')
  const showSetup = needsTemplateChoice || Boolean(roleIssue || adoptionMissing || request || candidates?.blockers.length)
  const showDescription = Boolean(adoption?.brief.description)
  const reviewOpen = review && mayAdopt && !staleRequest && !quick
  const adopting = commands.activity?.action === 'adopt'
  return <section aria-label="本轮采用" className="task-input-panel min-w-0">
    {error && <p role="alert" className="text-my-xs text-my-danger-text">{error}<Button size="sm" variant="ghost" onClick={() => void load()}>重新核对</Button></p>}
    <LazyStage layout="flow" loading={loading && !inputs} label="核对需求">
    {inputs && <div className="space-y-3">
      <header className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="my-item-title min-w-0 flex-1">{adoption?.brief.title ?? '本轮依据'}</h3>
        {current && <span className="my-item-description tabular-nums">第 {current.revision} 版</span>}
        {documents && adoption && mayAdopt && adoption.canRevise &&
          <Button size="sm" variant="ghost" disabled={locked} onClick={() => {
            const story = documents.inputsButton.current?.closest('article')
            story?.querySelector<HTMLElement>('.task-post-body :is(textarea,[role="textbox"])')?.focus()
          }}>{adoption.brief.description.trim() ? '编辑正文' : '补充正文'}</Button>}
        <Button size="sm" variant="ghost" aria-label="刷新本轮依据" disabled={loading || commands.busy}
          onClick={() => { void load(); void commands.refreshPending() }}><RefreshCw size={14} /></Button>
      </header>
      {adoption && (showDescription || adoption.brief.sources.length > 0) && <ContentClamp collapsedHeight={88} surface="canvas">
        {showDescription && <div className="text-my-sm text-my-secondary">
          <TeamMarkdown text={adoption.brief.description} identity={`${workspaceKey}:${taskId}:${adoption.brief.sourceDigest}`} />
        </div>}
        {adoption.brief.sources.map(source => <p key={source.id} className="my-item-description">附件 · {source.files.map(file => file.name).join('、')}</p>)}
      </ContentClamp>}
      {(current || !mayAdopt) && inputs.admission.status !== 'ready' && <div role="status" className="space-y-1 text-my-xs text-my-warning-text">
        {inputs.admission.blockers.filter(item => !blockers.includes(item)).map(blocker => <p key={blocker}>{blocker}</p>)}
      </div>}
      {adoption && mayAdopt && adoption.canRevise && <TaskCriteriaEditor criteria={criteriaValues}
        disabled={locked || ['testing', 'acceptance', 'needs_info', 'done'].includes(adoption.fence.stage ?? '')}
        limit={limit} suggested={!!suggestions.length && !criteriaDraft} onChange={items => {
          edited.current = true
          if (!criteriaDraft) setDraftSource(adoption.brief.sourceDigest)
          setCriteriaDraft(items)
          setReview(false)
        }} />}
      {setupLabel && <SummaryDisclosure summary={setupLabel} defaultOpen={showSetup} className="min-w-0 text-my-xs text-my-secondary">
      <div className="min-w-0 space-y-3">
        {templates.length > 0 && <div className="task-input-workflow">
          <span className="text-my-xs text-my-secondary">流程</span>
          <Select ariaLabel="任务流程模板" className="w-full" size="sm"
            value={selection.template ? `${selection.template.packageId}:${selection.template.versionId}` : needsTemplateChoice ? 'pending' : ''}
            placeholder="选择流程"
            disabled={locked} onChange={value => {
              const template = templates.find(item => `${item.packageId}:${item.versionId}` === value)
              setTemplateChosen(true)
              change({ ...selection, template: template ? { packageId: template.packageId, versionId: template.versionId } : null })
            }}
            options={[{ value: '', label: '沿用任务阶段' }, ...templates.map(template => ({
              value: `${template.packageId}:${template.versionId}`,
              label: `${template.title} · v${template.number}${current?.template?.versionId === template.versionId ? ' · 当前采用' : ''}`
            }))]} />
        </div>}
        {!!docs.length && <div><h4 className="mb-2 text-my-xs font-medium text-my-secondary">任务文档</h4>{[...new Set(docs.map(doc => doc.documentId))].map(documentId => {
          const versions = docs.filter(doc => doc.documentId === documentId), chosen = selection.documents.find(doc => doc.documentId === documentId), latest = versions[0], previous = current?.documents.find(doc => doc.documentId === documentId)
          const selected = versions.find(doc => doc.versionId === chosen?.versionId) ?? latest
          return <div key={documentId} className="flex min-w-0 flex-wrap items-center gap-2 border-b border-my-line py-2">
            <label className="flex min-w-0 flex-auto items-center gap-2">
              <Checkbox disabled={locked} checked={!!chosen} ariaLabel={`${docName[selected.kind]} · ${selected.title}`}
                onChange={checked => change({ ...selection, documents: checked ? [...selection.documents, { documentId, versionId: latest.versionId }] : selection.documents.filter(doc => doc.documentId !== documentId) })} />
              <span className="my-item-title break-words">{docName[selected.kind]} · {selected.title}</span>
            </label>
            <Select ariaLabel={`${docName[latest.kind]} 固定版本`} size="sm" className="max-w-full text-my-xs sm:w-auto"
              value={selected.versionId} disabled={locked || !chosen}
              onChange={val => change({ ...selection, documents: selection.documents.map(doc => doc.documentId === documentId ? { documentId, versionId: val } : doc) })}
              options={versions.map(version => {
                const label = version.versionId === pending?.versionId && approval ? '待批准' : version.versionId === previous?.versionId ? '本轮采用' : '已批准'
                return { value: version.versionId, label: `${label} · ${short(version.bodyDigest)}` }
              })} />
            {materialsApi && <Button size="sm" variant="ghost" disabled={commands.busy || previewing} onClick={() => void showDocument(selected)}>比较正文</Button>}
          </div>
        })}</div>}
        {rules.length > 0 && <div><h4 className="mb-2 text-my-xs font-medium text-my-secondary">团队规则</h4>
          {primaryRules.map(renderRuleRow)}
          {secondaryRules.length > 0 && (
            <SummaryDisclosure
              className="mt-2 text-my-xs text-my-secondary"
              defaultOpen={primaryRules.length === 0}
              summary={`其他规则 · ${secondaryRules.length}`}
            >
              <div className="space-y-2 pt-1">
                {shouldGroupSecondary && (
                  <SearchInput size="sm" value={ruleQuery} onChange={setRuleQuery} placeholder="筛选规则" />
                )}
                {ruleQuery.trim() && filteredSecondaryRules.length === 0 && (
                  <p className="text-my-xs text-my-tertiary">没有匹配“{ruleQuery}”的其余规则。</p>
                )}
                {!shouldGroupSecondary ? (
                  filteredSecondaryRules.map(renderRuleRow)
                ) : (
                  <div className="space-y-2">{secondaryRuleTree.repos.map(repo => {
                    const repoOpen = Boolean(ruleQuery.trim()) || !collapsedRepos[repo.repoKey]
                    const animateTree = filteredSecondaryRules.length <= 40
                    return <section key={repo.repoKey} className="overflow-hidden rounded-my-base border border-my-line">
                      <button
                        type="button"
                        aria-expanded={repoOpen}
                        onClick={() => setCollapsedRepos(prev => ({ ...prev, [repo.repoKey]: repoOpen }))}
                        className="flex w-full cursor-pointer items-center gap-2 bg-my-panel-header px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--my-bg-layer-transparent-hover)]"
                      >
                        <ChevronRight size={12} className="my-disclosure-chevron shrink-0 text-my-tertiary" data-open={repoOpen || undefined} />
                        <FolderGit2 size={13} className="shrink-0 text-my-icon-secondary" />
                        <span className="min-w-0 flex-1 truncate text-my-xs font-medium text-my-primary">{repo.repoLabel}</span>
                        <span className="text-my-xs tabular-nums text-my-tertiary">{repo.totalCount} 条</span>
                      </button>
                      <DisclosureGrid open={repoOpen} animated={animateTree} innerClassName="space-y-2 border-t border-my-line bg-my-panel px-2.5 py-1.5">
                        {repo.modules.map(mod => (
                          <div key={mod.moduleKey} className="space-y-1">
                            {!(repo.modules.length === 1 && mod.moduleKey === '__general__') && (
                              <p className="pt-1 text-my-xs font-medium text-my-tertiary">{mod.moduleLabel} · <span className="tabular-nums">{mod.items.length}</span></p>
                            )}
                            <div>{mod.items.map(renderRuleRow)}</div>
                          </div>
                        ))}
                      </DisclosureGrid>
                    </section>
                  })}</div>
                )}
              </div>
            </SummaryDisclosure>
          )}
        </div>}
        {selectedTemplate && <div className="flex flex-wrap items-center gap-2 text-my-xs text-my-secondary">
          <span className="min-w-0 flex-auto">{selectedTemplate.settings.kind === 'workflow-template' && selectedTemplate.settings.nodes.map(node => node.label).join(' → ')}</span>
          <Button size="sm" variant="ghost" disabled={commands.busy || previewing} onClick={() => void showRule(selectedTemplate, current?.template ?? undefined)}>比较流程正文</Button>
        </div>}
        {selectedTemplate?.settings.kind === 'workflow-template' && selectedTemplate.settings.execution &&
          <ExecutionDefinitionPreview definition={selectedTemplate.settings.execution} collaboration={!!selectedTemplate.settings.collaboration} />}
        {selectedTemplate?.settings.kind === 'workflow-template' && selectedTemplate.settings.collaboration && (
          <CollaborationPolicySummary
            policy={selectedTemplate.settings.collaboration}
            spaceId={spaceId}
            selection={{ taskId, taskCreatedAt, template: selectedTemplate, documents: selectedDocs }}
            previous={current?.template?.settings.kind === 'workflow-template' ? current.template.settings.collaboration : undefined}
          />
        )}
      </div>
      </SummaryDisclosure>}
      <DisclosureGrid mode="flow" open={previewing || !!preview}>
      <LazyStage layout="flow" loading={previewing} label="读取正文" animateOnlyAfterLoad>
      {comparison && !previewing && <div className="space-y-3 rounded-my-base border border-my-line p-3">
        <header className="flex items-center gap-2">
          <h4 className="min-w-0 flex-1 text-my-sm font-medium text-my-primary">{comparison.title}</h4>
          <Button size="sm" variant="ghost" onClick={() => setPreview(null)}>关闭比较</Button>
        </header>
        <div className="task-material-comparison">
          {[comparison.previous, comparison.selected].map((item, i) => item && <div key={i} className="min-w-0">
            <h5 className="mb-2 text-my-xs font-medium text-my-secondary">{item.title}</h5>
            <div className="my-scrollbar max-h-80 overflow-auto">
              <TeamMarkdown text={item.text} identity={`${workspaceKey}:${taskId}:${item.title}:${i}`} />
            </div>
          </div>)}
        </div>
        {comparison.withdrawal && <DocumentWithdrawal
          key={JSON.stringify([comparison.withdrawal.documentId, comparison.withdrawal.versionId])}
          locked={commands.locked}
          submitting={commands.activity?.action === 'withdrawDocument'}
          onWithdraw={reason => {
            if (preview?.withdrawal) void commands.submit({
              action: 'withdrawDocument', commandId: crypto.randomUUID(), expectedEpoch: inputs.epoch,
              expectedRevision: inputs.revision, spaceId, taskCreatedAt, ...preview.withdrawal, reason
            })
          }}
        />}
      </div>}
      </LazyStage>
      </DisclosureGrid>
      {quick && requiresWorkflowCodeDelivery({ template: selectedTemplate ?? null }) &&
        <p className="text-my-xs text-my-secondary">完成条件 · 代码交付、测试通过、验收通过</p>}
      {roleIssue && <p role="alert" className="text-my-xs text-my-warning-text">{roleIssue}</p>}
      {blockers.length > 0 && <div role="alert" className="space-y-1 text-my-xs text-my-warning-text">{blockers.map(blocker => <p key={blocker}>{blocker}</p>)}</div>}
      {stale && <div role="alert" className="space-y-2 text-my-xs text-my-warning-text">
        <p>任务依据已变化，你的选择仍保留。</p>
        {adoption?.brief.acceptanceCriteria.map((item, index) => <p key={index}>当前验收项 · {item}</p>)}
        <Button size="sm" variant="ghost" disabled={commands.busy} onClick={() => {
          setSelectionRevision(inputs.revision); setDraftSource(adoption?.brief.sourceDigest); setReview(false)
        }}>已比较，按当前修订继续选择</Button>
      </div>}
      {staleRequest && <p role="alert" className="text-my-xs text-my-warning-text">评审或采用依据已更新，请重新阅读原文。</p>}
      {mayAdopt && <div className="flex flex-wrap items-center gap-2">
        {quick ? <Button size="sm" variant="primary" disabled={blocked} aria-busy={adopting} onClick={() => void adopt()}><Check size={14} />确认需求</Button>
          : <Button id={reviewTriggerId} size="sm" variant="soft" aria-expanded={reviewOpen} aria-controls={reviewId}
            disabled={reviewOpen ? commands.busy : blocked} onClick={() => setReview(!reviewOpen)}>
            <ChevronRight size={14} className="my-disclosure-chevron" data-open={reviewOpen} aria-hidden="true" />
            预览本轮采用
          </Button>}
        {(edited.current || request || stale) && <Button size="sm" variant="ghost" disabled={commands.busy} onClick={() => { documents?.setRequest(null); void load(true) }}>{current ? '恢复当前采用' : '恢复建议'}</Button>}
        {adoptionMissing && <span className="text-my-xs text-my-warning-text">请选择必需的需求说明和规则。</span>}
      </div>}
      <DisclosureGrid mode="flow" open={reviewOpen} animated={selectedDocs.length + selectedRules.length + criteria.length <= 40}>
      <div id={reviewId} aria-label="确认本轮采用" className="space-y-3 rounded-my-base border border-my-line bg-my-panel p-3">
        <h4 className="text-my-sm font-medium text-my-primary">{approving ? `批准 v${selectedView?.selected.number} 并采用` : '确认本轮依据'}</h4>
        <TaskAdoptionReview inputs={inputs} documents={selectedDocs} rules={selectedRules} template={selectedTemplate} criteria={criteria} impact={impact} />
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="primary" disabled={blocked} aria-busy={adopting} onClick={() => void adopt()}><Check size={14} />{approving ? '批准并采用' : '确认本轮采用'}</Button>
          <Button size="sm" variant="ghost" disabled={commands.busy} onClick={() => {
            setReview(false)
            document.getElementById(reviewTriggerId)?.focus({ preventScroll: true })
          }}>取消</Button>
          {adopting && <GovernanceActivity label="提交中" />}
        </div>
      </div>
      </DisclosureGrid>
      {current && <SummaryDisclosure summary="当前输入回执"><p className="break-all">{current.bundleId}</p><code className="break-all">{current.digest}</code><p className="mt-1">采纳人 {current.adoptedBy} · {new Date(current.adoptedAt).toLocaleString()}</p></SummaryDisclosure>}
    </div>}
    </LazyStage>
    <GovernanceRecovery commands={commands} />
  </section>
}

function DocumentWithdrawal({ locked, submitting, onWithdraw }: {
  locked: boolean
  submitting: boolean
  onWithdraw(reason: string): void
}): JSX.Element {
  const [reason, setReason] = useState('')
  return <SummaryDisclosure className="border-t border-my-line pt-3 text-my-xs text-my-secondary" summary="撤回该版批准并要求重审">
    <div className="space-y-2">
      {/* craft-ok: risk task-inputs.ts 对已撤回批准的文档阻断本轮执行并要求重审 */}
      <p>撤回后，后续执行需要重新审阅。</p>
      <textarea className={textareaClass} aria-label="文档批准撤回原因" maxLength={2000} placeholder="撤回原因" value={reason}
        disabled={submitting} onChange={event => setReason(event.target.value)} />
      <Button size="sm" variant="danger" disabled={locked || !reason.trim()} aria-busy={submitting}
        onClick={() => onWithdraw(reason)}>确认撤回批准</Button>
    </div>
  </SummaryDisclosure>
}

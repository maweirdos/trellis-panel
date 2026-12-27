import { ChevronRight, Search } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { Select } from '@/components/Select'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { IntegrationMappingEditor, IntegrationSyncSteps, type IntegrationMappingRow } from '@/my/pages/integrations/IntegrationSections'
import { Button, Checkbox, DisclosureGrid, LoadingState, Segmented, Tabs, useRetainedValue } from '@/my/ui'
import { useInteractionGuard } from '@/utils/interaction-scope'
import { gitlabMappingSchema, type GitlabBinding, type GitlabField, type GitlabInput, type GitlabOutput, type GitlabProject, type GitlabUser } from '@shared/gitlab-integration'

function GitlabPlanDisclosure({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  const [open, setOpen] = useState(false)
  return <div className="text-my-sm">
    <button type="button" className="my-item-title inline-flex items-center gap-1 transition-colors hover:text-my-primary" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
      <ChevronRight size={13} className="my-disclosure-chevron" data-open={open} />
      <span>{label}</span>
    </button>
    <DisclosureGrid open={open}><div className="mt-3 space-y-4">{children}</div></DisclosureGrid>
  </div>
}

type Snapshot = GitlabOutput<'snapshot'>
export interface PlanEditorProps {
  initial?: GitlabBinding
  snapshot: Snapshot
  projects: GitlabProject[]
  members: GitlabUser[]
  busy: boolean
  query: string
  setQuery: (value: string) => void
  search: () => void
  searched: boolean
  moreProjects: boolean
  loadMoreProjects: () => void
  moreMembers: boolean
  loadMoreMembers: () => void
  membersBusy: boolean
  membersError: string | null
  loadMembers: (projectId: string) => void
  dirtyChange: (dirty: boolean) => void
  save: (draft: Omit<GitlabInput<'savePlan'>, 'expectedRoot' | 'connectionId' | 'connectionRevision'>) => void
  close: () => void
}
const fields: { id: GitlabField; label: string }[] = [{ id: 'title', label: '标题' }, { id: 'description', label: '描述' }, { id: 'state', label: 'Issue 状态' }, { id: 'labels', label: '标签' }, { id: 'assignees', label: '负责人' }]
export function GitlabPlanEditor({ initial, snapshot, projects, members, busy, query, setQuery, search, searched, moreProjects, loadMoreProjects, moreMembers, loadMoreMembers, membersBusy, membersError, loadMembers, dirtyChange, save, close }: PlanEditorProps): JSX.Element {
  const [step, setStep] = useState(0)
  const [tab, setTab] = useState<'settings' | 'members' | 'statuses'>('settings')
  const [project, setProject] = useState<GitlabProject | undefined>(initial?.project)
  const [direction, setDirection] = useState<'inbound' | 'bidirectional'>(initial?.plan.direction ?? 'inbound')
  const [transport, setTransport] = useState<'polling' | 'webhook'>(initial?.plan.transport === 'webhook' ? 'webhook' : 'polling')
  const [selected, setSelected] = useState<GitlabField[]>(initial?.mapping.fields ?? ['title', 'description', 'labels'])
  const [statusRows, setStatusRows] = useState<IntegrationMappingRow[]>(initial?.mapping.statuses.map((s) => ({ id: s.remote, source: s.remote, target: s.local })) ?? [])
  const [memberRows, setMemberRows] = useState<IntegrationMappingRow[]>(initial?.mapping.members.map((m) => ({ id: m.remote, source: m.remote, target: m.local })) ?? [])
  const [comments, setComments] = useState(initial?.mapping.comments ?? false)
  const [history, setHistory] = useState(initial?.history ?? false)
  const [createMissing, setCreateMissing] = useState(initial?.createMissing ?? true)
  const canInteract = useInteractionGuard()
  const projectId = project?.id
  useEffect(() => { if (projectId) loadMembers(projectId) }, [projectId, loadMembers])
  const mapping = { revision: (initial?.mapping.revision ?? 0) + 1, fields: selected, statuses: selected.includes('state') ? statusRows.map((r) => ({ remote: r.source, local: r.target })) : [], members: selected.includes('assignees') ? memberRows.map((r) => ({ remote: r.source, local: r.target })) : [], comments }
  const checked = gitlabMappingSchema.safeParse(mapping)
  const issue = (initial || step > 0) && !checked.success ? checked.error.issues[0] : null
  const validation = useRetainedValue(issue && {
    diagnostic: issue.message,
    title: issue.path[0] === 'fields' ? '至少选择一个同步字段'
      : issue.path[0] === 'members' ? '请补全成员映射'
      : issue.path[0] === 'statuses' || (selected.includes('state') && statusRows.length !== 2)
        ? '请为 opened 和 closed 分别指定不同的本地状态'
        : '映射重复，请检查来源和目标'
  })
  const fingerprint = JSON.stringify({ projectId, direction, transport, selected, statusRows, memberRows, comments, history, createMissing })
  const baseline = useRef(fingerprint)
  const dirty = fingerprint !== baseline.current
  useLayoutEffect(() => { dirtyChange(dirty) }, [dirty, dirtyChange])
  // A saved mapping may name members beyond the current page. Preserve their numeric identities.
  const unknownMemberIds = [...new Set(memberRows.map((row) => row.source).filter((source) => source && !members.some((m) => m.id === source)))]
  const memberOptions = [...members.map((m) => ({ value: m.id, label: `${m.name} (@${m.username})` })), ...unknownMemberIds.map((id) => ({ value: id, label: `GitLab 用户 ${id}` }))]
  const toggleField = (field: GitlabField, enabled: boolean) => setSelected((old) => enabled ? [...old.filter((v) => v !== field), field] : old.filter((v) => v !== field))
  const canSave = Boolean(project?.issuesEnabled && checked.success)
  const stepValid = step === 0 ? Boolean(project?.issuesEnabled) : step === 1 || step === 2 ? checked.success : canSave
  const showStatuses = initial ? tab === 'statuses' : step === 1
  const showMembers = initial ? tab === 'members' : step === 2
  const showOptions = initial ? tab === 'settings' : step === 3
  const showProject = initial ? tab === 'settings' : step === 0
  function submit(): void {
    if (busy || !canInteract()) return
    if (!initial && step < 4) { if (stepValid) setStep((value) => value + 1); return }
    if (checked.success && project?.issuesEnabled) save({ ...(initial ? { bindingId: initial.plan.id, bindingRevision: initial.plan.source.bindingRevision } : {}), projectId: project.id, direction, transport, mapping: checked.data, createMissing, history })
  }
  return <form className="space-y-6" onSubmit={(event) => { event.preventDefault(); if (!initial && step === 0) { if (!busy && canInteract()) search() } else submit() }}>
    {initial ? (
      <fieldset disabled={busy} className="border-b border-my-line pb-3">
        <Tabs
          ariaLabel="同步设置"
          tabs={[{ id: 'settings', label: '设置' }, { id: 'members', label: '成员' }, { id: 'statuses', label: '状态' }]}
          active={tab}
          onChange={setTab}
        />
      </fieldset>
    ) : <IntegrationSyncSteps step={step + 1} />}
    {showProject && <div className="my-subview-stage space-y-5">
      {initial ? <label className="block space-y-2"><span className="my-item-title">GitLab 项目</span><input className="my-input w-full" value={project?.path ?? ''} readOnly /></label> : <>
        <div className="flex gap-2"><input aria-label="搜索 GitLab 项目" className="my-input min-w-0 flex-1" value={query} maxLength={200} onChange={(e) => setQuery(e.target.value)} placeholder="项目名称或路径" disabled={busy} /><Button size="sm" disabled={busy} onClick={search}><Search size={14} />搜索</Button></div>
        <div role="group" aria-label="来源项目" className="space-y-2">{projects.map((item) => {
          const linked = snapshot.bindings.some((b) => b.project.id === item.id)
          return <button key={item.id} type="button" disabled={busy || !item.issuesEnabled || linked} aria-pressed={project?.id === item.id} className={`gitlab-project-choice flex w-full items-center justify-between gap-3 rounded-my-base border p-3 text-left text-my-sm ${project?.id === item.id ? 'border-my-line-accent bg-my-layer-2' : 'border-my-line'} disabled:opacity-50`} onClick={() => { setProject(item); if (item.id !== project?.id) setMemberRows([]) }}><span className="my-item-title min-w-0 break-words">{item.path}</span><span className="my-item-description min-w-[4em] shrink-0 text-right">{!item.issuesEnabled ? '未启用 Issues' : linked ? '已创建同步' : project?.id === item.id ? '已选择' : '选择'}</span></button>
        })}</div>
        {searched && !projects.length && !busy && <p role="status" className="text-my-sm text-my-tertiary">未找到可访问的项目，请更换关键词。</p>}
        {moreProjects && <Button size="sm" variant="ghost" disabled={busy} onClick={loadMoreProjects}>加载更多项目</Button>}
      </>}
      <p className="text-my-sm text-my-secondary">目标：当前项目</p>
      <fieldset disabled={busy} className="space-y-2">
        <legend className="my-item-title mb-2">同步方向</legend>
        <Segmented value={direction} ariaLabel="同步方向" className="integration-auth-methods">
          {([{ value: 'inbound', label: 'GitLab → 当前项目' }, { value: 'bidirectional', label: '双向同步' }] as const).map((option) => (
            <button key={option.value} type="button" aria-pressed={direction === option.value} className="my-segment my-segment-label" onClick={() => setDirection(option.value)}>
              {option.label}
            </button>
          ))}
        </Segmented>
        <DisclosureGrid open={direction === 'bidirectional'}>
          {/* craft-ok: risk 开启双向同步前说明写回范围及 GitLab 授权要求 */}
          <p className="text-my-sm text-my-warning-text">双向同步会将映射字段写回 GitLab，需要已验证的 api 权限。</p>
        </DisclosureGrid>
      </fieldset>
    </div>}
    {showStatuses && <div className="my-subview-stage space-y-5">
      <label className="my-item-title flex items-center gap-2"><Checkbox checked={selected.includes('state')} disabled={busy} onChange={(checked) => toggleField('state', checked)} />同步 Issue 状态</label>
      <DisclosureGrid open={selected.includes('state')} animated={statusRows.length <= 40}>
        <IntegrationMappingEditor label="状态映射" rows={statusRows} onChange={setStatusRows} sourceOptions={[{ value: 'opened', label: 'opened' }, { value: 'closed', label: 'closed' }]} targets={snapshot.localStatuses.map((s) => ({ value: s.id, label: s.name }))} disabled={busy} />
      </DisclosureGrid>
    </div>}
    {showMembers && <div className="my-subview-stage space-y-5">
      <label className="my-item-title flex items-center gap-2"><Checkbox checked={selected.includes('assignees')} disabled={busy} onChange={(checked) => toggleField('assignees', checked)} />映射 GitLab 负责人</label>
      {membersBusy && <LoadingState delayed layout="inline" size="sm" label="正在读取项目成员…" />}
      {membersError && (
        <FeedbackNotice
          variant="bar-compact"
          title="读取项目成员失败"
          description={membersError}
          actions={<Button size="sm" disabled={busy || membersBusy} onClick={() => { if (projectId) loadMembers(projectId) }}>重新读取成员</Button>}
        />
      )}
      <DisclosureGrid open={selected.includes('assignees')} animated={memberRows.length <= 40} innerClassName="space-y-3">
        <IntegrationMappingEditor label="成员映射" rows={memberRows} onChange={setMemberRows} sourceOptions={memberOptions} targets={snapshot.localMembers.map((m) => ({ value: m.id, label: m.name }))} disabled={busy || membersBusy} />
        {moreMembers && <Button size="sm" variant="ghost" disabled={busy || membersBusy} onClick={loadMoreMembers}>加载更多项目成员</Button>}
      </DisclosureGrid>
    </div>}
    {showOptions && <div className="my-subview-stage space-y-5">
      <fieldset disabled={busy} className="space-y-2"><legend className="my-item-title mb-2">同步字段</legend><div className="flex flex-wrap gap-x-5 gap-y-3">{fields.filter((field) => field.id !== 'state' && field.id !== 'assignees').map((field) => <label key={field.id} className="my-item-title flex items-center gap-2"><Checkbox checked={selected.includes(field.id)} onChange={(checked) => toggleField(field.id, checked)} />{field.label}</label>)}</div></fieldset>
      <div className="space-y-3">{([{ label: '为未关联的 Issue 创建本地任务', value: createMissing, set: setCreateMissing }, { label: '同步 GitLab 评论', value: comments, set: setComments }, { label: '包含已有 Issue 的评论历史', value: history, set: setHistory }]).map((option) => <label key={option.label} className="my-item-title flex items-center gap-2"><Checkbox checked={option.value} disabled={busy} onChange={option.set} />{option.label}</label>)}</div>
      <GitlabPlanDisclosure label="接收方式"><Select ariaLabel="接收方式" value={transport} onChange={(value) => setTransport(value === 'webhook' ? 'webhook' : 'polling')} options={[{ value: 'polling', label: '定时同步' }, ...((snapshot.receiverAvailable || transport === 'webhook') ? [{ value: 'webhook', label: snapshot.receiverAvailable ? 'Webhook + 定时追赶' : 'Webhook（接收端不可用）' }] : [])]} disabled={busy} />{transport === 'webhook' && <p className="text-my-xs text-my-secondary">保存不会注册 Webhook，需在同步详情中再次确认。</p>}</GitlabPlanDisclosure>
    </div>}
    {!initial && step === 4 && <div className="my-subview-stage space-y-5">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-3 text-my-sm">
        <dt className="text-my-tertiary">GitLab 项目</dt><dd className="break-words">{project?.path}</dd>
        <dt className="text-my-tertiary">目标</dt><dd>当前项目</dd>
        <dt className="text-my-tertiary">同步方向</dt><dd>{direction === 'inbound' ? 'GitLab → 当前项目' : '双向同步'}</dd>
        <dt className="text-my-tertiary">同步字段</dt><dd>{fields.filter((field) => selected.includes(field.id)).map((field) => field.label).join('、')}</dd>
        <dt className="text-my-tertiary">状态映射</dt><dd>{mapping.statuses.length} 项</dd>
        <dt className="text-my-tertiary">成员映射</dt><dd>{mapping.members.length} 项</dd>
        <dt className="text-my-tertiary">评论</dt><dd>{comments ? '同步' : '不同步'}{history ? ' · 包含历史' : ''}</dd>
        <dt className="text-my-tertiary">接收方式</dt><dd>{transport === 'webhook' ? 'Webhook + 定时追赶' : '定时同步'}</dd>
        <dt className="text-my-tertiary">保存后</dt><dd>保持暂停</dd>
        <dt className="text-my-tertiary">历史 Issue</dt><dd>单独导入</dd>
        {selected.includes('description') && <><dt className="text-my-tertiary">本地已编辑的 PRD</dt><dd>保留</dd></>}
      </dl>
      {direction === 'bidirectional' && <p className="text-my-sm text-my-warning-text">启用后允许将所选字段写回 GitLab。当前权限：{snapshot.permission?.write === 'granted' ? '已验证' : '未获得写入授权'}。</p>}
    </div>}
    <DisclosureGrid open={Boolean(issue)}>
      {validation && <FeedbackNotice variant="inline" tone="warning" title={validation.title} diagnostic={validation.diagnostic} />}
    </DisclosureGrid>
    <div className="flex flex-wrap justify-end gap-2 border-t border-my-line pt-4">
      <Button size="sm" variant="ghost" disabled={busy} onClick={close}>{initial && dirty ? '放弃修改' : '取消'}</Button>
      {!initial && step > 0 && <Button size="sm" disabled={busy} onClick={() => setStep((value) => value - 1)}>上一步</Button>}
      <Button size="sm" variant="primary" disabled={busy || (initial || step === 4 ? !canSave : !stepValid)} onClick={submit}>{initial || step === 4 ? '保存同步' : '下一步'}</Button>
    </div>
  </form>
}

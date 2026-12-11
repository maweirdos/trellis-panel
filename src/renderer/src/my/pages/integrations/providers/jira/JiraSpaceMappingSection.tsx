import { useEffect, useMemo, useState, type JSX } from 'react'
import { clsx } from 'clsx'
import { ArrowUpRight, ChevronRight, Layers, Plus, RotateCcw } from 'lucide-react'
import type { CruxSpace } from '@shared/crux'
import { hasExternalWorkApi, type ExternalWorkProject } from '@shared/external-work'
import { api, hasIpc } from '../../../../../api'
import { Select } from '../../../../../components/Select'
import { useApp } from '../../../../../store'
import {
  DEFAULT_JIRA_MILESTONES,
  useCollaborationPlatform,
  type JiraMilestoneMapping,
  type SpaceJiraMapping
} from '../../../../../crux/collaboration-platform-store'
import { useCrux } from '../../../../../crux/store'
import { useExternalWorkSources } from '../../../../../external-work/useExternalWorkSources'
import { splitRuleTokens } from '../../../../../external-work/jira-space-routing'
import { Button, DisclosureGrid, Switch } from '../../../../ui'

function summarizeSpaceMapping(mapping: SpaceJiraMapping): string {
  if (!mapping.enabled) return '未启用'
  const parts: string[] = []
  const projects = splitRuleTokens(mapping.projectKeys)
  const components = splitRuleTokens(mapping.componentKeywords)
  const labels = splitRuleTokens(mapping.labelKeywords)
  if (projects.length > 0) parts.push(`项目 ${projects.join(' / ')}`)
  else parts.push('全部项目')
  if (components.length > 0) parts.push(`组件 ${components.join(' / ')}`)
  if (labels.length > 0) parts.push(`标签 ${labels.join(' / ')}`)
  if (mapping.overrideMilestones) parts.push('自定义状态映射')
  return parts.join(' · ')
}

function useAvailableJiraProjects(connectionId?: string): ExternalWorkProject[] {
  const { sources } = useExternalWorkSources()
  const [projects, setProjects] = useState<ExternalWorkProject[]>([])

  const targetSource = useMemo(() => {
    const jiraSources = sources.filter((s) => s.scope.providerId === 'jira')
    if (connectionId) {
      return jiraSources.find((s) => s.scope.connectionId === connectionId) ?? jiraSources[0] ?? null
    }
    return jiraSources[0] ?? null
  }, [connectionId, sources])

  useEffect(() => {
    if (!targetSource || !hasIpc || !hasExternalWorkApi(api.externalWork)) {
      setProjects([])
      return
    }
    let cancelled = false
    void api.externalWork.projects(targetSource.scope).then((res) => {
      if (!cancelled && res.ok) {
        setProjects(res.data.projects)
      }
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [targetSource])

  return projects
}

interface SpaceJiraMappingFormProps {
  space: CruxSpace
  disabled?: boolean
  projects: readonly ExternalWorkProject[]
}

/** 单空间 Jira 映射表单：被「应用集成 → Jira」和「空间设置」共同复用，保证单一数据源双向同步。 */
export function SpaceJiraMappingForm({
  space,
  disabled = false,
  projects
}: SpaceJiraMappingFormProps): JSX.Element {
  const { sources } = useExternalWorkSources()
  const jiraSources = useMemo(
    () => sources.filter((s) => s.scope.providerId === 'jira'),
    [sources]
  )
  const jiraGlobalDefaults = useCollaborationPlatform((s) => s.jiraGlobalDefaults)
  const spaceSettings = useCollaborationPlatform((s) => s.spaceSettings[space.id])
  const updateSpaceJiraMapping = useCollaborationPlatform((s) => s.updateSpaceJiraMapping)

  const mapping = useMemo<SpaceJiraMapping>(() => {
    const raw = spaceSettings?.jiraMapping
    return {
      enabled: raw?.enabled ?? false,
      connectionId: raw?.connectionId,
      projectKeys: raw?.projectKeys ?? '',
      componentKeywords: raw?.componentKeywords ?? '',
      labelKeywords: raw?.labelKeywords ?? '',
      extraJql: raw?.extraJql ?? '',
      overrideMilestones: raw?.overrideMilestones ?? false,
      milestones: raw?.milestones ?? { ...jiraGlobalDefaults.milestones },
      autoPromoteOnImplement: raw?.autoPromoteOnImplement,
      autoReopenOnBounce: raw?.autoReopenOnBounce
    }
  }, [jiraGlobalDefaults.milestones, spaceSettings?.jiraMapping])

  const activeProjects = useMemo(() => splitRuleTokens(mapping.projectKeys), [mapping.projectKeys])
  const effectiveMilestones = mapping.milestones ?? jiraGlobalDefaults.milestones

  const toggleProjectKey = (projectKey: string): void => {
    if (disabled) return
    const exists = activeProjects.some((k) => k.toLowerCase() === projectKey.toLowerCase())
    const next = exists
      ? activeProjects.filter((k) => k.toLowerCase() !== projectKey.toLowerCase())
      : [...activeProjects, projectKey]
    updateSpaceJiraMapping(space.id, { enabled: true, projectKeys: next.join(', ') })
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="my-item-title">启用该空间的 Jira 归属与自动路由</p>
          <p className="my-item-description">
            开启后，在「我的任务 → Jira」中点击开始开发时，符合下方规则的工单会自动落入「{space.name}」。
          </p>
        </div>
        <Switch
          label={`启用 ${space.name} 的 Jira 归属`}
          checked={mapping.enabled}
          disabled={disabled}
          onChange={(enabled) => updateSpaceJiraMapping(space.id, { enabled })}
        />
      </div>

      {mapping.enabled && (
        <div className="space-y-3 border-t border-my-line pt-3">
          {jiraSources.length > 1 && (
            <div className="space-y-1">
              <span className="my-item-title block">指定 Jira 实例</span>
              <Select
                ariaLabel={`${space.name} 关联的 Jira 实例`}
                className="w-full"
                disabled={disabled}
                value={mapping.connectionId ?? ''}
                onChange={(value) => updateSpaceJiraMapping(space.id, { connectionId: value || undefined })}
                options={[
                  { value: '', label: '匹配任意已启用的 Jira 实例' },
                  ...jiraSources.map((src) => ({
                    value: src.scope.connectionId,
                    label: `${src.connection.name}（${src.hostLabel}）`
                  }))
                ]}
              />
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="my-item-title block">Jira 项目 Key</span>
              <input
                type="text"
                disabled={disabled}
                className="my-input w-full"
                value={mapping.projectKeys}
                onChange={(e) => updateSpaceJiraMapping(space.id, { projectKeys: e.target.value })}
                placeholder="如 HONSKY（留空表示匹配全部项目，多个用逗号分隔）"
                aria-label={`${space.name} 匹配的 Jira 项目 Key`}
              />
              {projects.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 pt-1">
                  {projects.slice(0, 8).map((proj) => {
                    const selected = activeProjects.some((k) => k.toLowerCase() === proj.key.toLowerCase())
                    return (
                      <button
                        key={proj.id}
                        type="button"
                        disabled={disabled}
                        onClick={() => toggleProjectKey(proj.key)}
                        className={clsx(
                          'my-chip cursor-pointer border transition-colors',
                          selected
                            ? 'border-my-line-strong bg-my-navigation-selected text-my-primary'
                            : 'border-my-line text-my-secondary hover:text-my-primary'
                        )}
                        title={`${proj.key} · ${proj.name}`}
                      >
                        <Plus size={10} className={clsx('mr-0.5 inline transition-transform', selected && 'rotate-45')} aria-hidden="true" />
                        <span className="font-mono">{proj.key}</span>
                      </button>
                    )
                  })}
                </div>
              )}
            </label>

            <label className="block space-y-1">
              <span className="my-item-title block">组件关键词（Component，选填）</span>
              <input
                type="text"
                disabled={disabled}
                className="my-input w-full"
                value={mapping.componentKeywords}
                onChange={(e) => updateSpaceJiraMapping(space.id, { componentKeywords: e.target.value })}
                placeholder="如 门诊, 收费（多空间共用一个 Jira 项目时用来分流）"
                aria-label={`${space.name} 匹配的 Jira 组件关键词`}
              />
              <span className="my-item-description block">多空间拆分同一个大项目时推荐填写，精准命中优先于宽泛匹配。</span>
            </label>

            <label className="block space-y-1">
              <span className="my-item-title block">标签关键词（Label，选填）</span>
              <input
                type="text"
                disabled={disabled}
                className="my-input w-full"
                value={mapping.labelKeywords}
                onChange={(e) => updateSpaceJiraMapping(space.id, { labelKeywords: e.target.value })}
                placeholder="如 frontend, his-v3（多个用逗号分隔）"
                aria-label={`${space.name} 匹配的 Jira 标签关键词`}
              />
            </label>

            <label className="block space-y-1">
              <span className="my-item-title block">附加 JQL 条件（选填）</span>
              <input
                type="text"
                disabled={disabled}
                className="my-input w-full font-mono text-my-xs"
                value={mapping.extraJql}
                onChange={(e) => updateSpaceJiraMapping(space.id, { extraJql: e.target.value })}
                placeholder='如 issuetype in ("需求", "缺陷")'
                aria-label={`${space.name} 附加 JQL 条件`}
              />
              <span className="my-item-description block">在「迭代 → 从 Jira 版本拉取」时自动附加此条件。</span>
            </label>
          </div>

          <div className="space-y-2 border-t border-my-line pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="my-item-title">单独覆写 3 里程碑状态映射</p>
                <p className="my-item-description">
                  {mapping.overrideMilestones
                    ? '当前使用此空间专属状态关键词，不再跟随全局默认。'
                    : '未开启时自动继承「全局 Jira 联动默认设置」中的 3 里程碑规则。'}
                </p>
              </div>
              <Switch
                label={`${space.name} 单独覆写状态映射`}
                checked={Boolean(mapping.overrideMilestones)}
                disabled={disabled}
                onChange={(overrideMilestones) =>
                  updateSpaceJiraMapping(space.id, {
                    overrideMilestones,
                    ...(overrideMilestones && !spaceSettings?.jiraMapping?.milestones
                      ? { milestones: { ...jiraGlobalDefaults.milestones } }
                      : {})
                  })
                }
              />
            </div>

            <DisclosureGrid open={Boolean(mapping.overrideMilestones)}>
              <div className="grid grid-cols-1 gap-2.5 pt-2 sm:grid-cols-3">
                <label className="block space-y-1">
                  <span className="text-my-xs text-my-secondary">待处理（Todo）</span>
                  <input
                    type="text"
                    disabled={disabled}
                    className="my-input w-full"
                    value={effectiveMilestones.todoKeywords}
                    onChange={(e) => updateSpaceJiraMapping(space.id, { milestones: { todoKeywords: e.target.value } })}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-my-xs text-my-secondary">进行中（In Progress）</span>
                  <input
                    type="text"
                    disabled={disabled}
                    className="my-input w-full"
                    value={effectiveMilestones.inProgressKeywords}
                    onChange={(e) => updateSpaceJiraMapping(space.id, { milestones: { inProgressKeywords: e.target.value } })}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-my-xs text-my-secondary">待验收（In Review）</span>
                  <input
                    type="text"
                    disabled={disabled}
                    className="my-input w-full"
                    value={effectiveMilestones.reviewKeywords}
                    onChange={(e) => updateSpaceJiraMapping(space.id, { milestones: { reviewKeywords: e.target.value } })}
                  />
                </label>
              </div>
            </DisclosureGrid>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * 供「应用集成 → Jira」内部使用的双层配置块（致敬 HiFox 全局默认 + 各空间同源折叠配置）：
 * 上半区：全局 Jira 联动默认规则
 * 下半区：各空间 Jira 映射（折叠卡片，内容同空间设置页，实时同步）
 */
export function JiraGlobalAndSpacesMapping({
  connectionId
}: {
  connectionId?: string
}): JSX.Element {
  const snapshot = useCrux((s) => s.snapshot)
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const bootstrapCrux = useCrux((s) => s.bootstrap)
  const jiraGlobalDefaults = useCollaborationPlatform((s) => s.jiraGlobalDefaults)
  const updateJiraGlobalDefaults = useCollaborationPlatform((s) => s.updateJiraGlobalDefaults)
  const spaceSettings = useCollaborationPlatform((s) => s.spaceSettings)
  const updateSpaceJiraMapping = useCollaborationPlatform((s) => s.updateSpaceJiraMapping)
  const projects = useAvailableJiraProjects(connectionId)

  const [milestonesOpen, setMilestonesOpen] = useState(false)
  const [expandedSpaceIds, setExpandedSpaceIds] = useState<Record<string, boolean>>({})

  useEffect(() => {
    if (!snapshot) void bootstrapCrux()
  }, [bootstrapCrux, snapshot])

  const activeSpaces = useMemo(
    () => (snapshot?.spaces ?? []).filter((sp) => !sp.archived),
    [snapshot?.spaces]
  )

  // 默认自动展开第一个已启用的空间（或当前空间），便于首次进入一眼看清怎么配
  useEffect(() => {
    if (activeSpaces.length === 0) return
    setExpandedSpaceIds((prev) => {
      if (Object.keys(prev).length > 0) return prev
      const firstEnabled = activeSpaces.find((sp) => spaceSettings[sp.id]?.jiraMapping?.enabled)
      const target = firstEnabled ?? activeSpaces.find((sp) => sp.id === currentSpaceId) ?? activeSpaces[0]
      return target ? { [target.id]: true } : prev
    })
  }, [activeSpaces, currentSpaceId, spaceSettings])

  const toggleExpanded = (spaceId: string): void => {
    setExpandedSpaceIds((prev) => ({ ...prev, [spaceId]: !prev[spaceId] }))
  }

  const resetDefaultMilestones = (): void => {
    updateJiraGlobalDefaults({ milestones: { ...DEFAULT_JIRA_MILESTONES } })
  }

  const updateMilestoneField = (key: keyof JiraMilestoneMapping, value: string): void => {
    updateJiraGlobalDefaults({ milestones: { [key]: value } })
  }

  return (
    <div className="space-y-5">
      {/* 上半区：全局 Jira 联动默认设置 */}
      <section aria-label="全局 Jira 联动默认设置" className="integration-section rounded-my-base border border-my-line bg-my-surface-1">
        <div className="px-5 py-4">
          <h3 className="text-my-sm font-medium text-my-primary">全局 Jira 联动设置</h3>
          <p className="my-item-description mt-1">
            组织/本机默认的 Jira 联动与状态对齐规则；各空间未单独覆写时自动继承这里的值。
          </p>
        </div>
        <div className="divide-y divide-my-line border-t border-my-line px-5">
          <div className="flex items-center justify-between gap-4 py-3.5">
            <div className="min-w-0">
              <p className="my-item-title">开始开发时自动升格为空间任务（方案 C+）</p>
              <p className="my-item-description">
                仅在点击「开始开发」或以编码实现意图启动工作区时自动纳入对应空间；只读排查分析绝不创建任务。
              </p>
            </div>
            <Switch
              label="开始开发时自动升格为空间任务"
              checked={jiraGlobalDefaults.autoPromoteOnImplement}
              onChange={(autoPromoteOnImplement) => updateJiraGlobalDefaults({ autoPromoteOnImplement })}
            />
          </div>

          <div className="flex items-center justify-between gap-4 py-3.5">
            <div className="min-w-0">
              <p className="my-item-title">活跃关联任务轻量保鲜</p>
              <p className="my-item-description">
                仅定期轻刷已升格且未关闭的活跃任务状态与最新评论，及时感知测试打回，不拉取无关历史工单。
              </p>
            </div>
            <Switch
              label="活跃关联任务轻量保鲜"
              checked={jiraGlobalDefaults.watchActiveIssues}
              onChange={(watchActiveIssues) => updateJiraGlobalDefaults({ watchActiveIssues })}
            />
          </div>

          <div className="flex items-center justify-between gap-4 py-3.5">
            <div className="min-w-0">
              <p className="my-item-title">测试在 Jira 打回时自动回流进行中</p>
              <p className="my-item-description">
                检测到已提测工单在 Jira 重新打开或回退时，自动把对应空间任务状态恢复为「进行中」并提醒。
              </p>
            </div>
            <Switch
              label="测试在 Jira 打回时自动回流进行中"
              checked={jiraGlobalDefaults.autoReopenOnBounce}
              onChange={(autoReopenOnBounce) => updateJiraGlobalDefaults({ autoReopenOnBounce })}
            />
          </div>

          <div className="py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                aria-expanded={milestonesOpen}
                onClick={() => setMilestonesOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 text-left text-my-sm text-my-primary hover:text-my-primary"
              >
                <ChevronRight size={14} className={clsx('shrink-0 text-my-icon-secondary transition-transform duration-150', milestonesOpen && 'rotate-90')} />
                <span className="my-item-title">默认 3 里程碑状态映射</span>
                <span className="text-my-xs text-my-tertiary">（待处理 / 进行中 / 待验收）</span>
              </button>
              {milestonesOpen && (
                <Button size="sm" variant="ghost" onClick={resetDefaultMilestones}>
                  <RotateCcw size={12} />
                  <span>恢复默认</span>
                </Button>
              )}
            </div>
            <DisclosureGrid open={milestonesOpen}>
              <div className="grid grid-cols-1 gap-3 pt-3 sm:grid-cols-3">
                <label className="block space-y-1">
                  <span className="text-my-xs text-my-secondary">待处理（Todo）关键词</span>
                  <input
                    type="text"
                    className="my-input w-full"
                    value={jiraGlobalDefaults.milestones.todoKeywords}
                    onChange={(e) => updateMilestoneField('todoKeywords', e.target.value)}
                    aria-label="全局待处理状态关键词"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-my-xs text-my-secondary">进行中（In Progress）关键词</span>
                  <input
                    type="text"
                    className="my-input w-full"
                    value={jiraGlobalDefaults.milestones.inProgressKeywords}
                    onChange={(e) => updateMilestoneField('inProgressKeywords', e.target.value)}
                    aria-label="全局进行中状态关键词"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-my-xs text-my-secondary">待验收（In Review）关键词</span>
                  <input
                    type="text"
                    className="my-input w-full"
                    value={jiraGlobalDefaults.milestones.reviewKeywords}
                    onChange={(e) => updateMilestoneField('reviewKeywords', e.target.value)}
                    aria-label="全局待验收状态关键词"
                  />
                </label>
              </div>
            </DisclosureGrid>
          </div>
        </div>
      </section>

      {/* 下半区：各空间 Jira 映射（折叠卡片，内容同空间设置页） */}
      <section aria-label="各空间 Jira 映射与归属" className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2 px-0.5">
          <div>
            <h3 className="text-my-sm font-medium text-my-primary">各空间 Jira 映射与归属</h3>
            <p className="my-item-description mt-0.5">
              「我的空间」各自的 Jira 匹配范围与状态覆写，内容同空间设置页，修改实时同步。
            </p>
          </div>
          <span className="text-my-xs tabular-nums text-my-tertiary">
            已启用 {activeSpaces.filter((sp) => spaceSettings[sp.id]?.jiraMapping?.enabled).length} / {activeSpaces.length} 个空间
          </span>
        </div>

        {activeSpaces.length === 0 ? (
          <div className="rounded-my-base border border-my-line bg-my-surface-1 px-5 py-4 text-my-xs text-my-tertiary">
            当前暂无可见空间，可先在「工作台 → 空间设置」中创建空间后再配置 Jira 归属规则。
          </div>
        ) : (
          <div className="space-y-2.5">
            {activeSpaces.map((sp) => {
              const raw = spaceSettings[sp.id]?.jiraMapping
              const mapping: SpaceJiraMapping = {
                enabled: raw?.enabled ?? false,
                connectionId: raw?.connectionId,
                projectKeys: raw?.projectKeys ?? '',
                componentKeywords: raw?.componentKeywords ?? '',
                labelKeywords: raw?.labelKeywords ?? '',
                extraJql: raw?.extraJql ?? '',
                overrideMilestones: raw?.overrideMilestones ?? false,
                milestones: raw?.milestones
              }
              const expanded = Boolean(expandedSpaceIds[sp.id])
              return (
                <div key={sp.id} className="rounded-my-base border border-my-line bg-my-surface-1">
                  <div className="flex items-center gap-3 px-4 py-3">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => toggleExpanded(sp.id)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    >
                      <ChevronRight
                        size={14}
                        className={clsx('shrink-0 text-my-icon-tertiary transition-transform duration-150', expanded && 'rotate-90')}
                      />
                      <Layers size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                      <span className="my-item-title truncate">{sp.name}</span>
                      <span className="shrink-0 font-mono text-my-2xs text-my-tertiary">{sp.key}</span>
                      <span className="min-w-0 truncate text-my-xs text-my-tertiary">
                        · {summarizeSpaceMapping(mapping)}
                      </span>
                    </button>
                    <Switch
                      label={`快捷开关 ${sp.name} 的 Jira 映射`}
                      checked={mapping.enabled}
                      onChange={(enabled) => {
                        updateSpaceJiraMapping(sp.id, { enabled })
                        if (enabled) setExpandedSpaceIds((prev) => ({ ...prev, [sp.id]: true }))
                      }}
                    />
                  </div>
                  <DisclosureGrid open={expanded}>
                    <div className="border-t border-my-line px-5 py-4">
                      <SpaceJiraMappingForm space={sp} projects={projects} />
                    </div>
                  </DisclosureGrid>
                </div>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}

/** 供「空间设置（SpacesPage）」使用的单空间同源 Jira 映射卡片。 */
export function SingleSpaceJiraMappingCard({
  space,
  disabled = false
}: {
  space: CruxSpace
  disabled?: boolean
}): JSX.Element {
  const projects = useAvailableJiraProjects()
  const spaceSettings = useCollaborationPlatform((s) => s.spaceSettings[space.id])
  const enabled = Boolean(spaceSettings?.jiraMapping?.enabled)

  return (
    <section className="my-card min-w-0 shrink-0 space-y-3 p-4" aria-label="空间 Jira 归属与联动">
      <header className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="text-my-sm font-medium text-my-primary">Jira 工单归属与联动</h3>
            <span className="my-chip text-my-secondary">
              {enabled ? '已启用自动路由' : '未启用'}
            </span>
          </div>
          <p className="my-item-description mt-0.5">
            与「应用集成 → Jira」中的各空间映射保持同源双向同步。
          </p>
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => useApp.getState().setPage('integrations')}
        >
          <span>应用集成总览</span>
          <ArrowUpRight size={13} aria-hidden="true" />
        </Button>
      </header>
      <div className="border-t border-my-line pt-3">
        <SpaceJiraMappingForm space={space} disabled={disabled} projects={projects} />
      </div>
    </section>
  )
}

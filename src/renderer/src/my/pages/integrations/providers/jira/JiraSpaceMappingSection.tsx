import './jira.css'
import { clsx } from 'clsx'
import { ArrowUpRight, ChevronRight, Info, RefreshCw, RotateCcw } from 'lucide-react'
import { useEffect, useMemo, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { Select } from '@/components/Select'
import {
  DEFAULT_JIRA_MILESTONES,
  useCollaborationPlatform,
  type SpaceJiraMapping
} from '@/crux/collaboration-platform-store'
import { useCrux } from '@/crux/store'
import { useExternalWorkSources } from '@/external-work/useExternalWorkSources'
import { IntegrationSection } from '@/my/pages/integrations/IntegrationSections'
import { useDelayedLoading } from '@/my/pages/integrations/connect/helpers'
import { Button, DisclosureGrid, Switch, Tooltip } from '@/my/ui'
import { useApp } from '@/store'
import type { CruxSpace } from '@shared/crux'
import { hasExternalWorkApi, type ExternalWorkProject } from '@shared/external-work'
import { identityTone, orgMonogram } from '@workspace/collaboration/identity-tone'
import { JiraLinkageFlow, type JiraLinkageRule } from './JiraLinkageFlow'
import {
  JiraEntityMultiPicker,
  JiraStatusMappingBoard,
  hasCustomMilestones,
  useJiraMetadata,
  type PickerOption
} from './JiraMetadataPickers'

function spaceRuleChips(mapping: SpaceJiraMapping): string[] {
  if (!mapping.enabled) return []
  const chips: string[] = []
  if (mapping.projectKeys.length > 0) {
    chips.push(...mapping.projectKeys.slice(0, 2))
    if (mapping.projectKeys.length > 2) chips.push(`+${mapping.projectKeys.length - 2}`)
  } else {
    chips.push('全部项目')
  }
  if (mapping.components.length > 0) chips.push(`组件 ${mapping.components.length}`)
  if (mapping.labels.length > 0) chips.push(`标签 ${mapping.labels.length}`)
  if (mapping.overrideMilestones) chips.push('独立状态')
  return chips
}

function useAvailableJiraProjects(connectionId?: string): {
  projects: ExternalWorkProject[]
  loading: boolean
} {
  const { sources } = useExternalWorkSources()
  const [projects, setProjects] = useState<ExternalWorkProject[]>([])
  const [loading, setLoading] = useState(false)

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
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void api.externalWork.projects(targetSource.scope).then((res) => {
      if (!cancelled && res.ok) {
        setProjects(res.data.projects)
      }
    }).catch(() => undefined).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [targetSource])

  return { projects, loading }
}

interface SpaceJiraMappingFormProps {
  space: CruxSpace
  disabled?: boolean
  projects: readonly ExternalWorkProject[]
  projectsLoading?: boolean
  /** 其他空间已绑定的 Jira 项目索引，帮助用户一眼识别共用项目。 */
  projectOwners?: ReadonlyMap<string, string[]>
  /** 在「应用集成 → Jira」折叠体内部使用时隐藏重复的启用开关行（外层行头已提供）。 */
  hideEnableRow?: boolean
}

/** 单空间 Jira 映射表单：项目直绑优先 + 细分条件按需展开 + 真实元数据选填，被集成页与空间设置共用。 */
export function SpaceJiraMappingForm({
  space,
  disabled = false,
  projects,
  projectsLoading = false,
  projectOwners,
  hideEnableRow = false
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
      projectKeys: raw?.projectKeys ?? [],
      components: raw?.components ?? [],
      labels: raw?.labels ?? [],
      extraJql: raw?.extraJql ?? '',
      overrideMilestones: raw?.overrideMilestones ?? false,
      milestones: raw?.milestones ?? { ...jiraGlobalDefaults.milestones },
      autoPromoteOnImplement: raw?.autoPromoteOnImplement,
      autoReopenOnBounce: raw?.autoReopenOnBounce
    }
  }, [jiraGlobalDefaults.milestones, spaceSettings?.jiraMapping])

  const hasNarrowing = mapping.components.length > 0 || mapping.labels.length > 0
  const [narrowingOpen, setNarrowingOpen] = useState(hasNarrowing)
  const effectiveMilestones = mapping.milestones ?? jiraGlobalDefaults.milestones

  useEffect(() => {
    if (hasNarrowing) setNarrowingOpen(true)
  }, [hasNarrowing])

  const shouldLoadMeta = narrowingOpen || Boolean(mapping.overrideMilestones)
  const meta = useJiraMetadata(mapping.connectionId, mapping.projectKeys, shouldLoadMeta)

  const projectOptions = useMemo<PickerOption[]>(() => (
    projects.map((proj) => {
      const others = (projectOwners?.get(proj.key.toLowerCase()) ?? []).filter((name) => name !== space.name)
      const secondary = others.length > 0 ? `${proj.name} · 共用 ${others[0]}` : proj.name
      return {
        value: proj.key,
        label: proj.key,
        secondary,
        mono: true
      }
    })
  ), [projectOwners, projects, space.name])

  const componentOptions = useMemo<PickerOption[]>(() => (
    meta.components.map((comp) => ({
      value: comp.name,
      label: comp.name,
      secondary: mapping.projectKeys.length > 1 ? comp.projectKey : undefined
    }))
  ), [mapping.projectKeys.length, meta.components])

  const labelOptions = useMemo<PickerOption[]>(() => (
    meta.labels.map((label) => ({
      value: label,
      label
    }))
  ), [meta.labels])

  const narrowingSummary = useMemo(() => {
    const parts: string[] = []
    if (mapping.components.length > 0) parts.push(`组件 ${mapping.components.length}`)
    if (mapping.labels.length > 0) parts.push(`标签 ${mapping.labels.length}`)
    return parts.join(' · ')
  }, [mapping.components.length, mapping.labels.length])

  const handleProjectsChange = (nextKeys: string[]): void => {
    updateSpaceJiraMapping(space.id, {
      ...(nextKeys.length > 0 ? { enabled: true } : {}),
      projectKeys: nextKeys
    })
  }

  return (
    <div className="space-y-3.5">
      {!hideEnableRow && (
        <div className="flex items-center justify-between gap-3">
          <span className="my-item-title">启用 Jira 自动路由</span>
          <Switch
            label={`启用 ${space.name} 的 Jira 归属`}
            checked={mapping.enabled}
            disabled={disabled}
            onChange={(enabled) => updateSpaceJiraMapping(space.id, { enabled })}
          />
        </div>
      )}

      {(mapping.enabled || hideEnableRow) && (
        <div className={clsx('space-y-3.5', !hideEnableRow && 'border-t border-my-line pt-3.5')}>
          {jiraSources.length > 1 && (
            <div className="jira-space-row-field">
              <span className="jira-space-field-label">指定实例</span>
              <Select
                ariaLabel={`${space.name} 关联的 Jira 实例`}
                className="w-full max-w-xs"
                size="sm"
                disabled={disabled}
                value={mapping.connectionId ?? ''}
                onChange={(value) => updateSpaceJiraMapping(space.id, { connectionId: value || undefined })}
                options={[
                  { value: '', label: '任意已启用实例' },
                  ...jiraSources.map((src) => ({
                    value: src.scope.connectionId,
                    label: `${src.connection.name}（${src.hostLabel}）`
                  }))
                ]}
              />
            </div>
          )}

          <div className="jira-space-row-field">
            <span className="jira-space-field-label">Jira 项目</span>
            <JiraEntityMultiPicker
              selected={mapping.projectKeys}
              options={projectOptions}
              onChange={handleProjectsChange}
              emptyLabel="全部项目"
              addLabel="添加"
              ariaLabel={`${space.name} 绑定的 Jira 项目`}
              searchPlaceholder="搜索项目 Key 或名称…"
              disabled={disabled}
              loading={projectsLoading}
              mono
              emptyOptionsText="暂无可用 Jira 项目"
            />
          </div>

          <div className="jira-space-subblock">
            <button
              type="button"
              aria-expanded={narrowingOpen}
              onClick={() => setNarrowingOpen((v) => !v)}
              className="jira-space-subblock-trigger"
            >
              <ChevronRight
                size={12}
                className="shrink-0 text-my-icon-tertiary my-disclosure-chevron" data-open={narrowingOpen}
                aria-hidden="true"
              />
              <span className="my-item-title">细分条件</span>
              <span className="jira-rule-tag">
                {narrowingSummary || '未限制'}
              </span>
            </button>

            <DisclosureGrid open={narrowingOpen}>
              <div className="jira-space-narrow-grid">
                <div className="space-y-1.5">
                  <span className="text-my-xs text-my-secondary">组件</span>
                  <JiraEntityMultiPicker
                    selected={mapping.components}
                    options={componentOptions}
                    onChange={(components) => updateSpaceJiraMapping(space.id, { enabled: true, components })}
                    emptyLabel="不限组件"
                    addLabel="添加"
                    ariaLabel={`${space.name} 匹配的 Jira 组件`}
                    searchPlaceholder="搜索项目组件…"
                    disabled={disabled}
                    loading={meta.loading}
                    emptyOptionsText={mapping.projectKeys.length === 0 ? '请先限定 Jira 项目' : '所选项目暂无组件'}
                  />
                </div>

                <div className="space-y-1.5">
                  <span className="text-my-xs text-my-secondary">标签</span>
                  <JiraEntityMultiPicker
                    selected={mapping.labels}
                    options={labelOptions}
                    onChange={(labels) => updateSpaceJiraMapping(space.id, { enabled: true, labels })}
                    emptyLabel="不限标签"
                    addLabel="添加"
                    ariaLabel={`${space.name} 匹配的 Jira 标签`}
                    searchPlaceholder="搜索或回车添加标签…"
                    disabled={disabled}
                    loading={meta.loading}
                    allowCustomValue
                    emptyOptionsText="输入标签后回车添加"
                  />
                </div>
              </div>
            </DisclosureGrid>
          </div>

          <div className="jira-space-subblock">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="my-item-title">独立状态映射</span>
                <span className="jira-rule-tag">
                  {mapping.overrideMilestones ? '空间覆写' : '继承全局'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                {mapping.overrideMilestones && hasCustomMilestones(effectiveMilestones) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={disabled}
                    onClick={() => updateSpaceJiraMapping(space.id, { milestones: { ...DEFAULT_JIRA_MILESTONES } })}
                  >
                    <RotateCcw size={11} aria-hidden="true" />
                    <span>重置</span>
                  </Button>
                )}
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
            </div>

            <DisclosureGrid open={Boolean(mapping.overrideMilestones)}>
              <div className="pt-3">
                <JiraStatusMappingBoard
                  value={effectiveMilestones}
                  onChange={(patch) => updateSpaceJiraMapping(space.id, { milestones: patch })}
                  statuses={meta.statuses}
                  loading={meta.loading}
                  error={meta.error}
                  onRetry={meta.refresh}
                  hasSource={meta.hasSource}
                  disabled={disabled}
                  showBounceRow={Boolean(mapping.autoReopenOnBounce ?? jiraGlobalDefaults.autoReopenOnBounce)}
                />
              </div>
            </DisclosureGrid>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * 供「应用集成 → Jira」使用的双层配置块：
 * 上半区：全局联动（因果拓扑图 + 3 开关 + 真实状态分桶看板）
 * 下半区：空间路由（项目直绑优先 + 按需细分条件）
 */
export function JiraGlobalAndSpacesMapping({
  connectionId,
  instanceLabel
}: {
  connectionId?: string
  instanceLabel?: string
}): JSX.Element {
  const snapshot = useCrux((s) => s.snapshot)
  const bootstrapCrux = useCrux((s) => s.bootstrap)
  const jiraGlobalDefaults = useCollaborationPlatform((s) => s.jiraGlobalDefaults)
  const updateJiraGlobalDefaults = useCollaborationPlatform((s) => s.updateJiraGlobalDefaults)
  const spaceSettings = useCollaborationPlatform((s) => s.spaceSettings)
  const updateSpaceJiraMapping = useCollaborationPlatform((s) => s.updateSpaceJiraMapping)
  const { projects, loading: projectsLoading } = useAvailableJiraProjects(connectionId)
  const globalMeta = useJiraMetadata(connectionId)
  const showRefresh = useDelayedLoading(globalMeta.loading)

  const [focusedRule, setFocusedRule] = useState<JiraLinkageRule | null>(null)
  const [hoveredRule, setHoveredRule] = useState<JiraLinkageRule | null>(null)
  const [expandedSpaceIds, setExpandedSpaceIds] = useState<Record<string, boolean>>({})

  useEffect(() => {
    if (!snapshot) void bootstrapCrux()
  }, [bootstrapCrux, snapshot])

  const activeSpaces = useMemo(
    () => (snapshot?.spaces ?? []).filter((sp) => !sp.archived),
    [snapshot?.spaces]
  )

  const projectOwners = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const sp of activeSpaces) {
      const mapping = spaceSettings[sp.id]?.jiraMapping
      if (!mapping?.enabled) continue
      for (const key of mapping.projectKeys) {
        const lower = key.trim().toLowerCase()
        if (!lower) continue
        const list = map.get(lower)
        if (list) list.push(sp.name)
        else map.set(lower, [sp.name])
      }
    }
    return map
  }, [activeSpaces, spaceSettings])

  const toggleExpanded = (spaceId: string): void => {
    setExpandedSpaceIds((prev) => ({ ...prev, [spaceId]: !prev[spaceId] }))
  }

  const enabledRuleCount = [
    jiraGlobalDefaults.autoPromoteOnImplement,
    jiraGlobalDefaults.watchActiveIssues,
    jiraGlobalDefaults.autoReopenOnBounce
  ].filter(Boolean).length

  const enabledSpaceCount = activeSpaces.filter((sp) => spaceSettings[sp.id]?.jiraMapping?.enabled).length
  const customizedMilestones = hasCustomMilestones(jiraGlobalDefaults.milestones)

  const rules: ReadonlyArray<{
    id: JiraLinkageRule
    label: string
    tag: string
    info: string
    checked: boolean
    onChange: (checked: boolean) => void
  }> = [
    {
      id: 'promote',
      label: '开始开发自动升格为空间任务',
      tag: '编码启动',
      info: '仅编码实现启动时自动纳入对应空间；只读排查不创建任务。',
      checked: jiraGlobalDefaults.autoPromoteOnImplement,
      onChange: (autoPromoteOnImplement) => updateJiraGlobalDefaults({ autoPromoteOnImplement })
    },
    {
      id: 'watch',
      label: '活跃关联任务轻量保鲜',
      tag: '状态 · 评论',
      info: '定期轻刷已升格且未关闭任务的状态与最新评论，不拉取无关历史工单。',
      checked: jiraGlobalDefaults.watchActiveIssues,
      onChange: (watchActiveIssues) => updateJiraGlobalDefaults({ watchActiveIssues })
    },
    {
      id: 'bounce',
      label: '测试打回时自动回流进行中',
      tag: '待验收 → 进行中',
      info: '已提测工单在 Jira 回退至进行中或进入指定打回状态时，自动恢复对应空间任务为进行中。',
      checked: jiraGlobalDefaults.autoReopenOnBounce,
      onChange: (autoReopenOnBounce) => updateJiraGlobalDefaults({ autoReopenOnBounce })
    }
  ]

  const spaceCountLabel = activeSpaces.length === 1 && enabledSpaceCount === 0
    ? '单空间默认承接'
    : `${enabledSpaceCount} / ${activeSpaces.length} 启用`

  return (
    <div className="space-y-4">
      <IntegrationSection
        title="全局联动"
        bodyFlush
        trailing={
          <span className="integration-meta-chip tabular-nums">
            {enabledRuleCount} / 3 启用
          </span>
        }
      >
        <JiraLinkageFlow
          promoteEnabled={jiraGlobalDefaults.autoPromoteOnImplement}
          watchEnabled={jiraGlobalDefaults.watchActiveIssues}
          bounceEnabled={jiraGlobalDefaults.autoReopenOnBounce}
          focusedRule={hoveredRule ?? focusedRule}
          onHoverRule={setHoveredRule}
          instanceLabel={instanceLabel}
        />

        <div className="jira-rule-list" onMouseLeave={() => setHoveredRule(null)}>
          {rules.map((rule) => (
            <div
              key={rule.id}
              className="jira-rule-row"
              onMouseEnter={() => setHoveredRule(rule.id)}
              onFocus={(event) => {
                if (event.target.matches(':focus-visible')) setFocusedRule(rule.id)
              }}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  setFocusedRule((curr) => (curr === rule.id ? null : curr))
                }
              }}
            >
              <div className="jira-rule-main">
                <span
                  className="jira-rule-indicator"
                  data-tone={rule.id}
                  data-enabled={rule.checked ? 'true' : 'false'}
                  aria-hidden="true"
                />
                <span className="my-item-title">{rule.label}</span>
                <span className="jira-rule-tag">{rule.tag}</span>
                <Tooltip label={rule.info} side="top">
                  <button
                    type="button"
                    className="jira-info-trigger"
                    aria-label={`${rule.label}说明：${rule.info}`}
                  >
                    <Info size={12} aria-hidden="true" />
                  </button>
                </Tooltip>
              </div>
              <Switch
                label={rule.label}
                checked={rule.checked}
                onChange={rule.onChange}
              />
            </div>
          ))}
        </div>

        <div className="jira-milestone-footer">
          <div className="jira-milestone-head">
            <div className="flex items-center gap-2">
              <span className="my-item-title">默认状态映射</span>
              {globalMeta.statuses.length > 0 && (
                <span className="jira-rule-tag tabular-nums">{globalMeta.statuses.length} 项远端状态</span>
              )}
            </div>
            <div className="flex items-center gap-1">
              {customizedMilestones && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => updateJiraGlobalDefaults({ milestones: { ...DEFAULT_JIRA_MILESTONES } })}
                >
                  <RotateCcw size={11} aria-hidden="true" />
                  <span>重置</span>
                </Button>
              )}
              {globalMeta.hasSource && globalMeta.supported && (
                <Tooltip label="重新读取 Jira 状态" side="top">
                  <button
                    type="button"
                    className="my-icon-control"
                    aria-label="重新读取 Jira 状态"
                    disabled={globalMeta.loading}
                    aria-busy={globalMeta.loading}
                    onClick={globalMeta.refresh}
                  >
                    <RefreshCw
                      size={13}
                      className={showRefresh ? 'animate-spin motion-reduce:animate-none' : undefined}
                      aria-hidden="true"
                    />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>

          <div className="mt-2.5">
            <JiraStatusMappingBoard
              value={jiraGlobalDefaults.milestones}
              onChange={(patch) => updateJiraGlobalDefaults({ milestones: patch })}
              statuses={globalMeta.statuses}
              loading={globalMeta.loading}
              error={globalMeta.error}
              onRetry={globalMeta.refresh}
              hasSource={globalMeta.hasSource}
              showBounceRow={jiraGlobalDefaults.autoReopenOnBounce}
            />
          </div>
        </div>
      </IntegrationSection>

      <IntegrationSection
        title="空间路由"
        bodyFlush
        trailing={
          <span className="integration-meta-chip tabular-nums">
            {spaceCountLabel}
          </span>
        }
      >
        {activeSpaces.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
            <span className="my-item-description">暂无可用空间</span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                useCrux.getState().setModule('spaces')
                useApp.getState().setPage('crux')
              }}
            >
              <span>空间设置</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </Button>
          </div>
        ) : (
          <div className="jira-space-list">
            {activeSpaces.map((sp) => {
              const raw = spaceSettings[sp.id]?.jiraMapping
              const mapping: SpaceJiraMapping = {
                enabled: raw?.enabled ?? false,
                connectionId: raw?.connectionId,
                projectKeys: raw?.projectKeys ?? [],
                components: raw?.components ?? [],
                labels: raw?.labels ?? [],
                extraJql: raw?.extraJql ?? '',
                overrideMilestones: raw?.overrideMilestones ?? false,
                milestones: raw?.milestones
              }
              const expanded = Boolean(expandedSpaceIds[sp.id])
              const chips = spaceRuleChips(mapping)
              const isSoleDefault = !mapping.enabled && activeSpaces.length === 1
              return (
                <div key={sp.id} className="jira-space-item">
                  <div className="jira-space-head">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => toggleExpanded(sp.id)}
                      className="jira-space-trigger"
                    >
                      <ChevronRight
                        size={13}
                        className="shrink-0 text-my-icon-tertiary my-disclosure-chevron" data-open={expanded}
                        aria-hidden="true"
                      />
                      <span
                        className="jira-space-monogram collab-tone-solid"
                        data-tone={identityTone(sp.name)}
                        aria-hidden="true"
                      >
                        {orgMonogram(sp.name, sp.key)}
                      </span>
                      <span className="my-item-title truncate">{sp.name}</span>
                      <span className="jira-space-key">{sp.key}</span>
                      <span className="jira-space-rules">
                        {chips.length > 0 ? (
                          chips.map((chip) => (
                            <span key={chip} className="integration-meta-chip">
                              {chip}
                            </span>
                          ))
                        ) : (
                          <span className="text-my-xs text-my-tertiary">
                            {isSoleDefault ? '默认承接' : '未绑定'}
                          </span>
                        )}
                      </span>
                    </button>
                    <Switch
                      label={`启用 ${sp.name} 的 Jira 映射`}
                      checked={mapping.enabled}
                      onChange={(enabled) => {
                        updateSpaceJiraMapping(sp.id, { enabled })
                        if (enabled) setExpandedSpaceIds((prev) => ({ ...prev, [sp.id]: true }))
                      }}
                    />
                  </div>
                  <DisclosureGrid open={expanded} animated={activeSpaces.length <= 40}>
                    <div className="jira-space-body">
                      <SpaceJiraMappingForm
                        space={sp}
                        projects={projects}
                        projectsLoading={projectsLoading}
                        projectOwners={projectOwners}
                        hideEnableRow
                      />
                    </div>
                  </DisclosureGrid>
                </div>
              )
            })}
          </div>
        )}
      </IntegrationSection>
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
  const { projects, loading: projectsLoading } = useAvailableJiraProjects()
  const spaceSettings = useCollaborationPlatform((s) => s.spaceSettings[space.id])
  const enabled = Boolean(spaceSettings?.jiraMapping?.enabled)

  return (
    <section className="my-card min-w-0 shrink-0 space-y-3 p-4" aria-label="空间 Jira 归属与联动">
      <header className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <h3 className="text-my-sm font-medium text-my-primary">Jira 路由</h3>
          <span className="integration-status-pill" data-tone={enabled ? 'success' : 'neutral'}>
            {enabled ? '已启用' : '未启用'}
          </span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => useApp.getState().setPage('integrations')}
        >
          <span>Jira 集成</span>
          <ArrowUpRight size={13} aria-hidden="true" />
        </Button>
      </header>
      <div className="border-t border-my-line pt-3">
        <SpaceJiraMappingForm
          space={space}
          disabled={disabled}
          projects={projects}
          projectsLoading={projectsLoading}
        />
      </div>
    </section>
  )
}

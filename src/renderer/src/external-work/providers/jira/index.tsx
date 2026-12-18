import { clsx } from 'clsx'
import {
  Bookmark,
  BookmarkPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  CornerDownLeft,
  Folder,
  GitBranch,
  Layers,
  Link2,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Tag,
  Trash2,
  X
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import {
  addSavedQueryPreset,
  compareVersionNamesDesc,
  deleteSavedQueryPreset,
  jiraRelationToPresetId,
  loadKnownVersions,
  loadSavedQueryPresets,
  presetIdToJiraRelation,
  rememberKnownVersions,
  updateSavedQueryPreset,
  type JiraRelationKey,
  type SavedQueryPreset
} from '@/external-work/jql-presets'
import type {
  ExternalDeliverySlotProps,
  ExternalFilterSlotProps,
  ExternalRailProperty,
  ExternalWorkFrontendPlugin,
  ExternalWorkStatusScope
} from '@/external-work/types'
import {
  Button,
  CopyMorphIcon,
  DisclosureGrid,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  Segmented,
  Tooltip
} from '@/my/ui'
import { useApp } from '@/store'
import type { ExternalWorkItem, ExternalWorkItemDetail } from '@shared/external-work'

const JIRA_RELATIONS: ReadonlyArray<{ id: JiraRelationKey; label: string }> = [
  { id: 'assigned', label: '我负责' },
  { id: 'created', label: '我发起' },
  { id: 'recent', label: '近期活跃' }
]

const JIRA_STATUS_SCOPES: ReadonlyArray<{ id: ExternalWorkStatusScope; label: string }> = [
  { id: 'open', label: '未完成' },
  { id: 'completed', label: '已完成' },
  { id: 'all', label: '全部状态' }
]

const CLIENT_NOISE_FIELD_LABEL = /^(?:rank|等级|排序|开发|development|flagged|标记|epic\s*(?:color|status|link|name)|史诗(?:颜色|状态|链接|名称)|sprint|冲刺|迭代)$/i
const CLIENT_LEXORANK_REGEX = /^\d+\|[0-9a-z]+:?$/i
const CLIENT_JAVA_DUMP_REGEX = /(?:com\.atlassian\.|SummaryBean|SummaryItemBean|PullRequestOverallBean|\{[a-zA-Z0-9_]+=[a-zA-Z0-9_.]+@[0-9a-f]+|[a-z]+(?:\.[a-z0-9_]+){2,}\.[A-Z]\w*@[0-9a-f]+)/i
const CLIENT_EMPTY_VALUE = /^(?:无|暂无|未填写|none|null|undefined|n\/a|-|—|--|\{\}|\[\])$/i

interface JiraProviderDetail {
  epicKey?: string | null
  parent?: { key: string; title: string } | null
  subtasks?: Array<{ id: string; key: string; title: string; statusName: string }>
  links?: Array<{ id: string; relation: string; key: string; title: string }>
  versions?: string[]
  sprintName?: string | null
  customFields?: Array<{ id: string; label: string; value: string }>
}

function asJiraDetail(detail: ExternalWorkItemDetail): JiraProviderDetail {
  return (detail.providerDetail ?? {}) as JiraProviderDetail
}

function JiraFilterSlot({
  source,
  projects,
  query,
  activeQuery,
  loading,
  availableVersions = [],
  facetSlot,
  trailingSlot,
  searchInputRef,
  hasExtraFilters = false,
  onChange,
  onSubmitQuery,
  onReset
}: ExternalFilterSlotProps): JSX.Element {
  const connectionId = source.connection.id
  const [jqlExpanded, setJqlExpanded] = useState(Boolean(query.rawQuery.trim()))
  const [jqlCopied, setJqlCopied] = useState(false)
  const [savedPresets, setSavedPresets] = useState<SavedQueryPreset[]>(() => loadSavedQueryPresets(connectionId))
  const [knownVersions, setKnownVersions] = useState<string[]>(() => loadKnownVersions(connectionId))
  const [versionInput, setVersionInput] = useState('')
  const [savingOpen, setSavingOpen] = useState(false)
  const [presetNameDraft, setPresetNameDraft] = useState('')
  const saveInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setSavedPresets(loadSavedQueryPresets(connectionId))
    setKnownVersions(loadKnownVersions(connectionId))
    setSavingOpen(false)
    setPresetNameDraft('')
    setVersionInput('')
  }, [connectionId])

  useEffect(() => {
    if (availableVersions.length === 0) return
    const next = rememberKnownVersions(connectionId, availableVersions.map(([ver]) => ver))
    setKnownVersions(next)
  }, [availableVersions, connectionId])

  useEffect(() => {
    if (savingOpen) {
      window.setTimeout(() => saveInputRef.current?.focus(), 20)
    }
  }, [savingOpen])

  const selectedProject = projects.find((item) => item.id === query.projectId) ?? null
  const normalizedRawQuery = query.rawQuery.trim()
  const hasCustomJql = Boolean(normalizedRawQuery)
  const focusedVersion = hasCustomJql ? null : (query.fixVersion?.trim() || null)
  const activeSavedPreset = hasCustomJql
    ? savedPresets.find((item) => item.query.trim() === normalizedRawQuery) ?? null
    : null
  const activeRelation: JiraRelationKey | '' = hasCustomJql ? '' : presetIdToJiraRelation(query.presetId)
  const activeStatusScope: ExternalWorkStatusScope = query.statusScope ?? 'open'
  const activeRelationLabel = JIRA_RELATIONS.find((item) => item.id === activeRelation)?.label ?? '我负责'
  const activeStatusLabel = JIRA_STATUS_SCOPES.find((item) => item.id === activeStatusScope)?.label ?? '未完成'
  const hasFilters = Boolean(
    query.projectId ||
    focusedVersion ||
    hasCustomJql ||
    query.searchText.trim() ||
    activeRelation !== 'assigned' ||
    activeStatusScope !== 'open' ||
    hasExtraFilters
  )
  const effectiveJqlForSave = normalizedRawQuery || activeQuery.trim()

  const versionCountMap = useMemo(() => {
    const map = new Map<string, number>()
    for (const [ver, count] of availableVersions) map.set(ver, count)
    return map
  }, [availableVersions])

  const allVersionOptions = useMemo(() => {
    const merged = new Set<string>(knownVersions)
    for (const [ver] of availableVersions) merged.add(ver)
    if (focusedVersion) merged.add(focusedVersion)
    const kw = versionInput.trim().toLowerCase()
    return [...merged]
      .sort(compareVersionNamesDesc)
      .filter((ver) => (!kw ? true : ver.toLowerCase().includes(kw)))
  }, [availableVersions, focusedVersion, knownVersions, versionInput])

  const handleSelectVersion = (ver: string | null): void => {
    const clean = ver?.trim() || null
    if (clean) {
      setKnownVersions(rememberKnownVersions(connectionId, [clean]))
    }
    setVersionInput('')
    onChange({ fixVersion: clean, rawQuery: '' }, { commit: true })
  }

  const handleCopyJql = (): void => {
    if (!effectiveJqlForSave) return
    void navigator.clipboard.writeText(effectiveJqlForSave).then(() => {
      setJqlCopied(true)
      window.setTimeout(() => setJqlCopied(false), 1500)
    }).catch(() => undefined)
  }

  const handleApplySavedPreset = (preset: SavedQueryPreset): void => {
    onChange({ rawQuery: preset.query, fixVersion: null }, { commit: true })
  }

  const handleOpenSaveForm = (): void => {
    if (!effectiveJqlForSave) return
    const suggestedName = activeSavedPreset?.name
      ?? (focusedVersion ? `${focusedVersion} · ${activeRelationLabel}` : '')
    setPresetNameDraft(suggestedName)
    setSavingOpen(true)
    if (!jqlExpanded) setJqlExpanded(true)
  }

  const handleSavePreset = (): void => {
    const cleanName = presetNameDraft.trim()
    const cleanQuery = effectiveJqlForSave
    if (!cleanName || !cleanQuery) return
    const next = activeSavedPreset && activeSavedPreset.name === cleanName
      ? updateSavedQueryPreset(connectionId, activeSavedPreset.id, { name: cleanName, query: cleanQuery })
      : addSavedQueryPreset(connectionId, { name: cleanName, query: cleanQuery })
    setSavedPresets(next)
    setSavingOpen(false)
    setPresetNameDraft('')
    if (!normalizedRawQuery) {
      onChange({ rawQuery: cleanQuery }, { commit: false })
    }
    useApp.getState().pushToast({
      kind: 'success',
      title: `已保存 JQL 预设「${cleanName}」`
    })
  }

  const handleDeleteSavedPreset = (preset: SavedQueryPreset): void => {
    const next = deleteSavedQueryPreset(connectionId, preset.id)
    setSavedPresets(next)
    useApp.getState().pushToast({
      kind: 'info',
      title: `已删除预设「${preset.name}」`
    })
  }

  return (
    <div className="ew-filter-stack">
      <div className="ew-filter-row">
        {/* L2 关系视角分段切换器（与空间任务「我负责 / 我发起 / …」同构，共享弹簧滑动底托） */}
        <Segmented value={activeRelation} size="sm" ariaLabel="Jira 关系视角" className="ew-preset-segmented">
          {JIRA_RELATIONS.map((item) => {
            const active = activeRelation === item.id
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                disabled={loading}
                onClick={() => onChange({ presetId: jiraRelationToPresetId(item.id), rawQuery: '' })}
                className={clsx(
                  'my-segment my-segment-label ew-preset-btn',
                  active ? 'text-my-primary' : 'text-my-secondary hover:text-my-primary'
                )}
              >
                {item.label}
              </button>
            )
          })}
        </Segmented>

        {/* 完成状态范围（与空间任务「未完成 / 已完成 / 全部状态」1:1 同构） */}
        <Dropdown
          trigger={({ open, toggle }) => (
            <button
              type="button"
              aria-label="Jira 完成状态范围"
              aria-expanded={open}
              disabled={loading}
              onClick={toggle}
              className={clsx(
                'my-control my-control-sm flex shrink-0 items-center gap-1.5 rounded-my-base px-2.5 text-my-xs transition-colors',
                !hasCustomJql && activeStatusScope !== 'open'
                  ? 'my-button-surface text-my-primary'
                  : 'my-button-ghost text-my-secondary'
              )}
            >
              <span>{hasCustomJql ? '自定义状态' : activeStatusLabel}</span>
              <ChevronDown size={12} className={clsx('shrink-0 text-my-icon-tertiary transition-transform', open && 'rotate-180')} />
            </button>
          )}
        >
          {(close) => JIRA_STATUS_SCOPES.map((item) => (
            <DropdownItem
              key={item.id}
              selected={!hasCustomJql && activeStatusScope === item.id}
              onClick={() => {
                onChange({ statusScope: item.id, rawQuery: '' })
                close()
              }}
            >
              {item.label}
            </DropdownItem>
          ))}
        </Dropdown>

        <span className="my-toolbar-divider hidden shrink-0 sm:inline-block" aria-hidden="true" />

        {/* 一级修复版本聚焦选择器（直查远端 fixVersion，自动按优先级排序，切换预设保持版本不丢） */}
        <div className={clsx('ew-version-selector', focusedVersion && 'is-active')}>
          <Dropdown
            width={260}
            onOpenChange={(open) => {
              if (!open) setVersionInput('')
            }}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                aria-label="按修复版本筛选"
                aria-expanded={open}
                disabled={loading && allVersionOptions.length === 0}
                onClick={toggle}
                className={clsx(
                  'ew-version-selector-btn',
                  focusedVersion && 'is-active'
                )}
              >
                <Tag size={12} className={clsx('shrink-0', focusedVersion ? 'text-my-info-text' : 'text-my-icon-tertiary')} />
                <span className={clsx('max-w-32 truncate', focusedVersion && 'font-mono')}>
                  {focusedVersion ?? '全部版本'}
                </span>
                <ChevronDown size={11} className={clsx('shrink-0 text-my-icon-tertiary transition-transform', open && 'rotate-180')} />
              </button>
            )}
          >
            {(close) => (
              <div className="ew-version-menu">
                <div className="ew-version-search-box">
                  <Search size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  <input
                    type="text"
                    value={versionInput}
                    onChange={(event) => setVersionInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && versionInput.trim()) {
                        event.preventDefault()
                        handleSelectVersion(versionInput.trim())
                        close()
                      }
                    }}
                    placeholder="搜索或输入版本号按回车直查…"
                    aria-label="搜索或输入修复版本号"
                    className="ew-version-search-input"
                  />
                  {versionInput && (
                    <button
                      type="button"
                      aria-label="清空版本输入"
                      className="ew-search-clear"
                      onClick={() => setVersionInput('')}
                    >
                      <X size={10} />
                    </button>
                  )}
                </div>

                <div className="my-scrollbar max-h-64 overflow-y-auto">
                  <DropdownHeader>修复版本（按优先级排序）</DropdownHeader>
                  <DropdownItem
                    selected={!focusedVersion}
                    onClick={() => {
                      handleSelectVersion(null)
                      close()
                    }}
                  >
                    全部版本
                  </DropdownItem>

                  {versionInput.trim() && !allVersionOptions.some((v) => v.toLowerCase() === versionInput.trim().toLowerCase()) && (
                    <DropdownItem
                      icon={<CornerDownLeft size={11} />}
                      onClick={() => {
                        handleSelectVersion(versionInput.trim())
                        close()
                      }}
                    >
                      <span>直查版本「<span className="font-mono">{versionInput.trim()}</span>」</span>
                    </DropdownItem>
                  )}

                  {allVersionOptions.map((ver) => {
                    const liveCount = versionCountMap.get(ver)
                    return (
                      <DropdownItem
                        key={ver}
                        selected={focusedVersion === ver}
                        icon={<Tag size={11} />}
                        trailing={liveCount !== undefined ? (
                          <span className="text-my-2xs tabular-nums text-my-tertiary">{liveCount}</span>
                        ) : undefined}
                        onClick={() => {
                          handleSelectVersion(ver)
                          close()
                        }}
                      >
                        <span className="truncate font-mono text-my-xs">{ver}</span>
                      </DropdownItem>
                    )
                  })}

                  {allVersionOptions.length === 0 && !versionInput.trim() && (
                    <p className="px-2.5 py-3 text-center text-my-2xs text-my-tertiary">
                      当前结果未标修复版本，可直接上方输入版本号回车检索
                    </p>
                  )}
                </div>

                {focusedVersion && activeStatusScope !== 'all' && (
                  <>
                    <DropdownDivider />
                    <DropdownItem
                      icon={<CheckCircle2 size={12} />}
                      onClick={() => {
                        onChange({ statusScope: 'all', rawQuery: '' }, { commit: true })
                        close()
                      }}
                    >
                      查看本版本全部进度（含已完成）
                    </DropdownItem>
                  </>
                )}
              </div>
            )}
          </Dropdown>

          {focusedVersion && (
            <Tooltip label="清除版本筛选" side="bottom">
              <button
                type="button"
                aria-label="清除版本筛选"
                className="ew-version-clear-btn"
                onClick={() => handleSelectVersion(null)}
              >
                <X size={11} />
              </button>
            </Tooltip>
          )}
        </div>

        {/* Jira 项目下拉筛选：仅在存在多个可见项目时才常驻顶栏，单项目自动隐身减噪 */}
        {projects.length > 1 && (
          <Dropdown
            width={240}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                aria-label="按 Jira 项目筛选"
                aria-expanded={open}
                disabled={loading && projects.length === 0}
                onClick={toggle}
                className={clsx(
                  'my-control my-control-sm flex shrink-0 items-center gap-1.5 rounded-my-base px-2.5 text-my-xs transition-colors',
                  selectedProject ? 'my-button-surface text-my-primary' : 'my-button-ghost text-my-secondary'
                )}
              >
                <Folder size={12} className="shrink-0 text-my-icon-tertiary" />
                <span className="max-w-32 truncate">
                  {selectedProject ? `${selectedProject.key} · ${selectedProject.name}` : '全部项目'}
                </span>
                <ChevronDown size={12} className={clsx('shrink-0 text-my-icon-tertiary transition-transform', open && 'rotate-180')} />
              </button>
            )}
          >
            {(close) => (
              <div className="my-scrollbar max-h-72 overflow-y-auto">
                <DropdownHeader>Jira 项目</DropdownHeader>
                <DropdownItem
                  selected={!query.projectId}
                  onClick={() => { onChange({ projectId: null }); close() }}
                >
                  全部可见项目
                </DropdownItem>
                {projects.map((project) => (
                  <DropdownItem
                    key={project.id}
                    selected={query.projectId === project.id}
                    trailing={<span className="font-mono text-my-2xs text-my-tertiary">{project.key}</span>}
                    onClick={() => { onChange({ projectId: project.id }); close() }}
                  >
                    {project.name}
                  </DropdownItem>
                ))}
              </div>
            )}
          </Dropdown>
        )}

        {/* 关键词实时搜索框（输入即过滤当前视图，按 Enter 触发远端检索，按 / 快速聚焦） */}
        <div className="ew-inline-search">
          <Search size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            value={query.searchText}
            onChange={(event) => onChange({ searchText: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Enter') onSubmitQuery()
              if (event.key === 'Escape' && query.searchText) {
                event.stopPropagation()
                onChange({ searchText: '' })
              }
            }}
            placeholder="搜索单号、模块或标题…"
            aria-label="搜索 Jira 单号或标题"
            className="ew-inline-search-input"
          />
          {query.searchText && (
            <button
              type="button"
              aria-label="清空搜索词"
              onClick={() => onChange({ searchText: '' })}
              className="ew-search-clear"
            >
              <X size={11} />
            </button>
          )}
        </div>

        {/* 右侧精简工具组：筛选 / 视图分组 / JQL 预设 / JQL / 重置 */}
        <div className="ew-filter-trailing">
          {facetSlot}

          {savedPresets.length > 0 && (
            <Dropdown
              align="right"
              width={280}
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  aria-label="已保存的 JQL 预设"
                  aria-expanded={open}
                  onClick={toggle}
                  className={clsx(
                    'my-control my-control-sm flex shrink-0 items-center gap-1.5 rounded-my-base px-2.5 text-my-xs transition-colors',
                    activeSavedPreset ? 'my-button-surface text-my-primary' : 'my-button-ghost text-my-secondary'
                  )}
                >
                  <Bookmark size={12} className={clsx('shrink-0', activeSavedPreset ? 'text-my-info-text' : 'text-my-icon-tertiary')} />
                  <span className="max-w-28 truncate">
                    {activeSavedPreset ? activeSavedPreset.name : '预设'}
                  </span>
                  {!activeSavedPreset && (
                    <span className="text-my-2xs tabular-nums text-my-tertiary">{savedPresets.length}</span>
                  )}
                  <ChevronDown size={11} className={clsx('shrink-0 text-my-icon-tertiary transition-transform', open && 'rotate-180')} />
                </button>
              )}
            >
              {(close) => (
                <div className="my-scrollbar max-h-72 overflow-y-auto">
                  <DropdownHeader>已保存 JQL 预设</DropdownHeader>
                  {savedPresets.map((preset) => {
                    const isCurrent = activeSavedPreset?.id === preset.id
                    return (
                      <div key={preset.id} className="ew-preset-menu-row">
                        <DropdownItem
                          selected={isCurrent}
                          icon={<Bookmark size={12} />}
                          onClick={() => {
                            handleApplySavedPreset(preset)
                            close()
                          }}
                        >
                          <span className="truncate" title={preset.query}>{preset.name}</span>
                        </DropdownItem>
                        <Tooltip label={`删除「${preset.name}」`} side="top">
                          <button
                            type="button"
                            aria-label={`删除 JQL 预设 ${preset.name}`}
                            className="ew-preset-delete-btn"
                            onClick={(event) => {
                              event.stopPropagation()
                              handleDeleteSavedPreset(preset)
                            }}
                          >
                            <Trash2 size={11} />
                          </button>
                        </Tooltip>
                      </div>
                    )
                  })}
                  {effectiveJqlForSave && (
                    <>
                      <DropdownDivider />
                      <DropdownItem
                        icon={<BookmarkPlus size={12} />}
                        onClick={() => {
                          close()
                          handleOpenSaveForm()
                        }}
                      >
                        保存当前查询为预设…
                      </DropdownItem>
                    </>
                  )}
                </div>
              )}
            </Dropdown>
          )}

          <Tooltip label={jqlExpanded ? '收起 JQL 查询与预设条' : '自定义 JQL 查询与预设'} side="bottom">
            <Button
              size="sm"
              variant={jqlExpanded || hasCustomJql ? 'surface' : 'ghost'}
              aria-expanded={jqlExpanded}
              onClick={() => setJqlExpanded((prev) => !prev)}
            >
              <SlidersHorizontal size={12} />
              <span>JQL</span>
              {hasCustomJql && <span className="ew-active-dot" aria-hidden="true" />}
            </Button>
          </Tooltip>

          {hasFilters && (
            <Tooltip label="恢复默认筛选" side="bottom">
              <Button size="sm" variant="ghost" onClick={onReset}>
                <RotateCcw size={12} />
                <span>重置</span>
              </Button>
            </Tooltip>
          )}

          {trailingSlot}
        </div>
      </div>

      {/* 高级 JQL 表达式条：平滑 0fr ↔ 1fr 展开，支持保存预设、一键切换与回车执行 */}
      <DisclosureGrid open={jqlExpanded} mode="flow">
        <div className="ew-jql-drawer">
          <div className="ew-jql-bar">
            <span className="ew-jql-prefix">JQL</span>
            <input
              type="text"
              value={query.rawQuery}
              onChange={(event) => onChange({ rawQuery: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === 'Enter') onSubmitQuery()
              }}
              placeholder={activeQuery || 'project = HONSKY AND resolution = Unresolved ORDER BY updated DESC'}
              aria-label="输入自定义 Jira JQL 查询"
              className="ew-jql-input"
            />
            {query.rawQuery && (
              <Tooltip label="清空 JQL" side="bottom">
                <button
                  type="button"
                  aria-label="清空 JQL"
                  className="ew-search-clear"
                  onClick={() => onChange({ rawQuery: '' })}
                >
                  <X size={12} />
                </button>
              </Tooltip>
            )}
            {effectiveJqlForSave && (
              <>
                <Tooltip label={jqlCopied ? '已复制 JQL' : '复制当前 JQL'} side="bottom">
                  <button
                    type="button"
                    aria-label="复制当前 JQL"
                    className="ew-jql-icon-action"
                    onClick={handleCopyJql}
                  >
                    <CopyMorphIcon copied={jqlCopied} size={12} />
                  </button>
                </Tooltip>
                <Tooltip label="将当前 JQL 保存为常用预设" side="bottom">
                  <button
                    type="button"
                    aria-expanded={savingOpen}
                    className={clsx('ew-jql-save-trigger', savingOpen && 'is-open')}
                    onClick={() => {
                      if (savingOpen) setSavingOpen(false)
                      else handleOpenSaveForm()
                    }}
                  >
                    <BookmarkPlus size={12} aria-hidden="true" />
                    <span>存为预设</span>
                  </button>
                </Tooltip>
              </>
            )}
            <button
              type="button"
              disabled={loading}
              onClick={onSubmitQuery}
              className="ew-jql-run-btn"
            >
              <span>执行</span>
              <CornerDownLeft size={11} aria-hidden="true" />
            </button>
          </div>

          {/* 内联预设命名保存条（零弹窗打断，回车即存） */}
          {savingOpen && (
            <div className="ew-jql-save-bar">
              <BookmarkPlus size={12} className="shrink-0 text-my-info-text" aria-hidden="true" />
              <input
                ref={saveInputRef}
                type="text"
                value={presetNameDraft}
                maxLength={32}
                onChange={(event) => setPresetNameDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    handleSavePreset()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    setSavingOpen(false)
                  }
                }}
                placeholder="输入预设名称（例如：V3.0.0B00024 我的缺陷）…"
                aria-label="JQL 预设名称"
                className="ew-jql-save-input"
              />
              <Button
                size="sm"
                variant="primary"
                disabled={!presetNameDraft.trim() || !effectiveJqlForSave}
                onClick={handleSavePreset}
              >
                <Check size={12} />
                <span>保存</span>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setSavingOpen(false)}>
                取消
              </Button>
            </div>
          )}

          {/* 已保存的 JQL 预设快捷条（点击即切换执行，支持原地删除；空态提供轻引导） */}
          {savedPresets.length > 0 ? (
            <div className="ew-saved-presets-strip" role="group" aria-label="已保存的 JQL 预设">
              <span className="text-my-2xs text-my-tertiary">已存预设</span>
              {savedPresets.map((preset) => {
                const isActive = activeSavedPreset?.id === preset.id
                return (
                  <div key={preset.id} className={clsx('ew-saved-preset-pill', isActive && 'is-active')}>
                    <button
                      type="button"
                      title={preset.query}
                      className="ew-saved-preset-apply"
                      onClick={() => handleApplySavedPreset(preset)}
                    >
                      <Bookmark size={10} aria-hidden="true" />
                      <span className="max-w-36 truncate">{preset.name}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`删除预设 ${preset.name}`}
                      className="ew-saved-preset-remove"
                      onClick={() => handleDeleteSavedPreset(preset)}
                    >
                      <X size={10} />
                    </button>
                  </div>
                )
              })}
            </div>
          ) : !savingOpen ? (
            <div className="ew-saved-presets-hint">
              <Bookmark size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
              <span>点右侧「存为预设」可将高频版本、模块或自定义 JQL 存为一键视图。</span>
            </div>
          ) : null}
        </div>
      </DisclosureGrid>
    </div>
  )
}

function JiraEnrichCardSlot({
  item,
  focusedVersion,
  onSelectVersion
}: {
  item: ExternalWorkItem
  focusedVersion?: string | null
  onSelectVersion?: (version: string) => void
}): JSX.Element | null {
  const epicKey = typeof item.providerMeta?.epicKey === 'string' ? item.providerMeta.epicKey : null
  const primaryVersion = item.versions[0] ?? null
  const showVersion = Boolean(primaryVersion && primaryVersion !== focusedVersion)
  if (!showVersion && !epicKey && !item.sprintName) return null
  return (
    <>
      {showVersion && primaryVersion && (
        onSelectVersion ? (
          <Tooltip label={`点击聚焦版本 ${primaryVersion}`} side="top">
            <button
              type="button"
              className="ew-version-token is-interactive"
              onClick={(event) => {
                event.stopPropagation()
                onSelectVersion(primaryVersion)
              }}
            >
              <Tag size={10} aria-hidden="true" />
              <span className="max-w-28 truncate font-mono">{primaryVersion}</span>
            </button>
          </Tooltip>
        ) : (
          <span className="ew-version-token">
            <Tag size={10} aria-hidden="true" />
            <span className="max-w-28 truncate font-mono">{primaryVersion}</span>
          </span>
        )
      )}
      {epicKey && (
        <span className="ew-version-token">
          <Layers size={10} aria-hidden="true" />
          <span className="font-mono">{epicKey}</span>
        </span>
      )}
      {!primaryVersion && item.sprintName && (
        <span className="ew-meta-token">
          <span className="max-w-28 truncate">{item.sprintName}</span>
        </span>
      )}
    </>
  )
}

function extractJiraRailProperties(detail: ExternalWorkItemDetail): ReadonlyArray<ExternalRailProperty> {
  const meta = asJiraDetail(detail)
  const props: ExternalRailProperty[] = []
  if (meta.versions && meta.versions.length > 0) {
    props.push({ id: 'versions', label: '修复版本', value: meta.versions.join('、'), mono: true })
  }
  if (meta.sprintName) {
    props.push({ id: 'sprint', label: '迭代', value: meta.sprintName })
  }
  if (meta.epicKey) {
    props.push({ id: 'epic', label: 'Epic', value: meta.epicKey, mono: true })
  }
  if (meta.parent) {
    props.push({ id: 'parent', label: '父级工单', value: `${meta.parent.key} · ${meta.parent.title}` })
  }
  for (const field of meta.customFields ?? []) {
    const label = field.label.trim()
    const value = field.value.trim()
    if (!label || !value) continue
    if (CLIENT_NOISE_FIELD_LABEL.test(label)) continue
    if (CLIENT_EMPTY_VALUE.test(value)) continue
    if (CLIENT_LEXORANK_REGEX.test(value)) continue
    if (CLIENT_JAVA_DUMP_REGEX.test(value)) continue
    props.push({ id: field.id, label, value })
    if (props.length >= 10) break
  }
  return props
}

function JiraDetailSlot({ detail }: { detail: ExternalWorkItemDetail; compact: boolean }): JSX.Element | null {
  const meta = asJiraDetail(detail)
  const links = meta.links ?? []
  const subtasks = meta.subtasks ?? []
  if (links.length === 0 && subtasks.length === 0) return null

  return (
    <section className="ew-doc-section" aria-label="关联与子任务">
      {links.length > 0 && (
        <div className="space-y-2">
          <h3 className="ew-doc-section-title">关联工单（{links.length}）</h3>
          <div className="divide-y divide-my-line rounded-my-base border border-my-line bg-my-layer-1">
            {links.map((link) => (
              <div key={link.id} className="flex items-center gap-2 px-3 py-2 text-my-xs">
                <Link2 size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                <span className="shrink-0 text-my-2xs text-my-tertiary">{link.relation}</span>
                <span className="shrink-0 font-mono text-my-secondary">{link.key}</span>
                <span className="min-w-0 flex-1 truncate text-my-primary">{link.title}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {subtasks.length > 0 && (
        <div className="space-y-2">
          <h3 className="ew-doc-section-title">子任务（{subtasks.length}）</h3>
          <div className="divide-y divide-my-line rounded-my-base border border-my-line bg-my-layer-1">
            {subtasks.map((sub) => (
              <div key={sub.key} className="flex items-center justify-between gap-2 px-3 py-2 text-my-xs">
                <span className="flex min-w-0 items-center gap-2">
                  <GitBranch size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  <span className="shrink-0 font-mono text-my-secondary">{sub.key}</span>
                  <span className="truncate text-my-primary">{sub.title}</span>
                </span>
                {sub.statusName && <span className="shrink-0 text-my-2xs text-my-tertiary">{sub.statusName}</span>}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}

function JiraActionDeliverySlot({ selectedAction }: ExternalDeliverySlotProps): JSX.Element | null {
  const fields = selectedAction?.requiredFields ?? []
  return fields.length ? (
    <p className="text-my-xs text-my-warning-text">请在 Jira 补齐{fields.map(field => field.name).join('、')}</p>
  ) : null
}

export const jiraFrontendPlugin: ExternalWorkFrontendPlugin = {
  providerId: 'jira',
  displayName: 'Jira',
  defaultPresetId: 'mine_open',
  queryLabel: 'JQL',
  FilterSlot: JiraFilterSlot,
  EnrichCardSlot: JiraEnrichCardSlot,
  DetailSlot: JiraDetailSlot,
  ActionDeliverySlot: JiraActionDeliverySlot,
  extractRailProperties: extractJiraRailProperties
}

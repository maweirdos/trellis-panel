import { useState, type JSX } from 'react'
import { clsx } from 'clsx'
import { ChevronDown, Folder, GitBranch, Layers, Link2, RotateCcw, Search, SlidersHorizontal, Tag } from 'lucide-react'
import type { ExternalWorkItem, ExternalWorkItemDetail } from '@shared/external-work'
import { Button, Dropdown, DropdownItem } from '../../../my/ui'
import type {
  ExternalDeliverySlotProps,
  ExternalFilterSlotProps,
  ExternalRailProperty,
  ExternalWorkFrontendPlugin
} from '../../types'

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
  capabilities,
  projects,
  query,
  activeQuery,
  loading,
  onChange,
  onSubmitQuery,
  onReset
}: ExternalFilterSlotProps): JSX.Element {
  const [jqlExpanded, setJqlExpanded] = useState(Boolean(query.rawQuery.trim()))
  const presets = capabilities?.presets ?? [
    { id: 'mine_open', label: '我的待办' },
    { id: 'mine_all', label: '分配给我' },
    { id: 'reported', label: '我创建的' },
    { id: 'recent', label: '近期活跃' }
  ]
  const selectedProject = projects.find((item) => item.id === query.projectId) ?? null
  const hasFilters = Boolean(query.projectId || query.rawQuery.trim() || query.searchText.trim() || query.presetId !== 'mine_open')

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {/* 预设范围快速切换 */}
        <div className="inline-flex items-center gap-1" role="group" aria-label="Jira 预设筛选">
          {presets.map((preset) => {
            const active = !query.rawQuery.trim() && query.presetId === preset.id
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={active}
                disabled={loading}
                onClick={() => onChange({ presetId: preset.id, rawQuery: '' })}
                className={clsx(
                  'my-control my-control-sm rounded-my-base px-2.5 text-my-xs transition-colors',
                  active ? 'my-button-surface text-my-primary font-medium' : 'my-button-ghost text-my-secondary'
                )}
              >
                {preset.label}
              </button>
            )
          })}
        </div>

        <span className="my-toolbar-divider mx-0.5 hidden sm:inline-block" aria-hidden="true" />

        {/* Jira 项目下拉筛选 */}
        <Dropdown
          trigger={({ open, toggle }) => (
            <button
              type="button"
              aria-label="按 Jira 项目筛选"
              aria-expanded={open}
              disabled={loading && projects.length === 0}
              onClick={toggle}
              className={clsx(
                'my-control my-control-sm flex items-center gap-1.5 rounded-my-base px-2.5 transition-colors',
                selectedProject ? 'my-button-surface' : 'my-button-ghost'
              )}
            >
              <Folder size={12} className="shrink-0 text-my-icon-tertiary" />
              <span className="max-w-36 truncate">
                {selectedProject ? `${selectedProject.key} · ${selectedProject.name}` : '全部项目'}
              </span>
              <ChevronDown size={12} className={clsx('text-my-icon-tertiary transition-transform', open && 'rotate-180')} />
            </button>
          )}
        >
          {(close) => (
            <div className="max-h-72 overflow-y-auto my-scrollbar">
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
                  onClick={() => { onChange({ projectId: project.id }); close() }}
                >
                  <span className="truncate">{project.key} · {project.name}</span>
                </DropdownItem>
              ))}
            </div>
          )}
        </Dropdown>

        {/* 关键词搜索框 */}
        <div className="ew-inline-search">
          <Search size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          <input
            type="text"
            value={query.searchText}
            onChange={(event) => onChange({ searchText: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Enter') onSubmitQuery()
            }}
            placeholder="搜索单号或标题…"
            aria-label="搜索 Jira 单号或标题"
            className="ew-inline-search-input"
          />
        </div>

        {/* JQL 展开开关 */}
        <Button
          size="sm"
          variant={jqlExpanded || query.rawQuery.trim() ? 'surface' : 'ghost'}
          onClick={() => setJqlExpanded((prev) => !prev)}
        >
          <SlidersHorizontal size={12} />
          <span>JQL</span>
        </Button>

        {hasFilters && (
          <Button size="sm" variant="ghost" onClick={onReset}>
            <RotateCcw size={12} />
            <span>重置</span>
          </Button>
        )}
      </div>

      {/* 高级 JQL 表达式条（按需展开，不挤占常规视觉重心） */}
      {jqlExpanded && (
        <div className="flex items-center gap-1.5">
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
          </div>
          <Button size="sm" variant="outline" disabled={loading} onClick={onSubmitQuery}>
            执行查询
          </Button>
        </div>
      )}
    </div>
  )
}

function JiraEnrichCardSlot({ item }: { item: ExternalWorkItem }): JSX.Element | null {
  const epicKey = typeof item.providerMeta?.epicKey === 'string' ? item.providerMeta.epicKey : null
  const primaryVersion = item.versions[0] ?? null
  if (!primaryVersion && !epicKey && !item.sprintName) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-my-2xs text-my-tertiary">
      {primaryVersion && (
        <span className="inline-flex items-center gap-1 rounded-my-base bg-my-layer-2 px-1.5 py-0.5 text-my-secondary">
          <Tag size={10} aria-hidden="true" />
          <span className="max-w-28 truncate">{primaryVersion}</span>
        </span>
      )}
      {epicKey && (
        <span className="inline-flex items-center gap-1 rounded-my-base bg-my-layer-2 px-1.5 py-0.5 font-mono text-my-secondary">
          <Layers size={10} aria-hidden="true" />
          <span>{epicKey}</span>
        </span>
      )}
      {!primaryVersion && item.sprintName && (
        <span className="max-w-32 truncate text-my-tertiary">{item.sprintName}</span>
      )}
    </div>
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

function JiraActionDeliverySlot({ detail, selectedAction, comment, onCommentChange }: ExternalDeliverySlotProps): JSX.Element {
  const templates = [
    `【开发完成】已完成「${detail.item.title}」改动与自测，请测试同学验收。`,
    `【问题已修复】已定位并修复 ${detail.item.ref.displayKey} 对应逻辑，相关页面已验证通过。`
  ]
  return (
    <div className="space-y-2.5">
      {selectedAction && selectedAction.requiredFields.length > 0 && (
        <div className="rounded-my-base bg-my-warning-subtle px-3 py-2 text-my-xs text-my-warning-text">
          当前 Jira 工作流流转「{selectedAction.name}」声明了额外必填字段（
          {selectedAction.requiredFields.map((field) => field.name).join('、')}
          ）。若服务端拒绝流转，请点右上角前往 Jira 原页面补齐屏幕字段。
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-my-2xs text-my-tertiary">快捷回写模板：</span>
        {templates.map((tpl, idx) => (
          <Button
            key={idx}
            size="sm"
            variant="ghost"
            onClick={() => onCommentChange(comment.trim() ? `${comment.trim()}\n${tpl}` : tpl)}
          >
            {idx === 0 ? '提测验收说明' : '缺陷修复说明'}
          </Button>
        ))}
      </div>
    </div>
  )
}

function buildJiraAgentPrompt(detail: ExternalWorkItemDetail, focusStep?: string): string {
  const { item, descriptionText, externalDocs, attachments, codeActivities } = detail
  const lines: string[] = [
    `请帮我分析并推进 Jira 工单 ${item.ref.displayKey}「${item.title}」`,
    `当前状态：${item.statusName} · 优先级：${item.priorityName} · 类型：${item.itemTypeName} · 来源：${item.ref.url}`
  ]
  if (focusStep) {
    lines.push('', `本次聚焦步骤：${focusStep}`)
  }
  const cleanDesc = descriptionText.trim()
  if (cleanDesc) {
    lines.push('', '【工单正文】', cleanDesc.slice(0, 3000))
  }
  if (codeActivities && codeActivities.length > 0) {
    lines.push('', '【已关联代码提交】')
    for (const act of codeActivities.slice(0, 3)) {
      const scopeText = [act.repo, act.branch].filter(Boolean).join(' · ')
      lines.push(`- ${act.refLabel}${scopeText ? ` (${scopeText})` : ''}：${act.message || act.summary} (${act.url})`)
    }
  }
  if (externalDocs.length > 0) {
    lines.push('', '【关联外部文档】')
    for (const doc of externalDocs.slice(0, 4)) {
      lines.push(`- ${doc.title}: ${doc.url}`)
    }
  }
  if (attachments.length > 0) {
    lines.push('', `【工单附件（${attachments.length} 项）】`)
    for (const att of attachments.slice(0, 6)) {
      lines.push(`- ${att.filename}${att.isImage ? '（截图）' : ''}`)
    }
  }
  lines.push('', '请先结合当前仓库排查关联代码位置，给出具体实现方案与潜在影响点。')
  return lines.join('\n')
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
  extractRailProperties: extractJiraRailProperties,
  buildAgentPrompt: buildJiraAgentPrompt
}

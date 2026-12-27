import { createContext, useContext, type ReactNode } from 'react'
import type { MyStore } from '@/my/store'
import type { Issue, Label, Member } from '@/my/types'

export type WorkItemsTab = MyStore['workItemsTab']

/** The presentation consumes these fields without owning either backing store. */
export type WorkItemsStore = Pick<MyStore,
  | 'data' | 'layout' | 'groupBy' | 'orderBy' | 'filters' | 'display'
  | 'workItemsView' | 'workItemsTab' | 'setWorkItemsTab'
  | 'setLayout' | 'setGroupBy' | 'setOrderBy' | 'toggleFilter' | 'toggleFilterExclude' | 'clearFilters' | 'setDisplay'
  | 'openIssue' | 'updateIssue' | 'setCreateIssueOpen'
  | 'favorites' | 'toggleFavorite' | 'saveView'
>

export interface WorkItemFilterOption {
  id: string
  label: string
  icon?: ReactNode
  selected: boolean
  onToggle: () => void
}

export interface WorkItemFilterFacet {
  id: string
  label: string
  icon?: ReactNode
  options: WorkItemFilterOption[]
  onClear?: () => void
  emptyText?: string
}

export interface WorkItemActiveFilterChip {
  key: string
  category: string
  label: string
  icon?: ReactNode
  operator?: 'is' | 'is_not'
  onToggleOperator?: () => void
  onRemove: () => void
}

export interface WorkItemsSource {
  key: string
  kind: 'native' | 'collaboration'
  store: WorkItemsStore
  /** null displays all authorized projects; omission retains the native first project. */
  projectId?: string | null
  capabilities: {
    editableFields: readonly (keyof Issue)[]
    create: boolean
    favorites: boolean
    saveView: boolean
  }
  presentation?: {
    title?: string
    tabs?: Array<{ id: WorkItemsTab; label: string }>
    matchesTab?: (issue: Issue, tab: WorkItemsTab) => boolean
    headerTabsSlot?: ReactNode
    subHeader?: ReactNode
    hideSaveView?: boolean
    emptyState?: ReactNode
    identifier?: (issue: Issue) => string
    cycleMode?: 'week' | 'version'
    cycleIds?: (issue: Issue) => readonly string[]
    assigneeIds?: (issue: Issue) => readonly string[]
    assigneeOptions?: (issueId: string) => Member[]
    multiAssignee?: (issueId: string) => boolean
    /** 是否允许清空该条目的负责人；默认 true，协作空间非待分拣任务返回 false */
    allowClearAssignee?: (issueId: string) => boolean
    stateIds?: (issueId: string) => readonly string[]
    labelColor?: (label: Label) => string
    renderLabel?: (label: Label) => ReactNode
    renderRowMeta?: (issue: Issue) => ReactNode
    /** 行悬停/聚焦零位移快捷动作（如「打开工作区 / 启动工作区」） */
    renderRowQuickAction?: (issue: Issue) => ReactNode
    renderBoardReview?: (issue: Issue) => ReactNode
    keywordFilter?: {
      value: string
      placeholder?: string
      onChange: (value: string) => void
    }
    statusFilterFacet?: WorkItemFilterFacet
    extraFilterFacets?: WorkItemFilterFacet[]
    extraActiveChips?: WorkItemActiveFilterChip[]
    filterSearch?: ReactNode
    filterHeader?: ReactNode
    filterContent?: ReactNode
    hideGenericStateGroupFilter?: boolean
    additionalFilterCount?: number
    detailOpen?: boolean
    /** 当前在右侧抽屉打开的任务 ID，用于在背景列表中保持选中锚点高亮 */
    activeIssueId?: string | null
    startDateLabel?: string
    dueDateLabel?: string
    /** 筛选前的基准任务列表（用于计算隐藏条数、看板隐藏列 0/total 以及洞察侧栏分布） */
    unfilteredIssues?: readonly Issue[]
    /** 协作空间右键快捷动作：发起或续聊关联 Agent */
    canStartAgent?: (issue: Issue) => boolean
    onStartAgent?: (issueId: string) => void
    /** 协作空间任务类型目录，用于按类型分组 */
    issueTypes?: ReadonlyArray<{ id: string; name: string }>
    /** 洞察面板点选具体状态联动筛选（协作空间按 statusId，原生按 stateGroup） */
    insightActiveStatusIds?: readonly string[]
    onInsightToggleStatus?: (statusId: string) => void
  }
  setAssignees?: (issueId: string, ids: string[]) => Promise<void>
  canEditIssue?: (issueId: string, field: keyof Issue) => boolean
}

const WorkItemsContext = createContext<WorkItemsSource | null>(null)

export const WorkItemsProvider = WorkItemsContext.Provider

export function useWorkItemsSource(): WorkItemsSource {
  const source = useContext(WorkItemsContext)
  if (!source) throw new Error('WorkItemsPage requires its data source provider')
  return source
}

export function useWorkItems(): WorkItemsStore {
  return useWorkItemsSource().store
}

export function issueAssigneeIds(source: WorkItemsSource, issue: Issue): readonly string[] {
  return source.presentation?.assigneeIds?.(issue) ?? (issue.assigneeId ? [issue.assigneeId] : [])
}

export function issueCycleIds(source: WorkItemsSource, issue: Issue): readonly string[] {
  return source.presentation?.cycleIds?.(issue) ?? (issue.cycle ? [issue.cycle] : [])
}

export function issueIdentifier(source: WorkItemsSource, issue: Issue, ident: string): string {
  return source.presentation?.identifier?.(issue) ?? `${ident}-${issue.sequenceId}`
}

export function canEditWorkItem(source: WorkItemsSource, field: keyof Issue, issueId?: string): boolean {
  return source.capabilities.editableFields.includes(field) && (!issueId || source.canEditIssue?.(issueId, field) !== false)
}

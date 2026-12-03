import type { ReactNode } from 'react'
import type {
  ExternalWorkAction,
  ExternalWorkCapabilities,
  ExternalWorkItem,
  ExternalWorkItemDetail,
  ExternalWorkProject,
  ExternalWorkScope
} from '@shared/external-work'
import type { IntegrationConnection, ProviderId } from '@shared/integrations'

export interface ExternalWorkSourceDescriptor {
  readonly connection: IntegrationConnection
  readonly scope: ExternalWorkScope
  readonly label: string
  readonly hostLabel: string
}

export interface ExternalWorkQueryState {
  readonly projectId: string | null
  readonly presetId: string
  readonly rawQuery: string
  readonly searchText: string
}

export interface ExternalFilterSlotProps {
  readonly source: ExternalWorkSourceDescriptor
  readonly capabilities: ExternalWorkCapabilities | null
  readonly projects: readonly ExternalWorkProject[]
  readonly query: ExternalWorkQueryState
  readonly activeQuery: string
  readonly loading: boolean
  readonly onChange: (patch: Partial<ExternalWorkQueryState>) => void
  readonly onSubmitQuery: () => void
  readonly onReset: () => void
}

export interface ExternalDeliverySlotProps {
  readonly detail: ExternalWorkItemDetail
  readonly selectedAction: ExternalWorkAction | null
  readonly comment: string
  readonly onCommentChange: (value: string) => void
}

export interface ExternalRailProperty {
  readonly id: string
  readonly label: string
  readonly value: string
  readonly mono?: boolean
}

/**
 * 前端外部任务源插件接口（核心骨架 + 4 个厂商扩展槽）。
 * 新增任务管理工具（如禅道 ZenTao、GitLab Issues）只需实现此接口并注册，
 * 核心工作区和抽屉代码无需任何 if (provider === '...') 分支。
 */
export interface ExternalWorkFrontendPlugin {
  readonly providerId: ProviderId
  readonly displayName: string
  readonly defaultPresetId: string
  readonly queryLabel: string
  /** 槽位 1：厂商原生筛选条（如 Jira 的项目/预设/JQL，禅道的产品/迭代/指派） */
  readonly FilterSlot: (props: ExternalFilterSlotProps) => ReactNode
  /** 槽位 2：卡片轻量增强（如 Jira 的修复版本/Epic 标签，禅道的工时进度条） */
  readonly EnrichCardSlot: (props: { item: ExternalWorkItem }) => ReactNode
  /** 槽位 3：详情抽屉正文下方的厂商关联列表（如关联工单、子任务） */
  readonly DetailSlot: (props: { detail: ExternalWorkItemDetail; compact: boolean }) => ReactNode
  /** 槽位 4：交付回写伴随页的厂商提示与模板（如 Jira Transition 必填提示、禅道工时消耗） */
  readonly ActionDeliverySlot: (props: ExternalDeliverySlotProps) => ReactNode
  /** 可选：提取合入右侧属性栏的干净厂商属性（如修复版本、迭代、测试人员等） */
  readonly extractRailProperties?: (detail: ExternalWorkItemDetail) => ReadonlyArray<ExternalRailProperty>
  /** 将工单实况整理为可直接发给 Agent 的高质量上下文草稿 */
  readonly buildAgentPrompt: (detail: ExternalWorkItemDetail, focusStep?: string) => string
}

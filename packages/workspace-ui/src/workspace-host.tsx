import { createContext, useContext, type ComponentType, type ReactNode } from 'react'
import { LazyStage } from './controls/PageLoading'
import { EmptyState } from './controls/ui'
import type { OpenArtifactFrameProps } from './frame-types'

export type WorkspaceDeliveryFlowState =
  | 'ready_adopt'
  | 'conflict'
  | 'branch_mismatch'
  | 'check_failed'
  | 'adopted'
  | 'delivered'
  | 'direct_dirty'
  | 'clean'

export type WorkspaceDeliveryHoverPreview =
  | 'adopt'
  | 'push'
  | 'direct_push'
  | 'mr'
  | 'conflict'

export interface WorkspaceDeliveryAlternative {
  readonly id: string
  readonly label: string
  readonly hoverPreview?: WorkspaceDeliveryHoverPreview
  readonly onSelect: () => void
}

export interface WorkspaceDeliveryModel {
  readonly flow: {
    readonly isWorktree: boolean
    readonly state: WorkspaceDeliveryFlowState
    readonly conflictFileCount?: number
  }
  readonly primaryAction?: {
    readonly statusLabel: string
    readonly statusMeta?: string
    readonly statusTone?: 'neutral' | 'danger' | 'warning' | 'success'
    readonly buttonLabel: string
    readonly buttonTone: 'primary' | 'soft' | 'danger'
    readonly busy?: boolean
    readonly hoverPreview?: WorkspaceDeliveryHoverPreview
    readonly onExecute: () => void
    /** Runs where the button is; the surface around it stays open. */
    readonly inPlace?: boolean
    readonly alternatives?: readonly WorkspaceDeliveryAlternative[]
  }
  readonly settledStatus?: {
    readonly label: string
    readonly trailing?: string
    readonly trailingMono?: boolean
    readonly tone: 'success' | 'neutral'
  }
  readonly conditionalAlert?: {
    readonly tone: 'danger' | 'warning' | 'info' | 'neutral'
    readonly label: string
    readonly meta?: string
    readonly actionLabel: string
    readonly busy?: boolean
    readonly onAction: () => void
    readonly failedDetails?: readonly { readonly command: string; readonly exitCode: number | null }[]
    readonly onOpenLogs?: () => void
  }
  readonly ticketRow?: {
    readonly keyLabel: string
    readonly submitted?: boolean
    readonly primaryHighlight?: boolean
    readonly busy?: boolean
    readonly canSubmit: boolean
    readonly onSubmit?: () => void
    readonly canSync?: boolean
    readonly synced?: boolean
    readonly syncLabel?: string
    readonly onSync?: () => void
    readonly externalUrl?: string
    readonly commandCount?: number
    readonly onOpenLogs?: () => void
  }
  readonly branchMenuExtras?: {
    readonly canRevertTurn?: boolean
    readonly onRevertTurn?: () => void
    readonly nonCodeArtifactCount?: number
    readonly onOpenArtifacts?: () => void
    readonly onOpenReviewSession?: () => void
  }
  readonly errorText?: string | null
  readonly onDismissError?: () => void
}

export interface EmbeddedCruxChatConfig {
  onClose: () => void
  onOpenSettings?: (agentId: string) => void
  /** 当外部统一伴随舞台托管顶栏关闭按钮时隐藏内部重复关闭按钮 */
  hideCloseButton?: boolean
  /** 开启常驻 CruxBot（摘要、待拍板、托管与盯梢伴随工作台） */
  assistantMode?: boolean
  /** 伴随舞台的新对话草稿属于当前任务入口。 */
  draftContext?: string
  onDraftApplied?: (nonce: number) => void
  /** 外部注入到输入框的引用或指令草稿（由递增 nonce 触发一次） */
  pendingDraft?: { readonly nonce: number; readonly text: string; readonly mode: 'append' | 'replace' } | null
  /** 直接锁定渲染指定项目目录与已有对话线程（用于聚焦会话与执行舞台复用通用对话组件） */
  lockedThread?: {
    readonly root: string
    readonly threadId: string
    readonly agentId?: string
    /** 当外部伴随舞台已渲染页签标题时，合并收敛为单层紧凑上下文顶栏并隐藏重复标题 */
    readonly compactHeader?: boolean
    readonly hideDuplicateTitle?: boolean
    readonly hidePanelButton?: boolean
    readonly headerLeading?: ReactNode
    readonly headerTaskKey?: string
    readonly headerTitle?: string
    readonly headerInlineMeta?: ReactNode
    readonly headerTrailingActions?: ReactNode
    readonly renderHeaderTrailingStatus?: (context: {
      readonly dockedErrorVisible: boolean
      readonly canRestoreDismissedError: boolean
      readonly onRestoreDismissedError: () => void
    }) => ReactNode
    readonly headerStageControls?: ReactNode
    readonly overflowActions?: (close: () => void) => ReactNode
    readonly headerExtra?: ReactNode
    readonly transcriptHeader?: ReactNode
    readonly composerDock?: ReactNode
    readonly taskResult?: ReactNode
    readonly headerActions?: ReactNode
    /** 统一顶栏工作区浮层的任务执行扩展钩子（结构化交付模型、隔离副本清理、提交历史、协作动作等） */
    readonly workspacePopoverExtras?: {
      readonly badge?: {
        readonly tone: 'danger' | 'warning' | 'info' | 'success'
        readonly tooltip?: string
      } | null
      readonly deliveryModel?: WorkspaceDeliveryModel
      readonly onOpenGitHistory?: (targetRoot?: string, initialTab?: 'workspace' | 'history') => void
      readonly onOpenWorktree?: () => void
      readonly onOpenParentSession?: () => void
      readonly extraFooter?: (close: () => void) => ReactNode
    }
    /** 外部按需请求打开统一代码变更面板（nonce 递增时触发） */
    readonly openChangesRequest?: { readonly nonce: number; readonly scope?: 'turn' | 'workspace' | 'branch' }
  }
}

interface EmbeddedChatProps {
  active: boolean
  embeddedCrux: EmbeddedCruxChatConfig
}

export interface WorkspaceTerminalOpenRequest {
  readonly cwd?: string
  readonly label?: string
  readonly source?: string
}

interface WorkspaceHost {
  Chat?: ComponentType<EmbeddedChatProps>
  OpenArtifactFrame?: ComponentType<OpenArtifactFrameProps>
  WhiteboardEntry?: ComponentType<{ onBack(): void }>
  openTerminal?: (request?: WorkspaceTerminalOpenRequest) => void
  TerminalStageDock?: ComponentType<{ readonly scope: 'crux' }>
}

export const WorkspaceHostContext = createContext<WorkspaceHost>({})

export function EmbeddedChat(props: EmbeddedChatProps): JSX.Element {
  const { Chat } = useContext(WorkspaceHostContext)
  if (!Chat) return <EmptyState title="请在 crux 桌面端打开对话" />
  return <LazyStage variant="page" showFallback={props.active}><Chat {...props} /></LazyStage>
}

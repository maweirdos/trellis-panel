import type { ReactNode } from 'react'
import type { CruxRuntimeKind } from '@shared/crux'

/**
 * 可复用的「右侧抽屉 + 统一右侧伴随舞台（Companion Stage）」公共类型定义。
 * 供任务工作区及后续其他业务模块（收件箱、文档、迭代等）统一复用同一套多标签分栏交互契约。
 */

export type CompanionArtifact =
  | {
      readonly key: string
      readonly kind: 'design'
      readonly documentId: string
      readonly title: string
      readonly candidateId?: string
      readonly pageCount?: number
    }
  | {
      readonly key: string
      readonly kind: 'creation'
      readonly creationId: string
      readonly revisionId?: string
      readonly title: string
      readonly spaceId: string
      readonly revisionNumber?: number
      readonly ownerName?: string
    }
  | {
      readonly key: string
      readonly kind: 'custom'
      readonly title: string
      readonly icon?: 'image' | 'doc' | 'delivery'
      readonly externalUrl?: string
      /** 是否在伴随舞台顶栏显示「边看边改」按钮，表单类面板可设为 false 避免冗余入口 */
      readonly allowPairWithAgent?: boolean
      readonly render: (ctx: {
        onClose: () => void
        onReferenceToAgent: (draftText: string) => void
      }) => ReactNode
    }

export type CompanionStageMode = 'drawer' | 'split' | 'immersive'

export type CompanionTab =
  | {
      readonly id: string
      readonly kind: 'artifact'
      readonly title: string
      readonly artifact: CompanionArtifact
    }
  | {
      readonly id: 'agent-chat'
      readonly kind: 'agent'
      readonly title: string
      readonly agentId: string | null
    }
  | {
      readonly id: string
      readonly kind: 'execution'
      readonly title: string
      readonly sessionId: string
      readonly taskId: string
      readonly verificationRequest?: number
    }

export interface CompanionAgentLaunchOptions {
  readonly agentId: string | null
  readonly agentName?: string
  readonly runtimeKind?: CruxRuntimeKind
  readonly workingDirectory?: 'repo' | 'temp'
  /** 注入到右侧 Agent 输入框的引用/指令草稿 */
  readonly draftText?: string
  readonly draftMode?: 'append' | 'replace'
  /** 开启新会话还是保留当前会话 */
  readonly freshThread?: boolean
  /** 打开后将左侧切换为当前产物画布，进入「左画布 + 右 Agent」边看边改模式 */
  readonly pairWithArtifact?: CompanionArtifact
}

export interface CompanionHostBridge {
  /** 当前是否处于展开的双栏/沉浸伴随态（用于通知主面板自动收拢属性栏为紧凑胶囊） */
  readonly isSplit: boolean
  /** 当前正在伴随舞台展示的产物 key（用于卡片选中态高亮） */
  readonly activeArtifactKey: string | null
  /** 打开或切换到指定产物的伴随标签 */
  readonly openArtifact: (artifact: CompanionArtifact) => void
  /** 召唤 Agent 在右侧伴随舞台并肩对话 / 调研 / 边看边改 */
  readonly openAgentChat: (options: CompanionAgentLaunchOptions) => void
  /** 在右侧伴随舞台打开任务执行会话 */
  readonly openTaskExecution: (options: { sessionId: string; taskId: string; title: string; showVerification?: boolean }) => void
}

export function designArtifactKey(documentId: string, candidateId?: string): string {
  return candidateId ? `design:${documentId}:${candidateId}` : `design:${documentId}`
}

export function creationArtifactKey(creationId: string, revisionId?: string): string {
  return revisionId ? `creation:${creationId}:${revisionId}` : `creation:${creationId}`
}

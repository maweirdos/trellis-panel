import { createContext, Suspense, useContext, type ComponentType } from 'react'
import type { OpenArtifactFrameProps } from '../open-artifact/frame-types'
import { EmptyState } from '../my/ui'
import { PageLoading } from '../my/layout/PageLoading'

export interface EmbeddedCruxChatConfig {
  onClose: () => void
  onOpenSettings?: (agentId: string) => void
  /** 当外部统一伴随舞台托管顶栏关闭按钮时隐藏内部重复关闭按钮 */
  hideCloseButton?: boolean
  /** 开启个人常驻小助手（摘要、待拍板、托管与盯梢伴随工作台） */
  assistantMode?: boolean
  /** 外部注入到输入框的引用或指令草稿（由递增 nonce 触发一次） */
  pendingDraft?: { readonly nonce: number; readonly text: string; readonly mode: 'append' | 'replace' } | null
}

interface EmbeddedChatProps {
  active: boolean
  embeddedCrux: EmbeddedCruxChatConfig
}

interface WorkspaceHost {
  Chat?: ComponentType<EmbeddedChatProps>
  OpenArtifactFrame?: ComponentType<OpenArtifactFrameProps>
  WhiteboardEntry?: ComponentType<{ onBack(): void }>
}

export const WorkspaceHostContext = createContext<WorkspaceHost>({})

export function EmbeddedChat(props: EmbeddedChatProps): JSX.Element {
  const { Chat } = useContext(WorkspaceHostContext)
  if (!Chat) return <EmptyState title="请在 Crux 桌面端打开对话" />
  return <Suspense fallback={props.active ? <PageLoading /> : null}><Chat {...props} /></Suspense>
}

export interface OpenArtifactResolvedInfo {
  readonly artifactId: string
  readonly url: string
  readonly title: string
  readonly viewUrl: string
  readonly artifactType?: string
}

export interface OpenArtifactNativeComment {
  readonly id: string
  readonly index: number
  readonly label: string
  readonly text: string
}

export interface OpenArtifactFrameHandle {
  readonly openRename: () => void
  readonly reload: () => void
  readonly openExternal: () => void
  readonly setCommentMode: (active: boolean) => void
  readonly markPendingCommentsSent: (threadIds?: readonly string[]) => void
  readonly fitCanvas: () => void
  readonly commentMode: boolean
  readonly openCommentCount: number
  readonly pendingComments: readonly OpenArtifactNativeComment[]
  readonly canRename: boolean
  readonly canOpenExternal: boolean
  readonly typeLabel: string
}

export interface OpenArtifactViewportInsets {
  readonly left: number
  readonly right: number
}

export interface OpenArtifactAskSelection {
  readonly artifactId: string
  readonly artifactTitle: string
  readonly editorType: string
  readonly target: string
}

export interface OpenArtifactFrameProps {
  readonly artifactId: string
  readonly title: string
  readonly artifactType?: string
  readonly viewUrl: string
  readonly threadId?: string
  readonly showBack?: boolean
  readonly embeddedInTab?: boolean
  readonly allowRename?: boolean
  readonly onBack?: () => void
  readonly onRenamed?: (nextTitle: string) => void
  readonly onRequestDelete?: () => void
  readonly onResolved?: (info: OpenArtifactResolvedInfo) => void
  readonly onPromptFromPage?: (prompt: string) => void
  readonly onSelectAskContext?: (selection: OpenArtifactAskSelection) => void
  readonly onViewportInsetsChange?: (insets: OpenArtifactViewportInsets) => void
  readonly onOpenExternal?: (url: string) => void
  readonly onActionsChange?: (handle: OpenArtifactFrameHandle | null) => void
}

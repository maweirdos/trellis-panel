import type { CruxWorkspaceContext } from '@shared/crux-remote'

export interface WorkspaceSession {
  context(): CruxWorkspaceContext
  isCurrent(): boolean
}

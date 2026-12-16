import { projectRootKey } from '../my/navigation'
import { useMy, type ChatWorkdirMode } from '../my/store'
import { useApp } from '../store'
import { useConversationNavigation } from './conversation-navigation-store'

/** Only continue the chat switch after the requested project has actually opened. */
export async function openChatProject(path: string): Promise<string | null> {
  const key = projectRootKey(path)
  const app = useApp.getState()
  if (!key || projectRootKey(app.snapshot?.meta.root) === key) return key

  const opening = app.openProjectPath(path, { keepPage: true })
  const revision = useApp.getState().projectOpenRevision
  await opening
  const current = useApp.getState()
  if (current.projectOpenRevision !== revision || current.navigationRevision !== app.navigationRevision) return null
  if (current.openError || projectRootKey(current.snapshot?.meta.root) !== key) {
    throw new Error(current.openError || '请重新选择要打开的工程。')
  }
  return key
}

export function selectChatDirectory(mode: ChatWorkdirMode): void {
  // A history preview can point at another project without changing the active project.
  useConversationNavigation.setState({ pendingOpen: null, activeCodeTarget: null })
  useMy.getState().setChatWorkdirMode(mode)
}

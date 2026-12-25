/** Legacy document entry now shares the main-owned versioned view registry. */
import type { WindowDeps } from './deps'
import { registerDocumentViewIpc } from './document-views'

export function registerDocsIpc(deps: WindowDeps): void { registerDocumentViewIpc(deps) }

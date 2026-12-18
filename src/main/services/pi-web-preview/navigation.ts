import type { WebContents } from 'electron'
import { openArtifactService } from '@main/services/open-artifact/service'
import type { PiWebPreviewService } from './index'

const guarded = new WeakSet<WebContents>()
const OPEN_ARTIFACT_BINDING = 'open-artifact:shell'

function isOpenArtifactDescendant(
  frame: Electron.WebFrameMain,
  bindings: ReadonlyMap<number, string>
): boolean {
  let cursor = frame.parent
  while (cursor && cursor.parent) {
    if (bindings.get(cursor.frameTreeNodeId) === OPEN_ARTIFACT_BINDING) return true
    cursor = cursor.parent
  }
  return false
}

function targetsPreviewHost(value: string, service: PiWebPreviewService): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' && service.isPreviewHost(url.host)
  } catch {
    return false
  }
}

/** CSP resource directives do not prevent a frame from replacing its document. */
export function installPiWebPreviewNavigation(sender: WebContents, service: PiWebPreviewService): void {
  if (guarded.has(sender)) return
  guarded.add(sender)
  const bindings = new Map<number, string>()
  const guard = (event: Electron.Event<{ url: string; isMainFrame: boolean; frame: Electron.WebFrameMain | null }>): void => {
    if (event.isMainFrame) return
    try {
      const frame = event.frame
      if (!frame || !frame.parent) { event.preventDefault(); return }
      const live = new Set(sender.mainFrame.framesInSubtree.map(item => item.frameTreeNodeId))
      live.add(frame.frameTreeNodeId)
      for (const id of bindings.keys()) if (!live.has(id)) bindings.delete(id)
      const artifactService = openArtifactService()

      // Nested frames (depth >= 2) are only allowed inside an already authenticated
      // Open Artifact Shell iframe, restricted to local loopback/srcdoc/blob targets
      // and never allowed to cross into any active pi-web-preview server.
      if (frame.parent.parent) {
        if (
          isOpenArtifactDescendant(frame, bindings)
          && !targetsPreviewHost(event.url, service)
          && artifactService.isAllowedNestedFrameUrl(event.url)
        ) {
          return
        }
        event.preventDefault()
        return
      }

      const bound = bindings.get(frame.frameTreeNodeId)
      // Preserve the existing app-owned srcDoc preview, but never let a lease shed its response CSP.
      if (!bound && (event.url === 'about:srcdoc' || event.url === 'about:blank')) return

      // Allow top-level Open Artifact Shell iframe bound strictly to the active local daemon origin.
      if (
        (!bound || bound === OPEN_ARTIFACT_BINDING)
        && !targetsPreviewHost(event.url, service)
        && artifactService.isAllowedTopFrameUrl(event.url)
      ) {
        if (!bound && bindings.size >= 64) { event.preventDefault(); return }
        bindings.set(frame.frameTreeNodeId, OPEN_ARTIFACT_BINDING)
        return
      }

      const target = service.navigationLease(sender.id, event.url)
      if (!target || bound && target !== bound || !bound && bindings.size >= 64) { event.preventDefault(); return }
      bindings.set(frame.frameTreeNodeId, target)
    } catch { event.preventDefault() }
  }
  sender.on('will-frame-navigate', guard)
  // This also fences redirects while the frame still has an initial about:blank document.
  sender.on('will-redirect', guard)
  sender.once('destroyed', () => bindings.clear())
}

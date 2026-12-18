import { clipboard, shell } from 'electron'
import { z } from 'zod'
import { cancelDocSearch, searchProjectDocs } from '@main/services/doc-search-service'
import { openLocalDocumentLink } from '@main/services/local-document-links'
import { registerResourceParticipant } from '@main/services/resource-governor'
import { writeSpecFile, computeSpecBacklinks, readTextWithMtime } from '@main/services/scan'
import { openExternalHttpUrl } from '@main/services/window-navigation'
import { getProjectGeneration, getProjectRoot, getSnapshot, sendSnapshot, safeReadText } from '@main/state'
import { errorText } from '@shared/errors'
import { ipcInvoke } from '@shared/ipc-channels'
import { IpcErrorCode, ipcFail, noProject } from '@shared/ipc-errors'
import { handle } from './registry'

function documentsRevision(): number | undefined {
  const snapshot = getSnapshot()
  return snapshot?.documentsRevision ?? snapshot?.scannedAt
}

export function registerFilesIpc(): void {
  const requestIdSchema = z.uuid()
  const searches = new Map<number, { requestId?: string }>()
  handle(ipcInvoke.fs.readText, (_e, absPath: string) => {
    const base = safeReadText(absPath)
    if (base.ok) {
      const withM = readTextWithMtime(absPath)
      return { ...base, mtime: withM.mtime }
    }
    return base
  })

  handle(ipcInvoke.fs.writeSpec, (_e, absPath: string, content: string, expectedMtime?: number) => {
    const root = getProjectRoot()
    if (!root) return noProject()
    try {
      writeSpecFile(root, absPath, content, expectedMtime)
      sendSnapshot()
      return { ok: true }
    } catch (e) {
      const conflict = typeof e === 'object' && e !== null && 'conflict' in e && Boolean((e as { conflict?: unknown }).conflict)
      const msg = errorText(e, '写入失败')
      if (conflict) return ipcFail(IpcErrorCode.Conflict, msg, { conflict: true })
      return ipcFail(IpcErrorCode.Io, msg)
    }
  })

  handle(ipcInvoke.spec.backlinks, () => {
    const root = getProjectRoot()
    if (!root) return noProject()
    try {
      return { ok: true, counts: computeSpecBacklinks(root) }
    } catch (e) {
      return { ...ipcFail(IpcErrorCode.Io, errorText(e, '统计失败')), counts: {} }
    }
  })

  handle(ipcInvoke.docs.cancel, ({ sender }, requestId: unknown) => {
    if (!requestIdSchema.safeParse(requestId).success) return ipcFail(IpcErrorCode.InvalidArg, '检索编号无效')
    if (searches.get(sender.id)?.requestId === requestId) {
      searches.delete(sender.id)
      cancelDocSearch(sender.id)
    }
    return { ok: true }
  })

  handle(ipcInvoke.docs.search, async ({ sender }, query: string, group: 'all' | 'spec' | 'workspace', requestId?: unknown) => {
    const root = getProjectRoot()
    if (!root) return { ...noProject(), hits: [] }
    if (typeof query !== 'string') return ipcFail(IpcErrorCode.InvalidArg, '检索内容无效', { hits: [] })
    const parsedId = requestIdSchema.optional().safeParse(requestId)
    if (!parsedId.success) return ipcFail(IpcErrorCode.InvalidArg, '检索编号无效', { hits: [] })
    if (sender.isDestroyed()) return ipcFail(IpcErrorCode.Conflict, '检索已取消', { hits: [] })
    const generation = getProjectGeneration()
    const scope = group === 'spec' || group === 'workspace' ? group : 'all'
    const owner = sender.id
    const token = { requestId: parsedId.data }
    searches.set(owner, token)
    const cancel = (): void => {
      if (searches.get(owner) !== token) return
      searches.delete(owner)
      cancelDocSearch(owner)
    }
    const onNavigate = (details: Electron.WebContentsDidStartNavigationEventParams): void => {
      if (details.isMainFrame && !details.isSameDocument) cancel()
    }
    sender.on('did-start-navigation', onNavigate)
    sender.once('render-process-gone', cancel)
    sender.once('destroyed', cancel)
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const revision = documentsRevision()
        const result = await searchProjectDocs(root, generation, owner, query, scope, registerResourceParticipant, revision)
        if (sender.isDestroyed() || searches.get(owner) !== token || getProjectRoot() !== root || getProjectGeneration() !== generation) break
        if (!result.ok || documentsRevision() === revision) return result
      }
      return ipcFail(IpcErrorCode.Conflict, '文档范围已变化，请重新检索', { hits: [] })
    } catch {
      return ipcFail(IpcErrorCode.Io, '文档检索失败，请重试', { hits: [] })
    } finally {
      if (searches.get(owner) === token) searches.delete(owner)
      sender.removeListener('did-start-navigation', onNavigate)
      sender.removeListener('render-process-gone', cancel)
      sender.removeListener('destroyed', cancel)
    }
  })

  handle(ipcInvoke.shell.reveal, (_e, p: string) => {
    shell.showItemInFolder(p)
  })

  handle(ipcInvoke.shell.openInEditor, (_e, p: string) => {
    if (process.env.VSCODE) shell.openExternal(`vscode://file/${p}`)
    else shell.openPath(p)
  })

  handle(ipcInvoke.shell.openExternal, (_e, url: unknown) => openExternalHttpUrl(url))
  handle(ipcInvoke.shell.openLocalDocument, (_e, href: unknown) => openLocalDocumentLink(href, getProjectRoot()))

  handle(ipcInvoke.util.clipboard, (_e, text: string) => {
    clipboard.writeText(text)
  })
}

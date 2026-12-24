import { createContext } from 'react'
import { projectRootKey } from '@/my/navigation'

export interface ChatProjectFile {
  readonly path: string
  readonly line?: number
}

export interface ChatArtifactLinkHandler {
  readonly match: (href: string) => boolean
  readonly open: (href: string, label?: string) => Promise<boolean> | boolean
}

export const ChatProjectFileLinks = createContext<{
  readonly root?: string
  readonly open?: (file: ChatProjectFile) => void
  readonly artifact?: ChatArtifactLinkHandler
} | null>(null)

const LOOPBACK_ARTIFACT_PATH = /^\/(?:a|artifact|artifacts|v|view)(?:\/|$)/i

/** 识别聊天消息中的 Open Artifact 链接（协议地址或本机画布地址），优先在右侧内置侧栏打开。 */
export function isOpenArtifactUrl(href: string, daemonOrigin?: string | null): boolean {
  const trimmed = href.trim()
  if (!trimmed) return false
  if (/^open-artifact:\/\//i.test(trimmed)) return true
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (daemonOrigin && parsed.origin === daemonOrigin) return true
    const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
    if (!isLoopback) return false
    return LOOPBACK_ARTIFACT_PATH.test(parsed.pathname) || parsed.searchParams.has('ticket')
  } catch {
    return false
  }
}

export function formatComposerFileLink(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).replace(/[\\[\]]/gu, '\\$&')
  const href = path.split('/').map(part => encodeURIComponent(part).replace(/[()]/gu, letter => `%${letter.charCodeAt(0).toString(16)}`)).join('/')
  return `[${name}](./${href})`
}

export function resolveChatProjectFile(href: string, root: string, inline = false): ChatProjectFile | null {
  if (!href || href.length > 8192 || /[\u0000-\u0020\u007f<>|"*?]/u.test(href)) return null
  if (/^[a-z][a-z\d+.-]*:/i.test(href) && !/^(?:file:\/\/\/|[a-z]:[/\\])/i.test(href) &&
    !/^[a-z][a-z\d+.-]*:\d+(?::\d+)?(?:#.*)?$/i.test(href)) return null
  const hash = href.indexOf('#')
  const fragment = hash === -1 ? '' : href.slice(hash + 1)
  let path = (hash === -1 ? href : href.slice(0, hash)).replace(/^file:\/\//i, '')
  if (/%(?:2f|5c)/i.test(path)) return null
  try { path = decodeURIComponent(path).replace(/\\/g, '/') } catch { return null }
  if (path.includes('//')) return null
  if (/^\/[a-z]:\//iu.test(path)) path = path.slice(1)
  const position = /:(\d+)(?::\d+)?$/u.exec(path)
  if (position) path = path.slice(0, position.index)
  const lineText = position?.[1] ?? /^(?:L|line=)(\d+)(?:-L\d+)?$/iu.exec(fragment)?.[1]
  if (fragment && !lineText) return null
  const line = lineText === undefined ? undefined : Number(lineText)
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) return null
  if (path.startsWith('/') || /^[a-z]:\//iu.test(path)) {
    const canonicalRoot = projectRootKey(root)
    const canonicalPath = projectRootKey(path)
    const prefix = canonicalRoot?.endsWith('/') ? canonicalRoot : `${canonicalRoot}/`
    if (!canonicalRoot || !canonicalPath?.startsWith(prefix)) return null
    path = path.slice(prefix.length)
  } else {
    path = path.replace(/^(?:\.\/)+/u, '')
  }
  const parts = path.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || /[\u0000-\u001f\u007f:<>|"*?%]/u.test(part))) return null
  const name = parts.at(-1) ?? ''
  const lastDot = name.lastIndexOf('.')
  const ext = lastDot > 0 ? name.slice(lastDot + 1) : ''
  const hasKnownFilename = /^(?:Dockerfile|Makefile|LICENSE|README)$/iu.test(name)
  const hasValidExt = /^[\p{L}_][\p{L}\d_-]{0,15}$/u.test(ext) || /^(?:7z|3ds|3gp)$/iu.test(ext)
  if (!hasKnownFilename && !hasValidExt) return null
  if (inline && line === undefined && parts.length === 1) return null
  if (inline && line === undefined && /^(?:origin|upstream)$/u.test(parts[0] ?? '') && parts.length === 2) return null
  return { path, ...(line !== undefined && { line }) }
}

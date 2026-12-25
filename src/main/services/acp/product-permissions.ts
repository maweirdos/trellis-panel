import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import type { ConversationRuntimePermissionRequest } from '@main/services/pi/runtime-port'
import {
  captureAcpPermissionToolFacts, formatAcpPermissionReview, hasNativeEditContent, isAcpPermissionReviewable,
  type AcpPermissionReview, type AcpPermissionToolFacts,
} from '@shared/acp-permission-review'

type ToolEvent = AcpPermissionToolFacts & {
  toolCallId: string
  sessionUpdate?: string
  status?: string | null
}

const invalidEdit = '文件变更不完整或在确认前发生了变化，请拒绝或停止后核对。'
const invalidPath = '文件或运行目录超出授权工程、包含链接或已发生变化，请拒绝或停止后核对。'
const fold = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value

/** Walk from the owned root without following a link, including dangling links
 * above a file that will only be created after approval. */
function observePaths(root: string, review: AcpPermissionReview): string {
  const base = resolve(root)
  if (fold(realpathSync.native(base)) !== fold(base)) throw Error(invalidPath)
  const seen = new Set<string>()
  const identities: string[] = []
  const observe = (path: string, kind: 'directory' | 'new' | 'existing' | 'file'): void => {
    if (!path || path !== path.trim() || /[\u0000-\u001f\u007f]/.test(path) || /^(?:[\\/]{2}|[a-z]:[^\\/])/i.test(path)
      || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(path) || path.slice(parse(path).root.length).includes(':')) throw Error(invalidPath)
    const target = resolve(base, path)
    const rel = relative(base, target)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || (!rel && kind !== 'directory') || seen.has(fold(target))) throw Error(invalidPath)
    seen.add(fold(target))
    const parts = rel ? rel.split(sep) : []
    if (parts.some(part => /^(?:\.git|\.codex|\.agents)$/i.test(part) || /[. ]$/.test(part)
      || process.platform === 'win32' && /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw Error(invalidPath)
    let current = base
    for (let i = 0; i <= parts.length; i++) {
      if (i > 0) current = join(current, parts[i - 1])
      const stat = lstatSync(current, { bigint: true, throwIfNoEntry: false })
      if (!stat) {
        if (i === 0 || kind === 'existing' || kind === 'directory') throw Error(invalidPath)
        identities.push(`missing:${current}`)
        return
      }
      const directory = i < parts.length || kind === 'directory'
      if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : kind === 'new' || !stat.isFile() || stat.nlink !== 1n)) throw Error(invalidPath)
      if (process.platform === 'win32' && fold(realpathSync.native(current)) !== fold(current)) throw Error(invalidPath)
      identities.push(`${current}:${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${directory ? '' : stat.ctimeNs}`)
    }
  }
  if (review.cwd) {
    if (!isAbsolute(review.cwd)) throw Error(invalidPath)
    observe(review.cwd, 'directory')
  }
  for (const change of review.changes ?? []) {
    if (change.oldPath) {
      if (!isAbsolute(change.oldPath)) throw Error(invalidPath)
      observe(change.oldPath, 'existing')
    }
    if (change.operation && !isAbsolute(change.path)) throw Error(invalidPath)
    const create = change.operation === 'add' || change.operation === 'move'
    observe(change.path, create ? 'new' : change.operation ? 'existing' : 'file')
  }
  return JSON.stringify(identities)
}

/** Owned by one live session. Only current-turn, pre-approval tool facts are kept. */
export class ProductPermissionTools {
  private readonly tools = new Map<string, AcpPermissionToolFacts>()

  clear(): void {
    this.tools.clear()
  }

  private retain(id: string, facts: AcpPermissionToolFacts): void {
    this.tools.set(id, facts)
    if (this.tools.size > 64) {
      const oldest = this.tools.keys().next().value
      if (oldest !== undefined) this.tools.delete(oldest)
    }
  }

  observe(event: ToolEvent): void {
    const id = event.toolCallId
    if (!id) return
    const prior = this.tools.get(id)
    const incoming = captureAcpPermissionToolFacts(event)
    const edit = incoming.kind === 'edit' || prior?.kind === 'edit' ||
      Array.isArray(incoming.content) && incoming.content.some(item => item?.type === 'diff')
    const firstUpdate = !prior && event.sessionUpdate !== 'tool_call'
    const complete = event.sessionUpdate === 'tool_call_update' && incoming.kind === 'edit'
      && (event.status === 'pending' || event.status === 'in_progress') && hasNativeEditContent(incoming.content)
    const changed = (['content', 'locations', 'kind'] as const).some(key =>
      prior?.[key] !== undefined && incoming[key] !== undefined && JSON.stringify(prior[key]) !== JSON.stringify(incoming[key]))
    if (prior?.unavailable || incoming.unavailable || changed || event.status === 'completed' || event.status === 'failed'
      || event.sessionUpdate === 'tool_call_content_chunk' || edit && firstUpdate && !complete) {
      this.retain(id, { unavailable: prior?.unavailable ?? incoming.unavailable ?? invalidEdit })
    } else {
      this.retain(id, captureAcpPermissionToolFacts({ ...prior, ...incoming }))
    }
  }

  review(root: string, raw: ConversationRuntimePermissionRequest['raw'], redact: (value: string) => string) {
    const id = raw.toolCall.toolCallId
    const prior = this.tools.get(id)
    // Any subsequent update, duplicate request, eviction or turn change
    // invalidates the decision that is waiting for this exact snapshot.
    const consumed = { unavailable: invalidEdit }
    this.retain(id, consumed)
    const review = formatAcpPermissionReview(raw.toolCall, { request: raw._meta, options: raw.options }, prior, redact)
    const denied = (reason: string) => ({ review: { unavailable: reason, details: '' } as AcpPermissionReview, current: () => false })
    if (!id || !isAcpPermissionReviewable(review)) return denied(review.unavailable ?? invalidEdit)
    try {
      const original = observePaths(root, review)
      return {
        review,
        current: (): boolean => {
          try { return this.tools.get(id) === consumed && original === observePaths(root, review) }
          catch { return false }
        },
      }
    } catch { return denied(invalidPath) }
  }
}

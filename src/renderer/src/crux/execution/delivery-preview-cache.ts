import type {
  CodeDeliveryMember,
  CodeDeliveryPreview,
  CodeDeliveryPreviewRequest,
} from '@shared/task-code-delivery'
import {
  isActiveTaskExecutionStatus,
  type TaskExecutionResult,
  type TaskExecutionSession,
} from '@shared/task-execution-session'
import { prewarmTaskEditors } from './TaskEditorActions'
import { taskExecutionApi } from './api'

export const PREVIEW_CACHE_TTL_MS = 120_000
export const PREVIEW_FRESH_SKIP_MS = 1_500
const PREVIEW_CACHE_MAX = 16

export interface CachedDeliveryPreview {
  readonly preview: CodeDeliveryPreview
  readonly at: number
  readonly signature?: string
}

const deliveryPreviewCache = new Map<string, CachedDeliveryPreview>()
const inFlightPreviewRequests = new Map<string, Promise<TaskExecutionResult<CodeDeliveryPreview>>>()

export function hasDeliveryMember(member: CodeDeliveryMember): boolean {
  return Boolean(
    member.availablePaths.length || member.files.length || member.outgoing || member.published
    || member.needsSource || member.reviewUrl || member.actions.includes('reconcile')
    || member.records.some(record => record.action !== 'sync' && record.action !== 'reconcile'),
  )
}

export function deliveryMemberPriority(member: CodeDeliveryMember): number {
  if (member.actions.includes('reconcile')) return 0
  if (!hasDeliveryMember(member)) return 4
  if (member.actions.some(action => action !== 'sync' && (action !== 'review' || !member.reviewUrl))) return 1
  return member.published ? 3 : 2
}

export function sortDeliveryMembers(members: readonly CodeDeliveryMember[]): CodeDeliveryMember[] {
  return [...members].sort((a, b) => deliveryMemberPriority(a) - deliveryMemberPriority(b))
}

export function deliverySessionSignature(session: TaskExecutionSession): string {
  return JSON.stringify([
    session.delivery?.adoptedAt ?? null,
    session.turnDelivery?.commandId ?? null,
    session.codeDelivery?.records.length ?? 0,
    session.adoptionRecords?.map(record => `${record.key}:${record.state}:${record.afterTree}`).join(',') ?? '',
  ])
}

function previewCacheKey(sessionId: string, versionId?: string): string {
  return `${sessionId}|${versionId ?? ''}`
}

export function readCachedDeliveryPreview(
  sessionId: string,
  versionId?: string,
): CachedDeliveryPreview | undefined {
  const key = previewCacheKey(sessionId, versionId)
  const hit = deliveryPreviewCache.get(key)
  if (!hit) return undefined
  if (Date.now() - hit.at > PREVIEW_CACHE_TTL_MS) {
    deliveryPreviewCache.delete(key)
    return undefined
  }
  return hit
}

export function writeCachedDeliveryPreview(
  sessionId: string,
  versionId: string | undefined,
  preview: CodeDeliveryPreview,
  signature?: string,
): void {
  const key = previewCacheKey(sessionId, versionId)
  if (deliveryPreviewCache.has(key)) deliveryPreviewCache.delete(key)
  deliveryPreviewCache.set(key, { preview, at: Date.now(), signature })
  if (deliveryPreviewCache.size > PREVIEW_CACHE_MAX) {
    const oldest = deliveryPreviewCache.keys().next()
    if (!oldest.done) deliveryPreviewCache.delete(oldest.value)
  }
}

export function invalidateCachedDeliveryPreview(sessionId: string): void {
  const prefix = `${sessionId}|`
  for (const key of Array.from(deliveryPreviewCache.keys())) {
    if (key.startsWith(prefix)) deliveryPreviewCache.delete(key)
  }
}

export function fetchDeliveryPreview(
  request: CodeDeliveryPreviewRequest,
  signature?: string,
): Promise<TaskExecutionResult<CodeDeliveryPreview>> {
  const client = taskExecutionApi()
  if (!client?.previewCodeDelivery) {
    return Promise.resolve({ ok: false, error: '请重启 Crux 桌面端后重新核对。' })
  }
  const flightKey = JSON.stringify([
    request.sessionId,
    request.versionId ?? '',
    request.onlyKey ?? '',
    request.choices ?? null,
    signature ?? '',
  ])
  const existing = inFlightPreviewRequests.get(flightKey)
  if (existing) return existing

  const pending = client.previewCodeDelivery(request).then(result => {
    if (result.ok && !request.onlyKey && !request.choices) {
      writeCachedDeliveryPreview(request.sessionId, request.versionId, {
        ...result.data,
        members: sortDeliveryMembers(result.data.members),
      }, signature)
    }
    return result
  }).finally(() => {
    if (inFlightPreviewRequests.get(flightKey) === pending) {
      inFlightPreviewRequests.delete(flightKey)
    }
  })

  inFlightPreviewRequests.set(flightKey, pending)
  return pending
}

export function prewarmDeliverySession(
  session: TaskExecutionSession,
  options?: { readonly minAgeMs?: number },
): void {
  if (
    isActiveTaskExecutionStatus(session.status)
    || session.stopIntent
    || session.botDelegation?.state === 'driving'
    || session.intent !== 'implement'
    || session.workspace.isolation === 'readonly'
  ) {
    return
  }
  const memberKey = session.workspace.childWorktrees?.[0]?.relPath
    ?? session.workspace.directMembers?.[0]?.relPath
    ?? '.'
  prewarmTaskEditors(session.id, memberKey, 'task')

  const versionId = session.externalRef?.selectedFixVersionId
  const signature = deliverySessionSignature(session)
  const cached = readCachedDeliveryPreview(session.id, versionId)
  const minAgeMs = options?.minAgeMs ?? 5_000
  if (cached && cached.signature === signature && Date.now() - cached.at < minAgeMs) return

  void fetchDeliveryPreview({ sessionId: session.id, versionId }, signature).catch(() => {
    // Best-effort background prewarm; dialog handles real error reporting on open.
  })
}

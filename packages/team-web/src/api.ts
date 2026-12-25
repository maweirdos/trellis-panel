/**
 * Team Web 知识库 v2 REST 客户端。
 * 复用 team-service 的浏览器会话认证、CSRF 校验与 session-proof 隔离机制，
 * 兼容 `{ ok: true, value }` 标准信封与直接 JSON 载荷。
 */
import { sessionProofHeaders, sessionVerified } from '@shared/contracts/team-session'
import type {
  KbBuildRagContextInput,
  KbChunk,
  KbCollection,
  KbCreateCollectionInput,
  KbDocument,
  KbDocumentDetail,
  KbDocumentStatus,
  KbIngestNoteInput,
  KbIngestUploadItem,
  KbIngestUploadsInput,
  KbRagEvidencePack,
  KbScope,
  KbSearchQuery,
  KbSearchResponse,
  KbUpdateCollectionInput,
  KbWorkspaceStats
} from '@shared/kb-v2'
import { ApiError, authEvents, isClientSession } from './client'
import { TEAM_MAX_REQUEST_BYTES, TEAM_MAX_RESPONSE_BYTES, type TeamSession } from './contracts'

export type KbHttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE'

export interface KbRequestContext {
  projectId: string
  session: TeamSession
  signal?: AbortSignal
  timeoutMs?: number
  maxRequestBytes?: number
  notifyDenied?: boolean
}

export interface KbListDocumentsParams {
  collectionId?: string
  scope?: KbScope | 'all'
  spaceId?: string
  format?: string
  status?: KbDocumentStatus
  q?: string
  tag?: string
  limit?: number
  offset?: number
}

export interface KbUploadDocumentsResponse {
  ingested: KbDocument[]
  skipped: string[]
  errors: Array<{ fileName: string; message: string }>
}

export interface KbSyncMaterialsResponse {
  synced: number
  skipped: number
  collections: KbCollection[]
}

export interface KbUpdateDocumentBody {
  title?: string
  content?: string
  collectionId?: string
  tags?: string[]
  enabled?: boolean
  expectedContentHash?: string
}

export interface KbAdoptTaskBody {
  taskId: string
  chunkSeq?: number
  note?: string
  spaceId?: string
}

export interface KbAdoptTaskResponse {
  adopted: true
  taskId: string
  documentId: string
  referenceId?: string
}

export interface KbProjectTaskSummary {
  id: string
  title: string
  spaceId: string
  spaceName?: string
  statusName?: string
}

const DEFAULT_TIMEOUT_MS = 15_000
const LONG_TIMEOUT_MS = 45_000
const UPLOAD_MAX_REQUEST_BYTES = 24 * 1024 * 1024

function kbBasePath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/kb`
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value))
  }
  const encoded = search.toString()
  return encoded ? `?${encoded}` : ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function kbRequest<T>(
  method: KbHttpMethod,
  path: string,
  ctx: KbRequestContext,
  body?: unknown
): Promise<T> {
  if (!/^\/api\//.test(path) || path.includes('\\') || path.includes('#')) {
    throw new ApiError('INVALID_PATH', '请求地址不属于团队接口')
  }
  const { session } = ctx
  if (!session || session.authentication !== 'browser' || !session.csrfToken || !isClientSession(session)) {
    throw new ApiError('UNAUTHENTICATED', '请先核对当前登录账号')
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const abort = (): void => controller.abort()
  ctx.signal?.addEventListener('abort', abort, { once: true })
  if (ctx.signal?.aborted) controller.abort()

  const mutating = method !== 'GET'
  const encoded = body === undefined ? undefined : JSON.stringify(body)
  const requestLimit = ctx.maxRequestBytes ?? TEAM_MAX_REQUEST_BYTES * 2
  if (encoded && new TextEncoder().encode(encoded).byteLength > requestLimit) {
    clearTimeout(timeout)
    ctx.signal?.removeEventListener('abort', abort)
    throw new ApiError('CAPACITY_EXCEEDED', '请求内容超过传输上限')
  }

  const headers: Record<string, string> = {
    ...sessionProofHeaders(session.csrfToken)
  }
  if (mutating) {
    headers['X-CSRF-Token'] = session.csrfToken
  }
  if (encoded !== undefined) {
    headers['Content-Type'] = 'application/json'
  }

  try {
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
      headers,
      body: encoded
    })

    if (!isClientSession(session)) {
      await response.body?.cancel().catch(() => {})
      throw new ApiError('OWNER_CHANGED', '登录账号已变更，请刷新后重试')
    }
    if (response.ok && !sessionVerified(response.headers)) {
      await response.body?.cancel().catch(() => {})
      throw new ApiError('SESSION_PROOF_UNAVAILABLE', '团队服务未完成账号隔离核对', response.status)
    }

    const declaredLength = Number(response.headers.get('Content-Length'))
    if (Number.isFinite(declaredLength) && declaredLength > TEAM_MAX_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => {})
      throw new ApiError('INVALID_RESPONSE', '响应超过读取上限', response.status)
    }

    let raw: unknown = null
    if (response.body) {
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        for (;;) {
          const next = await reader.read()
          if (next.done) break
          total += next.value.byteLength
          if (total > TEAM_MAX_RESPONSE_BYTES) {
            throw new ApiError('INVALID_RESPONSE', '响应超过读取上限', response.status)
          }
          chunks.push(next.value)
        }
      } catch (error) {
        await reader.cancel().catch(() => {})
        throw error
      } finally {
        reader.releaseLock()
      }
      if (!isClientSession(session)) {
        throw new ApiError('OWNER_CHANGED', '登录账号已变更，请刷新后重试')
      }
      const joined = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        joined.set(chunk, offset)
        offset += chunk.byteLength
      }
      if (total > 0) {
        try {
          raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(joined))
        } catch {
          throw new ApiError('INVALID_RESPONSE', '响应格式无法解析', response.status)
        }
      }
    }

    if (isRecord(raw) && raw.ok === false) {
      const code = typeof raw.code === 'string' ? raw.code : 'REQUEST_FAILED'
      const message = typeof raw.error === 'string' ? raw.error : '请求失败'
      if (code === 'SESSION_CHANGED') {
        authEvents.dispatchEvent(new Event('external-session-changed'))
      }
      if (ctx.notifyDenied !== false && !ctx.signal?.aborted && [401, 403].includes(response.status)) {
        authEvents.dispatchEvent(new CustomEvent('denied', { detail: response.status }))
      }
      throw new ApiError(code, message, response.status, mutating && response.status >= 500)
    }

    if (!response.ok) {
      const message = isRecord(raw) && typeof raw.error === 'string' ? raw.error : `请求失败 (${response.status})`
      if (ctx.notifyDenied !== false && !ctx.signal?.aborted && [401, 403].includes(response.status)) {
        authEvents.dispatchEvent(new CustomEvent('denied', { detail: response.status }))
      }
      throw new ApiError(
        response.status === 404 ? 'NOT_FOUND' : 'REQUEST_FAILED',
        message,
        response.status,
        mutating && response.status >= 500
      )
    }

    if (isRecord(raw) && raw.ok === true) {
      if ('value' in raw) return raw.value as T
      if ('data' in raw) return raw.data as T
    }
    return raw as T
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError(
      'NETWORK_UNAVAILABLE',
      controller.signal.aborted ? '请求已取消或超时' : '无法连接团队服务',
      0,
      mutating
    )
  } finally {
    clearTimeout(timeout)
    ctx.signal?.removeEventListener('abort', abort)
  }
}

/* ---------------- 知识库 v2 REST 接口（16 个端点） ---------------- */

export function kbGetStats(
  ctx: KbRequestContext,
  params?: { spaceId?: string }
): Promise<{ stats: KbWorkspaceStats }> {
  const qs = buildQuery({ spaceId: params?.spaceId })
  return kbRequest('GET', `${kbBasePath(ctx.projectId)}/stats${qs}`, ctx)
}

export function kbListCollections(
  ctx: KbRequestContext,
  params?: { scope?: KbScope | 'all'; spaceId?: string }
): Promise<{ collections: KbCollection[] }> {
  const qs = buildQuery({ scope: params?.scope, spaceId: params?.spaceId })
  return kbRequest('GET', `${kbBasePath(ctx.projectId)}/collections${qs}`, ctx)
}

export function kbCreateCollection(
  ctx: KbRequestContext,
  body: KbCreateCollectionInput
): Promise<{ collection: KbCollection }> {
  return kbRequest('POST', `${kbBasePath(ctx.projectId)}/collections`, ctx, body)
}

export function kbUpdateCollection(
  ctx: KbRequestContext,
  collectionId: string,
  body: Omit<KbUpdateCollectionInput, 'id'>
): Promise<{ collection: KbCollection }> {
  return kbRequest(
    'PATCH',
    `${kbBasePath(ctx.projectId)}/collections/${encodeURIComponent(collectionId)}`,
    ctx,
    body
  )
}

export function kbDeleteCollection(
  ctx: KbRequestContext,
  collectionId: string
): Promise<{ deleted: true; deletedDocumentCount: number }> {
  return kbRequest(
    'DELETE',
    `${kbBasePath(ctx.projectId)}/collections/${encodeURIComponent(collectionId)}`,
    ctx
  )
}

export function kbListDocuments(
  ctx: KbRequestContext,
  params?: KbListDocumentsParams
): Promise<{ documents: KbDocument[]; total: number }> {
  const qs = buildQuery({
    collectionId: params?.collectionId,
    scope: params?.scope,
    spaceId: params?.spaceId,
    format: params?.format,
    status: params?.status,
    q: params?.q,
    tag: params?.tag,
    limit: params?.limit,
    offset: params?.offset
  })
  return kbRequest('GET', `${kbBasePath(ctx.projectId)}/documents${qs}`, ctx)
}

export function kbCreateNote(
  ctx: KbRequestContext,
  body: KbIngestNoteInput
): Promise<{ document: KbDocument }> {
  return kbRequest('POST', `${kbBasePath(ctx.projectId)}/documents/note`, ctx, body)
}

export function kbUploadDocuments(
  ctx: KbRequestContext,
  body: KbIngestUploadsInput
): Promise<KbUploadDocumentsResponse> {
  return kbRequest(
    'POST',
    `${kbBasePath(ctx.projectId)}/documents/uploads`,
    {
      ...ctx,
      timeoutMs: ctx.timeoutMs ?? LONG_TIMEOUT_MS,
      maxRequestBytes: ctx.maxRequestBytes ?? UPLOAD_MAX_REQUEST_BYTES
    },
    body
  )
}

export function kbSyncMaterials(
  ctx: KbRequestContext,
  body: { spaceId?: string } = {}
): Promise<KbSyncMaterialsResponse> {
  return kbRequest(
    'POST',
    `${kbBasePath(ctx.projectId)}/documents/sync-materials`,
    { ...ctx, timeoutMs: ctx.timeoutMs ?? LONG_TIMEOUT_MS },
    body
  )
}

export function kbGetDocument(
  ctx: KbRequestContext,
  documentId: string
): Promise<{ document: KbDocumentDetail }> {
  return kbRequest(
    'GET',
    `${kbBasePath(ctx.projectId)}/documents/${encodeURIComponent(documentId)}`,
    ctx
  )
}

export function kbUpdateDocument(
  ctx: KbRequestContext,
  documentId: string,
  body: KbUpdateDocumentBody
): Promise<{ document: KbDocumentDetail }> {
  return kbRequest(
    'PATCH',
    `${kbBasePath(ctx.projectId)}/documents/${encodeURIComponent(documentId)}`,
    ctx,
    body
  )
}

export function kbDeleteDocument(
  ctx: KbRequestContext,
  documentId: string
): Promise<{ deleted: true }> {
  return kbRequest(
    'DELETE',
    `${kbBasePath(ctx.projectId)}/documents/${encodeURIComponent(documentId)}`,
    ctx
  )
}

export function kbListDocumentChunks(
  ctx: KbRequestContext,
  documentId: string
): Promise<{ chunks: KbChunk[] }> {
  return kbRequest(
    'GET',
    `${kbBasePath(ctx.projectId)}/documents/${encodeURIComponent(documentId)}/chunks`,
    ctx
  )
}

export function kbReindexDocument(
  ctx: KbRequestContext,
  documentId: string
): Promise<{ document: KbDocument }> {
  return kbRequest(
    'POST',
    `${kbBasePath(ctx.projectId)}/documents/${encodeURIComponent(documentId)}/reindex`,
    { ...ctx, timeoutMs: ctx.timeoutMs ?? LONG_TIMEOUT_MS },
    {}
  )
}

export function kbAdoptDocumentToTask(
  ctx: KbRequestContext,
  documentId: string,
  body: KbAdoptTaskBody
): Promise<KbAdoptTaskResponse> {
  return kbRequest(
    'POST',
    `${kbBasePath(ctx.projectId)}/documents/${encodeURIComponent(documentId)}/adopt-task`,
    ctx,
    body
  )
}

export function kbSearch(
  ctx: KbRequestContext,
  body: KbSearchQuery
): Promise<{ response: KbSearchResponse }> {
  return kbRequest('POST', `${kbBasePath(ctx.projectId)}/search`, ctx, body)
}

export function kbBuildRagContext(
  ctx: KbRequestContext,
  body: KbBuildRagContextInput
): Promise<{ pack: KbRagEvidencePack }> {
  return kbRequest('POST', `${kbBasePath(ctx.projectId)}/rag-context`, ctx, body)
}

/* ---------------- 辅助：读取工作区任务列表 & 浏览器文件转 Base64 ---------------- */

export async function kbListProjectTasks(ctx: KbRequestContext): Promise<KbProjectTaskSummary[]> {
  try {
    const raw = await kbRequest<unknown>(
      'GET',
      `/api/projects/${encodeURIComponent(ctx.projectId)}/crux/snapshot`,
      { ...ctx, notifyDenied: false }
    )
    if (!isRecord(raw) || !isRecord(raw.snapshot)) return []
    const snap = raw.snapshot
    const spaces = Array.isArray(snap.spaces) ? snap.spaces : []
    const tasks = Array.isArray(snap.tasks) ? snap.tasks : []
    const taskStatuses = Array.isArray(snap.taskStatuses) ? snap.taskStatuses : []
    const spaceMap = new Map<string, string>()
    const archivedSpaceIds = new Set<string>()
    for (const s of spaces) {
      if (isRecord(s) && typeof s.id === 'string' && typeof s.name === 'string') {
        if (s.archived === true) archivedSpaceIds.add(s.id)
        else spaceMap.set(s.id, s.name)
      }
    }
    const statusMap = new Map<string, { name: string; category?: string }>()
    for (const st of taskStatuses) {
      if (isRecord(st) && typeof st.id === 'string' && typeof st.name === 'string') {
        statusMap.set(st.id, {
          name: st.name,
          category: typeof st.category === 'string' ? st.category : undefined
        })
      }
    }
    const out: KbProjectTaskSummary[] = []
    for (const t of tasks) {
      if (!isRecord(t) || typeof t.id !== 'string' || typeof t.title !== 'string' || typeof t.spaceId !== 'string') continue
      if (t.archived === true || archivedSpaceIds.has(t.spaceId)) continue
      const status = typeof t.statusId === 'string' ? statusMap.get(t.statusId) : undefined
      if (status?.category === 'cancelled') continue
      out.push({
        id: t.id,
        title: t.title,
        spaceId: t.spaceId,
        spaceName: spaceMap.get(t.spaceId),
        statusName: status?.name
      })
    }
    return out
  } catch {
    return []
  }
}

export async function fileToKbUploadItem(file: File): Promise<KbIngestUploadItem> {
  const buffer = await file.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  const chunkSize = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return {
    fileName: file.name,
    mimeType: file.type || undefined,
    contentBase64: btoa(binary)
  }
}

export function isKbNotFoundError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404
}

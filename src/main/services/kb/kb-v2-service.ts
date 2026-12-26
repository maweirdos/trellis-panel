/**
 * Crux Desktop 知识库 v2 主服务门面。
 * 统一封装合集管理、多格式导入、网页剪藏、笔记/规范 CAS 编辑、批量操作、
 * 混合检索、Agent RAG 证据包、项目同步、团队空间同步、任务关联与向量配置。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { proxiedFetch } from '@main/services/proxy'
import {
  computeKbEvidenceLevel,
  KB_V2_SUPPORTED_EXTENSIONS,
  type KbAdoptToTaskInput,
  type KbAdoptToTaskResult,
  type KbAvailableTask,
  type KbBatchDocumentActionInput,
  type KbBatchDocumentResult,
  type KbBuildRagContextInput,
  type KbCollection,
  type KbCreateCollectionInput,
  type KbDeleteCollectionInput,
  type KbDeleteCollectionResult,
  type KbDeleteDocumentInput,
  type KbDeleteDocumentResult,
  type KbDocument,
  type KbDocumentDetail,
  type KbEmbeddingSettings,
  type KbGetDocumentInput,
  type KbIngestFilesInput,
  type KbIngestNoteInput,
  type KbIngestResult,
  type KbIngestUrlInput,
  type KbListAvailableTasksInput,
  type KbListChunksInput,
  type KbListChunksResult,
  type KbListCollectionsInput,
  type KbListDocumentsInput,
  type KbListDocumentsResult,
  type KbRagEvidencePack,
  type KbReindexCollectionInput,
  type KbReindexDocumentInput,
  type KbSaveDocumentInput,
  type KbSearchHit,
  type KbSearchQuery,
  type KbSearchResponse,
  type KbSetDocumentEnabledInput,
  type KbShareToTeamInput,
  type KbShareToTeamResult,
  type KbStatsInput,
  type KbSyncProjectInput,
  type KbSyncResult,
  type KbSyncTeamSpaceInput,
  type KbUpdateCollectionInput,
  type KbUpdateEmbeddingSettingsInput,
  type KbWorkspaceStats
} from '@shared/kb-v2'
import {
  closeKbV2Engine,
  DEFAULT_PERSONAL_COLLECTION_ID,
  emitKbProgress,
  getKbEngine,
  getLoadedKbEngine,
  withKbProgressJob
} from './kb-v2-core'
import {
  isEditableKbDocument,
  readFreshDiskMtime,
  resolveEditableDiskTarget,
  resolveSpecBacklinks,
  saveEditableDiskTarget,
  syncProjectKnowledge
} from './kb-v2-project-sync'
import {
  getPublicEmbeddingSettings,
  isWeknoraConnected,
  kbDatabasePath,
  saveEmbeddingSettings
} from './kb-v2-settings'
import {
  adoptDocumentToTask,
  fetchRemoteTeamChunks,
  hydrateRemoteTeamDocument,
  isTeamPrefixedDocId,
  listAvailableTasksForKb,
  searchRemoteTeamKb,
  shareDocumentToTeam,
  syncTeamSpaceKnowledge
} from './kb-v2-team-bridge'

const SUPPORTED_EXT_SET = new Set<string>(KB_V2_SUPPORTED_EXTENSIONS)
const MAX_INGEST_FILE_BYTES = 16 * 1024 * 1024
const MAX_URL_BYTES = 4 * 1024 * 1024
const URL_FETCH_TIMEOUT_MS = 15_000
const MAX_EXPANDED_FILES = 500
const EXPAND_IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'build',
  'release',
  'coverage',
  '.next',
  '.turbo',
  '__pycache__'
])

export class KbServiceError extends Error {
  constructor(
    readonly kind: 'invalid' | 'not_found' | 'conflict' | 'denied' | 'io' | 'upstream',
    message: string,
    readonly conflict = false
  ) {
    super(message)
    this.name = 'KbServiceError'
  }
}

function slugifyName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return cleaned || 'note'
}

function matchesTeamSpaceFilter(itemSpaceId: string | undefined, scope: string | undefined, targetSpaceId: string | undefined): boolean {
  if (!targetSpaceId) return true
  if (scope === 'team') {
    // 团队范围内同时保留当前空间合集与项目级共享合集
    return !itemSpaceId || itemSpaceId === targetSpaceId
  }
  return itemSpaceId === targetSpaceId
}

function expandDroppedPaths(filePaths: string[]): { files: string[]; skipped: Array<{ source: string; reason: string }> } {
  const files: string[] = []
  const skipped: Array<{ source: string; reason: string }> = []
  const seen = new Set<string>()

  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || files.length >= MAX_EXPANDED_FILES) return
    let entries: string[]
    try {
      entries = readdirSync(dir).sort()
    } catch {
      return
    }
    for (const name of entries) {
      if (files.length >= MAX_EXPANDED_FILES) break
      if (name.startsWith('.') || EXPAND_IGNORE_DIRS.has(name)) continue
      const full = join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        walk(full, depth + 1)
      } else if (st.isFile()) {
        const ext = extname(name).toLowerCase()
        if (!SUPPORTED_EXT_SET.has(ext)) continue
        const key = process.platform === 'win32' ? full.toLowerCase() : full
        if (!seen.has(key)) {
          seen.add(key)
          files.push(full)
        }
      }
    }
  }

  for (const raw of filePaths) {
    const abs = resolve(raw)
    if (!existsSync(abs)) {
      skipped.push({ source: raw, reason: '文件不存在' })
      continue
    }
    let st
    try {
      st = statSync(abs)
    } catch {
      skipped.push({ source: raw, reason: '无法读取文件状态' })
      continue
    }
    if (st.isDirectory()) {
      walk(abs, 0)
    } else if (st.isFile()) {
      const ext = extname(abs).toLowerCase()
      if (!SUPPORTED_EXT_SET.has(ext)) {
        skipped.push({ source: basename(abs), reason: `暂不支持的格式 (${ext || '无扩展名'})` })
        continue
      }
      if (st.size > MAX_INGEST_FILE_BYTES) {
        skipped.push({ source: basename(abs), reason: '文件超过 16 MB 大小限制' })
        continue
      }
      const key = process.platform === 'win32' ? abs.toLowerCase() : abs
      if (!seen.has(key)) {
        seen.add(key)
        files.push(abs)
      }
    }
  }

  return { files, skipped }
}

function enrichDocumentDetail(
  detail: KbDocumentDetail,
  collectionReadonly: boolean,
  projectRoot: string | null,
  includeBacklinks: boolean
): KbDocumentDetail {
  const editable = isEditableKbDocument(detail, collectionReadonly, projectRoot)
  const diskTarget = resolveEditableDiskTarget(detail, projectRoot)
  const freshMtime = diskTarget ? readFreshDiskMtime(diskTarget.absPath) : detail.diskMtimeMs
  const backlinks =
    includeBacklinks && detail.sourceKind === 'trellis-spec' && projectRoot && detail.sourceUri
      ? resolveSpecBacklinks(projectRoot, detail.sourceUri)
      : detail.backlinks

  return {
    ...detail,
    editable,
    ...(freshMtime !== undefined ? { diskMtimeMs: freshMtime } : {}),
    ...(backlinks ? { backlinks } : {})
  }
}

function mergeSearchHits(localHits: KbSearchHit[], remoteHits: KbSearchHit[], topK: number, minScore: number): KbSearchHit[] {
  if (remoteHits.length === 0) return localHits.slice(0, topK)
  const byKey = new Map<string, KbSearchHit>()
  for (const hit of localHits) {
    byKey.set(`${hit.contentHash}:${hit.chunkSeq}`, hit)
  }
  for (const hit of remoteHits) {
    const key = `${hit.contentHash}:${hit.chunkSeq}`
    const prev = byKey.get(key)
    if (!prev || hit.score > prev.score) {
      byKey.set(key, hit)
    }
  }
  return Array.from(byKey.values())
    .filter((h) => h.score >= minScore)
    .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt)
    .slice(0, topK)
}

function formatRagContext(query: string, hits: KbSearchHit[], maxChars: number): KbRagEvidencePack {
  const budget = Math.max(400, maxChars)
  const citations: KbSearchHit[] = []
  const sections: string[] = []
  let used = 0

  for (let i = 0; i < hits.length; i += 1) {
    const hit = hits[i]
    const heading = hit.headingPath.length > 0 ? ` § ${hit.headingPath.join(' / ')}` : ''
    const loc = hit.startLine > 0 && hit.endLine >= hit.startLine ? ` (L${hit.startLine}-L${hit.endLine})` : ''
    const pathNote = hit.relativePath ? ` · ${hit.relativePath}` : ''
    const header = `[${i + 1}] ${hit.documentTitle}${heading}${loc}${pathNote} [score=${Math.round(hit.score * 100)}%]\n`
    const remaining = budget - used - header.length - 4
    if (remaining < 80) break
    const body = hit.chunkText.length > remaining ? `${hit.chunkText.slice(0, remaining - 1)}…` : hit.chunkText
    const block = `${header}${body}`
    sections.push(block)
    citations.push(hit)
    used += block.length + 2
  }

  const formattedContext = sections.join('\n\n')
  return {
    query,
    evidenceLevel: computeKbEvidenceLevel(citations),
    totalChars: formattedContext.length,
    citations,
    formattedContext
  }
}

export class KbV2DesktopService {
  async getStats(input?: KbStatsInput): Promise<KbWorkspaceStats> {
    const engine = await getKbEngine()
    const weknoraConnected = isWeknoraConnected()
    const base = engine.getStats(undefined, { weknoraConnected })

    if (!input?.scope || (input.scope === 'all' && !input.spaceId)) {
      return base
    }

    const cols = await this.listCollections({
      scope: input.scope,
      spaceId: input.spaceId,
      includeEmpty: true
    })
    const colIds = new Set(cols.map((c) => c.id))
    const allDocs = engine.listDocuments({
      scope: input.scope === 'all' ? undefined : input.scope,
      limit: 5000
    })
    const docs = allDocs.filter((d) => colIds.has(d.collectionId))
    return {
      totalCollections: cols.length,
      totalDocuments: docs.length,
      totalChunks: docs.reduce((sum, d) => sum + d.chunkCount, 0),
      indexedDocuments: docs.filter((d) => d.status === 'ready' && d.enabled).length,
      indexingDocuments: docs.filter((d) => d.status === 'indexing').length,
      errorDocuments: docs.filter((d) => d.status === 'error').length,
      ...(base.lastSyncedAt !== undefined ? { lastSyncedAt: base.lastSyncedAt } : {}),
      embeddingMode: base.embeddingMode,
      weknoraConnected
    }
  }

  async listCollections(input?: KbListCollectionsInput): Promise<KbCollection[]> {
    const engine = await getKbEngine()
    const raw = engine.listCollections({
      scope: input?.scope && input.scope !== 'all' ? input.scope : undefined
    })
    return raw.filter((col) => {
      if (input?.includeEmpty === false && col.documentCount === 0) return false
      if (!matchesTeamSpaceFilter(col.spaceId, input?.scope ?? col.scope, input?.spaceId)) return false
      return true
    })
  }

  async createCollection(input: KbCreateCollectionInput): Promise<KbCollection> {
    const name = input.name.trim()
    if (!name) throw new KbServiceError('invalid', '知识合集名称不能为空')
    const engine = await getKbEngine()
    return engine.createCollection({
      name,
      icon: input.icon,
      scope: input.scope,
      spaceId: input.spaceId,
      projectId: input.projectId,
      teamId: input.teamId,
      visibility: input.visibility,
      sourceKind: input.sourceKind,
      sourcePath: input.sourcePath,
      autoSync: input.autoSync
    })
  }

  async updateCollection(input: KbUpdateCollectionInput): Promise<KbCollection> {
    const engine = await getKbEngine()
    const existing = engine.getCollection(input.id)
    if (!existing) throw new KbServiceError('not_found', '知识合集不存在')
    if (input.name !== undefined && !input.name.trim()) {
      throw new KbServiceError('invalid', '知识合集名称不能为空')
    }
    const updated = engine.updateCollection(input.id, {
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.icon !== undefined ? { icon: input.icon } : {}),
      ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
      ...(input.sourcePath !== undefined ? { sourcePath: input.sourcePath } : {}),
      ...(input.autoSync !== undefined ? { autoSync: input.autoSync } : {})
    })
    if (!updated) throw new KbServiceError('not_found', '知识合集不存在')
    return updated
  }

  async deleteCollection(input: KbDeleteCollectionInput): Promise<KbDeleteCollectionResult> {
    if (input.id === DEFAULT_PERSONAL_COLLECTION_ID) {
      throw new KbServiceError('denied', '默认个人知识库不支持删除')
    }
    const engine = await getKbEngine()
    const existing = engine.getCollection(input.id)
    if (!existing) throw new KbServiceError('not_found', '知识合集不存在')

    const docs = engine.listDocuments({ collectionId: input.id, limit: 5000 })
    if (input.deleteDocuments === false && docs.length > 0) {
      for (const doc of docs) {
        const detail = engine.getDocument(doc.id)
        if (!detail) continue
        await engine.upsertDocument({
          ...detail,
          id: detail.id,
          collectionId: DEFAULT_PERSONAL_COLLECTION_ID,
          scope: 'personal',
          visibility: 'personal',
          version: typeof detail.version === 'number' ? detail.version : undefined,
          forceReindex: true
        })
      }
    }

    const ok = engine.deleteCollection(input.id)
    if (!ok) throw new KbServiceError('not_found', '知识合集不存在')
    return {
      deletedId: input.id,
      deletedDocuments: input.deleteDocuments === false ? 0 : docs.length
    }
  }

  async listDocuments(input?: KbListDocumentsInput): Promise<KbListDocumentsResult> {
    const engine = await getKbEngine()
    const all = engine.listDocuments({
      scope: input?.scope && input.scope !== 'all' ? input.scope : undefined,
      collectionId: input?.collectionId,
      collectionIds: input?.collectionIds,
      search: input?.query,
      formats: input?.formats,
      tags: input?.tags,
      status: input?.status,
      enabled: input?.includeDisabled === false ? true : undefined,
      limit: 5000,
      offset: 0
    })

    const filtered = input?.spaceId
      ? all.filter((doc) => matchesTeamSpaceFilter(doc.spaceId, input.scope ?? doc.scope, input.spaceId))
      : all

    const sort = input?.sort ?? 'updated'
    filtered.sort((a, b) => {
      if (sort === 'created') return b.createdAt - a.createdAt || a.title.localeCompare(b.title)
      if (sort === 'title') return a.title.localeCompare(b.title, 'zh-CN')
      if (sort === 'size') return b.sizeBytes - a.sizeBytes || b.updatedAt - a.updatedAt
      return b.updatedAt - a.updatedAt || a.title.localeCompare(b.title)
    })

    const total = filtered.length
    const offset = Math.max(input?.offset ?? 0, 0)
    const limit = Math.min(Math.max(input?.limit ?? 200, 1), 1000)
    const items = filtered.slice(offset, offset + limit)
    return {
      items,
      total,
      hasMore: offset + items.length < total
    }
  }

  async getDocument(input: KbGetDocumentInput, projectRoot: string | null): Promise<KbDocumentDetail> {
    const engine = await getKbEngine()
    let detail: KbDocumentDetail | null = engine.getDocument(input.documentId)
    if (!detail && isTeamPrefixedDocId(input.documentId)) {
      detail = await hydrateRemoteTeamDocument(engine, input.documentId)
    }
    if (!detail) throw new KbServiceError('not_found', '知识文档不存在')
    const col = engine.getCollection(detail.collectionId)
    return enrichDocumentDetail(detail, Boolean(col?.readonly), projectRoot, input.includeBacklinks !== false)
  }

  async listChunks(input: KbListChunksInput): Promise<KbListChunksResult> {
    const engine = await getKbEngine()
    let all = engine.listChunks(input.documentId)
    if (all.length === 0 && !engine.getDocument(input.documentId) && isTeamPrefixedDocId(input.documentId)) {
      all = await fetchRemoteTeamChunks(engine, input.documentId)
    }
    const needle = input.query?.trim().toLowerCase() ?? ''
    const filtered = needle
      ? all.filter(
          (chunk) =>
            chunk.text.toLowerCase().includes(needle) ||
            chunk.headingPath.some((h) => h.toLowerCase().includes(needle))
        )
      : all
    const total = filtered.length
    const offset = Math.max(input.offset ?? 0, 0)
    const limit = Math.min(Math.max(input.limit ?? 200, 1), 1000)
    const items = filtered.slice(offset, offset + limit)
    return {
      items,
      total,
      hasMore: offset + items.length < total
    }
  }

  async ingestFiles(input: KbIngestFilesInput): Promise<KbIngestResult> {
    const engine = await getKbEngine()
    const col = engine.getCollection(input.collectionId)
    if (!col) throw new KbServiceError('not_found', '目标知识合集不存在')
    if (col.readonly) throw new KbServiceError('denied', '只读知识合集不允许直接导入')

    const { files, skipped } = expandDroppedPaths(input.filePaths)
    const documents: KbDocument[] = []
    const errors: Array<{ source: string; error: string }> = []

    await withKbProgressJob(
      { scope: input.scope ?? col.scope, spaceId: input.spaceId ?? col.spaceId, collectionId: col.id },
      async (jobId) => {
        emitKbProgress({
          jobId,
          scope: input.scope ?? col.scope,
          spaceId: input.spaceId ?? col.spaceId,
          collectionId: col.id,
          phase: 'queued',
          processed: 0,
          total: files.length,
          message: `准备导入 ${files.length} 个文件`
        })

        for (let i = 0; i < files.length; i += 1) {
          const filePath = files[i]
          const fileName = basename(filePath)
          emitKbProgress({
            jobId,
            scope: input.scope ?? col.scope,
            spaceId: input.spaceId ?? col.spaceId,
            collectionId: col.id,
            documentTitle: fileName,
            phase: 'parsing',
            processed: i,
            total: files.length
          })
          try {
            const res = await engine.ingestFile({
              collectionId: col.id,
              filePath,
              filename: fileName,
              relativePath: fileName,
              sourceKind: 'upload',
              sourceUri: filePath,
              scope: input.scope ?? col.scope,
              spaceId: input.spaceId ?? col.spaceId,
              visibility: input.visibility ?? col.visibility,
              tags: input.tags
            })
            if (res.document.status === 'error') {
              errors.push({ source: fileName, error: res.document.errorMessage ?? '文档解析失败' })
            } else {
              documents.push(res.document)
            }
          } catch (err) {
            errors.push({
              source: fileName,
              error: err instanceof Error ? err.message : '导入失败'
            })
          }
        }

        emitKbProgress({
          jobId,
          scope: input.scope ?? col.scope,
          spaceId: input.spaceId ?? col.spaceId,
          collectionId: col.id,
          phase: 'completed',
          processed: files.length,
          total: files.length
        })
      }
    )

    return { documents, skipped, errors }
  }

  async ingestNote(input: KbIngestNoteInput, projectRoot: string | null): Promise<KbDocumentDetail> {
    const title = input.title.trim()
    if (!title) throw new KbServiceError('invalid', '笔记标题不能为空')
    const engine = await getKbEngine()
    const col = engine.getCollection(input.collectionId)
    if (!col) throw new KbServiceError('not_found', '目标知识合集不存在')
    if (col.readonly) throw new KbServiceError('denied', '只读知识合集不允许新建笔记')

    const hashTail = createHash('sha256').update(`${title}:${Date.now()}`).digest('hex').slice(0, 8)
    const relPath = `notes/${slugifyName(title)}-${hashTail}.md`

    const res = await withKbProgressJob(
      { scope: input.scope ?? col.scope, spaceId: input.spaceId ?? col.spaceId, collectionId: col.id, documentTitle: title },
      () =>
        engine.upsertDocument({
          collectionId: col.id,
          title,
          content: input.content,
          format: 'md',
          sourceKind: 'note',
          relativePath: relPath,
          scope: input.scope ?? col.scope,
          spaceId: input.spaceId ?? col.spaceId,
          visibility: input.visibility ?? col.visibility,
          tags: input.tags ?? []
        })
    )

    return this.getDocument({ documentId: res.document.id, includeBacklinks: false }, projectRoot)
  }

  async ingestUrl(input: KbIngestUrlInput, projectRoot: string | null): Promise<KbDocumentDetail> {
    let parsedUrl: URL
    try {
      parsedUrl = new URL(input.url.trim())
    } catch {
      throw new KbServiceError('invalid', '请输入有效的网页链接（http:// 或 https://）')
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new KbServiceError('invalid', '仅支持抓取 http:// 或 https:// 网页')
    }

    const engine = await getKbEngine()
    const col = engine.getCollection(input.collectionId)
    if (!col) throw new KbServiceError('not_found', '目标知识合集不存在')
    if (col.readonly) throw new KbServiceError('denied', '只读知识合集不允许导入网页')

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), URL_FETCH_TIMEOUT_MS)
    timer.unref()

    let bytes: Buffer
    let contentType = ''
    try {
      const response = await proxiedFetch(parsedUrl.href, {
        method: 'GET',
        signal: controller.signal,
        redirect: 'follow',
        headers: {
          Accept: 'text/html,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.5',
          'User-Agent': 'Crux-KB/2.0'
        }
      })
      if (!response.ok) {
        throw new KbServiceError('upstream', `网页抓取失败（HTTP ${response.status}）`)
      }
      contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      const headerLen = Number(response.headers.get('content-length') ?? 0)
      if (headerLen > MAX_URL_BYTES) {
        throw new KbServiceError('invalid', '网页内容超过 4 MB 抓取上限')
      }
      if (!response.body) {
        bytes = Buffer.from(await response.arrayBuffer())
      } else {
        const reader = response.body.getReader()
        const chunks: Uint8Array[] = []
        let total = 0
        try {
          for (;;) {
            const read = await reader.read()
            if (read.done) break
            total += read.value.byteLength
            if (total > MAX_URL_BYTES) {
              throw new KbServiceError('invalid', '网页内容超过 4 MB 抓取上限')
            }
            chunks.push(read.value)
          }
        } finally {
          await reader.cancel().catch(() => {})
        }
        bytes = Buffer.concat(chunks)
      }
    } catch (err) {
      if (err instanceof KbServiceError) throw err
      const aborted = controller.signal.aborted
      throw new KbServiceError('upstream', aborted ? '网页抓取超时，请检查网络或代理设置' : `网页抓取失败：${err instanceof Error ? err.message : '网络不可达'}`)
    } finally {
      clearTimeout(timer)
    }

    const ext = contentType.includes('markdown')
      ? '.md'
      : contentType.includes('json')
        ? '.json'
        : contentType.includes('text/plain')
          ? '.txt'
          : '.html'
    const slug = slugifyName(input.title || parsedUrl.hostname + '-' + parsedUrl.pathname.split('/').filter(Boolean).slice(-1)[0])
    const filename = `${slug}${ext}`

    const res = await withKbProgressJob(
      { scope: input.scope ?? col.scope, spaceId: input.spaceId ?? col.spaceId, collectionId: col.id, documentTitle: input.title || parsedUrl.href },
      () =>
        engine.ingestBuffer({
          collectionId: col.id,
          filename,
          bytes,
          title: input.title?.trim() || undefined,
          sourceKind: 'url',
          sourceUri: parsedUrl.href,
          relativePath: parsedUrl.href,
          scope: input.scope ?? col.scope,
          spaceId: input.spaceId ?? col.spaceId,
          visibility: input.visibility ?? col.visibility,
          tags: input.tags
        })
    )

    if (res.document.status === 'error') {
      throw new KbServiceError('upstream', res.document.errorMessage ?? '网页解析失败')
    }
    return this.getDocument({ documentId: res.document.id, includeBacklinks: false }, projectRoot)
  }

  async saveDocument(input: KbSaveDocumentInput, projectRoot: string | null): Promise<KbDocumentDetail> {
    const engine = await getKbEngine()
    const existing = engine.getDocument(input.documentId)
    if (!existing) throw new KbServiceError('not_found', '知识文档不存在')
    const col = engine.getCollection(existing.collectionId)
    if (!isEditableKbDocument(existing, Boolean(col?.readonly), projectRoot)) {
      throw new KbServiceError('denied', '当前文档不支持直接编辑')
    }

    if (input.expectedContentHash && input.expectedContentHash !== existing.contentHash) {
      throw new KbServiceError('conflict', '文档已被其他操作更新，请刷新后重试', true)
    }

    let nextDiskMtimeMs = existing.diskMtimeMs
    let nextSizeBytes = Buffer.byteLength(input.content, 'utf8')
    const diskTarget = resolveEditableDiskTarget(existing, projectRoot)
    if (diskTarget) {
      try {
        const saved = saveEditableDiskTarget(diskTarget, input.content, input.expectedMtimeMs)
        nextDiskMtimeMs = saved.diskMtimeMs
        nextSizeBytes = saved.sizeBytes
      } catch (err) {
        const isConflict = typeof err === 'object' && err !== null && 'conflict' in err && Boolean((err as { conflict?: unknown }).conflict)
        throw new KbServiceError(
          isConflict ? 'conflict' : 'io',
          err instanceof Error ? err.message : '写入磁盘文件失败',
          isConflict
        )
      }
    }

    const nextTitle = input.title?.trim() || existing.title
    const nextTags = input.tags ?? existing.tags

    await engine.upsertDocument({
      id: existing.id,
      collectionId: existing.collectionId,
      title: nextTitle,
      content: input.content,
      format: existing.format,
      sourceKind: existing.sourceKind,
      sourceUri: existing.sourceUri,
      relativePath: existing.relativePath,
      scope: existing.scope,
      spaceId: existing.spaceId,
      projectId: existing.projectId,
      teamId: existing.teamId,
      visibility: existing.visibility,
      ownerId: existing.ownerId,
      ownerName: existing.ownerName,
      enabled: existing.enabled,
      tags: nextTags,
      frontmatter: existing.frontmatter,
      version: typeof existing.version === 'number' ? existing.version : undefined,
      materialId: existing.materialId,
      materialVersionId: existing.materialVersionId,
      creationId: existing.creationId,
      linkedTaskIds: existing.linkedTaskIds,
      covers: existing.covers,
      stale: existing.stale,
      staleReason: existing.staleReason,
      diskMtimeMs: nextDiskMtimeMs,
      sizeBytes: nextSizeBytes,
      forceReindex: true
    })

    return this.getDocument({ documentId: existing.id, includeBacklinks: true }, projectRoot)
  }

  async setDocumentEnabled(input: KbSetDocumentEnabledInput): Promise<KbDocument> {
    const engine = await getKbEngine()
    const updated = engine.setDocumentEnabled(input.documentId, input.enabled)
    if (!updated) throw new KbServiceError('not_found', '知识文档不存在')
    return updated
  }

  async deleteDocument(input: KbDeleteDocumentInput, projectRoot: string | null): Promise<KbDeleteDocumentResult> {
    const engine = await getKbEngine()
    const existing = engine.getDocument(input.documentId)
    if (!existing) throw new KbServiceError('not_found', '知识文档不存在')

    if (input.deleteSourceFile) {
      const target = resolveEditableDiskTarget(existing, projectRoot)
      if (target && existsSync(target.absPath)) {
        try {
          unlinkSync(target.absPath)
        } catch (err) {
          throw new KbServiceError('io', `删除源文件失败：${err instanceof Error ? err.message : '未知错误'}`)
        }
      }
    }

    const ok = engine.deleteDocument(input.documentId)
    if (!ok) throw new KbServiceError('not_found', '知识文档不存在')
    return { deletedId: input.documentId }
  }

  async batchDocuments(input: KbBatchDocumentActionInput): Promise<KbBatchDocumentResult> {
    const engine = await getKbEngine()
    const succeededIds: string[] = []
    const failed: Array<{ documentId: string; error: string }> = []

    let targetCollection: KbCollection | null = null
    if (input.action === 'move') {
      if (!input.targetCollectionId) {
        throw new KbServiceError('invalid', '移动文档需要指定目标知识合集')
      }
      targetCollection = engine.getCollection(input.targetCollectionId)
      if (!targetCollection) {
        throw new KbServiceError('not_found', '目标知识合集不存在')
      }
      if (targetCollection.readonly) {
        throw new KbServiceError('denied', '不能将文档移动到只读合集')
      }
    }

    for (const documentId of input.documentIds) {
      try {
        if (input.action === 'delete') {
          if (!engine.deleteDocument(documentId)) throw new Error('文档不存在')
          succeededIds.push(documentId)
        } else if (input.action === 'enable') {
          if (!engine.setDocumentEnabled(documentId, true)) throw new Error('文档不存在')
          succeededIds.push(documentId)
        } else if (input.action === 'disable') {
          if (!engine.setDocumentEnabled(documentId, false)) throw new Error('文档不存在')
          succeededIds.push(documentId)
        } else if (input.action === 'reindex') {
          const res = await engine.reindexDocument(documentId)
          if (!res) throw new Error('文档不存在')
          succeededIds.push(documentId)
        } else if (input.action === 'move' && targetCollection) {
          const detail = engine.getDocument(documentId)
          if (!detail) throw new Error('文档不存在')
          await engine.upsertDocument({
            id: detail.id,
            collectionId: targetCollection.id,
            title: detail.title,
            content: detail.content,
            format: detail.format,
            sourceKind: detail.sourceKind,
            sourceUri: detail.sourceUri,
            relativePath: detail.relativePath,
            scope: targetCollection.scope,
            spaceId: targetCollection.spaceId,
            projectId: targetCollection.projectId,
            teamId: targetCollection.teamId,
            visibility: targetCollection.visibility,
            ownerId: detail.ownerId,
            ownerName: detail.ownerName,
            enabled: detail.enabled,
            tags: detail.tags,
            frontmatter: detail.frontmatter,
            version: typeof detail.version === 'number' ? detail.version : undefined,
            materialId: detail.materialId,
            materialVersionId: detail.materialVersionId,
            creationId: detail.creationId,
            linkedTaskIds: detail.linkedTaskIds,
            covers: detail.covers,
            stale: detail.stale,
            staleReason: detail.staleReason,
            diskMtimeMs: detail.diskMtimeMs,
            sizeBytes: detail.sizeBytes,
            forceReindex: true
          })
          succeededIds.push(documentId)
        }
      } catch (err) {
        failed.push({
          documentId,
          error: err instanceof Error ? err.message : '操作失败'
        })
      }
    }

    return {
      action: input.action,
      succeededIds,
      failed
    }
  }

  async reindexDocument(input: KbReindexDocumentInput): Promise<KbDocument> {
    const engine = await getKbEngine()
    const res = await engine.reindexDocument(input.documentId)
    if (!res) throw new KbServiceError('not_found', '知识文档不存在')
    return res.document
  }

  async reindexCollection(input: KbReindexCollectionInput): Promise<KbSyncResult> {
    const t0 = Date.now()
    const engine = await getKbEngine()
    const col = engine.getCollection(input.collectionId)
    if (!col) throw new KbServiceError('not_found', '知识合集不存在')
    const { reindexed, errors } = await withKbProgressJob(
      { scope: col.scope, spaceId: col.spaceId, collectionId: col.id },
      () => engine.reindexCollection(col.id)
    )
    return {
      indexed: 0,
      updated: reindexed,
      skipped: 0,
      removed: 0,
      failed: errors,
      errors: errors > 0 ? [{ source: col.name, error: `${errors} 篇文档重建失败` }] : [],
      durationMs: Date.now() - t0
    }
  }

  async syncProject(projectRoot: string | null, input?: KbSyncProjectInput): Promise<KbSyncResult> {
    const targetRoot = input?.projectRoot?.trim() || projectRoot
    if (!targetRoot) {
      return {
        indexed: 0,
        updated: 0,
        skipped: 0,
        removed: 0,
        failed: 0,
        errors: [],
        durationMs: 0
      }
    }
    const engine = await getKbEngine()
    return syncProjectKnowledge(engine, targetRoot, input)
  }

  async syncTeamSpace(input?: KbSyncTeamSpaceInput): Promise<KbSyncResult> {
    const engine = await getKbEngine()
    return syncTeamSpaceKnowledge(engine, input)
  }

  async search(input: KbSearchQuery): Promise<KbSearchResponse> {
    const t0 = Date.now()
    const engine = await getKbEngine()
    const topK = Math.min(Math.max(input.topK ?? 12, 1), 100)
    const minScore = input.minScore ?? 0

    // 团队范围内同时保留项目级共享文档，放宽给引擎的 spaceId 过滤并在结果层精细筛选
    const engineQuery =
      input.scope === 'team' && input.spaceId
        ? { ...input, spaceId: undefined, topK: Math.min(topK * 2, 100) }
        : input

    const [localRes, remoteHits] = await Promise.all([
      engine.search(engineQuery),
      searchRemoteTeamKb(input)
    ])

    const filteredLocalHits =
      input.scope === 'team' && input.spaceId
        ? localRes.hits.filter((h) => !h.spaceId || h.spaceId === input.spaceId)
        : localRes.hits

    const mergedHits = mergeSearchHits(filteredLocalHits, remoteHits, topK, minScore)
    return {
      hits: mergedHits,
      totalCandidates: localRes.totalCandidates + remoteHits.length,
      mode: localRes.mode,
      usedRemoteEmbedding: localRes.usedRemoteEmbedding,
      usedReranker: localRes.usedReranker,
      durationMs: Date.now() - t0,
      evidenceLevel: computeKbEvidenceLevel(mergedHits)
    }
  }

  async buildRagContext(input: KbBuildRagContextInput): Promise<KbRagEvidencePack> {
    const searchRes = await this.search(input)
    return formatRagContext(input.query, searchRes.hits, input.maxChars ?? 8000)
  }

  async shareToTeam(input: KbShareToTeamInput): Promise<KbShareToTeamResult> {
    const engine = await getKbEngine()
    return shareDocumentToTeam(engine, input)
  }

  async adoptToTask(input: KbAdoptToTaskInput): Promise<KbAdoptToTaskResult> {
    const engine = await getKbEngine()
    return adoptDocumentToTask(engine, input)
  }

  async listAvailableTasks(input?: KbListAvailableTasksInput): Promise<KbAvailableTask[]> {
    return listAvailableTasksForKb(input)
  }

  getEmbeddingSettings(): KbEmbeddingSettings {
    return getPublicEmbeddingSettings()
  }

  async updateEmbeddingSettings(input: KbUpdateEmbeddingSettingsInput): Promise<KbEmbeddingSettings> {
    const { publicSettings, engineConfig } = saveEmbeddingSettings(input)
    const loaded = getLoadedKbEngine()
    if (loaded) {
      loaded.updateEmbeddingConfig(engineConfig)
    }
    return publicSettings
  }

  close(): void {
    closeKbV2Engine()
  }
}

export const kbV2Service = new KbV2DesktopService()

export interface SpaceExecutionKbContextInput {
  readonly spaceId?: string | null
  readonly taskId?: string | null
  readonly query: string
  readonly collectionIds?: string[]
  readonly knowledgeScope?: 'none' | 'space' | 'collections'
  readonly maxChars?: number
}

export interface SpaceExecutionKbLinkedDoc {
  readonly id: string
  readonly title: string
  readonly snippet: string
}

export interface SpaceExecutionKbContextResult {
  readonly linkedDocs: SpaceExecutionKbLinkedDoc[]
  readonly ragBlock: string
  readonly hitCount: number
}

const DEFAULT_EXECUTION_KB_MAX_CHARS = 4500
const MAX_EXECUTION_LINKED_DOCS = 6

function clipSnippet(text: string, maxChars: number): string {
  const normalized = text.trim()
  if (!normalized || maxChars <= 0) return ''
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`
}

/**
 * 为空间任务执行与自动化运行构建非抛错的知识库上下文：
 * 1. 当 `taskId` 存在时，始终优先读取显式关联到该任务的 KB 文档（即使 `knowledgeScope === 'none'`）；
 * 2. 当 `knowledgeScope !== 'none'` 且具备有效 `spaceId` / `collectionIds` 与检索词时，
 *    调用现有 `kbV2` 混合检索引擎构建严格受字符预算约束的 RAG 证据块；
 * 3. 若本机 `kb.sqlite` 尚未初始化或任何阶段发生异常，安全降级返回空结果，绝不阻塞任务/自动化启动。
 */
export async function buildSpaceExecutionKbContext(
  input: SpaceExecutionKbContextInput
): Promise<SpaceExecutionKbContextResult> {
  try {
    const spaceId = input.spaceId?.trim() || undefined
    const taskId = input.taskId?.trim() || undefined
    const query = input.query.trim()
    const knowledgeScope = input.knowledgeScope ?? 'space'
    const rawCollectionIds = Array.from(
      new Set((input.collectionIds ?? []).map((id) => id.trim()).filter(Boolean))
    )
    const totalBudget = Math.max(400, Math.min(Math.trunc(input.maxChars ?? DEFAULT_EXECUTION_KB_MAX_CHARS), 16_000))

    const wantsRag =
      knowledgeScope !== 'none' &&
      query.length > 0 &&
      (knowledgeScope === 'collections' ? rawCollectionIds.length > 0 : Boolean(spaceId))

    if (!taskId && !wantsRag) {
      return { linkedDocs: [], ragBlock: '', hitCount: 0 }
    }

    const hasLocalDb = Boolean(getLoadedKbEngine() || existsSync(kbDatabasePath()))
    const linkedDocs: SpaceExecutionKbLinkedDoc[] = []
    const fullyCapturedDocIds = new Set<string>()
    let usedLinkedChars = 0

    // 1. 显式关联到 taskId 的知识文档（不受 knowledgeScope === 'none' 屏蔽）
    if (taskId && hasLocalDb) {
      try {
        const engine = await getKbEngine()
        const matched = engine
          .listDocuments({ enabled: true, limit: 5000 })
          .filter(
            (doc) =>
              doc.status !== 'disabled' &&
              doc.linkedTaskIds.includes(taskId) &&
              (!spaceId || !doc.spaceId || doc.spaceId === spaceId)
          )
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, MAX_EXECUTION_LINKED_DOCS)

        if (matched.length > 0) {
          const linkedBudget = wantsRag ? Math.floor(totalBudget * 0.45) : totalBudget
          const perDocMax = Math.max(160, Math.min(900, Math.floor(linkedBudget / matched.length) - 48))

          for (const doc of matched) {
            const remaining = linkedBudget - usedLinkedChars
            if (remaining < 80) break
            const detail = engine.getDocument(doc.id)
            const rawBody = (detail?.content || doc.excerpt || '').trim()
            const snippetLimit = Math.min(perDocMax, Math.max(60, remaining - doc.title.length - 24))
            const snippet = clipSnippet(rawBody, snippetLimit)
            if (rawBody.length > 0 && rawBody.length <= snippetLimit) {
              fullyCapturedDocIds.add(doc.id)
            }
            linkedDocs.push({
              id: doc.id,
              title: doc.title,
              snippet
            })
            usedLinkedChars += doc.title.length + snippet.length + 24
          }
        }
      } catch {
        // 关联文档读取失败时静默降级，不阻塞后续 RAG 或执行启动
      }
    }

    // 2. 空间级或指定合集 RAG 混合检索（受剩余字符预算严格约束）
    let ragBlock = ''
    let ragHitCount = 0
    const ragBudget = Math.max(0, totalBudget - usedLinkedChars)

    if (wantsRag && ragBudget >= 240) {
      try {
        let allowedCollectionIds: string[] = []
        if (knowledgeScope === 'collections') {
          if (hasLocalDb && spaceId) {
            const engine = await getKbEngine()
            allowedCollectionIds = rawCollectionIds.filter((colId) => {
              const col = engine.getCollection(colId)
              return col ? col.spaceId === spaceId : (colId.startsWith('team:') || colId.startsWith('team-col:'))
            })
          } else if (spaceId) {
            allowedCollectionIds = rawCollectionIds.filter(
              (colId) => colId.startsWith('team:') || colId.startsWith('team-col:')
            )
          } else {
            allowedCollectionIds = rawCollectionIds
          }
        }

        if (knowledgeScope !== 'collections' || allowedCollectionIds.length > 0) {
          const ragQuery: KbBuildRagContextInput = {
            query,
            mode: 'hybrid',
            scope: 'all',
            ...(spaceId ? { spaceId } : {}),
            ...(knowledgeScope === 'collections' && allowedCollectionIds.length > 0
              ? { collectionIds: allowedCollectionIds }
              : {}),
            topK: 6,
            minScore: 0.15,
            maxChars: ragBudget
          }

          if (hasLocalDb) {
            const searchRes = await kbV2Service.search(ragQuery)
            const dedupedHits = searchRes.hits.filter((hit) => !fullyCapturedDocIds.has(hit.documentId))
            const pack = formatRagContext(query, dedupedHits, ragBudget)
            ragBlock = clipSnippet(pack.formattedContext, ragBudget)
            ragHitCount = pack.citations.length
          } else {
            // 本机尚无 kb.sqlite 时不触发建库，但在线团队模式仍可补充远端团队知识库检索
            const remoteHits = await searchRemoteTeamKb(ragQuery)
            if (remoteHits.length > 0) {
              const pack = formatRagContext(query, remoteHits, ragBudget)
              ragBlock = clipSnippet(pack.formattedContext, ragBudget)
              ragHitCount = pack.citations.length
            }
          }
        }
      } catch {
        // 检索异常时保留已获取的 linkedDocs，绝不抛错
      }
    }

    return {
      linkedDocs,
      ragBlock,
      hitCount: linkedDocs.length + ragHitCount
    }
  } catch {
    return { linkedDocs: [], ragBlock: '', hitCount: 0 }
  }
}

/**
 * 知识库 v2 团队空间协作桥接服务。
 *
 * 复用 Crux 现有团队认证与连接上下文（`cruxWorkspaceStatus` + `withDesktopTeamService` +
 * `withContentTransport`），为桌面端提供：
 * - `syncTeamSpaceKnowledge`：触发服务端材料索引并将可见团队合集/文档同步至本机 `kb.sqlite`；
 * - `shareDocumentToTeam`：将本地/个人知识发布至目标团队空间，可选同步发布固定版本；
 * - `listAvailableTasksForKb`：从本机或当前已连接的团队工作区读取真实任务供关联选择；
 * - `adoptDocumentToTask`：将知识文档/分段关联至任务（本机索引 + 远端团队服务同步）；
 * - `searchRemoteTeamKb`：在线时补充检索远端团队知识库并平滑回退本机离线缓存。
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { KbEngine } from '@kb-engine'
import { cruxWorkspaceCurrentView, cruxWorkspaceGeneration, cruxWorkspaceStatus } from '@main/services/crux/connection-service'
import { loadSnapshot } from '@main/services/crux/store'
import { withDesktopTeamService } from '@main/services/team-desktop'
import { nativeContentPinSchema, type NativeContentPin } from '@main/services/team-platform/content-transport'
import type { DocumentMaterialKind } from '@shared/contracts/document-material'
import type { CruxSnapshot } from '@shared/crux'
import type {
  KbAdoptToTaskInput,
  KbAdoptToTaskResult,
  KbAvailableTask,
  KbChunk,
  KbCollection,
  KbDocument,
  KbDocumentDetail,
  KbDocumentFormat,
  KbListAvailableTasksInput,
  KbSearchHit,
  KbSearchQuery,
  KbShareToTeamInput,
  KbShareToTeamResult,
  KbSourceKind,
  KbSyncResult,
  KbSyncTeamSpaceInput,
  KbVisibility
} from '@shared/kb-v2'
import { emitKbProgress, withKbProgressJob } from './kb-v2-core'

const TEAM_COL_PREFIX = 'team:'
const TEAM_DOC_PREFIX = 'team-doc:'

interface ActiveTeamOwner {
  pin: NativeContentPin
  generation: number
}

const looseCollectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string().optional(),
  scope: z.enum(['personal', 'team', 'project']).optional(),
  spaceId: z.string().optional(),
  projectId: z.string().optional(),
  teamId: z.string().optional(),
  visibility: z.enum(['personal', 'project', 'team']).optional(),
  sourceKind: z.string().optional(),
  sourcePath: z.string().optional(),
  autoSync: z.boolean().optional(),
  readonly: z.boolean().optional(),
  ownerId: z.string().optional(),
  documentCount: z.number().optional(),
  chunkCount: z.number().optional(),
  updatedAt: z.number().optional(),
  createdAt: z.number().optional()
}).passthrough()

const looseDocumentSchema = z.object({
  id: z.string(),
  collectionId: z.string(),
  title: z.string(),
  format: z.string().optional(),
  sourceKind: z.string().optional(),
  sourceUri: z.string().optional(),
  relativePath: z.string().optional(),
  scope: z.enum(['personal', 'team', 'project']).optional(),
  spaceId: z.string().optional(),
  visibility: z.enum(['personal', 'project', 'team']).optional(),
  ownerId: z.string().optional(),
  ownerName: z.string().optional(),
  status: z.enum(['ready', 'indexing', 'error', 'disabled']).optional(),
  enabled: z.boolean().optional(),
  contentHash: z.string().optional(),
  sizeBytes: z.number().optional(),
  chunkCount: z.number().optional(),
  wordCount: z.number().optional(),
  tags: z.array(z.string()).optional(),
  excerpt: z.string().optional(),
  version: z.union([z.number(), z.string()]).optional(),
  materialId: z.string().optional(),
  materialVersionId: z.string().optional(),
  creationId: z.string().optional(),
  linkedTaskIds: z.array(z.string()).optional(),
  covers: z.array(z.string()).optional(),
  stale: z.boolean().optional(),
  staleReason: z.string().optional(),
  updatedAt: z.number().optional(),
  createdAt: z.number().optional(),
  content: z.string().optional(),
  frontmatter: z.record(z.string(), z.unknown()).optional(),
  editable: z.boolean().optional()
}).passthrough()

const collectionsReplySchema = z.object({
  collections: z.array(looseCollectionSchema)
}).passthrough()

const collectionReplySchema = z.object({
  collection: looseCollectionSchema
}).passthrough()

const documentsReplySchema = z.object({
  documents: z.array(looseDocumentSchema),
  total: z.number().optional()
}).passthrough()

const documentReplySchema = z.object({
  document: looseDocumentSchema
}).passthrough()

const syncMaterialsReplySchema = z.object({
  synced: z.number().optional(),
  skipped: z.number().optional(),
  collections: z.array(looseCollectionSchema).optional()
}).passthrough()

const adoptTaskReplySchema = z.object({
  adopted: z.boolean().optional(),
  taskId: z.string().optional(),
  documentId: z.string().optional(),
  referenceId: z.string().optional()
}).passthrough()

const looseChunkSchema = z.object({
  id: z.string(),
  documentId: z.string(),
  seq: z.number(),
  text: z.string(),
  headingPath: z.array(z.string()),
  startLine: z.number(),
  endLine: z.number(),
  charStart: z.number(),
  charEnd: z.number(),
  charCount: z.number(),
  tokenEstimate: z.number(),
  pageNumber: z.number().optional(),
  sheetName: z.string().optional()
}).passthrough()

const chunksReplySchema = z.object({
  chunks: z.array(looseChunkSchema)
}).passthrough()

const searchHitSchema = z.object({
  chunkId: z.string(),
  documentId: z.string(),
  documentTitle: z.string(),
  collectionId: z.string(),
  collectionName: z.string(),
  format: z.string(),
  sourceKind: z.string(),
  relativePath: z.string().optional(),
  scope: z.enum(['personal', 'team', 'project']),
  spaceId: z.string().optional(),
  chunkSeq: z.number(),
  headingPath: z.array(z.string()),
  startLine: z.number(),
  endLine: z.number(),
  pageNumber: z.number().optional(),
  score: z.number(),
  lexicalScore: z.number().optional(),
  semanticScore: z.number().optional(),
  snippet: z.string(),
  highlights: z.array(z.object({ start: z.number(), end: z.number() })),
  chunkText: z.string(),
  contentHash: z.string(),
  version: z.union([z.number(), z.string()]).optional(),
  updatedAt: z.number()
}).passthrough()

const searchReplySchema = z.object({
  response: z.object({
    hits: z.array(searchHitSchema),
    totalCandidates: z.number().optional(),
    mode: z.enum(['hybrid', 'lexical', 'semantic']).optional(),
    usedRemoteEmbedding: z.boolean().optional(),
    usedReranker: z.boolean().optional(),
    durationMs: z.number().optional(),
    evidenceLevel: z.enum(['high', 'medium', 'low', 'insufficient']).optional()
  }).passthrough()
}).passthrough()

function toLocalCollectionId(remoteId: string): string {
  return remoteId.startsWith(TEAM_COL_PREFIX) ? remoteId : `${TEAM_COL_PREFIX}${remoteId}`
}

function toRemoteCollectionId(localOrRemoteId: string): string {
  return localOrRemoteId.startsWith(TEAM_COL_PREFIX) ? localOrRemoteId.slice(TEAM_COL_PREFIX.length) : localOrRemoteId
}

function toLocalDocumentId(remoteId: string): string {
  return remoteId.startsWith(TEAM_DOC_PREFIX) ? remoteId : `${TEAM_DOC_PREFIX}${remoteId}`
}

function toRemoteDocumentId(localOrRemoteId: string): string {
  return localOrRemoteId.startsWith(TEAM_DOC_PREFIX) ? localOrRemoteId.slice(TEAM_DOC_PREFIX.length) : localOrRemoteId
}

function validFormat(raw: string | undefined): KbDocumentFormat {
  switch (raw) {
    case 'md':
    case 'txt':
    case 'pdf':
    case 'docx':
    case 'xlsx':
    case 'csv':
    case 'json':
    case 'html':
    case 'code':
    case 'spec':
    case 'creation':
    case 'material':
      return raw
    default:
      return 'md'
  }
}

function validSourceKind(raw: string | undefined): KbSourceKind {
  switch (raw) {
    case 'upload':
    case 'note':
    case 'url':
    case 'project-folder':
    case 'trellis-spec':
    case 'team-material':
    case 'creation':
    case 'external-weknora':
      return raw
    default:
      return 'team-material'
  }
}

function parseNumericVersion(version: number | string | undefined): number | undefined {
  if (typeof version === 'number' && Number.isFinite(version)) return version
  if (typeof version === 'string') {
    const n = Number(version)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

async function captureActiveTeamOwner(): Promise<ActiveTeamOwner | null> {
  try {
    const generation = cruxWorkspaceGeneration()
    const context = await cruxWorkspaceStatus()
    if (
      context.state !== 'connected' ||
      !context.connectionId ||
      !context.actorId ||
      !context.projectId ||
      !context.origin ||
      !context.instanceId ||
      !context.epoch
    ) {
      return null
    }
    const connectionId = context.connectionId
    const connection = await withDesktopTeamService(async (service) =>
      (await service.connections()).find((item) => item.connectionId === connectionId)
    )
    if (
      !connection ||
      connection.state !== 'active' ||
      connection.accessLocked ||
      connection.ownerId !== context.actorId ||
      connection.projectId !== context.projectId ||
      connection.origin !== context.origin
    ) {
      return null
    }
    const authorized = await withDesktopTeamService((service) => service.connectionContext(connectionId))
    if (authorized.person.userId !== connection.ownerId || authorized.project.projectId !== connection.projectId) {
      return null
    }
    const pin = nativeContentPinSchema.parse({
      workspaceKey: context.key,
      connectionId,
      origin: context.origin,
      instanceId: context.instanceId,
      epoch: context.epoch,
      actorId: context.actorId,
      deviceId: connection.deviceId,
      pairingId: connection.pairingId,
      projectId: context.projectId,
      teamId: authorized.project.teamId
    })
    return { pin, generation }
  } catch {
    return null
  }
}

async function assertTeamOwnerCurrent(owner: ActiveTeamOwner): Promise<void> {
  const context = await cruxWorkspaceStatus()
  const pin = owner.pin
  if (
    cruxWorkspaceGeneration() !== owner.generation ||
    context.state !== 'connected' ||
    context.key !== pin.workspaceKey ||
    context.connectionId !== pin.connectionId ||
    context.actorId !== pin.actorId ||
    context.projectId !== pin.projectId ||
    context.origin !== pin.origin ||
    context.instanceId !== pin.instanceId ||
    context.epoch !== pin.epoch
  ) {
    throw new Error('当前团队工作区连接已变化，请重试')
  }
}

async function requestTeamKb<S extends z.ZodType>(
  owner: ActiveTeamOwner,
  path: string,
  schema: S,
  body?: Record<string, unknown>
): Promise<z.output<S>> {
  return withDesktopTeamService((service) =>
    service.withContentTransport(
      owner.pin,
      () => assertTeamOwnerCurrent(owner),
      (request) => request(path, schema, body)
    )
  )
}

export async function syncTeamSpaceKnowledge(
  engine: KbEngine,
  input?: KbSyncTeamSpaceInput
): Promise<KbSyncResult> {
  const t0 = Date.now()
  const owner = await captureActiveTeamOwner()
  if (!owner) {
    return {
      indexed: 0,
      updated: 0,
      skipped: 0,
      removed: 0,
      failed: 0,
      errors: [],
      durationMs: Date.now() - t0
    }
  }

  const projectId = owner.pin.projectId
  const teamId = owner.pin.teamId
  const force = Boolean(input?.force)
  let indexed = 0
  let updated = 0
  let skipped = 0
  let removed = 0
  let failed = 0
  const errors: Array<{ source: string; error: string }> = []

  await withKbProgressJob({ scope: 'team', spaceId: input?.spaceId }, async (jobId) => {
    emitKbProgress({
      jobId,
      scope: 'team',
      spaceId: input?.spaceId,
      phase: 'scanning',
      processed: 0,
      total: 0,
      message: '正在同步团队空间知识库'
    })

    // 1. 触发服务端自动索引固定版本材料与空间文档（旧版服务端缺失此路由时静默忽略）
    if (input?.includeMaterials !== false || input?.includeCreations !== false) {
      try {
        await requestTeamKb(
          owner,
          `/api/projects/${encodeURIComponent(projectId)}/kb/documents/sync-materials`,
          syncMaterialsReplySchema,
          input?.spaceId ? { spaceId: input.spaceId } : {}
        )
      } catch (err) {
        errors.push({
          source: 'sync-materials',
          error: err instanceof Error ? err.message : '团队材料同步失败'
        })
      }
    }

    // 2. 拉取可见团队合集
    const colQuery = new URLSearchParams()
    if (input?.spaceId) colQuery.set('spaceId', input.spaceId)
    const colPath = `/api/projects/${encodeURIComponent(projectId)}/kb/collections${colQuery.toString() ? `?${colQuery.toString()}` : ''}`
    const colReply = await requestTeamKb(owner, colPath, collectionsReplySchema)

    const syncedCollectionIds = new Set<string>()
    for (const remoteCol of colReply.collections) {
      const localColId = toLocalCollectionId(remoteCol.id)
      syncedCollectionIds.add(localColId)
      const existingCol = engine.getCollection(localColId)
      const visibility: KbVisibility = remoteCol.visibility ?? 'team'
      const sourceKind = validSourceKind(remoteCol.sourceKind)
      if (!existingCol) {
        engine.createCollection({
          id: localColId,
          name: remoteCol.name,
          icon: remoteCol.icon ?? 'users',
          scope: 'team',
          spaceId: remoteCol.spaceId ?? input?.spaceId,
          projectId,
          teamId,
          visibility,
          sourceKind,
          autoSync: true,
          readonly: remoteCol.readonly ?? true,
          ownerId: remoteCol.ownerId
        })
      } else {
        engine.updateCollection(localColId, {
          name: remoteCol.name,
          icon: remoteCol.icon ?? existingCol.icon,
          visibility,
          autoSync: true,
          readonly: remoteCol.readonly ?? existingCol.readonly
        })
      }
    }

    // 3. 拉取可见团队文档列表
    const docQuery = new URLSearchParams({ limit: '500', offset: '0' })
    if (input?.spaceId) docQuery.set('spaceId', input.spaceId)
    const docPath = `/api/projects/${encodeURIComponent(projectId)}/kb/documents?${docQuery.toString()}`
    const docsReply = await requestTeamKb(owner, docPath, documentsReplySchema)

    const remoteDocs = docsReply.documents
    const seenLocalDocIds = new Set<string>()

    for (let i = 0; i < remoteDocs.length; i += 1) {
      const remoteDoc = remoteDocs[i]
      const localDocId = toLocalDocumentId(remoteDoc.id)
      const localColId = toLocalCollectionId(remoteDoc.collectionId)
      seenLocalDocIds.add(localDocId)

      // 确保父合集存在（防御性兜底）
      if (!engine.getCollection(localColId)) {
        syncedCollectionIds.add(localColId)
        engine.createCollection({
          id: localColId,
          name: '团队知识库',
          icon: 'users',
          scope: 'team',
          spaceId: remoteDoc.spaceId ?? input?.spaceId,
          projectId,
          teamId,
          visibility: remoteDoc.visibility ?? 'team',
          sourceKind: validSourceKind(remoteDoc.sourceKind),
          autoSync: true,
          readonly: true
        })
      }

      const prev = engine.getDocument(localDocId)
      if (!force && prev && remoteDoc.contentHash && prev.contentHash === remoteDoc.contentHash) {
        skipped += 1
        continue
      }

      emitKbProgress({
        jobId,
        scope: 'team',
        spaceId: remoteDoc.spaceId ?? input?.spaceId,
        collectionId: localColId,
        documentId: localDocId,
        documentTitle: remoteDoc.title,
        phase: 'parsing',
        processed: i,
        total: remoteDocs.length
      })

      try {
        let content = remoteDoc.content
        let frontmatter = remoteDoc.frontmatter
        if (typeof content !== 'string') {
          const detailReply = await requestTeamKb(
            owner,
            `/api/projects/${encodeURIComponent(projectId)}/kb/documents/${encodeURIComponent(remoteDoc.id)}`,
            documentReplySchema
          )
          content = detailReply.document.content ?? detailReply.document.excerpt ?? ''
          frontmatter = detailReply.document.frontmatter ?? frontmatter
        }

        const res = await engine.upsertDocument({
          id: localDocId,
          collectionId: localColId,
          title: remoteDoc.title,
          content,
          format: validFormat(remoteDoc.format),
          sourceKind: validSourceKind(remoteDoc.sourceKind),
          sourceUri: remoteDoc.sourceUri ?? `${owner.pin.origin}/api/projects/${projectId}/kb/documents/${remoteDoc.id}`,
          relativePath: remoteDoc.relativePath,
          scope: 'team',
          spaceId: remoteDoc.spaceId ?? input?.spaceId,
          projectId,
          teamId,
          visibility: remoteDoc.visibility ?? 'team',
          ownerId: remoteDoc.ownerId,
          ownerName: remoteDoc.ownerName,
          enabled: remoteDoc.enabled ?? true,
          tags: remoteDoc.tags ?? [],
          frontmatter,
          version: parseNumericVersion(remoteDoc.version),
          materialId: remoteDoc.materialId,
          materialVersionId: remoteDoc.materialVersionId,
          creationId: remoteDoc.creationId,
          linkedTaskIds: remoteDoc.linkedTaskIds ?? [],
          covers: remoteDoc.covers,
          stale: remoteDoc.stale,
          staleReason: remoteDoc.staleReason,
          sizeBytes: remoteDoc.sizeBytes,
          forceReindex: force
        })

        if (res.skipped) skipped += 1
        else if (prev) updated += 1
        else indexed += 1
      } catch (err) {
        failed += 1
        errors.push({
          source: remoteDoc.title || remoteDoc.id,
          error: err instanceof Error ? err.message : '团队文档拉取失败'
        })
      }
    }

    // 4. 清理已同步合集中服务端已删除的旧缓存文档
    for (const localColId of syncedCollectionIds) {
      const cachedDocs = engine.listDocuments({ collectionId: localColId, limit: 5000 })
      for (const cached of cachedDocs) {
        if (!cached.id.startsWith(TEAM_DOC_PREFIX)) continue
        if (input?.spaceId && cached.spaceId && cached.spaceId !== input.spaceId) continue
        if (!seenLocalDocIds.has(cached.id)) {
          if (engine.deleteDocument(cached.id)) removed += 1
        }
      }
    }

    emitKbProgress({
      jobId,
      scope: 'team',
      spaceId: input?.spaceId,
      phase: 'completed',
      processed: remoteDocs.length,
      total: remoteDocs.length
    })
  })

  return {
    indexed,
    updated,
    skipped,
    removed,
    failed,
    errors,
    durationMs: Date.now() - t0
  }
}

function materialKindForDoc(doc: KbDocument): DocumentMaterialKind {
  if (doc.sourceKind === 'trellis-spec' || doc.format === 'spec') return 'spec'
  if (doc.format === 'code') return 'code'
  return 'other'
}

export async function shareDocumentToTeam(
  engine: KbEngine,
  input: KbShareToTeamInput
): Promise<KbShareToTeamResult> {
  const detail = engine.getDocument(input.documentId)
  if (!detail) {
    throw new Error('待分享的知识文档不存在')
  }
  const owner = await captureActiveTeamOwner()
  if (!owner) {
    throw new Error('请先连接并切换到团队共享工作区后再分享到团队')
  }

  const projectId = owner.pin.projectId
  let targetRemoteColId = input.collectionId ? toRemoteCollectionId(input.collectionId) : undefined

  if (!targetRemoteColId) {
    const existingCols = await requestTeamKb(
      owner,
      `/api/projects/${encodeURIComponent(projectId)}/kb/collections?spaceId=${encodeURIComponent(input.spaceId)}`,
      collectionsReplySchema
    )
    const writable = existingCols.collections.find((c) => !c.readonly && (!c.spaceId || c.spaceId === input.spaceId))
      ?? existingCols.collections.find((c) => !c.readonly)
    if (writable) {
      targetRemoteColId = writable.id
    } else {
      const created = await requestTeamKb(
        owner,
        `/api/projects/${encodeURIComponent(projectId)}/kb/collections`,
        collectionReplySchema,
        {
          name: '团队知识库',
          scope: 'team',
          spaceId: input.spaceId,
          visibility: input.visibility,
          sourceKind: 'note'
        }
      )
      targetRemoteColId = created.collection.id
    }
  }

  const noteBody = input.summary?.trim()
    ? `> ${input.summary.trim()}\n\n${detail.content}`
    : detail.content

  const sharedReply = await requestTeamKb(
    owner,
    `/api/projects/${encodeURIComponent(projectId)}/kb/documents/note`,
    documentReplySchema,
    {
      collectionId: targetRemoteColId,
      title: detail.title,
      content: noteBody,
      tags: detail.tags,
      scope: 'team',
      spaceId: input.spaceId,
      visibility: input.visibility
    }
  )

  let materialId = sharedReply.document.materialId
  let materialVersion = parseNumericVersion(sharedReply.document.version)

  if (input.publishFixedVersion) {
    const nextMaterialId = detail.materialId && /^[0-9a-f-]{36}$/i.test(detail.materialId)
      ? detail.materialId
      : randomUUID()
    const commandId = randomUUID()
    const bodyText = noteBody.trim() || detail.title
    const outbox = await withDesktopTeamService(async (service) => {
      const queued = await service.queueAuthoredPublication({
        connectionId: owner.pin.connectionId,
        commandId,
        materialId: nextMaterialId,
        title: detail.title.slice(0, 300),
        visibility: input.visibility,
        expectedVersion: null,
        kind: materialKindForDoc(detail),
        text: bodyText.slice(0, 900_000),
        sourceVersion: detail.contentHash.slice(0, 64)
      })
      try {
        return await service.dispatch(queued.commandId)
      } catch {
        return queued
      }
    })
    materialId = outbox.materialId
    if (outbox.version !== null) materialVersion = outbox.version
  }

  const updatedDoc = engine.updateDocumentLinks(detail.id, {
    visibility: input.visibility,
    spaceId: input.spaceId,
    ...(materialId ? { materialId } : {}),
    ...(materialVersion !== undefined ? { version: materialVersion } : {})
  }) ?? detail

  return {
    document: updatedDoc,
    ...(materialId ? { materialId } : {}),
    ...(materialVersion !== undefined ? { materialVersion } : {}),
    ...(sharedReply.document.creationId ? { creationId: sharedReply.document.creationId } : {})
  }
}

async function readCurrentWorkspaceSnapshot(): Promise<CruxSnapshot | null> {
  try {
    const view = await cruxWorkspaceCurrentView()
    return view.snapshot
  } catch {
    try {
      return loadSnapshot()
    } catch {
      return null
    }
  }
}

export async function listAvailableTasksForKb(input?: KbListAvailableTasksInput): Promise<KbAvailableTask[]> {
  const snapshot = await readCurrentWorkspaceSnapshot()
  if (!snapshot) return []

  const spaceById = new Map(snapshot.spaces.map((s) => [s.id, s]))
  const statusById = new Map(snapshot.taskStatuses.map((s) => [s.id, s]))
  const needle = input?.query?.trim().toLowerCase() ?? ''
  const limit = Math.min(Math.max(input?.limit ?? 50, 1), 200)

  const items: KbAvailableTask[] = []
  for (const task of snapshot.tasks) {
    const space = spaceById.get(task.spaceId)
    if (space?.archived) continue
    if (input?.spaceId && task.spaceId !== input.spaceId) continue
    const status = statusById.get(task.statusId)
    if (status?.category === 'cancelled') continue
    if (needle) {
      const hay = `${task.title} ${task.id} ${space?.name ?? ''} ${status?.name ?? ''}`.toLowerCase()
      if (!hay.includes(needle)) continue
    }
    items.push({
      id: task.id,
      title: task.title,
      spaceId: task.spaceId,
      ...(space?.name ? { spaceName: space.name } : {}),
      ...(status?.name ? { statusName: status.name } : {}),
      ...(task.priority ? { priority: task.priority } : {}),
      ...(task.updatedAt ? { updatedAt: task.updatedAt } : {})
    })
  }

  items.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  return items.slice(0, limit)
}

export async function adoptDocumentToTask(
  engine: KbEngine,
  input: KbAdoptToTaskInput
): Promise<KbAdoptToTaskResult> {
  let doc: KbDocumentDetail | null = engine.getDocument(input.documentId)
  if (!doc && isTeamPrefixedDocId(input.documentId)) {
    doc = await hydrateRemoteTeamDocument(engine, input.documentId)
  }
  if (!doc) {
    throw new Error('目标知识文档不存在')
  }

  const nextLinkedTaskIds = Array.from(new Set([...doc.linkedTaskIds, input.taskId]))
  const snapshot = await readCurrentWorkspaceSnapshot()
  const matchedTask = snapshot?.tasks.find((t) => t.id === input.taskId)
  const resolvedSpaceId = input.spaceId ?? matchedTask?.spaceId ?? doc.spaceId

  let materialDocumentId: string | undefined
  if (doc.id.startsWith(TEAM_DOC_PREFIX) || doc.scope === 'team') {
    const owner = await captureActiveTeamOwner()
    if (owner) {
      try {
        const remoteDocId = toRemoteDocumentId(doc.id)
        const reply = await requestTeamKb(
          owner,
          `/api/projects/${encodeURIComponent(owner.pin.projectId)}/kb/documents/${encodeURIComponent(remoteDocId)}/adopt-task`,
          adoptTaskReplySchema,
          {
            taskId: input.taskId,
            ...(input.chunkSeq !== undefined ? { chunkSeq: input.chunkSeq } : {}),
            ...(input.note ? { note: input.note } : {}),
            ...(resolvedSpaceId ? { spaceId: resolvedSpaceId } : {})
          }
        )
        materialDocumentId = reply.referenceId
      } catch {
        // 离线或旧版团队服务不支持时，保留本地任务关联记录，不阻塞用户操作
      }
    }
  }

  const updated = engine.updateDocumentLinks(doc.id, {
    linkedTaskIds: nextLinkedTaskIds
  })

  return {
    documentId: doc.id,
    taskId: input.taskId,
    ...(resolvedSpaceId ? { spaceId: resolvedSpaceId } : {}),
    linkedTaskIds: updated?.linkedTaskIds ?? nextLinkedTaskIds,
    ...(materialDocumentId ? { materialDocumentId } : {})
  }
}

function cleanNonEmptyList(values: readonly string[] | undefined): string[] | undefined {
  if (!values || values.length === 0) return undefined
  const cleaned = values.map((v) => v.trim()).filter(Boolean)
  return cleaned.length > 0 ? cleaned : undefined
}

export function isTeamPrefixedDocId(documentId: string): boolean {
  return documentId.startsWith(TEAM_DOC_PREFIX)
}

export async function hydrateRemoteTeamDocument(
  engine: KbEngine,
  localDocId: string
): Promise<KbDocumentDetail | null> {
  if (!isTeamPrefixedDocId(localDocId)) return null
  const owner = await captureActiveTeamOwner()
  if (!owner) return null

  const projectId = owner.pin.projectId
  const teamId = owner.pin.teamId
  const remoteDocId = toRemoteDocumentId(localDocId)
  try {
    const reply = await requestTeamKb(
      owner,
      `/api/projects/${encodeURIComponent(projectId)}/kb/documents/${encodeURIComponent(remoteDocId)}`,
      documentReplySchema
    )
    const remoteDoc = reply.document
    const localColId = toLocalCollectionId(remoteDoc.collectionId)
    if (!engine.getCollection(localColId)) {
      engine.createCollection({
        id: localColId,
        name: '团队知识库',
        icon: 'users',
        scope: 'team',
        spaceId: remoteDoc.spaceId,
        projectId,
        teamId,
        visibility: remoteDoc.visibility ?? 'team',
        sourceKind: validSourceKind(remoteDoc.sourceKind),
        autoSync: true,
        readonly: true
      })
    }
    await engine.upsertDocument({
      id: localDocId,
      collectionId: localColId,
      title: remoteDoc.title,
      content: remoteDoc.content ?? remoteDoc.excerpt ?? '',
      format: validFormat(remoteDoc.format),
      sourceKind: validSourceKind(remoteDoc.sourceKind),
      sourceUri: remoteDoc.sourceUri ?? `${owner.pin.origin}/api/projects/${projectId}/kb/documents/${remoteDoc.id}`,
      relativePath: remoteDoc.relativePath,
      scope: 'team',
      spaceId: remoteDoc.spaceId,
      projectId,
      teamId,
      visibility: remoteDoc.visibility ?? 'team',
      ownerId: remoteDoc.ownerId,
      ownerName: remoteDoc.ownerName,
      enabled: remoteDoc.enabled ?? true,
      tags: remoteDoc.tags ?? [],
      frontmatter: remoteDoc.frontmatter,
      version: parseNumericVersion(remoteDoc.version),
      materialId: remoteDoc.materialId,
      materialVersionId: remoteDoc.materialVersionId,
      creationId: remoteDoc.creationId,
      linkedTaskIds: remoteDoc.linkedTaskIds ?? [],
      covers: remoteDoc.covers,
      stale: remoteDoc.stale,
      staleReason: remoteDoc.staleReason,
      sizeBytes: remoteDoc.sizeBytes
    })
    return engine.getDocument(localDocId)
  } catch {
    return null
  }
}

export async function fetchRemoteTeamChunks(
  engine: KbEngine,
  localDocId: string
): Promise<KbChunk[]> {
  if (!isTeamPrefixedDocId(localDocId)) return []
  const hydrated = await hydrateRemoteTeamDocument(engine, localDocId)
  if (hydrated) {
    const localChunks = engine.listChunks(localDocId)
    if (localChunks.length > 0) return localChunks
  }
  const owner = await captureActiveTeamOwner()
  if (!owner) return []
  const remoteDocId = toRemoteDocumentId(localDocId)
  try {
    const reply = await requestTeamKb(
      owner,
      `/api/projects/${encodeURIComponent(owner.pin.projectId)}/kb/documents/${encodeURIComponent(remoteDocId)}/chunks`,
      chunksReplySchema
    )
    return reply.chunks.map((chunk): KbChunk => ({
      id: chunk.id,
      documentId: localDocId,
      seq: chunk.seq,
      text: chunk.text,
      headingPath: chunk.headingPath,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      charStart: chunk.charStart,
      charEnd: chunk.charEnd,
      charCount: chunk.charCount,
      tokenEstimate: chunk.tokenEstimate,
      ...(chunk.pageNumber !== undefined ? { pageNumber: chunk.pageNumber } : {}),
      ...(chunk.sheetName ? { sheetName: chunk.sheetName } : {})
    }))
  } catch {
    return []
  }
}

export async function searchRemoteTeamKb(query: KbSearchQuery): Promise<KbSearchHit[]> {
  if (query.scope && query.scope !== 'team' && query.scope !== 'all') return []
  const owner = await captureActiveTeamOwner()
  if (!owner) return []

  const remoteCollectionIds = cleanNonEmptyList(
    query.collectionIds
      ?.filter((id) => id.startsWith(TEAM_COL_PREFIX))
      .map(toRemoteCollectionId)
  )

  // 若用户显式限定在纯本地合集，跳过远端团队检索
  if (query.collectionIds && query.collectionIds.length > 0 && !remoteCollectionIds) {
    return []
  }

  // 严格按服务端 searchBodySchema.strict() 白名单拼装字段，过滤空字符串，并传入 scope: 'all' 以覆盖 project 级固定版本库
  const body: Record<string, unknown> = {
    query: query.query,
    scope: 'all'
  }
  if (query.mode) body.mode = query.mode
  const spaceId = query.spaceId?.trim()
  if (spaceId) body.spaceId = spaceId
  if (remoteCollectionIds) body.collectionIds = remoteCollectionIds
  const formats = cleanNonEmptyList(query.formats)
  if (formats) body.formats = formats
  const tags = cleanNonEmptyList(query.tags)
  if (tags) body.tags = tags
  if (query.status) body.status = query.status
  if (typeof query.topK === 'number' && Number.isFinite(query.topK)) {
    body.topK = Math.min(Math.max(Math.trunc(query.topK), 1), 100)
  }
  if (typeof query.minScore === 'number' && Number.isFinite(query.minScore)) {
    body.minScore = Math.min(Math.max(query.minScore, 0), 1)
  }
  if (typeof query.includeDisabled === 'boolean') body.includeDisabled = query.includeDisabled
  const pinnedMaterialVersionId = query.pinnedMaterialVersionId?.trim()
  if (pinnedMaterialVersionId) body.pinnedMaterialVersionId = pinnedMaterialVersionId

  try {
    const reply = await requestTeamKb(
      owner,
      `/api/projects/${encodeURIComponent(owner.pin.projectId)}/kb/search`,
      searchReplySchema,
      body
    )
    return reply.response.hits.map((hit): KbSearchHit => ({
      chunkId: `team-chunk:${hit.chunkId}`,
      documentId: toLocalDocumentId(hit.documentId),
      documentTitle: hit.documentTitle,
      collectionId: toLocalCollectionId(hit.collectionId),
      collectionName: hit.collectionName,
      format: validFormat(hit.format),
      sourceKind: validSourceKind(hit.sourceKind),
      ...(hit.relativePath ? { relativePath: hit.relativePath } : {}),
      scope: 'team',
      ...(hit.spaceId ? { spaceId: hit.spaceId } : {}),
      chunkSeq: hit.chunkSeq,
      headingPath: hit.headingPath,
      startLine: hit.startLine,
      endLine: hit.endLine,
      ...(hit.pageNumber !== undefined ? { pageNumber: hit.pageNumber } : {}),
      score: hit.score,
      ...(hit.lexicalScore !== undefined ? { lexicalScore: hit.lexicalScore } : {}),
      ...(hit.semanticScore !== undefined ? { semanticScore: hit.semanticScore } : {}),
      snippet: hit.snippet,
      highlights: hit.highlights,
      chunkText: hit.chunkText,
      contentHash: hit.contentHash,
      ...(hit.version !== undefined ? { version: hit.version } : {}),
      updatedAt: hit.updatedAt
    }))
  } catch {
    // 离线或服务端未就绪时平滑回退到本机缓存的团队知识库
    return []
  }
}

export function isRemoteTeamCollection(col: Pick<KbCollection, 'id' | 'scope'>): boolean {
  return col.id.startsWith(TEAM_COL_PREFIX) || col.scope === 'team'
}

export function isRemoteTeamDocument(doc: Pick<KbDocumentDetail, 'id' | 'scope'>): boolean {
  return doc.id.startsWith(TEAM_DOC_PREFIX) || doc.scope === 'team'
}

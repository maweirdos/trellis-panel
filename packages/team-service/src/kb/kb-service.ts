/**
 * Team Knowledge Base Service (`packages/team-service/src/kb/kb-service.ts`).
 *
 * Wraps the forked `@kb-engine` (`tobi/qmd` + Crux optimizations) with a dedicated
 * `kb.sqlite` per `dataDir`, strict multi-tenant project/team/space RBAC & ACL,
 * incremental syncing of Team `materials` & published `creations`, and task adoption.
 */

import { join, basename } from 'node:path'
import {
  createKbEngine,
  type KbAccessContext,
  type KbChunk,
  type KbCollection,
  type KbCreateCollectionInput,
  type KbDocument,
  type KbDocumentDetail,
  type KbDocumentStatus,
  type KbEngine,
  type KbRagEvidencePack,
  type KbScope,
  type KbSearchQuery,
  type KbSearchResponse,
  type KbUpdateCollectionInput,
  type KbVisibility,
  type KbWorkspaceStats,
  type MetadataFilter
} from '@kb-engine'
import { canReadCruxSpace } from '../../../../src/shared/crux-domain/commands'
import type { CruxRemoteSnapshot } from '../../../../src/shared/crux-remote'
import type { CreationSummary, CreationView } from '../../../../src/shared/creations'
import type {
  TeamMaterialVersion,
  TeamPage,
  TeamProject,
  TeamPublishedDocument
} from '../../../../src/shared/team-platform'
import type {
  KbBuildRagContextInput,
  KbIngestNoteInput,
  KbIngestUploadsInput
} from '../../../../src/shared/kb-v2'
import { TeamServiceError } from '../errors'
import type { TeamStore } from '../store-client'
import type { StorePrincipal } from '../store-types'

const MAX_UPLOAD_FILE_BYTES = 16 * 1024 * 1024
const MAX_UPLOAD_BATCH_COUNT = 25
const MAX_SYNC_PAGES = 20

interface ProjectTaskSummary {
  id: string
  title: string
  spaceId: string
}

export interface ProjectAuthContext {
  userId: string
  displayName: string
  projectId: string
  teamId: string
  projectRoles: string[]
  isProjectAdmin: boolean
  allSpaceIds: Set<string>
  readableSpaceIds: Set<string>
  writableSpaceIds: Set<string>
  tasks: Map<string, ProjectTaskSummary>
  access: KbAccessContext
}

export interface ListDocumentsParams {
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

export interface UpdateDocumentPatch {
  title?: string
  content?: string
  collectionId?: string
  tags?: string[]
  enabled?: boolean
  expectedContentHash?: string
}

export interface AdoptTaskParams {
  taskId: string
  chunkSeq?: number
  note?: string
  spaceId?: string
}

function forbidden(message = 'Current account or device is not authorized for this knowledge resource'): never {
  throw new TeamServiceError('FORBIDDEN', message, 403)
}

function notFound(message = 'Knowledge resource is unavailable'): never {
  throw new TeamServiceError('NOT_FOUND', message, 404)
}

function sanitizeUploadFileName(raw: string): string {
  const clean = basename(raw.replace(/\\/g, '/').trim()).replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
  if (!clean || clean === '.' || clean === '..' || clean.length > 255) {
    throw new TeamServiceError('INVALID_INPUT', `Invalid upload filename: ${raw.slice(0, 64)}`)
  }
  return clean
}

function decodeBase64Bounded(encoded: string, maxBytes: number): Buffer {
  const stripped = encoded.replace(/\s+/g, '')
  const estimated = Math.floor((stripped.length * 3) / 4)
  if (estimated > maxBytes + 64) {
    throw new TeamServiceError('CAPACITY_EXCEEDED', 'Uploaded file exceeds the 16 MiB limit', 413)
  }
  if (stripped.length > 0 && !/^[A-Za-z0-9+/]*={0,2}$/.test(stripped)) {
    throw new TeamServiceError('INVALID_INPUT', 'Uploaded file payload is not valid base64')
  }
  const bytes = Buffer.from(stripped, 'base64')
  if (bytes.byteLength > maxBytes) {
    throw new TeamServiceError('CAPACITY_EXCEEDED', 'Uploaded file exceeds the 16 MiB limit', 413)
  }
  return bytes
}

function combineMetadataFilters(a?: MetadataFilter, b?: MetadataFilter): MetadataFilter | undefined {
  if (!a) return b
  if (!b) return a
  return { operator: 'and', operands: [a, b] }
}

function defaultCollectionId(projectId: string): string {
  return `kb-team-default-${projectId}`
}

function materialsCollectionId(projectId: string): string {
  return `kb-materials-${projectId}`
}

function creationsCollectionId(projectId: string): string {
  return `kb-creations-${projectId}`
}

export class TeamKbService {
  private readonly engine: KbEngine
  private closed = false

  constructor(dataDir: string, private readonly store: TeamStore) {
    this.engine = createKbEngine({
      dbPath: join(dataDir, 'kb.sqlite')
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.engine.close()
  }

  /**
   * Resolve caller's project/team membership and Crux space ACL from the
   * authoritative `team.sqlite` writer on every request.
   */
  async resolveAuthContext(principal: StorePrincipal, projectId: string): Promise<ProjectAuthContext> {
    if (principal.actor.kind === 'device' && principal.projectId !== projectId) {
      forbidden('Device credential is not authorized for this project')
    }

    let matchedProject: TeamProject | null = null
    let cursor: string | undefined
    for (let page = 0; page < MAX_SYNC_PAGES; page++) {
      const res = await this.store.call<TeamPage<TeamProject>>('projects', {
        actor: principal.actor,
        query: { limit: 50, ...(cursor ? { cursor } : {}) }
      })
      const hit = res.items.find((p) => p.projectId === projectId)
      if (hit) {
        matchedProject = hit
        break
      }
      if (!res.hasMore || !res.nextCursor) break
      cursor = res.nextCursor
    }

    if (!matchedProject) {
      forbidden('Current account or device does not belong to this project')
    }

    const userId = principal.person.userId
    const roles = matchedProject.roles ?? []
    const isProjectAdmin =
      roles.includes('admin') || roles.includes('pm') || principal.person.isPlatformAdmin

    const allSpaceIds = new Set<string>()
    const readableSpaceIds = new Set<string>()
    const writableSpaceIds = new Set<string>()
    const tasks = new Map<string, ProjectTaskSummary>()

    try {
      const remote = await this.store.call<CruxRemoteSnapshot>('cruxSnapshot', {
        actor: principal.actor,
        projectId
      })
      const snapshot = remote?.snapshot
      if (snapshot) {
        for (const space of snapshot.spaces ?? []) {
          allSpaceIds.add(space.id)
          if (canReadCruxSpace(space, userId)) {
            readableSpaceIds.add(space.id)
            if (!space.archived && (space.memberIds.includes(userId) || isProjectAdmin)) {
              writableSpaceIds.add(space.id)
            }
          }
        }
        for (const task of snapshot.tasks ?? []) {
          if (readableSpaceIds.has(task.spaceId)) {
            tasks.set(task.id, {
              id: task.id,
              title: task.title,
              spaceId: task.spaceId
            })
          }
        }
      }
    } catch (error) {
      // Freshly created bare projects without a Crux workspace still allow project-scoped KB usage;
      // propagate explicit auth/denial errors immediately.
      if (error instanceof TeamServiceError && [401, 403].includes(error.statusCode)) {
        throw error
      }
    }

    const access: KbAccessContext = {
      userId,
      teamIds: [matchedProject.teamId],
      projectIds: [projectId],
      spaceIds: [...readableSpaceIds],
      allowPersonal: true,
      // Never pass isAdmin=true to kb-engine so another member's private personal notes stay isolated.
      isAdmin: false
    }

    return {
      userId,
      displayName: principal.person.displayName,
      projectId,
      teamId: matchedProject.teamId,
      projectRoles: roles,
      isProjectAdmin,
      allSpaceIds,
      readableSpaceIds,
      writableSpaceIds,
      tasks,
      access
    }
  }

  private assertReadableSpace(ctx: ProjectAuthContext, spaceId?: string): void {
    if (!spaceId) return
    if (!ctx.readableSpaceIds.has(spaceId)) {
      forbidden('Current account cannot access the requested space')
    }
  }

  private assertWritableSpace(ctx: ProjectAuthContext, spaceId?: string): void {
    if (!spaceId) return
    if (!ctx.writableSpaceIds.has(spaceId)) {
      forbidden('Current account does not have write access to the requested space')
    }
  }

  private spaceAllowlistFilter(ctx: ProjectAuthContext, requestedSpaceId?: string): MetadataFilter | undefined {
    // When caller explicitly filters to a verified readable space, SQL `d.space_id = ?` already enforces it.
    if (requestedSpaceId) return undefined
    const readable = [...ctx.readableSpaceIds]
    if (readable.length === 0) {
      return { field: 'spaceId', operator: 'exists', value: false }
    }
    const operands: MetadataFilter[] = [{ field: 'spaceId', operator: 'exists', value: false }]
    for (let i = 0; i < readable.length; i += 64) {
      operands.push({
        field: 'spaceId',
        operator: 'in',
        value: readable.slice(i, i + 64)
      })
    }
    return { operator: 'or', operands }
  }

  private canReadCollection(ctx: ProjectAuthContext, col: KbCollection): boolean {
    if (col.projectId !== ctx.projectId) return false
    if (col.visibility === 'personal' || col.scope === 'personal') {
      return col.ownerId === ctx.userId
    }
    if (col.spaceId && !ctx.readableSpaceIds.has(col.spaceId)) {
      return false
    }
    return true
  }

  private canWriteCollection(ctx: ProjectAuthContext, col: KbCollection): boolean {
    if (!this.canReadCollection(ctx, col)) return false
    if (col.readonly) return false
    if (col.visibility === 'personal' || col.scope === 'personal') return col.ownerId === ctx.userId
    if (col.spaceId && !ctx.writableSpaceIds.has(col.spaceId)) return false
    return col.ownerId === ctx.userId || ctx.isProjectAdmin || !col.ownerId
  }

  private canIngestIntoCollection(ctx: ProjectAuthContext, col: KbCollection): boolean {
    if (!this.canReadCollection(ctx, col)) return false
    if (col.readonly) return false
    if (col.visibility === 'personal' || col.scope === 'personal') return col.ownerId === ctx.userId
    if (col.spaceId && !ctx.writableSpaceIds.has(col.spaceId)) return false
    return true
  }

  private canReadDocument(ctx: ProjectAuthContext, doc: KbDocument): boolean {
    if (doc.projectId !== ctx.projectId) return false
    if (doc.visibility === 'personal' || doc.scope === 'personal') return doc.ownerId === ctx.userId
    if (doc.spaceId && !ctx.readableSpaceIds.has(doc.spaceId)) {
      return false
    }
    return true
  }

  private canWriteDocument(ctx: ProjectAuthContext, doc: KbDocument): boolean {
    if (!this.canReadDocument(ctx, doc)) return false
    if (doc.visibility === 'personal' || doc.scope === 'personal') return doc.ownerId === ctx.userId
    const col = this.engine.getCollection(doc.collectionId)
    if (col?.readonly && !ctx.isProjectAdmin) return false
    if (doc.spaceId && !ctx.writableSpaceIds.has(doc.spaceId)) return false
    return doc.ownerId === ctx.userId || ctx.isProjectAdmin || (Boolean(doc.spaceId) && ctx.writableSpaceIds.has(doc.spaceId!))
  }

  private ensureDefaultProjectCollection(ctx: ProjectAuthContext): KbCollection {
    const existing = this.engine
      .listCollections({ projectId: ctx.projectId }, ctx.access)
      .filter((col) => this.canReadCollection(ctx, col))
    if (existing.length > 0) return existing[0]!

    const id = defaultCollectionId(ctx.projectId)
    const direct = this.engine.getCollection(id)
    if (direct) return direct

    return this.engine.createCollection({
      id,
      name: '团队知识库',
      scope: 'team',
      projectId: ctx.projectId,
      teamId: ctx.teamId,
      visibility: 'team',
      sourceKind: 'upload',
      ownerId: ctx.userId
    })
  }

  private ensureSystemCollection(
    ctx: ProjectAuthContext,
    id: string,
    name: string,
    sourceKind: 'team-material' | 'creation',
    scope: KbScope,
    visibility: KbVisibility
  ): KbCollection {
    const existing = this.engine.getCollection(id)
    if (existing) return existing
    return this.engine.createCollection({
      id,
      name,
      scope,
      projectId: ctx.projectId,
      teamId: ctx.teamId,
      visibility,
      sourceKind,
      readonly: true
    })
  }

  /* ---------------- 17 KB REST Operations ---------------- */

  async getStats(principal: StorePrincipal, projectId: string, spaceId?: string): Promise<{ stats: KbWorkspaceStats }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    this.assertReadableSpace(ctx, spaceId)
    this.ensureDefaultProjectCollection(ctx)

    const collections = this.engine
      .listCollections({ projectId, ...(spaceId ? { spaceId } : {}) }, ctx.access)
      .filter((col) => this.canReadCollection(ctx, col))

    const docs = this.engine
      .listDocuments({ projectId, ...(spaceId ? { spaceId } : {}), limit: 5000 }, ctx.access)
      .filter((doc) => this.canReadDocument(ctx, doc))

    const baseStats = this.engine.getStats(ctx.access)
    let totalChunks = 0
    let indexedDocuments = 0
    let indexingDocuments = 0
    let errorDocuments = 0
    for (const doc of docs) {
      totalChunks += doc.chunkCount
      if (doc.status === 'ready' && doc.enabled) indexedDocuments++
      else if (doc.status === 'indexing') indexingDocuments++
      else if (doc.status === 'error') errorDocuments++
    }

    return {
      stats: {
        totalCollections: collections.length,
        totalDocuments: docs.length,
        totalChunks,
        indexedDocuments,
        indexingDocuments,
        errorDocuments,
        ...(baseStats.lastSyncedAt !== undefined ? { lastSyncedAt: baseStats.lastSyncedAt } : {}),
        embeddingMode: baseStats.embeddingMode,
        weknoraConnected: false
      }
    }
  }

  async listCollections(
    principal: StorePrincipal,
    projectId: string,
    filter?: { scope?: KbScope | 'all'; spaceId?: string }
  ): Promise<{ collections: KbCollection[] }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    this.assertReadableSpace(ctx, filter?.spaceId)
    this.ensureDefaultProjectCollection(ctx)

    const raw = this.engine.listCollections(
      {
        projectId,
        ...(filter?.scope ? { scope: filter.scope } : {}),
        ...(filter?.spaceId ? { spaceId: filter.spaceId } : {})
      },
      ctx.access
    )
    const collections = raw.filter((col) => this.canReadCollection(ctx, col))
    return { collections }
  }

  async createCollection(
    principal: StorePrincipal,
    projectId: string,
    input: KbCreateCollectionInput
  ): Promise<{ collection: KbCollection }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    const scope: KbScope = input.scope ?? 'team'
    const visibility: KbVisibility =
      scope === 'personal'
        ? 'personal'
        : input.visibility ?? (scope === 'project' ? 'project' : 'team')
    const spaceId = input.spaceId || undefined
    if (spaceId) {
      this.assertWritableSpace(ctx, spaceId)
    }

    const collection = this.engine.createCollection({
      name: input.name.trim(),
      icon: input.icon,
      scope,
      spaceId,
      projectId: ctx.projectId,
      teamId: ctx.teamId,
      visibility,
      sourceKind: input.sourceKind ?? 'upload',
      sourcePath: input.sourcePath,
      autoSync: input.autoSync,
      ownerId: ctx.userId
    })
    return { collection }
  }

  async updateCollection(
    principal: StorePrincipal,
    projectId: string,
    collectionId: string,
    patch: Omit<KbUpdateCollectionInput, 'id'>
  ): Promise<{ collection: KbCollection }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    const existing = this.engine.getCollection(collectionId)
    if (!existing || existing.projectId !== projectId) notFound('Knowledge collection not found')
    if (!this.canWriteCollection(ctx, existing)) {
      forbidden('Current account cannot update this knowledge collection')
    }
    const effectivePatch: Omit<KbUpdateCollectionInput, 'id'> =
      existing.scope === 'personal' ? { ...patch, visibility: 'personal' } : patch
    const updated = this.engine.updateCollection(collectionId, effectivePatch)
    if (!updated) notFound('Knowledge collection not found')
    return { collection: updated }
  }

  async deleteCollection(
    principal: StorePrincipal,
    projectId: string,
    collectionId: string
  ): Promise<{ deleted: true; deletedDocumentCount: number }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    const existing = this.engine.getCollection(collectionId)
    if (!existing || existing.projectId !== projectId) notFound('Knowledge collection not found')
    if (!this.canWriteCollection(ctx, existing)) {
      forbidden('Current account cannot delete this knowledge collection')
    }
    const deletedDocumentCount = existing.documentCount
    const ok = this.engine.deleteCollection(collectionId)
    if (!ok) notFound('Knowledge collection not found')
    return { deleted: true, deletedDocumentCount }
  }

  async listDocuments(
    principal: StorePrincipal,
    projectId: string,
    params: ListDocumentsParams
  ): Promise<{ documents: KbDocument[]; total: number }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    this.assertReadableSpace(ctx, params.spaceId)

    if (params.collectionId) {
      const col = this.engine.getCollection(params.collectionId)
      if (!col || !this.canReadCollection(ctx, col)) {
        return { documents: [], total: 0 }
      }
    }

    const allVisible = this.engine
      .listDocuments(
        {
          projectId,
          ...(params.collectionId ? { collectionId: params.collectionId } : {}),
          ...(params.scope ? { scope: params.scope } : {}),
          ...(params.spaceId ? { spaceId: params.spaceId } : {}),
          ...(params.format ? { formats: [params.format] } : {}),
          ...(params.status ? { status: params.status } : {}),
          ...(params.q ? { search: params.q } : {}),
          ...(params.tag ? { tags: [params.tag] } : {}),
          limit: 5000,
          offset: 0
        },
        ctx.access
      )
      .filter((doc) => this.canReadDocument(ctx, doc))

    const total = allVisible.length
    const offset = Math.max(0, params.offset ?? 0)
    const limit = Math.min(Math.max(params.limit ?? 200, 1), 1000)
    return {
      documents: allVisible.slice(offset, offset + limit),
      total
    }
  }

  async createNote(
    principal: StorePrincipal,
    projectId: string,
    input: KbIngestNoteInput
  ): Promise<{ document: KbDocument }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    const collection = this.engine.getCollection(input.collectionId)
    if (!collection || collection.projectId !== projectId) {
      notFound('Target knowledge collection not found')
    }
    if (!this.canIngestIntoCollection(ctx, collection)) {
      forbidden('Current account cannot add documents to this collection')
    }

    const spaceId = input.spaceId ?? collection.spaceId
    if (spaceId) this.assertWritableSpace(ctx, spaceId)

    const scope: KbScope = collection.scope === 'personal' ? 'personal' : (input.scope ?? collection.scope)
    const visibility: KbVisibility =
      scope === 'personal' || collection.visibility === 'personal'
        ? 'personal'
        : (input.visibility ?? collection.visibility)

    const res = await this.engine.upsertDocument({
      collectionId: collection.id,
      title: input.title.trim(),
      content: input.content,
      format: 'md',
      sourceKind: 'note',
      scope,
      spaceId,
      projectId: ctx.projectId,
      teamId: ctx.teamId,
      visibility,
      ownerId: ctx.userId,
      ownerName: ctx.displayName,
      tags: input.tags ?? []
    })
    return { document: res.document }
  }

  async uploadDocuments(
    principal: StorePrincipal,
    projectId: string,
    input: KbIngestUploadsInput
  ): Promise<{
    ingested: KbDocument[]
    skipped: string[]
    errors: Array<{ fileName: string; message: string }>
  }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    const collection = this.engine.getCollection(input.collectionId)
    if (!collection || collection.projectId !== projectId) {
      notFound('Target knowledge collection not found')
    }
    if (!this.canIngestIntoCollection(ctx, collection)) {
      forbidden('Current account cannot upload documents to this collection')
    }

    const spaceId = input.spaceId ?? collection.spaceId
    if (spaceId) this.assertWritableSpace(ctx, spaceId)

    if (input.files.length > MAX_UPLOAD_BATCH_COUNT) {
      throw new TeamServiceError('INVALID_INPUT', `At most ${MAX_UPLOAD_BATCH_COUNT} files can be uploaded per batch`)
    }

    const scope: KbScope = collection.scope === 'personal' ? 'personal' : (input.scope ?? collection.scope)
    const visibility: KbVisibility =
      scope === 'personal' || collection.visibility === 'personal'
        ? 'personal'
        : (input.visibility ?? collection.visibility)

    const ingested: KbDocument[] = []
    const skipped: string[] = []
    const errors: Array<{ fileName: string; message: string }> = []

    for (const item of input.files) {
      const rawName = item.fileName || 'untitled.txt'
      try {
        const safeName = sanitizeUploadFileName(rawName)
        let bytes: Buffer
        if (typeof item.contentBase64 === 'string') {
          bytes = decodeBase64Bounded(item.contentBase64, MAX_UPLOAD_FILE_BYTES)
        } else if (typeof item.textContent === 'string') {
          bytes = Buffer.from(item.textContent, 'utf8')
          if (bytes.byteLength > MAX_UPLOAD_FILE_BYTES) {
            throw new TeamServiceError('CAPACITY_EXCEEDED', 'Uploaded text exceeds the 16 MiB limit', 413)
          }
        } else {
          throw new TeamServiceError('INVALID_INPUT', 'Upload item requires contentBase64 or textContent')
        }

        const res = await this.engine.ingestBuffer({
          collectionId: collection.id,
          filename: safeName,
          bytes,
          sourceKind: 'upload',
          relativePath: safeName,
          scope,
          spaceId,
          projectId: ctx.projectId,
          teamId: ctx.teamId,
          visibility,
          ownerId: ctx.userId,
          ownerName: ctx.displayName,
          tags: input.tags ?? []
        })

        if (res.document.status === 'error') {
          errors.push({ fileName: safeName, message: res.document.errorMessage ?? 'Failed to parse file' })
        } else if (res.skipped) {
          skipped.push(safeName)
        } else {
          ingested.push(res.document)
        }
      } catch (error) {
        errors.push({
          fileName: rawName,
          message: error instanceof Error ? error.message : 'Upload failed'
        })
      }
    }

    return { ingested, skipped, errors }
  }

  async syncMaterials(
    principal: StorePrincipal,
    projectId: string,
    body?: { spaceId?: string }
  ): Promise<{ synced: number; skipped: number; collections: KbCollection[] }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    const spaceId = body?.spaceId || undefined
    this.assertReadableSpace(ctx, spaceId)
    this.ensureDefaultProjectCollection(ctx)

    let synced = 0
    let skipped = 0

    // 1. Sync visible published Team Materials (latest version + blobs)
    const materialItems: TeamMaterialVersion[] = []
    let matCursor: string | undefined
    for (let page = 0; page < MAX_SYNC_PAGES; page++) {
      const res = await this.store.call<TeamPage<TeamMaterialVersion>>('materials', {
        actor: principal.actor,
        query: { projectId, limit: 50, ...(matCursor ? { cursor: matCursor } : {}) }
      })
      materialItems.push(...res.items)
      if (!res.hasMore || !res.nextCursor) break
      matCursor = res.nextCursor
    }

    if (materialItems.length > 0) {
      const matCol = this.ensureSystemCollection(
        ctx,
        materialsCollectionId(projectId),
        '固定版本库',
        'team-material',
        'project',
        'project'
      )

      for (const mat of materialItems) {
        try {
          const docPayload = await this.store.call<TeamPublishedDocument>('document', {
            actor: principal.actor,
            materialId: mat.materialId,
            version: mat.version
          })
          const scope: KbScope =
            mat.visibility === 'personal' ? 'personal' : mat.visibility === 'team' ? 'team' : 'project'
          const upsert = await this.engine.upsertDocument({
            id: `kb-mat-${mat.materialId}-v${mat.version}`,
            collectionId: matCol.id,
            title: mat.title,
            content: docPayload.text,
            format: 'material',
            sourceKind: 'team-material',
            relativePath: `materials/${mat.materialId}/v${mat.version}.md`,
            scope,
            projectId: mat.projectId,
            teamId: mat.teamId,
            visibility: mat.visibility,
            ownerId: mat.ownerId,
            version: mat.version,
            materialId: mat.materialId,
            materialVersionId: `${mat.materialId}@v${mat.version}`,
            tags: [mat.kind, `v${mat.version}`],
            processorFingerprint: `team-material:${mat.bodyDigest}`
          })
          if (upsert.skipped) skipped++
          else synced++
        } catch {
          // Skip inaccessible/corrupted single item without aborting full sync
        }
      }
    }

    // 2. Sync visible published Team Creations (home='team', published revisions only)
    const creationItems: CreationSummary[] = []
    let crCursor: string | undefined
    for (let page = 0; page < MAX_SYNC_PAGES; page++) {
      try {
        const res = await this.store.call<{ items: CreationSummary[]; hasMore: boolean; nextCursor: string | null }>(
          'creationList',
          {
            actor: principal.actor,
            projectId,
            query: {
              scope: 'team',
              ...(spaceId ? { spaceId } : {}),
              limit: 50,
              ...(crCursor ? { cursor: crCursor } : {})
            }
          }
        )
        creationItems.push(...res.items)
        if (!res.hasMore || !res.nextCursor) break
        crCursor = res.nextCursor
      } catch {
        break
      }
    }

    const publishedCreations = creationItems.filter(
      (item) =>
        item.home === 'team' &&
        Boolean(item.latestPublished) &&
        (!item.spaceId || ctx.readableSpaceIds.has(item.spaceId))
    )

    if (publishedCreations.length > 0) {
      const crCol = this.ensureSystemCollection(
        ctx,
        creationsCollectionId(projectId),
        '空间文档库',
        'creation',
        'team',
        'team'
      )

      for (const summary of publishedCreations) {
        const latest = summary.latestPublished
        if (!latest) continue
        try {
          const view = await this.store.call<CreationView>('creationView', {
            actor: principal.actor,
            projectId,
            creationId: summary.creationId,
            query: { revisionId: latest.revisionId }
          })
          if (!view?.selected?.published) continue
          const linkedTaskIds = Array.from(new Set(summary.adoptions.map((a) => a.taskId)))
          const upsert = await this.engine.upsertDocument({
            id: `kb-creation-${summary.creationId}`,
            collectionId: crCol.id,
            title: view.selected.title || summary.title,
            content: view.selected.body,
            format: 'creation',
            sourceKind: 'creation',
            relativePath: `creations/${summary.creationId}.md`,
            scope: 'team',
            spaceId: summary.spaceId ?? undefined,
            projectId,
            teamId: ctx.teamId,
            visibility: 'team',
            ownerId: summary.ownerId,
            version: view.selected.number ?? summary.revision,
            creationId: summary.creationId,
            linkedTaskIds,
            tags: [summary.kind],
            processorFingerprint: `team-creation:${view.selected.bodyDigest}`
          })
          if (upsert.skipped) skipped++
          else synced++
        } catch {
          // Skip individual creation errors gracefully
        }
      }
    }

    const { collections } = await this.listCollections(principal, projectId, { spaceId })
    return { synced, skipped, collections }
  }

  async getDocument(
    principal: StorePrincipal,
    projectId: string,
    documentId: string
  ): Promise<{ document: KbDocumentDetail }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    const doc = this.engine.getDocument(documentId)
    if (!doc || doc.projectId !== projectId) notFound('Knowledge document not found')
    if (!this.canReadDocument(ctx, doc)) forbidden('Current account cannot view this knowledge document')

    return {
      document: {
        ...doc,
        editable: doc.editable && this.canWriteDocument(ctx, doc)
      }
    }
  }

  async updateDocument(
    principal: StorePrincipal,
    projectId: string,
    documentId: string,
    patch: UpdateDocumentPatch
  ): Promise<{ document: KbDocumentDetail }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    const existing = this.engine.getDocument(documentId)
    if (!existing || existing.projectId !== projectId) notFound('Knowledge document not found')
    if (!this.canWriteDocument(ctx, existing)) {
      forbidden('Current account cannot modify this knowledge document')
    }
    if (patch.expectedContentHash && patch.expectedContentHash !== existing.contentHash) {
      throw new TeamServiceError(
        'REVISION_CONFLICT',
        'Document content changed since it was opened; reload before saving',
        409
      )
    }

    let targetCollection: KbCollection | null = null
    if (patch.collectionId !== undefined && patch.collectionId !== existing.collectionId) {
      const candidate = this.engine.getCollection(patch.collectionId)
      if (!candidate || candidate.projectId !== projectId) {
        notFound('Target knowledge collection not found')
      }
      if (!this.canIngestIntoCollection(ctx, candidate)) {
        forbidden('Current account cannot move documents into this collection')
      }
      targetCollection = candidate
    }

    if (patch.content !== undefined || patch.title !== undefined || targetCollection !== null) {
      await this.engine.upsertDocument({
        id: existing.id,
        collectionId: targetCollection ? targetCollection.id : existing.collectionId,
        title: (patch.title ?? existing.title).trim(),
        content: patch.content ?? existing.content,
        format: existing.format,
        sourceKind: existing.sourceKind,
        sourceUri: existing.sourceUri,
        relativePath: existing.relativePath,
        scope: targetCollection ? targetCollection.scope : existing.scope,
        spaceId: targetCollection ? targetCollection.spaceId : existing.spaceId,
        projectId: existing.projectId,
        teamId: existing.teamId,
        visibility: targetCollection ? targetCollection.visibility : existing.visibility,
        ownerId: existing.ownerId,
        ownerName: existing.ownerName,
        enabled: patch.enabled ?? existing.enabled,
        tags: patch.tags ?? existing.tags,
        frontmatter: existing.frontmatter,
        version: existing.version,
        materialId: existing.materialId,
        materialVersionId: existing.materialVersionId,
        creationId: existing.creationId,
        linkedTaskIds: existing.linkedTaskIds,
        covers: existing.covers,
        stale: existing.stale,
        staleReason: existing.staleReason
      })
    } else {
      if (patch.enabled !== undefined) {
        this.engine.setDocumentEnabled(documentId, patch.enabled)
      }
      if (patch.tags !== undefined) {
        this.engine.updateDocumentLinks(documentId, { tags: patch.tags })
      }
    }

    const updated = this.engine.getDocument(documentId)
    if (!updated) notFound('Knowledge document not found')
    return {
      document: {
        ...updated,
        editable: updated.editable && this.canWriteDocument(ctx, updated)
      }
    }
  }

  async deleteDocument(
    principal: StorePrincipal,
    projectId: string,
    documentId: string
  ): Promise<{ deleted: true }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    const existing = this.engine.getDocument(documentId)
    if (!existing || existing.projectId !== projectId) notFound('Knowledge document not found')
    if (!this.canWriteDocument(ctx, existing)) {
      forbidden('Current account cannot delete this knowledge document')
    }
    const ok = this.engine.deleteDocument(documentId)
    if (!ok) notFound('Knowledge document not found')
    return { deleted: true }
  }

  async listChunks(
    principal: StorePrincipal,
    projectId: string,
    documentId: string
  ): Promise<{ chunks: KbChunk[] }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    const existing = this.engine.getDocument(documentId)
    if (!existing || existing.projectId !== projectId) notFound('Knowledge document not found')
    if (!this.canReadDocument(ctx, existing)) {
      forbidden('Current account cannot inspect chunks of this document')
    }
    return { chunks: this.engine.listChunks(documentId) }
  }

  async reindexDocument(
    principal: StorePrincipal,
    projectId: string,
    documentId: string
  ): Promise<{ document: KbDocument }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    const existing = this.engine.getDocument(documentId)
    if (!existing || existing.projectId !== projectId) notFound('Knowledge document not found')
    if (!this.canWriteDocument(ctx, existing)) {
      forbidden('Current account cannot reindex this knowledge document')
    }
    const res = await this.engine.reindexDocument(documentId)
    if (!res) notFound('Knowledge document not found')
    return { document: res.document }
  }

  async adoptTask(
    principal: StorePrincipal,
    projectId: string,
    documentId: string,
    input: AdoptTaskParams
  ): Promise<{ adopted: true; taskId: string; documentId: string; referenceId?: string }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    const doc = this.engine.getDocument(documentId)
    if (!doc || doc.projectId !== projectId) notFound('Knowledge document not found')
    if (!this.canReadDocument(ctx, doc)) {
      forbidden('Current account cannot adopt an inaccessible knowledge document')
    }

    if (input.spaceId) {
      this.assertReadableSpace(ctx, input.spaceId)
    }

    // Verify task visibility when workspace tasks are present
    const task = ctx.tasks.get(input.taskId)
    if (ctx.allSpaceIds.size > 0 && task) {
      if (input.spaceId && task.spaceId !== input.spaceId) {
        throw new TeamServiceError('INVALID_INPUT', 'Task does not belong to the specified space', 400)
      }
      if (!ctx.writableSpaceIds.has(task.spaceId)) {
        forbidden('Current account cannot attach references to tasks in this space')
      }
    } else if (ctx.allSpaceIds.size > 0 && !task && input.spaceId) {
      this.assertWritableSpace(ctx, input.spaceId)
    }

    const nextLinkedTaskIds = Array.from(new Set([...doc.linkedTaskIds, input.taskId]))
    const updated = this.engine.updateDocumentLinks(documentId, { linkedTaskIds: nextLinkedTaskIds })
    if (!updated) notFound('Knowledge document not found')

    const referenceId =
      input.chunkSeq !== undefined
        ? `kb-ref:${documentId}:${input.taskId}:c${input.chunkSeq}`
        : `kb-ref:${documentId}:${input.taskId}`

    return {
      adopted: true,
      taskId: input.taskId,
      documentId,
      referenceId
    }
  }

  async search(
    principal: StorePrincipal,
    projectId: string,
    query: KbSearchQuery,
    signal?: AbortSignal
  ): Promise<{ response: KbSearchResponse }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    this.assertReadableSpace(ctx, query.spaceId)

    const spaceGuard = this.spaceAllowlistFilter(ctx, query.spaceId)
    const scopedQuery: KbSearchQuery = {
      ...query,
      projectId,
      metadataFilter: combineMetadataFilters(query.metadataFilter, spaceGuard)
    }
    const response = await this.engine.search(scopedQuery, ctx.access, signal)
    return { response }
  }

  async buildRagContext(
    principal: StorePrincipal,
    projectId: string,
    input: KbBuildRagContextInput,
    signal?: AbortSignal
  ): Promise<{ pack: KbRagEvidencePack }> {
    const ctx = await this.resolveAuthContext(principal, projectId)
    this.assertReadableSpace(ctx, input.spaceId)

    const { maxChars, ...searchQuery } = input
    const spaceGuard = this.spaceAllowlistFilter(ctx, searchQuery.spaceId)
    const scopedQuery: KbSearchQuery = {
      ...searchQuery,
      projectId,
      metadataFilter: combineMetadataFilters(undefined, spaceGuard)
    }
    const pack = await this.engine.buildRagContext(scopedQuery, {
      maxChars,
      access: ctx.access,
      signal
    })
    return { pack }
  }
}

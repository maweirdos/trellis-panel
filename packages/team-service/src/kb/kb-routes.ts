/**
 * Team Knowledge Base v2 REST routes (`/api/projects/:projectId/kb/*`).
 * Registered inside `registerTeamRoutes`'s authenticated & CSRF-protected Fastify scope.
 */

import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  KB_DOCUMENT_STATUSES,
  KB_RETRIEVAL_MODES,
  KB_SCOPES,
  KB_SOURCE_KINDS,
  KB_VISIBILITIES
} from '@shared/kb-v2'
import { teamIdSchema } from '@shared/team-platform'
import type { TeamAuthentication } from '@team-service/auth'
import type { TeamServiceConfig } from '@team-service/config'
import type { TeamStore } from '@team-service/store-client'
import { TeamKbService } from './kb-service'

const UPLOAD_ROUTE_BODY_LIMIT = 24 * 1024 * 1024

const projectParamSchema = z.object({ projectId: teamIdSchema }).strict()
const collectionParamSchema = z.object({
  projectId: teamIdSchema,
  collectionId: z.string().trim().min(1).max(200)
}).strict()
const documentParamSchema = z.object({
  projectId: teamIdSchema,
  documentId: z.string().trim().min(1).max(200)
}).strict()

const scopeSchema = z.enum(KB_SCOPES)
const scopeWithAllSchema = z.union([scopeSchema, z.literal('all')])
const visibilitySchema = z.enum(KB_VISIBILITIES)
const sourceKindSchema = z.enum(KB_SOURCE_KINDS)
const statusSchema = z.enum(KB_DOCUMENT_STATUSES)
const retrievalModeSchema = z.enum(KB_RETRIEVAL_MODES)

const statsQuerySchema = z.object({
  spaceId: z.string().trim().min(1).max(200).optional()
}).strict()

const listCollectionsQuerySchema = z.object({
  scope: scopeWithAllSchema.optional(),
  spaceId: z.string().trim().min(1).max(200).optional()
}).strict()

const createCollectionBodySchema = z.object({
  name: z.string().trim().min(1).max(160),
  icon: z.string().trim().max(64).optional(),
  scope: scopeSchema.default('team'),
  spaceId: z.string().trim().min(1).max(200).optional(),
  projectId: teamIdSchema.optional(),
  teamId: teamIdSchema.optional(),
  visibility: visibilitySchema.optional(),
  sourceKind: sourceKindSchema.optional(),
  sourcePath: z.string().max(1024).optional(),
  autoSync: z.boolean().optional()
}).strict()

const updateCollectionBodySchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  icon: z.string().trim().max(64).optional(),
  visibility: visibilitySchema.optional(),
  sourcePath: z.string().max(1024).optional(),
  autoSync: z.boolean().optional()
}).strict()

const listDocumentsQuerySchema = z.object({
  collectionId: z.string().trim().min(1).max(200).optional(),
  scope: scopeWithAllSchema.optional(),
  spaceId: z.string().trim().min(1).max(200).optional(),
  format: z.string().trim().min(1).max(40).optional(),
  status: statusSchema.optional(),
  q: z.string().max(400).optional(),
  tag: z.string().trim().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional()
}).strict()

const ingestNoteBodySchema = z.object({
  collectionId: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(300),
  content: z.string().max(2 * 1024 * 1024),
  tags: z.array(z.string().trim().min(1).max(80)).max(64).optional(),
  scope: scopeSchema.optional(),
  spaceId: z.string().trim().min(1).max(200).optional(),
  visibility: visibilitySchema.optional()
}).strict()

const uploadItemSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().max(160).optional(),
  contentBase64: z.string().optional(),
  textContent: z.string().optional()
}).strict()

const ingestUploadsBodySchema = z.object({
  collectionId: z.string().trim().min(1).max(200),
  files: z.array(uploadItemSchema).min(1).max(25),
  scope: scopeSchema.optional(),
  spaceId: z.string().trim().min(1).max(200).optional(),
  visibility: visibilitySchema.optional(),
  tags: z.array(z.string().trim().min(1).max(80)).max(64).optional()
}).strict()

const syncMaterialsBodySchema = z.object({
  spaceId: z.string().trim().min(1).max(200).optional()
}).strict().optional()

const updateDocumentBodySchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  content: z.string().max(2 * 1024 * 1024).optional(),
  collectionId: z.string().trim().min(1).max(200).optional(),
  tags: z.array(z.string().trim().min(1).max(80)).max(64).optional(),
  enabled: z.boolean().optional(),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/).optional()
}).strict()

const adoptTaskBodySchema = z.object({
  taskId: z.string().trim().min(1).max(200),
  chunkSeq: z.number().int().min(0).max(100_000).optional(),
  note: z.string().max(2000).optional(),
  spaceId: z.string().trim().min(1).max(200).optional()
}).strict()

const searchBodySchema = z.object({
  query: z.string().max(2000),
  mode: retrievalModeSchema.optional(),
  scope: scopeWithAllSchema.optional(),
  spaceId: z.string().trim().min(1).max(200).optional(),
  collectionIds: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  formats: z.array(z.string().trim().min(1).max(40)).max(32).optional(),
  tags: z.array(z.string().trim().min(1).max(80)).max(32).optional(),
  status: statusSchema.optional(),
  topK: z.number().int().min(1).max(100).optional(),
  minScore: z.number().min(0).max(1).optional(),
  includeDisabled: z.boolean().optional(),
  pinnedMaterialVersionId: z.string().trim().min(1).max(256).optional()
}).strict()

const ragContextBodySchema = searchBodySchema.extend({
  maxChars: z.number().int().min(400).max(64_000).optional()
}).strict()

/** Register all 17 `/api/projects/:projectId/kb/*` endpoints with clean lifecycle teardown. */
export async function registerKbRoutes(
  api: FastifyInstance,
  store: TeamStore,
  auth: TeamAuthentication,
  config: TeamServiceConfig
): Promise<void> {
  const kb = new TeamKbService(config.dataDir, store)
  api.addHook('onClose', async () => {
    kb.close()
  })

  // 1. GET /api/projects/:projectId/kb/stats
  api.get('/api/projects/:projectId/kb/stats', async (request) => {
    const { projectId } = projectParamSchema.parse(request.params)
    const query = statsQuerySchema.parse(request.query ?? {})
    const value = await kb.getStats(auth.principal(request), projectId, query.spaceId)
    return { ok: true, value }
  })

  // 2. GET /api/projects/:projectId/kb/collections
  api.get('/api/projects/:projectId/kb/collections', async (request) => {
    const { projectId } = projectParamSchema.parse(request.params)
    const query = listCollectionsQuerySchema.parse(request.query ?? {})
    const value = await kb.listCollections(auth.principal(request), projectId, query)
    return { ok: true, value }
  })

  // 3. POST /api/projects/:projectId/kb/collections
  api.post('/api/projects/:projectId/kb/collections', async (request) => {
    const { projectId } = projectParamSchema.parse(request.params)
    const body = createCollectionBodySchema.parse(request.body)
    const value = await kb.createCollection(auth.principal(request), projectId, body)
    return { ok: true, value }
  })

  // 4. PATCH /api/projects/:projectId/kb/collections/:collectionId
  api.patch('/api/projects/:projectId/kb/collections/:collectionId', async (request) => {
    const { projectId, collectionId } = collectionParamSchema.parse(request.params)
    const body = updateCollectionBodySchema.parse(request.body)
    const value = await kb.updateCollection(auth.principal(request), projectId, collectionId, body)
    return { ok: true, value }
  })

  // 5. DELETE /api/projects/:projectId/kb/collections/:collectionId
  api.delete('/api/projects/:projectId/kb/collections/:collectionId', async (request) => {
    const { projectId, collectionId } = collectionParamSchema.parse(request.params)
    const value = await kb.deleteCollection(auth.principal(request), projectId, collectionId)
    return { ok: true, value }
  })

  // 6. GET /api/projects/:projectId/kb/documents
  api.get('/api/projects/:projectId/kb/documents', async (request) => {
    const { projectId } = projectParamSchema.parse(request.params)
    const query = listDocumentsQuerySchema.parse(request.query ?? {})
    const value = await kb.listDocuments(auth.principal(request), projectId, query)
    return { ok: true, value }
  })

  // 7. POST /api/projects/:projectId/kb/documents/note
  api.post('/api/projects/:projectId/kb/documents/note', async (request) => {
    const { projectId } = projectParamSchema.parse(request.params)
    const body = ingestNoteBodySchema.parse(request.body)
    const value = await kb.createNote(auth.principal(request), projectId, body)
    return { ok: true, value }
  })

  // 8. POST /api/projects/:projectId/kb/documents/uploads
  api.post(
    '/api/projects/:projectId/kb/documents/uploads',
    { bodyLimit: UPLOAD_ROUTE_BODY_LIMIT },
    async (request) => {
      const { projectId } = projectParamSchema.parse(request.params)
      const body = ingestUploadsBodySchema.parse(request.body)
      const value = await kb.uploadDocuments(auth.principal(request), projectId, body)
      return { ok: true, value }
    }
  )

  // 9. POST /api/projects/:projectId/kb/documents/sync-materials
  api.post('/api/projects/:projectId/kb/documents/sync-materials', async (request) => {
    const { projectId } = projectParamSchema.parse(request.params)
    const body = syncMaterialsBodySchema.parse(request.body ?? {})
    const value = await kb.syncMaterials(auth.principal(request), projectId, body)
    return { ok: true, value }
  })

  // 10. GET /api/projects/:projectId/kb/documents/:documentId
  api.get('/api/projects/:projectId/kb/documents/:documentId', async (request) => {
    const { projectId, documentId } = documentParamSchema.parse(request.params)
    const value = await kb.getDocument(auth.principal(request), projectId, documentId)
    return { ok: true, value }
  })

  // 11. PATCH /api/projects/:projectId/kb/documents/:documentId
  api.patch('/api/projects/:projectId/kb/documents/:documentId', async (request) => {
    const { projectId, documentId } = documentParamSchema.parse(request.params)
    const body = updateDocumentBodySchema.parse(request.body)
    const value = await kb.updateDocument(auth.principal(request), projectId, documentId, body)
    return { ok: true, value }
  })

  // 12. DELETE /api/projects/:projectId/kb/documents/:documentId
  api.delete('/api/projects/:projectId/kb/documents/:documentId', async (request) => {
    const { projectId, documentId } = documentParamSchema.parse(request.params)
    const value = await kb.deleteDocument(auth.principal(request), projectId, documentId)
    return { ok: true, value }
  })

  // 13. GET /api/projects/:projectId/kb/documents/:documentId/chunks
  api.get('/api/projects/:projectId/kb/documents/:documentId/chunks', async (request) => {
    const { projectId, documentId } = documentParamSchema.parse(request.params)
    const value = await kb.listChunks(auth.principal(request), projectId, documentId)
    return { ok: true, value }
  })

  // 14. POST /api/projects/:projectId/kb/documents/:documentId/reindex
  api.post('/api/projects/:projectId/kb/documents/:documentId/reindex', async (request) => {
    const { projectId, documentId } = documentParamSchema.parse(request.params)
    const value = await kb.reindexDocument(auth.principal(request), projectId, documentId)
    return { ok: true, value }
  })

  // 15. POST /api/projects/:projectId/kb/documents/:documentId/adopt-task
  api.post('/api/projects/:projectId/kb/documents/:documentId/adopt-task', async (request) => {
    const { projectId, documentId } = documentParamSchema.parse(request.params)
    const body = adoptTaskBodySchema.parse(request.body)
    const value = await kb.adoptTask(auth.principal(request), projectId, documentId, body)
    return { ok: true, value }
  })

  // 16. POST /api/projects/:projectId/kb/search
  api.post('/api/projects/:projectId/kb/search', async (request) => {
    const { projectId } = projectParamSchema.parse(request.params)
    const body = searchBodySchema.parse(request.body)
    const value = await kb.search(auth.principal(request), projectId, body)
    return { ok: true, value }
  })

  // 17. POST /api/projects/:projectId/kb/rag-context
  api.post('/api/projects/:projectId/kb/rag-context', async (request) => {
    const { projectId } = projectParamSchema.parse(request.params)
    const body = ragContextBodySchema.parse(request.body)
    const value = await kb.buildRagContext(auth.principal(request), projectId, body)
    return { ok: true, value }
  })
}

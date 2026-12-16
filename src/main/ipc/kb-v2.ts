/**
 * 知识库 v2 IPC 处理器（注册全部 27 个 `kb-v2:*` invoke 通道）。
 * 统一使用 zod 校验入参，按 TPD-003 返回 `KbV2Result<T>`（`{ ok: true, data }` 或 `IpcFail`）。
 */
import { dialog } from 'electron'
import { z } from 'zod'
import { errorText } from '../../shared/errors'
import { ipcInvoke } from '../../shared/ipc-channels'
import { IpcErrorCode, ipcFail, type IpcFail } from '../../shared/ipc-errors'
import {
  KB_BATCH_DOCUMENT_ACTIONS,
  KB_DOCUMENT_STATUSES,
  KB_RETRIEVAL_MODES,
  KB_SCOPES,
  KB_SOURCE_KINDS,
  KB_V2_SUPPORTED_EXTENSIONS,
  KB_VISIBILITIES,
  type KbPickAndIngestResult,
  type KbV2Result
} from '../../shared/kb-v2'
import { KbServiceError, kbV2Service } from '../services/kb/kb-v2-service'
import { getMainWindow, getProjectRoot, sendSnapshot } from '../state'
import { handle } from './registry'

const scopeSchema = z.enum(KB_SCOPES)
const scopeFilterSchema = z.enum([...KB_SCOPES, 'all'] as const)
const visibilitySchema = z.enum(KB_VISIBILITIES)
const sourceKindSchema = z.enum(KB_SOURCE_KINDS)
const statusSchema = z.enum(KB_DOCUMENT_STATUSES)
const retrievalModeSchema = z.enum(KB_RETRIEVAL_MODES)
const batchActionSchema = z.enum(KB_BATCH_DOCUMENT_ACTIONS)
const nonEmptyId = z.string().trim().min(1).max(256)

const statsInputSchema = z.object({
  scope: scopeFilterSchema.optional(),
  spaceId: z.string().max(256).optional()
}).optional()

const listCollectionsInputSchema = z.object({
  scope: scopeFilterSchema.optional(),
  spaceId: z.string().max(256).optional(),
  includeEmpty: z.boolean().optional()
}).optional()

const createCollectionInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  icon: z.string().max(64).optional(),
  scope: scopeSchema,
  spaceId: z.string().max(256).optional(),
  projectId: z.string().max(256).optional(),
  teamId: z.string().max(256).optional(),
  visibility: visibilitySchema.optional(),
  sourceKind: sourceKindSchema.optional(),
  sourcePath: z.string().max(2048).optional(),
  autoSync: z.boolean().optional()
})

const updateCollectionInputSchema = z.object({
  id: nonEmptyId,
  name: z.string().trim().min(1).max(200).optional(),
  icon: z.string().max(64).optional(),
  visibility: visibilitySchema.optional(),
  sourcePath: z.string().max(2048).optional(),
  autoSync: z.boolean().optional()
})

const deleteCollectionInputSchema = z.object({
  id: nonEmptyId,
  deleteDocuments: z.boolean().optional()
})

const listDocumentsInputSchema = z.object({
  scope: scopeFilterSchema.optional(),
  spaceId: z.string().max(256).optional(),
  collectionId: z.string().max(256).optional(),
  collectionIds: z.array(z.string().max(256)).max(100).optional(),
  query: z.string().max(500).optional(),
  formats: z.array(z.string().max(32)).max(30).optional(),
  tags: z.array(z.string().max(100)).max(50).optional(),
  status: statusSchema.optional(),
  includeDisabled: z.boolean().optional(),
  sort: z.enum(['updated', 'created', 'title', 'size']).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  offset: z.number().int().min(0).optional()
}).optional()

const getDocumentInputSchema = z.object({
  documentId: nonEmptyId,
  includeBacklinks: z.boolean().optional()
})

const listChunksInputSchema = z.object({
  documentId: nonEmptyId,
  query: z.string().max(500).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  offset: z.number().int().min(0).optional()
})

const ingestFilesInputSchema = z.object({
  collectionId: nonEmptyId,
  filePaths: z.array(z.string().min(1).max(4096)).max(500),
  scope: scopeSchema.optional(),
  spaceId: z.string().max(256).optional(),
  visibility: visibilitySchema.optional(),
  tags: z.array(z.string().max(100)).max(50).optional()
})

const pickAndIngestFilesInputSchema = z.object({
  collectionId: nonEmptyId,
  scope: scopeSchema.optional(),
  spaceId: z.string().max(256).optional(),
  visibility: visibilitySchema.optional(),
  tags: z.array(z.string().max(100)).max(50).optional(),
  allowDirectories: z.boolean().optional()
})

const ingestNoteInputSchema = z.object({
  collectionId: nonEmptyId,
  title: z.string().trim().min(1).max(300),
  content: z.string().max(2 * 1024 * 1024),
  tags: z.array(z.string().max(100)).max(50).optional(),
  scope: scopeSchema.optional(),
  spaceId: z.string().max(256).optional(),
  visibility: visibilitySchema.optional()
})

const ingestUrlInputSchema = z.object({
  collectionId: nonEmptyId,
  url: z.string().trim().min(1).max(4096),
  title: z.string().max(300).optional(),
  tags: z.array(z.string().max(100)).max(50).optional(),
  scope: scopeSchema.optional(),
  spaceId: z.string().max(256).optional(),
  visibility: visibilitySchema.optional()
})

const saveDocumentInputSchema = z.object({
  documentId: nonEmptyId,
  title: z.string().trim().min(1).max(300).optional(),
  content: z.string().max(2 * 1024 * 1024),
  tags: z.array(z.string().max(100)).max(50).optional(),
  expectedMtimeMs: z.number().finite().optional(),
  expectedContentHash: z.string().max(128).optional()
})

const setDocumentEnabledInputSchema = z.object({
  documentId: nonEmptyId,
  enabled: z.boolean()
})

const deleteDocumentInputSchema = z.object({
  documentId: nonEmptyId,
  deleteSourceFile: z.boolean().optional()
})

const batchDocumentsInputSchema = z.object({
  documentIds: z.array(nonEmptyId).min(1).max(500),
  action: batchActionSchema,
  targetCollectionId: z.string().max(256).optional()
})

const reindexDocumentInputSchema = z.object({
  documentId: nonEmptyId,
  force: z.boolean().optional()
})

const reindexCollectionInputSchema = z.object({
  collectionId: nonEmptyId,
  force: z.boolean().optional()
})

const syncProjectInputSchema = z.object({
  projectRoot: z.string().max(4096).optional(),
  includeSpecs: z.boolean().optional(),
  includeDocs: z.boolean().optional(),
  includeNotes: z.boolean().optional(),
  force: z.boolean().optional()
}).optional()

const syncTeamSpaceInputSchema = z.object({
  spaceId: z.string().max(256).optional(),
  includeMaterials: z.boolean().optional(),
  includeCreations: z.boolean().optional(),
  includeGovernance: z.boolean().optional(),
  force: z.boolean().optional()
}).optional()

const searchQuerySchema = z.object({
  query: z.string().max(2000),
  mode: retrievalModeSchema.optional(),
  scope: scopeFilterSchema.optional(),
  spaceId: z.string().max(256).optional(),
  collectionIds: z.array(z.string().max(256)).max(100).optional(),
  formats: z.array(z.string().max(32)).max(30).optional(),
  tags: z.array(z.string().max(100)).max(50).optional(),
  status: statusSchema.optional(),
  topK: z.number().int().min(1).max(100).optional(),
  minScore: z.number().min(0).max(1).optional(),
  includeDisabled: z.boolean().optional(),
  pinnedMaterialVersionId: z.string().max(256).optional()
})

const buildRagContextInputSchema = searchQuerySchema.extend({
  maxChars: z.number().int().min(400).max(64_000).optional()
})

const shareToTeamInputSchema = z.object({
  documentId: nonEmptyId,
  spaceId: nonEmptyId,
  visibility: z.enum(['project', 'team']),
  publishFixedVersion: z.boolean().optional(),
  collectionId: z.string().max(256).optional(),
  summary: z.string().max(2000).optional()
})

const adoptToTaskInputSchema = z.object({
  documentId: nonEmptyId,
  taskId: nonEmptyId,
  chunkSeq: z.number().int().min(0).optional(),
  note: z.string().max(2000).optional(),
  spaceId: z.string().max(256).optional()
})

const listAvailableTasksInputSchema = z.object({
  spaceId: z.string().max(256).optional(),
  query: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(200).optional()
}).optional()

const updateEmbeddingSettingsInputSchema = z.object({
  mode: z.enum(['local', 'remote']),
  provider: z.string().max(120).optional(),
  baseUrl: z.string().max(512).optional(),
  model: z.string().max(200).optional(),
  apiKey: z.string().max(4096).optional(),
  clearApiKey: z.boolean().optional(),
  rerankModel: z.string().max(200).optional(),
  rerankBaseUrl: z.string().max(512).optional()
})

function mapKbError(err: unknown, fallback: string): IpcFail {
  if (err instanceof z.ZodError) {
    const issue = err.issues[0]
    return ipcFail(IpcErrorCode.InvalidArg, issue?.message || '参数格式无效')
  }
  if (err instanceof KbServiceError) {
    const codeMap: Record<KbServiceError['kind'], IpcErrorCode> = {
      invalid: IpcErrorCode.InvalidArg,
      not_found: IpcErrorCode.NotFound,
      conflict: IpcErrorCode.Conflict,
      denied: IpcErrorCode.Denied,
      io: IpcErrorCode.Io,
      upstream: IpcErrorCode.Upstream
    }
    return ipcFail(codeMap[err.kind], err.message, err.conflict ? { conflict: true } : undefined)
  }
  const conflict = typeof err === 'object' && err !== null && 'conflict' in err && Boolean((err as { conflict?: unknown }).conflict)
  if (conflict) return ipcFail(IpcErrorCode.Conflict, errorText(err, fallback), { conflict: true })
  return ipcFail(IpcErrorCode.Io, errorText(err, fallback))
}

async function runKb<T>(fallback: string, work: () => Promise<T> | T): Promise<KbV2Result<T>> {
  try {
    const data = await work()
    return { ok: true, data }
  } catch (err) {
    return mapKbError(err, fallback)
  }
}

export function closeKbV2Ipc(): void {
  kbV2Service.close()
}

export function registerKbV2Ipc(): void {
  handle(ipcInvoke.kbV2.getStats, (_e, raw) =>
    runKb('获取知识库统计失败', () => kbV2Service.getStats(statsInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.listCollections, (_e, raw) =>
    runKb('加载知识合集失败', () => kbV2Service.listCollections(listCollectionsInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.createCollection, (_e, raw) =>
    runKb('创建知识合集失败', () => kbV2Service.createCollection(createCollectionInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.updateCollection, (_e, raw) =>
    runKb('更新知识合集失败', () => kbV2Service.updateCollection(updateCollectionInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.deleteCollection, (_e, raw) =>
    runKb('删除知识合集失败', () => kbV2Service.deleteCollection(deleteCollectionInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.listDocuments, (_e, raw) =>
    runKb('加载知识文档失败', () => kbV2Service.listDocuments(listDocumentsInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.getDocument, (_e, raw) =>
    runKb('读取知识文档详情失败', () => kbV2Service.getDocument(getDocumentInputSchema.parse(raw), getProjectRoot()))
  )

  handle(ipcInvoke.kbV2.listChunks, (_e, raw) =>
    runKb('读取文档分段失败', () => kbV2Service.listChunks(listChunksInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.ingestFiles, (_e, raw) =>
    runKb('导入文件失败', () => kbV2Service.ingestFiles(ingestFilesInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.pickAndIngestFiles, (_e, raw) =>
    runKb<KbPickAndIngestResult>('选择并导入文件失败', async () => {
      const input = pickAndIngestFilesInputSchema.parse(raw)
      const parent = getMainWindow()
      const exts = KB_V2_SUPPORTED_EXTENSIONS.map((ext) => ext.replace(/^\./, ''))
      const properties: Electron.OpenDialogOptions['properties'] = ['openFile', 'multiSelections']
      if (input.allowDirectories) properties.push('openDirectory')

      const options: Electron.OpenDialogOptions = {
        title: '导入文件到知识库',
        properties,
        filters: [
          { name: '支持的知识文档', extensions: exts },
          { name: '所有文件', extensions: ['*'] }
        ]
      }
      const picked = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
      if (picked.canceled || picked.filePaths.length === 0) {
        return {
          cancelled: true,
          selectedPaths: [],
          documents: [],
          skipped: [],
          errors: []
        }
      }
      const result = await kbV2Service.ingestFiles({
        collectionId: input.collectionId,
        filePaths: picked.filePaths,
        scope: input.scope,
        spaceId: input.spaceId,
        visibility: input.visibility,
        tags: input.tags
      })
      return {
        cancelled: false,
        selectedPaths: picked.filePaths,
        ...result
      }
    })
  )

  handle(ipcInvoke.kbV2.ingestNote, (_e, raw) =>
    runKb('创建笔记失败', () => kbV2Service.ingestNote(ingestNoteInputSchema.parse(raw), getProjectRoot()))
  )

  handle(ipcInvoke.kbV2.ingestUrl, (_e, raw) =>
    runKb('导入网页失败', () => kbV2Service.ingestUrl(ingestUrlInputSchema.parse(raw), getProjectRoot()))
  )

  handle(ipcInvoke.kbV2.saveDocument, (_e, raw) =>
    runKb('保存文档失败', async () => {
      const input = saveDocumentInputSchema.parse(raw)
      const saved = await kbV2Service.saveDocument(input, getProjectRoot())
      if (saved.sourceKind === 'trellis-spec') {
        sendSnapshot()
      }
      return saved
    })
  )

  handle(ipcInvoke.kbV2.setDocumentEnabled, (_e, raw) =>
    runKb('切换文档检索状态失败', () => kbV2Service.setDocumentEnabled(setDocumentEnabledInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.deleteDocument, (_e, raw) =>
    runKb('删除知识文档失败', () => kbV2Service.deleteDocument(deleteDocumentInputSchema.parse(raw), getProjectRoot()))
  )

  handle(ipcInvoke.kbV2.batchDocuments, (_e, raw) =>
    runKb('批量处理文档失败', () => kbV2Service.batchDocuments(batchDocumentsInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.reindexDocument, (_e, raw) =>
    runKb('重建文档索引失败', () => kbV2Service.reindexDocument(reindexDocumentInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.reindexCollection, (_e, raw) =>
    runKb('重建合集索引失败', () => kbV2Service.reindexCollection(reindexCollectionInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.syncProject, (_e, raw) =>
    runKb('同步项目资料失败', () => kbV2Service.syncProject(getProjectRoot(), syncProjectInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.syncTeamSpace, (_e, raw) =>
    runKb('同步团队空间知识失败', () => kbV2Service.syncTeamSpace(syncTeamSpaceInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.search, (_e, raw) =>
    runKb('知识检索失败', () => kbV2Service.search(searchQuerySchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.buildRagContext, (_e, raw) =>
    runKb('构建 RAG 证据上下文失败', () => kbV2Service.buildRagContext(buildRagContextInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.shareToTeam, (_e, raw) =>
    runKb('分享到团队空间失败', () => kbV2Service.shareToTeam(shareToTeamInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.adoptToTask, (_e, raw) =>
    runKb('关联知识到任务失败', () => kbV2Service.adoptToTask(adoptToTaskInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.listAvailableTasks, (_e, raw) =>
    runKb('获取可关联任务失败', () => kbV2Service.listAvailableTasks(listAvailableTasksInputSchema.parse(raw)))
  )

  handle(ipcInvoke.kbV2.getEmbeddingSettings, () =>
    runKb('读取向量检索设置失败', () => kbV2Service.getEmbeddingSettings())
  )

  handle(ipcInvoke.kbV2.updateEmbeddingSettings, (_e, raw) =>
    runKb('更新向量检索设置失败', () => kbV2Service.updateEmbeddingSettings(updateEmbeddingSettingsInputSchema.parse(raw)))
  )
}

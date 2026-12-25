/**
 * 资料空间 & 知识库 v2 共享契约（纯 TypeScript，零 Node / Electron / React 依赖）。
 * Desktop 主进程、Preload、Desktop 渲染层、team-service、team-web 与 packages/kb-engine
 * 均以本文件作为唯一契约源。
 */
import type { IpcFail } from './ipc-errors'

/* ---------------- 基础域枚举与常量 ---------------- */

export const KB_SCOPES = ['personal', 'team', 'project'] as const
export type KbScope = (typeof KB_SCOPES)[number]

export const KB_VISIBILITIES = ['personal', 'project', 'team'] as const
export type KbVisibility = (typeof KB_VISIBILITIES)[number]

export const KB_SOURCE_KINDS = [
  'upload',
  'note',
  'url',
  'project-folder',
  'trellis-spec',
  'team-material',
  'creation',
  'external-weknora'
] as const
export type KbSourceKind = (typeof KB_SOURCE_KINDS)[number]

export const KB_DOCUMENT_FORMATS = [
  'md',
  'txt',
  'pdf',
  'docx',
  'xlsx',
  'csv',
  'json',
  'html',
  'code',
  'spec',
  'creation',
  'material'
] as const
export type KbDocumentFormat = (typeof KB_DOCUMENT_FORMATS)[number]

export const KB_DOCUMENT_STATUSES = ['ready', 'indexing', 'error', 'disabled'] as const
export type KbDocumentStatus = (typeof KB_DOCUMENT_STATUSES)[number]

export const KB_RETRIEVAL_MODES = ['hybrid', 'lexical', 'semantic'] as const
export type KbRetrievalMode = (typeof KB_RETRIEVAL_MODES)[number]

export const KB_EVIDENCE_LEVELS = ['high', 'medium', 'low', 'insufficient'] as const
export type KbEvidenceLevel = (typeof KB_EVIDENCE_LEVELS)[number]

export const KB_BATCH_DOCUMENT_ACTIONS = ['delete', 'reindex', 'enable', 'disable', 'move'] as const
export type KbBatchDocumentAction = (typeof KB_BATCH_DOCUMENT_ACTIONS)[number]

export type KbIndexProgressPhase =
  | 'queued'
  | 'scanning'
  | 'parsing'
  | 'chunking'
  | 'embedding'
  | 'completed'
  | 'error'

/** 知识库 v2 统一返回信封：成功返回 data，失败遵循 TPD-003 的 IpcFail。 */
export type KbV2Result<T> = { ok: true; data: T } | IpcFail

/* ---------------- 核心实体 ---------------- */

export interface KbCollection {
  id: string
  name: string
  icon?: string
  scope: KbScope
  spaceId?: string
  projectId?: string
  teamId?: string
  visibility: KbVisibility
  sourceKind: KbSourceKind
  sourcePath?: string
  autoSync?: boolean
  documentCount: number
  chunkCount: number
  updatedAt: number
  createdAt: number
  readonly?: boolean
  ownerId?: string
}

export interface KbDocument {
  id: string
  collectionId: string
  title: string
  format: KbDocumentFormat
  sourceKind: KbSourceKind
  sourceUri?: string
  relativePath?: string
  scope: KbScope
  spaceId?: string
  visibility: KbVisibility
  ownerId?: string
  ownerName?: string
  status: KbDocumentStatus
  enabled: boolean
  errorMessage?: string
  contentHash: string
  sizeBytes: number
  chunkCount: number
  wordCount: number
  tags: string[]
  excerpt: string
  version?: number | string
  materialId?: string
  materialVersionId?: string
  creationId?: string
  linkedTaskIds: string[]
  covers?: string[]
  stale?: boolean
  staleReason?: string
  updatedAt: number
  createdAt: number
}

export interface KbDocumentBacklink {
  path: string
  title: string
  line: number
  excerpt: string
}

export interface KbDocumentDetail extends KbDocument {
  content: string
  frontmatter?: Record<string, unknown>
  editable: boolean
  diskMtimeMs?: number
  backlinks?: KbDocumentBacklink[]
}

export interface KbChunk {
  id: string
  documentId: string
  seq: number
  text: string
  headingPath: string[]
  startLine: number
  endLine: number
  charStart: number
  charEnd: number
  charCount: number
  tokenEstimate: number
  pageNumber?: number
  sheetName?: string
}

/* ---------------- 混合检索、命中测试与 Agent RAG ---------------- */

export interface KbSearchHighlight {
  start: number
  end: number
}

export interface KbSearchQuery {
  query: string
  mode?: KbRetrievalMode
  scope?: KbScope | 'all'
  spaceId?: string
  collectionIds?: string[]
  formats?: string[]
  tags?: string[]
  status?: KbDocumentStatus
  topK?: number
  minScore?: number
  includeDisabled?: boolean
  pinnedMaterialVersionId?: string
}

export interface KbSearchHit {
  chunkId: string
  documentId: string
  documentTitle: string
  collectionId: string
  collectionName: string
  format: KbDocumentFormat
  sourceKind: KbSourceKind
  relativePath?: string
  scope: KbScope
  spaceId?: string
  chunkSeq: number
  headingPath: string[]
  startLine: number
  endLine: number
  pageNumber?: number
  score: number
  lexicalScore?: number
  semanticScore?: number
  snippet: string
  highlights: KbSearchHighlight[]
  chunkText: string
  contentHash: string
  version?: number | string
  updatedAt: number
}

export interface KbSearchResponse {
  hits: KbSearchHit[]
  totalCandidates: number
  mode: KbRetrievalMode
  usedRemoteEmbedding: boolean
  usedReranker: boolean
  durationMs: number
  evidenceLevel: KbEvidenceLevel
}

export interface KbRagEvidencePack {
  query: string
  evidenceLevel: KbEvidenceLevel
  totalChars: number
  citations: KbSearchHit[]
  formattedContext: string
}

export interface KbBuildRagContextInput extends KbSearchQuery {
  maxChars?: number
}

/* ---------------- 查询、写入、同步与团队协作入参/出参 ---------------- */

export interface KbStatsInput {
  scope?: KbScope | 'all'
  spaceId?: string
}

export interface KbWorkspaceStats {
  totalCollections: number
  totalDocuments: number
  totalChunks: number
  indexedDocuments: number
  indexingDocuments: number
  errorDocuments: number
  lastSyncedAt?: number
  embeddingMode: 'local' | 'remote'
  weknoraConnected: boolean
}

export interface KbListCollectionsInput {
  scope?: KbScope | 'all'
  spaceId?: string
  includeEmpty?: boolean
}

export interface KbCreateCollectionInput {
  name: string
  icon?: string
  scope: KbScope
  spaceId?: string
  projectId?: string
  teamId?: string
  visibility?: KbVisibility
  sourceKind?: KbSourceKind
  sourcePath?: string
  autoSync?: boolean
}

export interface KbUpdateCollectionInput {
  id: string
  name?: string
  icon?: string
  visibility?: KbVisibility
  sourcePath?: string
  autoSync?: boolean
}

export interface KbDeleteCollectionInput {
  id: string
  deleteDocuments?: boolean
}

export interface KbDeleteCollectionResult {
  deletedId: string
  deletedDocuments: number
}

export interface KbListDocumentsInput {
  scope?: KbScope | 'all'
  spaceId?: string
  collectionId?: string
  collectionIds?: string[]
  query?: string
  formats?: string[]
  tags?: string[]
  status?: KbDocumentStatus
  includeDisabled?: boolean
  sort?: 'updated' | 'created' | 'title' | 'size'
  limit?: number
  offset?: number
}

export interface KbListDocumentsResult {
  items: KbDocument[]
  total: number
  hasMore: boolean
}

export interface KbGetDocumentInput {
  documentId: string
  includeBacklinks?: boolean
}

export interface KbListChunksInput {
  documentId: string
  query?: string
  limit?: number
  offset?: number
}

export interface KbListChunksResult {
  items: KbChunk[]
  total: number
  hasMore: boolean
}

export interface KbIngestFilesInput {
  collectionId: string
  filePaths: string[]
  scope?: KbScope
  spaceId?: string
  visibility?: KbVisibility
  tags?: string[]
}

/** 浏览器端（team-web）上传文件载荷，与桌面端路径导入互补。 */
export interface KbIngestUploadItem {
  fileName: string
  mimeType?: string
  contentBase64?: string
  textContent?: string
}

export interface KbIngestUploadsInput {
  collectionId: string
  files: KbIngestUploadItem[]
  scope?: KbScope
  spaceId?: string
  visibility?: KbVisibility
  tags?: string[]
}

export interface KbPickAndIngestFilesInput {
  collectionId: string
  scope?: KbScope
  spaceId?: string
  visibility?: KbVisibility
  tags?: string[]
  allowDirectories?: boolean
}

export interface KbIngestResult {
  documents: KbDocument[]
  skipped: Array<{ source: string; reason: string }>
  errors: Array<{ source: string; error: string }>
}

export interface KbPickAndIngestResult extends KbIngestResult {
  cancelled: boolean
  selectedPaths: string[]
}

export interface KbIngestNoteInput {
  collectionId: string
  title: string
  content: string
  tags?: string[]
  scope?: KbScope
  spaceId?: string
  visibility?: KbVisibility
}

export interface KbIngestUrlInput {
  collectionId: string
  url: string
  title?: string
  tags?: string[]
  scope?: KbScope
  spaceId?: string
  visibility?: KbVisibility
}

export interface KbSaveDocumentInput {
  documentId: string
  title?: string
  content: string
  tags?: string[]
  expectedMtimeMs?: number
  expectedContentHash?: string
}

export interface KbSetDocumentEnabledInput {
  documentId: string
  enabled: boolean
}

export interface KbDeleteDocumentInput {
  documentId: string
  deleteSourceFile?: boolean
}

export interface KbDeleteDocumentResult {
  deletedId: string
}

export interface KbBatchDocumentActionInput {
  documentIds: string[]
  action: KbBatchDocumentAction
  targetCollectionId?: string
}

export interface KbBatchDocumentResult {
  action: KbBatchDocumentAction
  succeededIds: string[]
  failed: Array<{ documentId: string; error: string }>
}

export interface KbReindexDocumentInput {
  documentId: string
  force?: boolean
}

export interface KbReindexCollectionInput {
  collectionId: string
  force?: boolean
}

export interface KbSyncProjectInput {
  projectRoot?: string
  includeSpecs?: boolean
  includeDocs?: boolean
  includeNotes?: boolean
  force?: boolean
}

export interface KbSyncTeamSpaceInput {
  spaceId?: string
  includeMaterials?: boolean
  includeCreations?: boolean
  includeGovernance?: boolean
  force?: boolean
}

export interface KbSyncResult {
  indexed: number
  updated: number
  skipped: number
  removed: number
  failed: number
  errors: Array<{ source: string; error: string }>
  durationMs: number
}

export interface KbShareToTeamInput {
  documentId: string
  spaceId: string
  visibility: 'project' | 'team'
  publishFixedVersion?: boolean
  collectionId?: string
  summary?: string
}

export interface KbShareToTeamResult {
  document: KbDocument
  materialId?: string
  materialVersion?: number
  creationId?: string
}

export interface KbAdoptToTaskInput {
  documentId: string
  taskId: string
  chunkSeq?: number
  note?: string
  spaceId?: string
}

export interface KbAdoptToTaskResult {
  documentId: string
  taskId: string
  spaceId?: string
  linkedTaskIds: string[]
  materialDocumentId?: string
}

export interface KbListAvailableTasksInput {
  spaceId?: string
  query?: string
  limit?: number
}

export interface KbAvailableTask {
  id: string
  title: string
  spaceId: string
  spaceName?: string
  statusName?: string
  priority?: string
  updatedAt?: string
}

export interface KbEmbeddingSettings {
  mode: 'local' | 'remote'
  provider?: string
  baseUrl?: string
  model?: string
  apiKeyConfigured?: boolean
  rerankModel?: string
  rerankBaseUrl?: string
}

export interface KbUpdateEmbeddingSettingsInput {
  mode: 'local' | 'remote'
  provider?: string
  baseUrl?: string
  model?: string
  apiKey?: string
  clearApiKey?: boolean
  rerankModel?: string
  rerankBaseUrl?: string
}

export interface KbIndexProgressEvent {
  jobId: string
  scope?: KbScope
  spaceId?: string
  collectionId?: string
  documentId?: string
  documentTitle?: string
  phase: KbIndexProgressPhase
  processed: number
  total: number
  message?: string
  timestamp: number
}

/* ---------------- IPC 通道注册常量（唯一事实源） ---------------- */

export const KB_V2_IPC = {
  getStats: 'kb-v2:getStats',
  listCollections: 'kb-v2:listCollections',
  createCollection: 'kb-v2:createCollection',
  updateCollection: 'kb-v2:updateCollection',
  deleteCollection: 'kb-v2:deleteCollection',
  listDocuments: 'kb-v2:listDocuments',
  getDocument: 'kb-v2:getDocument',
  listChunks: 'kb-v2:listChunks',
  ingestFiles: 'kb-v2:ingestFiles',
  pickAndIngestFiles: 'kb-v2:pickAndIngestFiles',
  ingestNote: 'kb-v2:ingestNote',
  ingestUrl: 'kb-v2:ingestUrl',
  saveDocument: 'kb-v2:saveDocument',
  setDocumentEnabled: 'kb-v2:setDocumentEnabled',
  deleteDocument: 'kb-v2:deleteDocument',
  batchDocuments: 'kb-v2:batchDocuments',
  reindexDocument: 'kb-v2:reindexDocument',
  reindexCollection: 'kb-v2:reindexCollection',
  syncProject: 'kb-v2:syncProject',
  syncTeamSpace: 'kb-v2:syncTeamSpace',
  search: 'kb-v2:search',
  buildRagContext: 'kb-v2:buildRagContext',
  shareToTeam: 'kb-v2:shareToTeam',
  adoptToTask: 'kb-v2:adoptToTask',
  listAvailableTasks: 'kb-v2:listAvailableTasks',
  getEmbeddingSettings: 'kb-v2:getEmbeddingSettings',
  updateEmbeddingSettings: 'kb-v2:updateEmbeddingSettings'
} as const

export type KbV2InvokeChannel = (typeof KB_V2_IPC)[keyof typeof KB_V2_IPC]

export const KB_V2_EVENTS = {
  indexProgress: 'kb-v2:indexProgress'
} as const

export type KbV2EventChannel = (typeof KB_V2_EVENTS)[keyof typeof KB_V2_EVENTS]

/* ---------------- Preload & 渲染层统一 API 接口 ---------------- */

export interface KbV2Api {
  getStats: (input?: KbStatsInput) => Promise<KbV2Result<KbWorkspaceStats>>
  listCollections: (input?: KbListCollectionsInput) => Promise<KbV2Result<KbCollection[]>>
  createCollection: (input: KbCreateCollectionInput) => Promise<KbV2Result<KbCollection>>
  updateCollection: (input: KbUpdateCollectionInput) => Promise<KbV2Result<KbCollection>>
  deleteCollection: (input: KbDeleteCollectionInput) => Promise<KbV2Result<KbDeleteCollectionResult>>
  listDocuments: (input?: KbListDocumentsInput) => Promise<KbV2Result<KbListDocumentsResult>>
  getDocument: (input: KbGetDocumentInput) => Promise<KbV2Result<KbDocumentDetail>>
  listChunks: (input: KbListChunksInput) => Promise<KbV2Result<KbListChunksResult>>
  ingestFiles: (input: KbIngestFilesInput) => Promise<KbV2Result<KbIngestResult>>
  pickAndIngestFiles: (input: KbPickAndIngestFilesInput) => Promise<KbV2Result<KbPickAndIngestResult>>
  ingestNote: (input: KbIngestNoteInput) => Promise<KbV2Result<KbDocumentDetail>>
  ingestUrl: (input: KbIngestUrlInput) => Promise<KbV2Result<KbDocumentDetail>>
  saveDocument: (input: KbSaveDocumentInput) => Promise<KbV2Result<KbDocumentDetail>>
  setDocumentEnabled: (input: KbSetDocumentEnabledInput) => Promise<KbV2Result<KbDocument>>
  deleteDocument: (input: KbDeleteDocumentInput) => Promise<KbV2Result<KbDeleteDocumentResult>>
  batchDocuments: (input: KbBatchDocumentActionInput) => Promise<KbV2Result<KbBatchDocumentResult>>
  reindexDocument: (input: KbReindexDocumentInput) => Promise<KbV2Result<KbDocument>>
  reindexCollection: (input: KbReindexCollectionInput) => Promise<KbV2Result<KbSyncResult>>
  syncProject: (input?: KbSyncProjectInput) => Promise<KbV2Result<KbSyncResult>>
  syncTeamSpace: (input?: KbSyncTeamSpaceInput) => Promise<KbV2Result<KbSyncResult>>
  search: (input: KbSearchQuery) => Promise<KbV2Result<KbSearchResponse>>
  buildRagContext: (input: KbBuildRagContextInput) => Promise<KbV2Result<KbRagEvidencePack>>
  shareToTeam: (input: KbShareToTeamInput) => Promise<KbV2Result<KbShareToTeamResult>>
  adoptToTask: (input: KbAdoptToTaskInput) => Promise<KbV2Result<KbAdoptToTaskResult>>
  listAvailableTasks: (input?: KbListAvailableTasksInput) => Promise<KbV2Result<KbAvailableTask[]>>
  getEmbeddingSettings: () => Promise<KbV2Result<KbEmbeddingSettings>>
  updateEmbeddingSettings: (input: KbUpdateEmbeddingSettingsInput) => Promise<KbV2Result<KbEmbeddingSettings>>
  onIndexProgress: (listener: (event: KbIndexProgressEvent) => void) => () => void
  /** Electron 32+/44 拖拽文件解析本机绝对路径（基于 preload webUtils.getPathForFile） */
  getPathForFile?: (file: File) => string
}

/* ---------------- 轻量纯 TS 辅助函数 ---------------- */

export const KB_V2_SUPPORTED_EXTENSIONS = [
  '.md',
  '.markdown',
  '.mdx',
  '.txt',
  '.pdf',
  '.docx',
  '.xlsx',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.html',
  '.htm',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.c',
  '.cpp',
  '.h',
  '.cs',
  '.sql',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.css',
  '.scss',
  '.sh',
  '.ps1'
] as const

const CODE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'c',
  'cpp',
  'h',
  'hpp',
  'cs',
  'sql',
  'yaml',
  'yml',
  'toml',
  'xml',
  'css',
  'scss',
  'sh',
  'bash',
  'ps1',
  'vue',
  'svelte'
])

/** 根据文件路径与来源类型推断标准文档格式。 */
export function inferKbFormatFromPath(filePath: string, sourceKind?: KbSourceKind): KbDocumentFormat {
  if (sourceKind === 'trellis-spec') return 'spec'
  if (sourceKind === 'creation') return 'creation'
  if (sourceKind === 'team-material') return 'material'
  const normalized = filePath.trim().replace(/\\/g, '/')
  const base = normalized.split('/').pop() ?? normalized
  const dot = base.lastIndexOf('.')
  const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : ''
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'md'
  if (ext === 'txt' || ext === 'log') return 'txt'
  if (ext === 'pdf') return 'pdf'
  if (ext === 'docx') return 'docx'
  if (ext === 'xlsx' || ext === 'xls') return 'xlsx'
  if (ext === 'csv' || ext === 'tsv') return 'csv'
  if (ext === 'json' || ext === 'jsonl') return 'json'
  if (ext === 'html' || ext === 'htm') return 'html'
  if (CODE_EXTENSIONS.has(ext)) return 'code'
  return 'txt'
}

export function kbScopeLabel(scope: KbScope | 'all'): string {
  switch (scope) {
    case 'all': return '全部'
    case 'personal': return '个人'
    case 'team': return '团队'
    case 'project': return '项目'
  }
}

export function kbVisibilityLabel(visibility: KbVisibility): string {
  switch (visibility) {
    case 'personal': return '仅自己'
    case 'project': return '工作区'
    case 'team': return '团队'
  }
}

export function kbStatusLabel(status: KbDocumentStatus): string {
  switch (status) {
    case 'ready': return '已索引'
    case 'indexing': return '索引中'
    case 'error': return '失败'
    case 'disabled': return '已停用'
  }
}

export function kbFormatLabel(format: KbDocumentFormat): string {
  switch (format) {
    case 'md': return 'MD'
    case 'txt': return 'TXT'
    case 'pdf': return 'PDF'
    case 'docx': return 'DOCX'
    case 'xlsx': return 'XLSX'
    case 'csv': return 'CSV'
    case 'json': return 'JSON'
    case 'html': return 'HTML'
    case 'code': return '代码'
    case 'spec': return '规范'
    case 'creation': return '产物'
    case 'material': return '发布版'
  }
}

export function kbRetrievalModeLabel(mode: KbRetrievalMode): string {
  switch (mode) {
    case 'hybrid': return '混合'
    case 'lexical': return '关键词'
    case 'semantic': return '语义'
  }
}

export function kbEvidenceLevelLabel(level: KbEvidenceLevel): string {
  switch (level) {
    case 'high': return '高'
    case 'medium': return '中'
    case 'low': return '低'
    case 'insufficient': return '不足'
  }
}

export function computeKbEvidenceLevel(hits: ReadonlyArray<Pick<KbSearchHit, 'score'>>): KbEvidenceLevel {
  if (hits.length === 0) return 'insufficient'
  const top = hits[0]?.score ?? 0
  if (top >= 0.72 || (hits.length >= 2 && top >= 0.55)) return 'high'
  if (top >= 0.38) return 'medium'
  if (top >= 0.15) return 'low'
  return 'insufficient'
}

export function isKbV2Success<T>(result: KbV2Result<T>): result is { ok: true; data: T } {
  return result.ok === true
}

export function unwrapKbV2Result<T>(result: KbV2Result<T>): T {
  if (!result.ok) throw new Error(result.error || '知识库操作失败')
  return result.data
}

/**
 * 知识库 v2 惰性引擎宿主（零 Electron / 零 state.ts / 零 daemon-client 依赖）。
 *
 * 架构约束：
 * - 仅通过动态 `import('@kb-engine')` 惰性加载引擎与多格式解析器，确保 GUI 与 Daemon 冷启动闭包零膨胀；
 * - SQLite 数据库存放于 `<userData>/kb-engine/kb.sqlite`，并统一套用 `applyBoundedSqlitePragmas`；
 * - 首次打开自动创建默认「个人知识库」合集，保障无项目、无团队登录时开箱即用。
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type {
  KbEngine,
  KbIndexProgressEvent as EngineProgressEvent,
  KbSearchQuery as EngineSearchQuery
} from '@kb-engine'
import { broadcastHostEvent } from '@main/services/host-event-sink'
import { applyBoundedSqlitePragmas } from '@main/services/sqlite-pragmas'
import { ipcEvent } from '@shared/ipc-channels'
import type {
  KbDocumentDetail,
  KbIndexProgressEvent,
  KbIndexProgressPhase,
  KbRagEvidencePack,
  KbScope,
  KbSearchQuery,
  KbSearchResponse
} from '@shared/kb-v2'
import { kbDatabasePath, resolveEngineEmbeddingConfig } from './kb-v2-settings'

export const DEFAULT_PERSONAL_COLLECTION_ID = 'personal-default'

interface ActiveProgressContext {
  jobId: string
  scope?: KbScope
  spaceId?: string
  collectionId?: string
  documentTitle?: string
}

let engineInstance: KbEngine | null = null
let enginePromise: Promise<KbEngine> | null = null
let closing = false
let activeProgressContext: ActiveProgressContext | null = null

function mapEnginePhase(phase: EngineProgressEvent['phase']): KbIndexProgressPhase {
  if (phase === 'done') return 'completed'
  if (phase === 'indexing') return 'chunking'
  return phase
}

export function emitKbProgress(event: Omit<KbIndexProgressEvent, 'timestamp'> & { timestamp?: number }): void {
  const payload: KbIndexProgressEvent = {
    ...event,
    timestamp: event.timestamp ?? Date.now()
  }
  broadcastHostEvent(ipcEvent.kbV2IndexProgress, payload)
}

function handleEngineProgress(event: EngineProgressEvent): void {
  const ctx = activeProgressContext
  emitKbProgress({
    jobId: ctx?.jobId ?? `kb-${event.collectionId}`,
    scope: ctx?.scope,
    spaceId: ctx?.spaceId,
    collectionId: event.collectionId || ctx?.collectionId,
    documentId: event.documentId,
    documentTitle: ctx?.documentTitle ?? event.currentPath,
    phase: mapEnginePhase(event.phase),
    processed: event.processed,
    total: event.total,
    message: event.message
  })
}

export async function withKbProgressJob<T>(
  meta: Omit<ActiveProgressContext, 'jobId'> & { jobId?: string },
  work: (jobId: string) => Promise<T>
): Promise<T> {
  const jobId = meta.jobId ?? randomUUID()
  const prev = activeProgressContext
  activeProgressContext = { ...meta, jobId }
  try {
    return await work(jobId)
  } finally {
    activeProgressContext = prev
  }
}

function ensureDefaultPersonalCollection(engine: KbEngine): void {
  if (engine.getCollection(DEFAULT_PERSONAL_COLLECTION_ID)) return
  try {
    engine.createCollection({
      id: DEFAULT_PERSONAL_COLLECTION_ID,
      name: '个人知识库',
      icon: 'book',
      scope: 'personal',
      visibility: 'personal',
      sourceKind: 'upload',
      autoSync: false,
      readonly: false
    })
  } catch {
    // 并发初始化时忽略重复创建
  }
}

export async function getKbEngine(): Promise<KbEngine> {
  if (closing) throw new Error('知识库引擎正在关闭')
  if (engineInstance) return engineInstance
  if (!enginePromise) {
    enginePromise = (async () => {
      const dbPath = kbDatabasePath()
      mkdirSync(dirname(dbPath), { recursive: true })
      const mod = await import('@kb-engine')
      const engine = mod.createKbEngine({
        dbPath,
        configureDatabase: (db) => {
          applyBoundedSqlitePragmas(db, {
            registryId: 'kb-engine',
            enableIncrementalAutoVacuumIfFresh: true
          })
        },
        embedding: resolveEngineEmbeddingConfig(),
        onProgress: handleEngineProgress
      })
      ensureDefaultPersonalCollection(engine)
      if (closing) {
        engine.close()
        throw new Error('知识库引擎正在关闭')
      }
      engineInstance = engine
      return engine
    })().catch((error) => {
      enginePromise = null
      throw error
    })
  }
  return enginePromise
}

export function getLoadedKbEngine(): KbEngine | null {
  return engineInstance
}

export function closeKbV2Engine(): void {
  closing = true
  const current = engineInstance
  engineInstance = null
  enginePromise = null
  if (current) {
    try {
      current.close()
    } catch {
      // 关闭阶段忽略已关闭异常
    }
  }
}

/** 供测试或重置场景重新开放初始化（生产关闭流程不调用）。 */
export function reopenKbV2EngineForTests(): void {
  closing = false
}

export async function searchKbV2Local(
  query: KbSearchQuery,
  signal?: AbortSignal
): Promise<KbSearchResponse> {
  const engine = await getKbEngine()
  const engineQuery: EngineSearchQuery = {
    query: query.query,
    mode: query.mode,
    scope: query.scope,
    spaceId: query.spaceId,
    collectionIds: query.collectionIds,
    formats: query.formats,
    tags: query.tags,
    status: query.status,
    topK: query.topK,
    minScore: query.minScore,
    includeDisabled: query.includeDisabled,
    pinnedMaterialVersionId: query.pinnedMaterialVersionId
  }
  return engine.search(engineQuery, undefined, signal)
}

export async function buildKbV2RagContextLocal(
  query: KbSearchQuery & { maxChars?: number },
  signal?: AbortSignal
): Promise<KbRagEvidencePack> {
  const engine = await getKbEngine()
  return engine.buildRagContext(
    {
      query: query.query,
      mode: query.mode,
      scope: query.scope,
      spaceId: query.spaceId,
      collectionIds: query.collectionIds,
      formats: query.formats,
      tags: query.tags,
      status: query.status,
      topK: query.topK,
      minScore: query.minScore,
      includeDisabled: query.includeDisabled,
      pinnedMaterialVersionId: query.pinnedMaterialVersionId
    },
    { maxChars: query.maxChars ?? 8000, signal }
  )
}

export async function getKbV2DocumentLocal(documentId: string): Promise<KbDocumentDetail | null> {
  const engine = await getKbEngine()
  return engine.getDocument(documentId)
}

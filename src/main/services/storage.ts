import { lstatSync, realpathSync, unlinkSync } from 'node:fs'
import { lstat, opendir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { app, session, shell } from 'electron'
import { z } from 'zod'
import { readBounded } from '@main/platform/files'
import { modelCatalogPath, profileDirectory, profilePaths, profileRoot } from '@main/platform/storage-paths'
import type { StorageCacheItem, StorageCleanItem, StorageCleanResult, StorageScanResult } from '@shared/storage'

const cleanInput = z.object({
  ids: z.array(z.enum(['electron-session', 'model-catalog', 'zcode'])).max(3),
  includeModelCatalog: z.boolean().optional()
}).strict().refine(input => new Set(input.ids).size === input.ids.length, 'Duplicate cache category')

let busy = false
const zcodeReason = 'ZCode 启动缓存可能正在被其他进程使用，无法保证安全清理。'
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const pathKey = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path

const driverCatalogLimit = 512 * 1024
const driverCatalogSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  instanceId: z.string().trim().min(1),
  driverKind: z.string().trim().min(1),
  descriptor: z.object({ models: z.array(z.unknown()) })
})

type CatalogFile = { path: string; bytes: number; identity: string }

function inspectCatalogFile(root: string, path: string): CatalogFile | null {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) return null
  if (pathKey(realpathSync.native(path)) !== pathKey(path)) throw new Error('模型目录缓存路径已重定向。')
  if (pathKey(realpathSync.native(profileRoot(app))) !== pathKey(root)) throw new Error('应用数据目录已变更。')
  return { path, bytes: Number(stat.size), identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` }
}

function verifyCatalogFile(root: string, file: CatalogFile): void {
  if (basename(file.path) === 'models-dev.json' && modelCatalogPath(root, app.isPackaged ? 'production' : 'development', false) !== file.path) {
    throw new Error('模型目录缓存路径已变更。')
  }
  if (inspectCatalogFile(root, file.path)?.identity !== file.identity) throw new Error('模型目录缓存在清理前发生变化。')
}

async function inspectModelCatalog(): Promise<{ root: string; files: CatalogFile[] }> {
  const root = realpathSync.native(profileRoot(app))
  const mode = app.isPackaged ? 'production' : 'development'
  const files: CatalogFile[] = []
  try {
    const file = inspectCatalogFile(root, modelCatalogPath(root, mode, false))
    if (file) files.push(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const directory = join(profilePaths(root, mode).runtime, 'driver-catalog-cache')
  try {
    profileDirectory(root, directory, false)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { root, files }
    throw error
  }
  if (pathKey(realpathSync.native(directory)) !== pathKey(directory)) throw new Error('模型目录缓存路径已重定向。')
  for await (const entry of await opendir(directory)) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue
    const file = inspectCatalogFile(root, join(directory, entry.name))
    if (!file || file.bytes > driverCatalogLimit) continue
    const text = readBounded(file.path, driverCatalogLimit)
    try {
      if (!driverCatalogSchema.safeParse(JSON.parse(text)).success) continue
    } catch (error) {
      if (error instanceof SyntaxError) continue
      throw error
    }
    verifyCatalogFile(root, file)
    files.push(file)
  }
  return { root, files }
}

async function modelScan(): Promise<StorageCacheItem> {
  try {
    const { files } = await inspectModelCatalog()
    return { id: 'model-catalog', status: 'available', bytes: files.reduce((sum, file) => sum + file.bytes, 0), requiresExplicitChoice: true }
  } catch (error) {
    return { id: 'model-catalog', status: 'error', bytes: null, requiresExplicitChoice: true, reason: reason(error) }
  }
}

// Count logical file sizes without following links. A bounded scan can be partial
// on large, changing or inaccessible profiles and is never a deletion inventory.
async function dataUsage(root: string): Promise<{ bytes: number | null; incomplete: boolean }> {
  let bytes = 0, count = 0, incomplete = false
  const deadline = Date.now() + 4000
  const queue = [root]
  try {
    while (queue.length) {
      if (Date.now() >= deadline || count >= 20000) { incomplete = true; break }
      const dirPath = queue.pop()
      if (!dirPath) break
      try {
        const stat = await lstat(dirPath)
        if (stat.isSymbolicLink() || !stat.isDirectory()) { incomplete = true; continue }
        const directory = await opendir(dirPath)
        for await (const entry of directory) {
          if (++count > 20000 || Date.now() >= deadline) { incomplete = true; break }
          const path = join(dirPath, entry.name)
          try {
            const file = await lstat(path)
            if (file.isSymbolicLink()) { incomplete = true; continue }
            if (file.isDirectory()) queue.push(path)
            else if (file.isFile()) bytes += file.size
          } catch { incomplete = true }
        }
      } catch { incomplete = true }
    }
    return { bytes, incomplete }
  } catch { return { bytes: null, incomplete: true } }
}

export async function scanStorage(): Promise<StorageScanResult> {
  const userDataPath = profileRoot(app)
  if (busy) return { busy: true, userDataPath, dataBytes: null, dataIncomplete: true, items: [] }
  busy = true
  try {
    let electron: StorageCacheItem
    try {
      electron = { id: 'electron-session', status: 'available', bytes: await session.defaultSession.getCacheSize(), requiresExplicitChoice: false }
    } catch (error) {
      electron = { id: 'electron-session', status: 'error', bytes: null, requiresExplicitChoice: false, reason: reason(error) }
    }
    const usage = await dataUsage(userDataPath)
    return { busy: false, userDataPath, dataBytes: usage.bytes, dataIncomplete: usage.incomplete, items: [electron, await modelScan(), { id: 'zcode', status: 'unavailable', bytes: null, requiresExplicitChoice: false, reason: zcodeReason }] }
  } finally {
    busy = false
  }
}

async function cleanModelCatalog(): Promise<StorageCleanItem> {
  try {
    const { root, files } = await inspectModelCatalog()
    let bytesFreed = 0
    for (const file of files) {
      verifyCatalogFile(root, file)
      unlinkSync(file.path)
      bytesFreed += file.bytes
    }
    return { id: 'model-catalog', status: 'cleaned', bytesFreed }
  } catch (error) {
    return { id: 'model-catalog', status: 'failed', bytesFreed: null, reason: reason(error) }
  }
}

export async function cleanStorage(input: unknown): Promise<StorageCleanResult> {
  const parsed = cleanInput.parse(input)
  if (busy) return { busy: true, items: [] }
  busy = true
  try {
    const items: StorageCleanItem[] = []
    for (const id of parsed.ids) {
      if (id === 'zcode') {
        items.push({ id, status: 'unavailable', bytesFreed: null, reason: zcodeReason })
      } else if (id === 'model-catalog') {
        items.push(parsed.includeModelCatalog === true ? await cleanModelCatalog() : { id, status: 'skipped', bytesFreed: null, reason: '清理模型离线缓存需要单独确认。' })
      } else {
        try {
          await session.defaultSession.clearCache()
          // Concurrent network activity means before/after sizes cannot prove bytes freed.
          items.push({ id, status: 'cleaned', bytesFreed: null })
        } catch (error) {
          items.push({ id, status: 'failed', bytesFreed: null, reason: reason(error) })
        }
      }
    }
    return { busy: false, items }
  } finally {
    busy = false
  }
}

export async function openDataDirectory(): Promise<{ ok: boolean; error?: string }> {
  try {
    const error = await shell.openPath(profileRoot(app))
    return error ? { ok: false, error } : { ok: true }
  } catch (error) {
    return { ok: false, error: reason(error) }
  }
}

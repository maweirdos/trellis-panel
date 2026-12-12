import { profileData, profileRoot } from '../../platform/storage-paths'
import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  type Stats,
} from 'node:fs'
import { copyFile, link, mkdir, readdir, readlink, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { SpeechDownloadSource } from '../../../shared/speech'
import { proxiedFetch } from '../proxy'
import type { SpeechBinaryAsset } from './catalog'

const DOWNLOAD_ATTEMPTS = 3
const MAX_REDIRECTS = 8
const LINK_SEARCH_DEPTH = 5
const LINK_SEARCH_ENTRIES = 5_000
const PARTIAL_FILENAME = /\.gguf\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.part$/i

const corruptFiles = new Map<string, string>()

export function speechModelsDirectory(): string {
  return join(profileData(profileRoot(app)).speech, 'models')
}

export function speechModelFilePath(model: Pick<SpeechBinaryAsset, 'filename'>): string {
  return join(speechModelsDirectory(), model.filename)
}

export function cleanupStalePartialDownloads(): void {
  const dir = speechModelsDirectory()
  try {
    for (const name of readdirSync(dir)) {
      if (PARTIAL_FILENAME.test(name)) {
        void rm(join(dir, name), { force: true }).catch(() => {})
      }
    }
  } catch {
    // directory may not exist yet
  }
}

function fileIdentity(model: SpeechBinaryAsset, info: Stats): string {
  return [model.sha256, info.size, info.mtimeMs, info.dev, info.ino].join(':')
}

function expectedStatSync(model: SpeechBinaryAsset, file: string): Stats | undefined {
  const info = statSync(file, { throwIfNoEntry: false })
  return info?.isFile() === true && info.size === model.size ? info : undefined
}

async function expectedStat(model: SpeechBinaryAsset, file: string): Promise<Stats | undefined> {
  try {
    const info = await stat(file)
    return info.isFile() && info.size === model.size ? info : undefined
  } catch {
    return undefined
  }
}

async function digestMatches(model: SpeechBinaryAsset, file: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const hash = createHash('sha256')
    let bytes = 0
    for await (const chunk of createReadStream(file, { signal })) {
      signal?.throwIfAborted()
      const buf = chunk as Buffer
      bytes += buf.length
      if (bytes > model.size) return false
      hash.update(buf)
    }
    return bytes === model.size && hash.digest('hex') === model.sha256
  } catch {
    return false
  }
}

export function isModelReadyFast(model: SpeechBinaryAsset): boolean {
  const file = speechModelFilePath(model)
  const info = expectedStatSync(model, file)
  return info !== undefined && corruptFiles.get(file) !== fileIdentity(model, info)
}

export function readLinkedSourceSync(model: SpeechBinaryAsset): string | undefined {
  const file = speechModelFilePath(model)
  try {
    return readlinkSync(file)
  } catch {
    try {
      const recorded = readFileSync(`${file}.source`, 'utf8').trim()
      return recorded || undefined
    } catch {
      return undefined
    }
  }
}

export async function verifiedModelPath(
  model: SpeechBinaryAsset,
  signal?: AbortSignal,
  onVerificationStart?: () => void,
): Promise<string | undefined> {
  const file = speechModelFilePath(model)
  const info = await expectedStat(model, file)
  if (!info) return undefined
  const marker = fileIdentity(model, info)
  if (corruptFiles.get(file) === marker) return undefined
  try {
    const recorded = readFileSync(`${file}.verified`, 'utf8')
    if (recorded === marker) return file
  } catch {
    // not yet verified
  }
  onVerificationStart?.()
  const valid = await digestMatches(model, file, signal)
  if (!valid) {
    corruptFiles.set(file, marker)
    return undefined
  }
  const current = await expectedStat(model, file)
  if (!current || fileIdentity(model, current) !== marker) return undefined
  await writeFile(`${file}.verified`, marker, { mode: 0o600 }).catch(() => {})
  return file
}

function knownCopies(model: SpeechBinaryAsset): string[] {
  const home = homedir()
  const appDataDirs = process.platform === 'win32'
    ? [process.env.APPDATA || join(home, 'AppData', 'Roaming')]
    : process.platform === 'darwin'
      ? [join(home, 'Library', 'Application Support')]
      : [join(home, '.local', 'share'), join(home, '.config')]
  return [
    join(
      home,
      '.cache',
      'huggingface',
      'hub',
      `models--${model.id.replace('/', '--')}`,
      'snapshots',
      model.revision,
      model.filename,
    ),
    ...appDataDirs.map((dir) => join(dir, 'com.pais.handy', 'models', model.filename)),
  ]
}

async function filesUnder(source: string): Promise<Array<{ file: string; size: number }>> {
  const files: Array<{ file: string; size: number }> = []
  const pending: Array<{ entry: string; depth: number }> = [{ entry: source, depth: LINK_SEARCH_DEPTH }]
  for (let visited = 0; pending.length > 0 && visited < LINK_SEARCH_ENTRIES; visited += 1) {
    const current = pending.pop()!
    let info: Stats
    try {
      info = await stat(current.entry)
    } catch {
      continue
    }
    if (info.isFile()) {
      files.push({ file: current.entry, size: info.size })
      continue
    }
    if (!info.isDirectory() || current.depth === 0) continue
    try {
      for (const name of await readdir(current.entry)) {
        pending.push({ entry: join(current.entry, name), depth: current.depth - 1 })
      }
    } catch {
      // skip unreadable directory
    }
  }
  return files
}

async function safeRealpath(file: string): Promise<string | undefined> {
  try {
    return await realpath(file)
  } catch {
    return undefined
  }
}

function expandHome(input: string): string {
  const trimmed = input.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(homedir(), trimmed.slice(2))
  return trimmed
}

/**
 * Installs matching catalog files already on this machine.
 * Prefers symlink -> hard link (zero extra disk space) -> verified copy if cross-drive on Windows.
 */
export async function linkExistingModels(
  models: readonly SpeechBinaryAsset[],
  source: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const root = resolve(expandHome(source))
  const dir = speechModelsDirectory()
  await mkdir(dir, { recursive: true })
  const linked: string[] = []
  for (const { file, size } of await filesUnder(root)) {
    signal?.throwIfAborted()
    for (const model of models) {
      if (model.size !== size || linked.includes(model.id)) continue
      const finalPath = speechModelFilePath(model)
      const [srcReal, dstReal] = await Promise.all([safeRealpath(file), safeRealpath(finalPath)])
      if (srcReal && dstReal && srcReal.toLowerCase() === dstReal.toLowerCase()) continue
      if (await verifiedModelPath(model, signal)) continue
      const hashed = await expectedStat(model, file)
      if (!hashed || !(await digestMatches(model, file, signal))) continue
      const staged = `${finalPath}.${randomUUID()}.part`
      let linkMode: 'symlink' | 'hardlink' | 'copy' = 'symlink'
      try {
        try {
          await symlink(file, staged)
          linkMode = 'symlink'
        } catch {
          try {
            await link(file, staged)
            linkMode = 'hardlink'
          } catch {
            // Cross-drive on Windows (e.g. D:\ -> C:\) cannot hardlink without symlink privileges.
            await copyFile(file, staged)
            linkMode = 'copy'
          }
        }
        const current = await expectedStat(model, staged)
        if (!current) {
          await rm(staged, { force: true })
          continue
        }
        if (linkMode === 'copy' && !(await digestMatches(model, staged, signal))) {
          await rm(staged, { force: true })
          continue
        }
        await rename(staged, finalPath)
        if (linkMode === 'hardlink') {
          await writeFile(`${finalPath}.source`, file, { mode: 0o600 }).catch(() => {})
        } else {
          await rm(`${finalPath}.source`, { force: true }).catch(() => {})
        }
        const finalInfo = await expectedStat(model, finalPath)
        if (finalInfo) {
          await writeFile(`${finalPath}.verified`, fileIdentity(model, finalInfo), { mode: 0o600 }).catch(() => {})
        }
        corruptFiles.delete(finalPath)
        linked.push(model.id)
      } finally {
        await rm(staged, { force: true }).catch(() => {})
      }
    }
  }
  return linked
}

function downloadBaseUrl(source: SpeechDownloadSource): string {
  return source === 'hf-mirror' ? 'https://hf-mirror.com' : 'https://huggingface.co'
}

async function fetchWithRedirects(
  initialUrl: string,
  offset: number,
  signal: AbortSignal,
): Promise<Response> {
  let url = new URL(initialUrl)
  for (let hop = 0; hop < MAX_REDIRECTS; hop += 1) {
    const headers: Record<string, string> = {}
    if (offset > 0) headers.Range = `bytes=${offset}-`
    const response = await proxiedFetch(url.toString(), {
      signal,
      redirect: 'manual',
      credentials: 'omit',
      headers,
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      if (!location) throw new Error(`模型下载重定向无效（HTTP ${response.status}）`)
      url = new URL(location, url)
      if (url.protocol !== 'https:' || url.username || url.password) {
        throw new Error('模型下载重定向地址不安全')
      }
      continue
    }
    return response
  }
  throw new Error('模型下载重定向次数过多')
}

async function fetchModelAttempt(
  model: SpeechBinaryAsset,
  url: string,
  partialPath: string,
  offset: number,
  signal: AbortSignal,
  onProgress?: (downloaded: number) => void,
): Promise<number> {
  const response = await fetchWithRedirects(url, offset, signal)
  const resumed = offset > 0 && response.status === 206
  if (!resumed && response.status !== 200) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`模型下载失败（HTTP ${response.status}）`)
  }
  if (resumed) {
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '')
    if (
      !range ||
      Number(range[1]) !== offset ||
      Number(range[2]) !== model.size - 1 ||
      Number(range[3]) !== model.size
    ) {
      await response.body?.cancel().catch(() => {})
      throw new Error('服务器返回的断点续传范围不匹配')
    }
  }
  const start = resumed ? offset : 0
  const contentLength = response.headers.get('content-length')
  if (
    contentLength !== null &&
    Number.isFinite(Number(contentLength)) &&
    Number(contentLength) !== model.size - start
  ) {
    await response.body?.cancel().catch(() => {})
    throw new Error('模型文件大小与预期不符')
  }
  if (!response.body) throw new Error('模型下载响应为空')
  let downloaded = start
  let lastEmit = 0
  const emitProgress = (force = false) => {
    const now = Date.now()
    if (force || now - lastEmit >= 120) {
      lastEmit = now
      onProgress?.(downloaded)
    }
  }
  emitProgress(true)
  await pipeline(
    response.body as unknown as AsyncIterable<Uint8Array>,
    new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        try {
          signal.throwIfAborted()
          downloaded += chunk.byteLength
          if (downloaded > model.size) {
            callback(new Error('模型下载大小超出预期'))
            return
          }
          emitProgress()
          callback(null, chunk)
        } catch (error) {
          callback(error instanceof Error ? error : new Error('下载中断'))
        }
      },
    }),
    createWriteStream(partialPath, { flags: resumed ? 'a' : 'w', mode: 0o600 }),
    { signal },
  )
  emitProgress(true)
  return downloaded
}

export async function downloadModelAsset(
  model: SpeechBinaryAsset,
  options: {
    signal: AbortSignal
    downloadSource: SpeechDownloadSource
    onProgress?: (downloaded: number) => void
    onVerificationStart?: () => void
  },
): Promise<string> {
  const { signal, downloadSource, onProgress, onVerificationStart } = options
  const finalPath = speechModelFilePath(model)
  await mkdir(speechModelsDirectory(), { recursive: true })
  const already = await verifiedModelPath(model, signal, onVerificationStart)
  if (already) return already
  // Reuse local Hugging Face cache or Handy copy automatically before downloading.
  for (const copy of knownCopies(model)) {
    signal.throwIfAborted()
    const linked = await linkExistingModels([model], copy, signal).catch(() => [])
    if (linked.length > 0) return finalPath
  }
  const partialPath = `${finalPath}.${randomUUID()}.part`
  const url = `${downloadBaseUrl(downloadSource)}/${model.id}/resolve/${model.revision}/${model.filename}`
  try {
    let lastError: unknown
    for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
      signal.throwIfAborted()
      const currentPart = await stat(partialPath).catch(() => undefined)
      const offset = currentPart?.isFile() ? currentPart.size : 0
      if (offset === model.size) break
      try {
        const downloaded = await fetchModelAttempt(model, url, partialPath, offset, signal, onProgress)
        if (downloaded === model.size) break
      } catch (error) {
        lastError = error
        if (signal.aborted || attempt >= DOWNLOAD_ATTEMPTS) throw error
      }
    }
    signal.throwIfAborted()
    onVerificationStart?.()
    const complete = await expectedStat(model, partialPath)
    if (!complete || !(await digestMatches(model, partialPath, signal))) {
      throw lastError instanceof Error ? lastError : new Error('下载的语音模型未通过 SHA-256 校验')
    }
    await rename(partialPath, finalPath)
    await rm(`${finalPath}.source`, { force: true }).catch(() => {})
    const finalInfo = await expectedStat(model, finalPath)
    if (finalInfo) {
      await writeFile(`${finalPath}.verified`, fileIdentity(model, finalInfo), { mode: 0o600 }).catch(() => {})
    }
    corruptFiles.delete(finalPath)
    return finalPath
  } finally {
    await rm(partialPath, { force: true }).catch(() => {})
  }
}

export async function removeModelAsset(model: SpeechBinaryAsset): Promise<void> {
  const file = speechModelFilePath(model)
  corruptFiles.delete(file)
  await rm(file, { force: true })
  await rm(`${file}.verified`, { force: true })
  await rm(`${file}.source`, { force: true })
}

export async function linkedFromPath(model: SpeechBinaryAsset): Promise<string | undefined> {
  const file = speechModelFilePath(model)
  try {
    return await readlink(file)
  } catch {
    try {
      const value = readFileSync(`${file}.source`, 'utf8').trim()
      return value || undefined
    } catch {
      return undefined
    }
  }
}

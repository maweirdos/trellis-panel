import { BrowserWindow } from 'electron'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import type { DesignPage, DesignThumbnailResult } from '../../../shared/design-workspace'
import { DESIGN_PREVIEW_CSP } from '../../../shared/design-preview-csp'

const SAFE_UUID_RE = /^[a-f0-9-]{36}$/i
const THUMB_SCHEMA_VERSION = 1
const THUMBNAIL_WIDTH = 560
const JPEG_QUALITY = 80
const CAPTURE_TIMEOUT_MS = 8_000
const IDLE_WINDOW_TTL_MS = 30_000
const FAILURE_COOLDOWN_MS = 30_000
const MAX_MEMORY_CACHE_ENTRIES = 240
const MAX_DISK_CACHE_ENTRIES = 200
const MAX_DISK_CACHE_BYTES = 32 * 1024 * 1024
const DISK_PRUNE_INTERVAL_MS = 10 * 60 * 1000

interface DesignThumbMetaFile {
  readonly revision?: string
  readonly schema?: number
  readonly at?: string
}

interface MemoryThumbEntry {
  readonly dataUrl: string
  readonly revision: string
  readonly schema: number
}

interface CaptureJob {
  readonly documentId: string
  revision: string
  priority: number
  readonly resolvers: Array<(result: DesignThumbnailResult) => void>
}

export interface DesignThumbnailDeps {
  readonly getRootDir: () => string
  readonly resolveFirstPage: (documentId: string, revision: string) => DesignPage | null
  readonly onThumbnailReady: (payload: {
    readonly documentId: string
    readonly revision: string
    readonly thumbnail: string | null
  }) => void
}

function isValidJpegBuffer(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8
}

function injectSelfContainedCsp(html: string): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${DESIGN_PREVIEW_CSP}"><style>html,body{overflow:hidden !important;}</style>`
  if (/<head(?:\s[^>]*)?>/i.test(html)) {
    return html.replace(/<head(?:\s[^>]*)?>/i, (match) => `${match}${cspMeta}`)
  }
  if (/<html(?:\s[^>]*)?>/i.test(html)) {
    return html.replace(/<html(?:\s[^>]*)?>/i, (match) => `${match}<head>${cspMeta}</head>`)
  }
  return `<!doctype html><html><head><meta charset="utf-8">${cspMeta}</head><body>${html}</body></html>`
}

function computeCaptureViewport(page: DesignPage): { readonly width: number; readonly height: number } {
  const width = Math.min(Math.max(Math.round(page.width || 1280), 390), 1440)
  const height = Math.round((width * 10) / 16)
  return { width, height: Math.min(Math.max(height, 260), 960) }
}

const WAIT_READY_SCRIPT = `(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFrames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const deadline = Date.now() + 1200;
  while (Date.now() < deadline && document.readyState !== 'complete') {
    await sleep(40);
  }
  if (document.fonts && document.fonts.ready) {
    await Promise.race([document.fonts.ready, sleep(200)]);
  }
  await waitFrames();
  await sleep(40);
  return true;
})()`

const activeDesignThumbnailManagers = new Set<DesignThumbnailManager>()

/**
 * 内存压力或主窗口长时隐藏时，立即释放所有空闲中的设计工作台离屏缩略图窗口并清空其内存缓存
 * （磁盘缓存完整保留，下次按需零丢失回源）。
 */
export function disposeIdleThumbnailWindow(): void {
  for (const manager of activeDesignThumbnailManagers) {
    manager.disposeIdleWindow()
  }
}

export class DesignThumbnailManager {
  private readonly deps: DesignThumbnailDeps
  private readonly memoryCache = new Map<string, MemoryThumbEntry>()
  private readonly inFlight = new Map<string, Promise<DesignThumbnailResult>>()
  private readonly pendingQueue = new Map<string, CaptureJob>()
  private readonly failedCooldown = new Map<string, { readonly revision: string; readonly until: number }>()
  private reusableWindow: BrowserWindow | null = null
  private idleDisposeTimer: ReturnType<typeof setTimeout> | null = null
  private draining = false
  private disposed = false

  constructor(deps: DesignThumbnailDeps) {
    this.deps = deps
    activeDesignThumbnailManagers.add(this)
  }

  private thumbsDir(): string {
    return join(this.deps.getRootDir(), 'thumbnails')
  }

  private rememberMemory(documentId: string, entry: MemoryThumbEntry): void {
    if (this.memoryCache.has(documentId)) {
      this.memoryCache.delete(documentId)
    }
    this.memoryCache.set(documentId, entry)
    while (this.memoryCache.size > MAX_MEMORY_CACHE_ENTRIES) {
      const oldest = this.memoryCache.keys().next().value
      if (oldest === undefined) break
      this.memoryCache.delete(oldest)
    }
  }

  readCachedFast(documentId: string, expectedRevision?: string): MemoryThumbEntry | null {
    if (!SAFE_UUID_RE.test(documentId)) return null
    const inMem = this.memoryCache.get(documentId)
    if (inMem) {
      if (!expectedRevision || (inMem.revision === expectedRevision && inMem.schema === THUMB_SCHEMA_VERSION)) {
        this.memoryCache.delete(documentId)
        this.memoryCache.set(documentId, inMem)
        return inMem
      }
    }
    const disk = this.readCachedFromDisk(documentId)
    if (disk) {
      this.rememberMemory(documentId, disk)
      if (!expectedRevision || (disk.revision === expectedRevision && disk.schema === THUMB_SCHEMA_VERSION)) {
        return disk
      }
      return disk
    }
    return null
  }

  async getThumbnail(
    documentId: string,
    revision: string,
    force = false
  ): Promise<DesignThumbnailResult> {
    if (this.disposed || !SAFE_UUID_RE.test(documentId)) {
      return { thumbnail: null, revision: null }
    }
    const cached = !force ? this.readCachedFast(documentId, revision) : null
    if (cached && cached.revision === revision && cached.schema === THUMB_SCHEMA_VERSION) {
      return { thumbnail: cached.dataUrl, revision }
    }
    if (cached && !force) {
      this.scheduleCapture(documentId, revision, 1)
      return { thumbnail: cached.dataUrl, revision: cached.revision }
    }
    const cooldown = !force ? this.failedCooldown.get(documentId) : undefined
    if (cooldown && cooldown.revision === revision && cooldown.until > Date.now()) {
      return { thumbnail: null, revision }
    }
    return this.enqueueCapture(documentId, revision, 2)
  }

  getThumbnailsBatch(
    entries: readonly { readonly documentId: string; readonly revision: string }[],
    captureMissing = true
  ): Record<string, DesignThumbnailResult> {
    const results: Record<string, DesignThumbnailResult> = {}
    if (this.disposed) return results

    for (const { documentId, revision } of entries) {
      if (!SAFE_UUID_RE.test(documentId)) continue
      const cached = this.readCachedFast(documentId, revision)
      if (cached && cached.revision === revision && cached.schema === THUMB_SCHEMA_VERSION) {
        results[documentId] = { thumbnail: cached.dataUrl, revision }
        continue
      }
      if (cached) {
        if (captureMissing) {
          this.scheduleCapture(documentId, revision, 1)
        }
        results[documentId] = { thumbnail: cached.dataUrl, revision: cached.revision }
        continue
      }
      const cooldown = this.failedCooldown.get(documentId)
      if (cooldown && cooldown.revision === revision && cooldown.until > Date.now()) {
        results[documentId] = { thumbnail: null, revision }
        continue
      }
      if (captureMissing) {
        this.scheduleCapture(documentId, revision, 2)
        results[documentId] = { thumbnail: null, revision, pending: true }
      } else {
        results[documentId] = { thumbnail: null, revision }
      }
    }
    return results
  }

  scheduleCapture(documentId: string, revision: string, priority = 0): void {
    if (this.disposed || !SAFE_UUID_RE.test(documentId)) return
    const cached = this.readCachedFast(documentId, revision)
    if (cached && cached.revision === revision && cached.schema === THUMB_SCHEMA_VERSION) {
      return
    }
    if (this.inFlight.has(documentId)) {
      const queued = this.pendingQueue.get(documentId)
      if (queued) {
        queued.revision = revision
        if (priority > queued.priority) queued.priority = priority
      }
      return
    }
    void this.enqueueCapture(documentId, revision, priority).catch(() => undefined)
  }

  disposeIdleWindow(): boolean {
    if (this.disposed) return false
    this.memoryCache.clear()
    if (this.draining || this.pendingQueue.size > 0) return false
    if (this.idleDisposeTimer) {
      clearTimeout(this.idleDisposeTimer)
      this.idleDisposeTimer = null
    }
    if (!this.reusableWindow) return false
    this.destroyReusableWindow()
    return true
  }

  dispose(): void {
    this.disposed = true
    activeDesignThumbnailManagers.delete(this)
    if (this.idleDisposeTimer) {
      clearTimeout(this.idleDisposeTimer)
      this.idleDisposeTimer = null
    }
    for (const job of this.pendingQueue.values()) {
      for (const resolve of job.resolvers) {
        resolve({ thumbnail: null, revision: job.revision })
      }
    }
    this.pendingQueue.clear()
    this.destroyReusableWindow()
    this.inFlight.clear()
    this.memoryCache.clear()
    this.failedCooldown.clear()
  }

  private enqueueCapture(
    documentId: string,
    revision: string,
    priority: number
  ): Promise<DesignThumbnailResult> {
    const existing = this.inFlight.get(documentId)
    if (existing) {
      const queued = this.pendingQueue.get(documentId)
      if (queued) {
        queued.revision = revision
        if (priority > queued.priority) queued.priority = priority
      }
      return existing
    }
    const jobPromise = new Promise<DesignThumbnailResult>((resolve) => {
      this.pendingQueue.set(documentId, {
        documentId,
        revision,
        priority,
        resolvers: [resolve]
      })
      this.kickDrain()
    }).finally(() => {
      this.inFlight.delete(documentId)
    })
    this.inFlight.set(documentId, jobPromise)
    return jobPromise
  }

  private kickDrain(): void {
    if (this.draining || this.disposed) return
    this.draining = true
    void this.drainQueue().finally(() => {
      this.draining = false
      if (!this.disposed && this.pendingQueue.size > 0) {
        this.kickDrain()
      } else {
        this.scheduleIdleWindowCleanup()
      }
    })
  }

  private pickNextJob(): CaptureJob | null {
    let best: CaptureJob | null = null
    for (const job of this.pendingQueue.values()) {
      if (!best || job.priority >= best.priority) {
        best = job
      }
    }
    if (best) {
      this.pendingQueue.delete(best.documentId)
    }
    return best
  }

  private async drainQueue(): Promise<void> {
    while (!this.disposed) {
      const job = this.pickNextJob()
      if (!job) break
      if (this.idleDisposeTimer) {
        clearTimeout(this.idleDisposeTimer)
        this.idleDisposeTimer = null
      }
      const result = await this.captureDesign(job.documentId, job.revision)
      for (const resolve of job.resolvers) {
        resolve(result)
      }
    }
  }

  private scheduleIdleWindowCleanup(): void {
    if (this.idleDisposeTimer) clearTimeout(this.idleDisposeTimer)
    if (!this.reusableWindow) return
    this.idleDisposeTimer = setTimeout(() => {
      this.idleDisposeTimer = null
      if (!this.draining && this.pendingQueue.size === 0) {
        this.destroyReusableWindow()
      }
    }, IDLE_WINDOW_TTL_MS)
    this.idleDisposeTimer.unref?.()
  }

  private destroyReusableWindow(): void {
    const win = this.reusableWindow
    this.reusableWindow = null
    if (win && !win.isDestroyed()) {
      try {
        win.destroy()
      } catch {
        /* ignore */
      }
    }
  }

  private acquireReusableWindow(width: number, height: number): BrowserWindow {
    if (this.reusableWindow && !this.reusableWindow.isDestroyed()) {
      const [curW, curH] = this.reusableWindow.getContentSize()
      if (curW !== width || curH !== height) {
        this.reusableWindow.setContentSize(width, height)
      }
      return this.reusableWindow
    }
    const win = new BrowserWindow({
      show: false,
      width,
      height,
      useContentSize: true,
      paintWhenInitiallyHidden: true,
      skipTaskbar: true,
      focusable: false,
      backgroundColor: '#ffffff',
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false
      }
    })
    const webContents = win.webContents
    webContents.setAudioMuted(true)
    webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    webContents.on('will-navigate', (event, targetUrl) => {
      if (targetUrl !== 'about:blank' && !targetUrl.startsWith('data:text/html')) {
        event.preventDefault()
      }
    })
    webContents.on('will-redirect', (event) => {
      event.preventDefault()
    })
    win.once('closed', () => {
      if (this.reusableWindow === win) {
        this.reusableWindow = null
      }
    })
    this.reusableWindow = win
    return win
  }

  private readCachedFromDisk(documentId: string): MemoryThumbEntry | null {
    const dir = this.thumbsDir()
    const jpgPath = join(dir, `${documentId}.jpg`)
    if (!existsSync(jpgPath)) return null
    try {
      const buf = readFileSync(jpgPath)
      if (!isValidJpegBuffer(buf)) return null
      const metaPath = join(dir, `${documentId}.json`)
      let meta: DesignThumbMetaFile = {}
      if (existsSync(metaPath)) {
        try {
          meta = JSON.parse(readFileSync(metaPath, 'utf8')) as DesignThumbMetaFile
        } catch {
          meta = {}
        }
      }
      if (typeof meta.revision !== 'string' || !meta.revision) return null
      return {
        dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
        revision: meta.revision,
        schema: typeof meta.schema === 'number' ? meta.schema : 1
      }
    } catch {
      return null
    }
  }

  private writeCached(documentId: string, revision: string, jpeg: Buffer): string {
    const dataUrl = `data:image/jpeg;base64,${jpeg.toString('base64')}`
    if (!isValidJpegBuffer(jpeg)) return dataUrl
    this.rememberMemory(documentId, { dataUrl, revision, schema: THUMB_SCHEMA_VERSION })
    const dir = this.thumbsDir()
    mkdirSync(dir, { recursive: true })
    const jpgPath = join(dir, `${documentId}.jpg`)
    const metaPath = join(dir, `${documentId}.json`)
    const jpgTmp = join(dir, `${documentId}.jpg.${process.pid}.${Date.now()}.tmp`)
    const metaTmp = join(dir, `${documentId}.json.${process.pid}.${Date.now()}.tmp`)
    try {
      writeFileSync(jpgTmp, jpeg)
      renameSync(jpgTmp, jpgPath)
      writeFileSync(
        metaTmp,
        JSON.stringify({ revision, schema: THUMB_SCHEMA_VERSION, at: new Date().toISOString() }),
        'utf8'
      )
      renameSync(metaTmp, metaPath)
      this.maybePruneDiskCache(dir)
    } catch {
      rmSync(jpgTmp, { force: true })
      rmSync(metaTmp, { force: true })
    }
    return dataUrl
  }

  private lastDiskPruneAt = 0

  private maybePruneDiskCache(dir: string): void {
    const now = Date.now()
    if (now - this.lastDiskPruneAt < DISK_PRUNE_INTERVAL_MS) return
    this.lastDiskPruneAt = now
    try {
      const items: Array<{ id: string; size: number; mtimeMs: number }> = []
      for (const name of readdirSync(dir)) {
        const full = join(dir, name)
        try {
          const st = lstatSync(full)
          if (st.isSymbolicLink() || !st.isFile()) continue
          if (name.endsWith('.tmp') && now - st.mtimeMs > 5 * 60 * 1000) {
            rmSync(full, { force: true })
            continue
          }
          if (name.endsWith('.jpg')) {
            const id = name.slice(0, -4)
            let totalSize = st.size
            try { totalSize += statSync(join(dir, `${id}.json`)).size } catch { /* ignore */ }
            items.push({ id, size: totalSize, mtimeMs: st.mtimeMs })
          }
        } catch { /* ignore */ }
      }
      let totalBytes = items.reduce((sum, item) => sum + item.size, 0)
      if (items.length <= MAX_DISK_CACHE_ENTRIES && totalBytes <= MAX_DISK_CACHE_BYTES) return
      items.sort((a, b) => a.mtimeMs - b.mtimeMs)
      let remaining = items.length
      for (const item of items) {
        if (remaining <= Math.floor(MAX_DISK_CACHE_ENTRIES * 0.8) && totalBytes <= Math.floor(MAX_DISK_CACHE_BYTES * 0.8)) break
        try { rmSync(join(dir, `${item.id}.jpg`), { force: true }) } catch { /* ignore */ }
        try { rmSync(join(dir, `${item.id}.json`), { force: true }) } catch { /* ignore */ }
        remaining -= 1
        totalBytes -= item.size
      }
    } catch { /* ignore */ }
  }

  private async captureDesign(documentId: string, revision: string): Promise<DesignThumbnailResult> {
    if (this.disposed) return { thumbnail: null, revision }
    const existing = this.readCachedFast(documentId, revision)
    if (existing && existing.revision === revision && existing.schema === THUMB_SCHEMA_VERSION) {
      return { thumbnail: existing.dataUrl, revision }
    }

    const page = this.deps.resolveFirstPage(documentId, revision)
    if (!page || !page.html) {
      this.failedCooldown.set(documentId, { revision, until: Date.now() + FAILURE_COOLDOWN_MS })
      this.deps.onThumbnailReady({ documentId, revision, thumbnail: null })
      return { thumbnail: null, revision }
    }

    const viewport = computeCaptureViewport(page)
    const htmlWithCsp = injectSelfContainedCsp(page.html)
    const dataUrl = `data:text/html;charset=utf-8;base64,${Buffer.from(htmlWithCsp, 'utf8').toString('base64')}`

    try {
      const captured = await this.renderAndCapture(dataUrl, viewport.width, viewport.height)
      if (!captured) {
        this.failedCooldown.set(documentId, { revision, until: Date.now() + FAILURE_COOLDOWN_MS })
        this.deps.onThumbnailReady({ documentId, revision, thumbnail: null })
        return { thumbnail: null, revision }
      }
      this.failedCooldown.delete(documentId)
      const thumbDataUrl = this.writeCached(documentId, revision, captured)
      this.deps.onThumbnailReady({ documentId, revision, thumbnail: thumbDataUrl })
      return { thumbnail: thumbDataUrl, revision }
    } catch {
      this.failedCooldown.set(documentId, { revision, until: Date.now() + FAILURE_COOLDOWN_MS })
      this.deps.onThumbnailReady({ documentId, revision, thumbnail: null })
      return { thumbnail: null, revision }
    }
  }

  private async renderAndCapture(
    dataUrl: string,
    width: number,
    height: number
  ): Promise<Buffer | null> {
    const win = this.acquireReusableWindow(width, height)
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    try {
      const runCapture = async (): Promise<Buffer | null> => {
        await win.loadURL(dataUrl)
        if (this.disposed || win.isDestroyed() || timedOut) return null
        await win.webContents.executeJavaScript(WAIT_READY_SCRIPT, true)
        if (this.disposed || win.isDestroyed() || timedOut) return null
        const image = await win.webContents.capturePage()
        if (image.isEmpty()) return null
        const resized = image.resize({ width: THUMBNAIL_WIDTH, quality: 'good' })
        const jpeg = resized.toJPEG(JPEG_QUALITY)
        return isValidJpegBuffer(jpeg) ? jpeg : null
      }

      const timeoutPromise = new Promise<null>((resolve) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true
          resolve(null)
        }, CAPTURE_TIMEOUT_MS)
      })

      const result = await Promise.race([runCapture(), timeoutPromise])
      if (timedOut) {
        this.destroyReusableWindow()
      } else if (!this.disposed && !win.isDestroyed()) {
        await win.loadURL('about:blank').catch(() => {
          this.destroyReusableWindow()
        })
      }
      return result
    } catch {
      this.destroyReusableWindow()
      return null
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
    }
  }
}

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
import type { ArtifactView } from '@open-artifact/protocol'
import { BrowserWindow } from 'electron'
import { registerIdleCleanup } from '@main/services/idle-resources'
import type { OpenArtifactThumbnailResult } from '@shared/open-artifact'

type HarnessKitModule = typeof import('@open-artifact/harness-kit')
type DaemonState = Parameters<HarnessKitModule['api']>[0]

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/
const THUMB_SCHEMA_VERSION = 2
const THUMBNAIL_WIDTH = 560
const CAPTURE_WIDTH = 1280
const CAPTURE_HEIGHT = 800
const JPEG_QUALITY = 80
const CAPTURE_TIMEOUT_MS = 9_000
const REFRESH_DEBOUNCE_MS = 900
const IDLE_WINDOW_TTL_MS = 30_000
const FAILURE_COOLDOWN_MS = 30_000
const MAX_MEMORY_CACHE_ENTRIES = 240
const MAX_DISK_CACHE_ENTRIES = 200
const MAX_DISK_CACHE_BYTES = 32 * 1024 * 1024
const DISK_PRUNE_INTERVAL_MS = 10 * 60 * 1000

interface ThumbnailMetaFile {
  readonly v?: string
  readonly at?: string
  readonly schema?: number
}

interface MemoryCacheEntry {
  readonly dataUrl: string
  readonly stamp: string | null
  readonly schema: number
}

interface CaptureInspection {
  readonly crop: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  } | null
  readonly looksBlank: boolean
}

interface QueuedCaptureJob {
  readonly id: string
  view: ArtifactView
  stamp: string
  priority: number
  readonly resolvers: Array<(result: OpenArtifactThumbnailResult) => void>
}

export interface ThumbnailManagerDeps {
  readonly getHomeDir: () => string
  readonly getDaemonState: () => Promise<DaemonState | null | undefined>
  readonly isDaemonRunning?: () => boolean
  readonly loadKit: () => Promise<HarnessKitModule>
  readonly resolveView: (urlOrId: string, options?: { readonly allowDiskFallback?: boolean }) => Promise<ArtifactView | null>
  readonly onThumbnailReady: (payload: {
    readonly artifactId: string
    readonly thumbnail: string | null
    readonly stamp: string | null
    readonly empty?: boolean
  }) => void
}

function isSafeArtifactId(id: string): boolean {
  return SAFE_ID_RE.test(id)
}

function isLoopbackOrLocalUrl(rawUrl: string): boolean {
  if (rawUrl === 'about:blank' || rawUrl.startsWith('data:')) return true
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:') return false
    const host = parsed.hostname.toLowerCase()
    return (
      host === '127.0.0.1' ||
      host === 'localhost' ||
      host === '[::1]' ||
      host === '::1' ||
      host.endsWith('.localhost')
    )
  } catch {
    return false
  }
}

export function computeOpenArtifactContentStamp(view: ArtifactView): string {
  const contentAt =
    'contentAt' in view && typeof (view as { contentAt?: unknown }).contentAt === 'string'
      ? (view as { contentAt: string }).contentAt
      : null
  return contentAt || view.updatedAt || view.createdAt || '0'
}

function stripNonVisibleHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .trim()
}

function extractBodyContent(html: string): string {
  const match = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html)
  return stripNonVisibleHtml(match ? match[1] : html)
}

function isDesignHtmlEmpty(filePath: string): boolean {
  if (!existsSync(filePath)) return true
  try {
    const raw = readFileSync(filePath, 'utf8')
    const body = extractBodyContent(raw)
    if (!body) return true
    if (/<(img|svg|canvas|video|iframe)\b/i.test(body)) return false
    const textOnly = body
      .replace(/<div[^>]+id=["']artboard["'][^>]*>\s*<\/div>/gi, '')
      .replace(/<[^>]+>/g, '')
      .trim()
    return textOnly.length === 0 && !/<(button|input|table|ul|ol|h1|h2|h3|p|section|article|header|nav|main|footer)\b/i.test(body)
  } catch {
    return false
  }
}

function hasAnyHtmlEntry(dir: string): boolean {
  if (!existsSync(dir)) return false
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (entry.isFile() && /\.html?$/i.test(entry.name)) {
        const size = readFileSync(join(dir, entry.name), 'utf8').trim().length
        if (size > 0) return true
      }
    }
  } catch {
    return true
  }
  return false
}

function hasVisibleProjectFiles(rootDir: string): boolean {
  const projectDir = join(rootDir, 'project')
  if (existsSync(projectDir)) {
    try {
      const items = readdirSync(projectDir).filter((name) => !name.startsWith('.'))
      if (items.length > 0) return true
    } catch {
      return true
    }
  }
  try {
    const rootItems = readdirSync(rootDir).filter(
      (name) => !name.startsWith('.') && name !== 'artifact.json' && name !== 'project'
    )
    return rootItems.length > 0
  } catch {
    return true
  }
}

export function isArtifactContentEmpty(view: ArtifactView): boolean {
  if (view.folderMissing || !view.root || !existsSync(view.root)) return true

  if (view.type === 'design') {
    const projectDir = join(view.root, 'project')
    const canvasPath = join(projectDir, 'canvas.json')
    if (!existsSync(canvasPath)) {
      return !hasAnyHtmlEntry(projectDir) && !hasAnyHtmlEntry(view.root)
    }
    try {
      const canvas = JSON.parse(readFileSync(canvasPath, 'utf8')) as {
        order?: unknown
        frames?: Record<string, { file?: string }>
      }
      if (!Array.isArray(canvas.order)) return false
      if (canvas.order.length === 0) return true
      if (canvas.order.length === 1) {
        const firstId = String(canvas.order[0])
        const frameFile = canvas.frames?.[firstId]?.file || 'Artboard.dc.html'
        return isDesignHtmlEmpty(join(projectDir, frameFile))
      }
      return false
    } catch {
      return false
    }
  }

  if (view.type === 'page') {
    return (
      !hasAnyHtmlEntry(view.root) &&
      !hasAnyHtmlEntry(join(view.root, 'project')) &&
      !hasAnyHtmlEntry(join(view.root, 'dist'))
    )
  }

  if (view.type === 'slides') {
    const candidates = [
      join(view.root, 'project', 'slides.json'),
      join(view.root, 'project', 'deck.json')
    ]
    for (const file of candidates) {
      if (!existsSync(file)) continue
      try {
        const data = JSON.parse(readFileSync(file, 'utf8')) as {
          order?: unknown
          slides?: unknown
        }
        if (Array.isArray(data.order) && data.order.length === 0) return true
        if (Array.isArray(data.slides) && data.slides.length === 0) return true
        return false
      } catch {
        return false
      }
    }
  }

  return !hasVisibleProjectFiles(view.root)
}

function isValidJpegBuffer(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8
}

function buildCaptureInspectionScript(artifactType: string): string {
  return `(async (type) => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const waitFrames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const deadline = Date.now() + 2000;

    while (Date.now() < deadline) {
      const docReady = document.readyState === 'complete';
      if (type === 'design') {
        const iframe = document.querySelector('main iframe');
        if (iframe) {
          const iDoc = iframe.contentDocument;
          const iReady = Boolean(iDoc && iDoc.readyState === 'complete');
          const hasBody = Boolean(
            iDoc && iDoc.body && (iDoc.body.children.length > 0 || iDoc.body.innerText.trim().length > 0)
          );
          if (docReady && iReady && hasBody) break;
        } else if (docReady && document.querySelector('main')) {
          const mainEl = document.querySelector('main');
          const hasCanvasNode = Boolean(mainEl && mainEl.querySelector('iframe, svg, canvas, img'));
          const text = (mainEl && mainEl.innerText ? mainEl.innerText : '').trim();
          if (hasCanvasNode || text.length > 0) break;
        }
      } else if (docReady) {
        const body = document.body;
        const hasNode = Boolean(
          body && (
            body.querySelector('canvas, svg, img, video, iframe, table, pre, h1, h2, p, section, article, main') ||
            body.innerText.trim().length > 0
          )
        );
        if (hasNode) break;
      }
      await sleep(50);
    }

    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready, sleep(250)]);
    }
    await waitFrames();
    await sleep(50);

    let crop = null;
    if (type === 'design') {
      const mainEl = document.querySelector('main');
      const mainIframe = document.querySelector('main iframe');
      const mainRect = mainEl ? mainEl.getBoundingClientRect() : null;
      const iframeRect = mainIframe ? mainIframe.getBoundingClientRect() : null;
      const isFocusedFrame = Boolean(
        mainRect &&
        iframeRect &&
        iframeRect.width >= mainRect.width * 0.85 &&
        iframeRect.height >= mainRect.height * 0.85
      );
      const targetRect = isFocusedFrame ? iframeRect : mainRect;
      if (targetRect && targetRect.width >= 200 && targetRect.height >= 150) {
        crop = {
          x: Math.max(0, Math.round(targetRect.left)),
          y: Math.max(0, Math.round(targetRect.top)),
          width: Math.max(1, Math.round(targetRect.width)),
          height: Math.max(1, Math.round(targetRect.height))
        };
      }
    } else if (type === 'slides') {
      const slide = document.querySelector('[data-open-artifact-slide]');
      if (slide) {
        const rect = slide.getBoundingClientRect();
        if (rect.width >= 200 && rect.height >= 120) {
          crop = {
            x: Math.max(0, Math.round(rect.left)),
            y: Math.max(0, Math.round(rect.top)),
            width: Math.max(1, Math.round(rect.width)),
            height: Math.max(1, Math.round(rect.height))
          };
        }
      }
    }

    const rootText = (document.body && document.body.innerText ? document.body.innerText : '').trim();
    const frameDoc = document.querySelector('main iframe') && document.querySelector('main iframe').contentDocument;
    const frameText = (frameDoc && frameDoc.body && frameDoc.body.innerText ? frameDoc.body.innerText : '').trim();
    const hasVisual = Boolean(
      document.querySelector('img, svg, canvas, video') ||
      (frameDoc && frameDoc.querySelector('img, svg, canvas, video, section, article, main, div'))
    );

    return {
      crop,
      looksBlank: !hasVisual && rootText.length === 0 && frameText.length === 0
    };
  })(${JSON.stringify(artifactType)})`
}

export class OpenArtifactThumbnailManager {
  private readonly deps: ThumbnailManagerDeps
  private readonly memoryCache = new Map<string, MemoryCacheEntry>()
  private readonly inFlight = new Map<string, Promise<OpenArtifactThumbnailResult>>()
  private readonly pendingQueue = new Map<string, QueuedCaptureJob>()
  private readonly failedCooldown = new Map<string, { readonly stamp: string; readonly until: number }>()
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private reusableWindow: BrowserWindow | null = null
  private idleDisposeTimer: ReturnType<typeof setTimeout> | null = null
  private draining = false
  private disposed = false
  private readonly detachCleanup = registerIdleCleanup(() => this.disposeIdleWindow())

  constructor(deps: ThumbnailManagerDeps) {
    this.deps = deps
  }

  private rememberMemory(id: string, entry: MemoryCacheEntry): void {
    if (this.memoryCache.has(id)) {
      this.memoryCache.delete(id)
    }
    this.memoryCache.set(id, entry)
    while (this.memoryCache.size > MAX_MEMORY_CACHE_ENTRIES) {
      const oldest = this.memoryCache.keys().next().value
      if (oldest === undefined) break
      this.memoryCache.delete(oldest)
    }
  }

  readCachedFast(id: string): MemoryCacheEntry | null {
    if (!isSafeArtifactId(id)) return null
    const inMem = this.memoryCache.get(id)
    if (inMem) {
      // LRU touch
      this.memoryCache.delete(id)
      this.memoryCache.set(id, inMem)
      return inMem
    }
    const disk = this.readCachedFromDisk(id)
    if (disk) {
      this.rememberMemory(id, disk)
    }
    return disk
  }

  async getThumbnail(input: {
    readonly urlOrId: string
    readonly force?: boolean
  }): Promise<OpenArtifactThumbnailResult> {
    if (this.disposed) {
      return { thumbnail: null, stamp: null }
    }

    const view = await this.deps.resolveView(input.urlOrId, { allowDiskFallback: true })
    if (this.disposed || !view || !isSafeArtifactId(view.id)) {
      return { thumbnail: null, stamp: null }
    }

    const stamp = computeOpenArtifactContentStamp(view)
    const empty = isArtifactContentEmpty(view)
    const cached = !input.force ? this.readCachedFast(view.id) : null

    if (empty) {
      if (cached) {
        this.deleteCache(view.id)
      }
      return { thumbnail: null, stamp, empty: true }
    }

    if (cached && cached.stamp === stamp && cached.schema === THUMB_SCHEMA_VERSION) {
      return { thumbnail: cached.dataUrl, stamp, empty: false }
    }

    if (cached && !input.force) {
      // Stale-while-revalidate: 立即返回已缓存缩略图，仅在 daemon 已运行时后台补新图
      if (this.deps.isDaemonRunning?.() !== false) {
        this.scheduleCapture(view, stamp, 1)
      }
      return { thumbnail: cached.dataUrl, stamp: cached.stamp, empty: false }
    }

    const cooldown = !input.force ? this.failedCooldown.get(view.id) : undefined
    if (cooldown && cooldown.stamp === stamp && cooldown.until > Date.now()) {
      return { thumbnail: null, stamp, empty: false }
    }

    return this.enqueueCapture(view, stamp, 2)
  }

  async getThumbnailsBatch(
    ids: readonly string[],
    captureMissing = true
  ): Promise<Record<string, OpenArtifactThumbnailResult>> {
    const results: Record<string, OpenArtifactThumbnailResult> = {}
    if (this.disposed || ids.length === 0) return results

    for (const rawId of ids) {
      const trimmed = rawId.trim()
      if (!trimmed || !isSafeArtifactId(trimmed)) continue
      const view = await this.deps.resolveView(trimmed, { allowDiskFallback: true })
      if (this.disposed) return results
      if (!view || !isSafeArtifactId(view.id)) {
        results[trimmed] = { thumbnail: null, stamp: null }
        continue
      }
      const stamp = computeOpenArtifactContentStamp(view)
      const cached = this.readCachedFast(view.id)

      if (cached && cached.stamp === stamp && cached.schema === THUMB_SCHEMA_VERSION) {
        results[view.id] = { thumbnail: cached.dataUrl, stamp, empty: false }
        continue
      }

      if (isArtifactContentEmpty(view)) {
        if (cached) this.deleteCache(view.id)
        results[view.id] = { thumbnail: null, stamp, empty: true }
        continue
      }

      if (cached) {
        if (captureMissing && this.deps.isDaemonRunning?.() !== false) {
          this.scheduleCapture(view, stamp, 1)
        }
        results[view.id] = { thumbnail: cached.dataUrl, stamp: cached.stamp, empty: false }
        continue
      }

      const cooldown = this.failedCooldown.get(view.id)
      if (cooldown && cooldown.stamp === stamp && cooldown.until > Date.now()) {
        results[view.id] = { thumbnail: null, stamp, empty: false }
        continue
      }

      if (captureMissing) {
        this.scheduleCapture(view, stamp, 2)
        results[view.id] = { thumbnail: null, stamp, empty: false, pending: true }
      } else {
        results[view.id] = { thumbnail: null, stamp, empty: false }
      }
    }
    return results
  }

  scheduleBackgroundRefresh(urlOrId: string): void {
    if (this.disposed) return
    const existing = this.debounceTimers.get(urlOrId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.debounceTimers.delete(urlOrId)
      if (this.disposed) return
      void this.getThumbnail({ urlOrId, force: true }).catch(() => undefined)
    }, REFRESH_DEBOUNCE_MS)
    this.debounceTimers.set(urlOrId, timer)
  }

  deleteCache(id: string): void {
    if (!isSafeArtifactId(id)) return
    this.memoryCache.delete(id)
    this.failedCooldown.delete(id)
    const timer = this.debounceTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      this.debounceTimers.delete(id)
    }
    const dir = join(this.deps.getHomeDir(), 'thumbnails')
    for (const ext of ['.jpg', '.json']) {
      try {
        rmSync(join(dir, `${id}${ext}`), { force: true })
      } catch {
        /* ignore cleanup failures */
      }
    }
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
    this.detachCleanup()
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer)
    }
    this.debounceTimers.clear()
    if (this.idleDisposeTimer) {
      clearTimeout(this.idleDisposeTimer)
      this.idleDisposeTimer = null
    }
    for (const job of this.pendingQueue.values()) {
      for (const resolve of job.resolvers) {
        resolve({ thumbnail: null, stamp: job.stamp })
      }
    }
    this.pendingQueue.clear()
    this.destroyReusableWindow()
    this.inFlight.clear()
    this.memoryCache.clear()
    this.failedCooldown.clear()
  }

  private scheduleCapture(view: ArtifactView, stamp: string, priority: number): void {
    if (this.inFlight.has(view.id)) {
      const queued = this.pendingQueue.get(view.id)
      if (queued && priority > queued.priority) {
        queued.priority = priority
      }
      return
    }
    void this.enqueueCapture(view, stamp, priority).catch(() => undefined)
  }

  private enqueueCapture(
    view: ArtifactView,
    stamp: string,
    priority: number
  ): Promise<OpenArtifactThumbnailResult> {
    const existingPromise = this.inFlight.get(view.id)
    if (existingPromise) {
      const queued = this.pendingQueue.get(view.id)
      if (queued && priority > queued.priority) {
        queued.priority = priority
      }
      return existingPromise
    }

    const jobPromise = new Promise<OpenArtifactThumbnailResult>((resolve) => {
      const queued: QueuedCaptureJob = {
        id: view.id,
        view,
        stamp,
        priority,
        resolvers: [resolve]
      }
      this.pendingQueue.set(view.id, queued)
      this.kickDrain()
    }).finally(() => {
      this.inFlight.delete(view.id)
    })

    this.inFlight.set(view.id, jobPromise)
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

  private pickNextJob(): QueuedCaptureJob | null {
    let best: QueuedCaptureJob | null = null
    for (const job of this.pendingQueue.values()) {
      // 同优先级优先处理最后入队（当前视口内最新滚到的卡片）
      if (!best || job.priority >= best.priority) {
        best = job
      }
    }
    if (best) {
      this.pendingQueue.delete(best.id)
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
      const result = await this.captureArtifact(job.view, job.stamp)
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

  private acquireReusableWindow(): BrowserWindow {
    if (this.reusableWindow && !this.reusableWindow.isDestroyed()) {
      return this.reusableWindow
    }
    const win = new BrowserWindow({
      show: false,
      width: CAPTURE_WIDTH,
      height: CAPTURE_HEIGHT,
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
      if (!isLoopbackOrLocalUrl(targetUrl)) {
        event.preventDefault()
      }
    })
    webContents.on('will-redirect', (event, targetUrl) => {
      if (!isLoopbackOrLocalUrl(targetUrl)) {
        event.preventDefault()
      }
    })
    win.once('closed', () => {
      if (this.reusableWindow === win) {
        this.reusableWindow = null
      }
    })
    this.reusableWindow = win
    return win
  }

  private readCachedFromDisk(id: string): MemoryCacheEntry | null {
    if (!isSafeArtifactId(id)) return null
    const dir = join(this.deps.getHomeDir(), 'thumbnails')
    const jpgPath = join(dir, `${id}.jpg`)
    if (!existsSync(jpgPath)) return null

    try {
      const buf = readFileSync(jpgPath)
      if (!isValidJpegBuffer(buf)) return null
      let meta: ThumbnailMetaFile = {}
      const jsonPath = join(dir, `${id}.json`)
      if (existsSync(jsonPath)) {
        try {
          meta = JSON.parse(readFileSync(jsonPath, 'utf8')) as ThumbnailMetaFile
        } catch {
          meta = {}
        }
      }
      return {
        dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
        stamp: typeof meta.v === 'string' ? meta.v : null,
        schema: typeof meta.schema === 'number' ? meta.schema : 1
      }
    } catch {
      return null
    }
  }

  private writeCached(id: string, jpeg: Buffer, stamp: string): string {
    const dataUrl = `data:image/jpeg;base64,${jpeg.toString('base64')}`
    if (!isSafeArtifactId(id) || !isValidJpegBuffer(jpeg)) return dataUrl
    this.rememberMemory(id, { dataUrl, stamp, schema: THUMB_SCHEMA_VERSION })
    const dir = join(this.deps.getHomeDir(), 'thumbnails')
    mkdirSync(dir, { recursive: true })
    const jpgPath = join(dir, `${id}.jpg`)
    const metaPath = join(dir, `${id}.json`)
    const jpgTmp = join(dir, `${id}.jpg.${process.pid}.${Date.now()}.tmp`)
    const metaTmp = join(dir, `${id}.json.${process.pid}.${Date.now()}.tmp`)
    try {
      writeFileSync(jpgTmp, jpeg)
      renameSync(jpgTmp, jpgPath)
      writeFileSync(
        metaTmp,
        JSON.stringify({
          v: stamp,
          at: new Date().toISOString(),
          schema: THUMB_SCHEMA_VERSION
        }),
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

  private async captureArtifact(
    view: ArtifactView,
    stamp: string
  ): Promise<OpenArtifactThumbnailResult> {
    if (this.disposed || isArtifactContentEmpty(view)) {
      return { thumbnail: null, stamp, empty: true }
    }

    const daemonState = await this.deps.getDaemonState().catch(() => null)
    if (this.disposed) return { thumbnail: null, stamp }
    if (!daemonState) {
      this.deps.onThumbnailReady({ artifactId: view.id, thumbnail: null, stamp, empty: false })
      return { thumbnail: null, stamp }
    }

    let previewUrl: string | null = view.page_url || null
    try {
      const kit = await this.deps.loadKit()
      if (this.disposed) return { thumbnail: null, stamp }
      const preview = await kit.api<{ page_url?: string; view_url?: string }>(
        daemonState,
        'artifacts.preview',
        { id: view.id },
        { method: 'POST' }
      )
      previewUrl = preview?.page_url || preview?.view_url || previewUrl
    } catch {
      /* fallback to existing view.page_url if preview endpoint fails */
    }

    if (this.disposed) return { thumbnail: null, stamp }
    if (!previewUrl || !isLoopbackOrLocalUrl(previewUrl)) {
      this.failedCooldown.set(view.id, { stamp, until: Date.now() + FAILURE_COOLDOWN_MS })
      this.deps.onThumbnailReady({ artifactId: view.id, thumbnail: null, stamp, empty: false })
      return { thumbnail: null, stamp }
    }

    try {
      const captured = await this.renderAndCapture(previewUrl, view.type)
      if (this.disposed) return { thumbnail: null, stamp }
      if (!captured) {
        this.failedCooldown.set(view.id, { stamp, until: Date.now() + FAILURE_COOLDOWN_MS })
        this.deps.onThumbnailReady({ artifactId: view.id, thumbnail: null, stamp, empty: false })
        return { thumbnail: null, stamp, empty: false }
      }
      this.failedCooldown.delete(view.id)
      const dataUrl = this.writeCached(view.id, captured, stamp)
      this.deps.onThumbnailReady({
        artifactId: view.id,
        thumbnail: dataUrl,
        stamp,
        empty: false
      })
      return { thumbnail: dataUrl, stamp, empty: false }
    } catch {
      if (this.disposed) return { thumbnail: null, stamp }
      this.failedCooldown.set(view.id, { stamp, until: Date.now() + FAILURE_COOLDOWN_MS })
      this.deps.onThumbnailReady({ artifactId: view.id, thumbnail: null, stamp, empty: false })
      return { thumbnail: null, stamp }
    }
  }

  private async renderAndCapture(previewUrl: string, artifactType: string): Promise<Buffer | null> {
    const win = this.acquireReusableWindow()
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    try {
      const webContents = win.webContents

      const runCapture = async (): Promise<Buffer | null> => {
        await win.loadURL(previewUrl)
        if (this.disposed || win.isDestroyed() || timedOut) return null

        const inspection = (await webContents.executeJavaScript(
          buildCaptureInspectionScript(artifactType),
          true
        )) as CaptureInspection | null

        if (this.disposed || win.isDestroyed() || timedOut) return null
        if (inspection?.looksBlank) return null

        const image = inspection?.crop
          ? await webContents.capturePage(inspection.crop)
          : await webContents.capturePage()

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
        // 超时窗口可能已卡死在脚本执行中，直接销毁重建，保证后续队列不受污染
        this.destroyReusableWindow()
      } else if (!this.disposed && !win.isDestroyed()) {
        // 轻量重置为 about:blank 释放上个产物页面占用的内存与定时器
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

import { existsSync, readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { MobileConversationPort } from '@main/daemon/capabilities/ports'
import { DaemonError } from '@main/platform/errors'
import { scanProject } from '@main/services/scan'
import { listTodos, saveTodo } from '@main/services/todo'
import {
  MOBILE_GATEWAY_API_PREFIX,
  MOBILE_GATEWAY_APP_BASE_PATH,
  MOBILE_GATEWAY_WS_PATH,
  mobileCreateThreadRequestSchema,
  mobilePairExchangeRequestSchema,
  mobileThreadFilterSchema,
  mobileTodoCreateRequestSchema,
  mobileTodoPatchRequestSchema,
  type MobileApiError,
  type MobileHostInfo,
  type MobileTaskSummary,
  type MobileThreadEventsResponse,
  type MobileTodoItem,
} from '@shared/mobile-gateway'
import type { MobileGatewayAuthStore } from './auth-store'
import { discoverMobileEndpoints, isAllowedOrigin, isAllowedRemoteAddress, normalizeRemoteIp } from './network'
import { MobileStreamHub, type MobileWsClientContext } from './stream-hub'
import { PureWsServer } from './ws-server'

const MAX_BODY_BYTES = 1024 * 1024
const SPA_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss: http: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
}

class HttpRouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly commandId?: string,
    readonly outcome?: 'not-admitted' | 'unknown',
  ) {
    super(message)
  }
}

export interface MobileHttpServerPorts {
  readonly appVersion: string
  readonly auth: MobileGatewayAuthStore
  readonly conversation: MobileConversationPort
  readonly streamHub: MobileStreamHub
  readTheme(): 'light' | 'dark' | 'midnight'
  readFontSize(): 'small' | 'standard' | 'large'
  onStateChanged?: () => void
}

function resolveMobileAppStaticDir(): string | null {
  const candidates = [
    ...(process.resourcesPath ? [resolve(process.resourcesPath, 'mobile-app')] : []),
    // Packaged pure-Node daemon runs inside <install>/resources/app.asar.unpacked/out/main/
    resolve(__dirname, '../../../mobile-app'),
    resolve(__dirname, '../../mobile-app'),
    resolve(__dirname, '../mobile-app'),
    resolve(process.cwd(), 'out/mobile-app'),
    resolve(process.cwd(), 'packages/mobile-app/dist'),
  ]
  for (const dir of candidates) {
    try {
      if (existsSync(join(dir, 'index.html'))) return dir
    } catch { /* ignore */ }
  }
  return null
}

function applySecurityHeaders(res: ServerResponse, isApi: boolean, allowedOrigin?: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'DENY')
  if (isApi) {
    res.setHeader('Cache-Control', 'no-store')
  }
  if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin)
    res.setHeader('Vary', 'Origin')
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, allowedOrigin?: string): void {
  const text = JSON.stringify(body)
  applySecurityHeaders(res, true, allowedOrigin)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(text)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      throw new HttpRouteError(413, 'E_INVALID_ARG', '请求体超过 1 MiB 限制。')
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new HttpRouteError(400, 'E_INVALID_ARG', '请求体不是合法 JSON。')
  }
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpRouteError(400, 'E_INVALID_ARG', 'URL 路径编码无效。')
  }
}

function mapDaemonErrorToHttp(error: unknown): HttpRouteError {
  if (error instanceof HttpRouteError) return error
  if (error instanceof z.ZodError) {
    const issue = error.issues[0]
    const path = issue?.path?.length ? `${issue.path.join('.')}: ` : ''
    return new HttpRouteError(400, 'E_INVALID_ARG', `请求参数无效（${path}${issue?.message ?? '格式错误'}）。`)
  }
  if (error instanceof DaemonError) {
    const status = error.code === 'E_INVALID_ARG' ? 400
      : error.code === 'E_DENIED' ? 403
      : error.code === 'E_CONFLICT' || error.code === 'E_RESET_REQUIRED' ? 409
      : error.code === 'E_BUSY' ? 429
      : error.code === 'E_UNAVAILABLE' ? 503
      : 500
    return new HttpRouteError(status, error.code, error.message, undefined, error.outcome)
  }
  return new HttpRouteError(500, 'E_UNKNOWN', error instanceof Error ? error.message.slice(0, 300) : '移动网关请求失败。')
}

export class MobileGatewayHttpServer {
  private server: Server | null = null
  private wsServer: PureWsServer<MobileWsClientContext> | null = null
  private listeningPort: number | null = null
  private lastError: string | undefined

  constructor(private readonly ports: MobileHttpServerPorts) {}

  get running(): boolean {
    return Boolean(this.server?.listening)
  }

  get port(): number | null {
    return this.running ? this.listeningPort : null
  }

  get error(): string | undefined {
    return this.lastError
  }

  async start(): Promise<void> {
    await this.stop()
    const config = this.ports.auth.config
    if (!config.enabled) return

    const bindHost = config.bindMode === 'loopback' ? '127.0.0.1' : '0.0.0.0'
    const server = createServer({ maxHeaderSize: 16_384 }, (req, res) => {
      void this.handleHttpRequest(req, res)
    })

    const wsServer = new PureWsServer<MobileWsClientContext>({
      path: MOBILE_GATEWAY_WS_PATH,
      maxConnections: 64,
      authenticate: (req, url) => {
        const currentConfig = this.ports.auth.config
        if (!currentConfig.enabled) {
          return { ok: false, status: 503, message: 'Mobile gateway is disabled' }
        }
        if (!isAllowedRemoteAddress(req.socket.remoteAddress, currentConfig.bindMode)) {
          return { ok: false, status: 403, message: 'Remote network is outside gateway bind scope' }
        }
        if (!isAllowedOrigin(req.headers.origin, req.headers.host, currentConfig.customEndpointUrl)) {
          return { ok: false, status: 403, message: 'Origin not allowed' }
        }
        const ticket = url.searchParams.get('ticket')
        const device = this.ports.auth.consumeWsTicket(ticket)
        if (!device) {
          return { ok: false, status: 401, message: 'Invalid or expired WebSocket ticket' }
        }
        return {
          ok: true,
          context: { deviceId: device.deviceId, deviceName: device.name },
        }
      },
      onConnection: (conn) => {
        this.ports.streamHub.attachConnection(conn)
      },
    })

    wsServer.attach(server)

    await new Promise<void>((resolvePromise, rejectPromise) => {
      const onError = (err: NodeJS.ErrnoException): void => {
        server.off('listening', onListening)
        const message = err.code === 'EADDRINUSE'
          ? `端口 ${config.port} 已被其他程序占用，请在设置中更换端口。`
          : `移动网关监听失败：${err.message}`
        this.lastError = message
        wsServer.closeAll(1001, 'Startup failed')
        try { server.close() } catch { /* ignore */ }
        rejectPromise(new DaemonError('E_UNAVAILABLE', message))
      }
      const onListening = (): void => {
        server.off('error', onError)
        const addr = server.address()
        this.server = server
        this.wsServer = wsServer
        this.listeningPort = typeof addr === 'object' && addr ? addr.port : config.port
        this.lastError = undefined
        resolvePromise()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(config.port, bindHost)
    })

    server.on('error', (err) => {
      this.lastError = err.message
    })
  }

  async stop(): Promise<void> {
    const currentServer = this.server
    const currentWs = this.wsServer
    this.server = null
    this.wsServer = null
    this.listeningPort = null
    currentWs?.closeAll(1001, 'Gateway stopped')
    if (!currentServer) return
    currentServer.closeAllConnections?.()
    await new Promise<void>((resolvePromise) => {
      currentServer.close(() => resolvePromise())
    })
  }

  private async buildHostInfo(): Promise<MobileHostInfo> {
    const config = this.ports.auth.config
    const endpoints = await discoverMobileEndpoints(config)
    return {
      hostId: this.ports.auth.hostId,
      hostName: this.ports.auth.hostName,
      hostFingerprint: this.ports.auth.hostFingerprint,
      appVersion: this.ports.appVersion,
      theme: this.ports.readTheme(),
      fontSize: this.ports.readFontSize(),
      endpoints,
      capabilities: [
        'threads.list',
        'threads.create',
        'threads.stream',
        'threads.commands',
        'threads.diff',
        'approvals.inbox',
        'tasks.read',
        'todos.write',
        'ws.v1',
      ],
    }
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const config = this.ports.auth.config
    if (!isAllowedRemoteAddress(req.socket.remoteAddress, config.bindMode)) {
      sendJson(res, 403, { ok: false, code: 'E_DENIED', error: '当前来源网络不在移动网关允许范围内。' } satisfies MobileApiError)
      return
    }

    let url: URL
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host || '127.0.0.1'}`)
    } catch {
      sendJson(res, 400, { ok: false, code: 'E_INVALID_ARG', error: '无效请求地址。' } satisfies MobileApiError)
      return
    }

    const pathname = url.pathname
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
    const isApi = pathname.startsWith(MOBILE_GATEWAY_API_PREFIX)

    if (isApi) {
      if (!isAllowedOrigin(originHeader, req.headers.host, config.customEndpointUrl)) {
        sendJson(res, 403, { ok: false, code: 'E_DENIED', error: '不允许的浏览器来源（Origin）。' } satisfies MobileApiError)
        return
      }
      if (req.method === 'OPTIONS') {
        applySecurityHeaders(res, true, originHeader)
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS')
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
        res.setHeader('Access-Control-Max-Age', '600')
        res.writeHead(204)
        res.end()
        return
      }
      try {
        await this.routeApi(req, res, url, originHeader)
      } catch (error) {
        const mapped = mapDaemonErrorToHttp(error)
        sendJson(res, mapped.status, {
          ok: false,
          code: mapped.code,
          error: mapped.message,
          ...(mapped.commandId ? { commandId: mapped.commandId } : {}),
          ...(mapped.outcome ? { outcome: mapped.outcome } : {}),
        } satisfies MobileApiError, originHeader)
      }
      return
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Method Not Allowed')
      return
    }

    if (pathname === '/' || pathname === MOBILE_GATEWAY_APP_BASE_PATH) {
      applySecurityHeaders(res, false)
      res.writeHead(302, { Location: `${MOBILE_GATEWAY_APP_BASE_PATH}/` })
      res.end()
      return
    }

    if (pathname.startsWith(`${MOBILE_GATEWAY_APP_BASE_PATH}/`)) {
      this.serveMobileSpa(req, res, pathname.slice(MOBILE_GATEWAY_APP_BASE_PATH.length))
      return
    }

    applySecurityHeaders(res, false)
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, code: 'E_NOT_FOUND', error: 'Not found' }))
  }

  private serveMobileSpa(req: IncomingMessage, res: ServerResponse, subPath: string): void {
    const staticDir = resolveMobileAppStaticDir()
    applySecurityHeaders(res, false)
    if (!staticDir) {
      res.setHeader('Content-Security-Policy', SPA_CSP)
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Crux Mobile Gateway</title></head><body style="font-family:system-ui,sans-serif;padding:24px;background:#111318;color:#e6eaf2"><h2>Crux 移动网关已就绪</h2><p>请先构建移动端前端产物（out/mobile-app 或 packages/mobile-app/dist），或直接使用 Crux Mobile App 连接此主机。</p></body></html>`)
      return
    }

    if (subPath.includes('\0') || subPath.includes('\\') || subPath.split('/').some(seg => seg === '..')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return
    }
    let decodedSubPath: string
    try {
      decodedSubPath = decodeURIComponent(subPath)
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Bad Request')
      return
    }
    if (decodedSubPath.includes('\0') || decodedSubPath.includes('\\') || decodedSubPath.split('/').some(seg => seg === '..')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return
    }

    const cleanRel = decodedSubPath.replace(/^\/+/, '') || 'index.html'
    const normalizedRoot = resolve(staticDir)
    const candidate = resolve(normalizedRoot, cleanRel)
    const insideRoot = candidate === normalizedRoot || candidate.startsWith(normalizedRoot + sep)
    if (!insideRoot) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return
    }
    let filePath = candidate
    const existsAsFile = existsSync(candidate) && (() => {
      try { return statSync(candidate).isFile() } catch { return false }
    })()

    if (!existsAsFile) {
      // SPA history fallback for non-file routes (never fallback missing hashed assets).
      if (extname(cleanRel) && cleanRel !== 'index.html') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Asset not found')
        return
      }
      filePath = join(normalizedRoot, 'index.html')
    }

    try {
      const data = readFileSync(filePath)
      const ext = extname(filePath).toLowerCase()
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'
      const isIndex = filePath === join(normalizedRoot, 'index.html')
      if (isIndex) {
        res.setHeader('Content-Security-Policy', SPA_CSP)
        res.setHeader('Cache-Control', 'no-cache')
      } else if (cleanRel.startsWith('assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
      } else {
        res.setHeader('Cache-Control', 'public, max-age=300')
      }
      res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': data.length })
      if (req.method === 'HEAD') res.end()
      else res.end(data)
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Failed to read static asset')
    }
  }

  private async routeApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    allowedOrigin?: string,
  ): Promise<void> {
    const method = req.method ?? 'GET'
    const restPath = url.pathname.slice(MOBILE_GATEWAY_API_PREFIX.length) || '/'
    const segments = restPath.split('/').filter(Boolean).map(decodeSegment)
    const remoteIp = normalizeRemoteIp(req.socket.remoteAddress)

    // --- Unauthenticated routes (liveness & pairing) ---
    if (method === 'GET' && segments.length === 1 && segments[0] === 'health') {
      sendJson(res, 200, {
        ok: true,
        data: {
          hostId: this.ports.auth.hostId,
          hostName: this.ports.auth.hostName,
          hostFingerprint: this.ports.auth.hostFingerprint,
          appVersion: this.ports.appVersion,
        },
      }, allowedOrigin)
      return
    }

    if (method === 'POST' && segments.length === 2 && segments[0] === 'pair' && segments[1] === 'exchange') {
      const body = mobilePairExchangeRequestSchema.parse(await readJsonBody(req))
      const outcome = this.ports.auth.exchangePairingCode({
        code: body.code,
        deviceName: body.deviceName,
        platform: body.platform,
        appVersion: body.appVersion,
        remoteIp,
      })
      if (outcome.kind === 'rate_limited') {
        throw new HttpRouteError(429, 'E_BUSY', '配对尝试过于频繁，请 1 分钟后再试。')
      }
      if (outcome.kind === 'invalid') {
        this.ports.onStateChanged?.()
        throw new HttpRouteError(401, 'E_UNAUTHORIZED', outcome.burned ? '配对码错误次数过多已自动作废，请在桌面重新生成二维码。' : '配对码无效或已过期。')
      }
      this.ports.onStateChanged?.()
      if (outcome.kind === 'pending_approval') {
        sendJson(res, 200, {
          ok: true,
          data: {
            status: 'pending_approval',
            requestId: outcome.requestId,
            shortCode: outcome.shortCode,
            expiresAt: outcome.expiresAt,
          },
        }, allowedOrigin)
        return
      }
      const host = await this.buildHostInfo()
      const device = this.ports.auth.toPublicDevice(
        outcome.device,
        this.ports.streamHub.connectionCountForDevice(outcome.device.deviceId),
      )
      sendJson(res, 200, {
        ok: true,
        data: {
          status: 'paired',
          deviceToken: outcome.deviceToken,
          device,
          host,
        },
      }, allowedOrigin)
      return
    }

    if (method === 'GET' && segments.length === 3 && segments[0] === 'pair' && segments[1] === 'status') {
      const requestId = segments[2]
      const poll = this.ports.auth.pollPendingPairing(requestId)
      if (poll.status === 'approved') {
        const host = await this.buildHostInfo()
        const device = this.ports.auth.toPublicDevice(
          poll.device,
          this.ports.streamHub.connectionCountForDevice(poll.device.deviceId),
        )
        this.ports.onStateChanged?.()
        sendJson(res, 200, {
          ok: true,
          data: {
            status: 'approved',
            deviceToken: poll.deviceToken,
            device,
            host,
          },
        }, allowedOrigin)
        return
      }
      sendJson(res, 200, { ok: true, data: poll }, allowedOrigin)
      return
    }

    // --- Authenticated routes (Bearer deviceToken required) ---
    const device = this.ports.auth.authenticateBearer(req.headers.authorization, remoteIp)
    if (!device) {
      throw new HttpRouteError(401, 'E_UNAUTHORIZED', '设备未授权或凭据已被吊销，请重新扫码配对。')
    }

    if (method === 'POST' && segments.length === 1 && segments[0] === 'ws-ticket') {
      const ticket = this.ports.auth.issueWsTicket(device.deviceId)
      sendJson(res, 200, { ok: true, data: ticket }, allowedOrigin)
      return
    }

    if (method === 'GET' && segments.length === 1 && segments[0] === 'host') {
      sendJson(res, 200, { ok: true, data: await this.buildHostInfo() }, allowedOrigin)
      return
    }

    if (method === 'GET' && segments.length === 1 && segments[0] === 'projects') {
      sendJson(res, 200, { ok: true, data: { projects: this.ports.conversation.listProjects() } }, allowedOrigin)
      return
    }

    if (method === 'GET' && segments.length === 1 && segments[0] === 'drivers') {
      const projectId = url.searchParams.get('projectId') || undefined
      sendJson(res, 200, { ok: true, data: { drivers: this.ports.conversation.listDrivers(projectId) } }, allowedOrigin)
      return
    }

    if (method === 'GET' && segments.length === 2 && segments[0] === 'drivers') {
      const instanceId = segments[1]
      const projectId = url.searchParams.get('projectId') || undefined
      const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true'
      const descriptor = await this.ports.conversation.describeDriver(instanceId, projectId, refresh)
      sendJson(res, 200, { ok: true, data: { instanceId, descriptor } }, allowedOrigin)
      return
    }

    if (method === 'GET' && segments.length === 1 && segments[0] === 'threads') {
      const projectId = url.searchParams.get('projectId') || undefined
      const rawFilter = url.searchParams.get('filter')
      const filter = rawFilter ? mobileThreadFilterSchema.parse(rawFilter) : undefined
      const q = url.searchParams.get('q')?.trim() || undefined
      const archived = url.searchParams.get('archived') === '1' || url.searchParams.get('archived') === 'true'
      const list = this.ports.conversation.listAllThreads({ projectId, filter, q, archived })
      sendJson(res, 200, { ok: true, data: list }, allowedOrigin)
      return
    }

    if (method === 'POST' && segments.length === 1 && segments[0] === 'threads') {
      const input = mobileCreateThreadRequestSchema.parse(await readJsonBody(req))
      const created = this.ports.conversation.createThread(input)
      this.ports.streamHub.notifyInboxChanged('thread.created')
      sendJson(res, 200, { ok: true, data: created }, allowedOrigin)
      return
    }

    if (segments[0] === 'threads' && segments.length >= 2) {
      const threadId = segments[1]
      if (method === 'GET' && segments.length === 2) {
        const detail = this.ports.conversation.readThread(threadId)
        if (!detail) throw new HttpRouteError(404, 'E_NOT_FOUND', '会话不存在或已删除。')
        sendJson(res, 200, { ok: true, data: detail }, allowedOrigin)
        return
      }
      if (method === 'GET' && segments.length === 3 && segments[2] === 'history') {
        const beforeRunOrdinal = Number(url.searchParams.get('beforeRunOrdinal'))
        const storageId = url.searchParams.get('storageId') ?? ''
        const limitRaw = url.searchParams.get('limit')
        const limit = limitRaw ? Number(limitRaw) : undefined
        if (!Number.isSafeInteger(beforeRunOrdinal) || beforeRunOrdinal <= 0 || !storageId) {
          throw new HttpRouteError(400, 'E_INVALID_ARG', '缺少有效的历史分页游标参数。')
        }
        const page = this.ports.conversation.readHistory(
          threadId,
          { storageId, threadId, beforeRunOrdinal },
          Number.isSafeInteger(limit) ? limit : undefined,
        )
        if (!page) throw new HttpRouteError(404, 'E_NOT_FOUND', '会话不存在或已删除。')
        sendJson(res, 200, { ok: true, data: page }, allowedOrigin)
        return
      }
      if (method === 'GET' && segments.length === 3 && segments[2] === 'events') {
        const sequence = Number(url.searchParams.get('sequence') ?? '0')
        const storageId = url.searchParams.get('storageId') ?? ''
        const limitRaw = url.searchParams.get('limit')
        const limit = limitRaw ? Number(limitRaw) : undefined
        if (!Number.isSafeInteger(sequence) || sequence < 0) {
          throw new HttpRouteError(400, 'E_INVALID_ARG', '事件游标 sequence 参数无效。')
        }
        const page = this.ports.conversation.readEventDelta(
          threadId,
          { storageId, threadId, sequence },
          Number.isSafeInteger(limit) ? limit : undefined,
        )
        if (!page) throw new HttpRouteError(404, 'E_NOT_FOUND', '会话不存在或已删除。')
        const payload: MobileThreadEventsResponse = page
        sendJson(res, 200, { ok: true, data: payload }, allowedOrigin)
        return
      }
      if (method === 'GET' && segments.length === 3 && segments[2] === 'diff') {
        const runId = url.searchParams.get('runId') ?? ''
        if (!runId) throw new HttpRouteError(400, 'E_INVALID_ARG', '缺少 runId 参数。')
        const fromPhaseRaw = url.searchParams.get('fromPhase')
        const toPhaseRaw = url.searchParams.get('toPhase')
        const ignoreWhitespace = url.searchParams.get('ignoreWhitespace') === '1' || url.searchParams.get('ignoreWhitespace') === 'true'
        const fromPhase = fromPhaseRaw === 'before' || fromPhaseRaw === 'after' ? fromPhaseRaw : undefined
        const toPhase = toPhaseRaw === 'before' || toPhaseRaw === 'after' || toPhaseRaw === 'workspace' ? toPhaseRaw : undefined
        const diff = await this.ports.conversation.readCheckpointDiff(threadId, {
          runId,
          fromPhase,
          toPhase,
          ignoreWhitespace,
        })
        sendJson(res, 200, { ok: true, data: diff }, allowedOrigin)
        return
      }
      if (method === 'POST' && segments.length === 3 && segments[2] === 'commands') {
        const rawBody = await readJsonBody(req)
        const command = rawBody && typeof rawBody === 'object' && 'command' in rawBody
          ? (rawBody as { command: unknown }).command
          : undefined
        if (!command || typeof command !== 'object') {
          throw new HttpRouteError(400, 'E_INVALID_ARG', '缺少 command 字段。')
        }
        const receipt = await this.ports.conversation.applyCommand(threadId, command as never)
        this.ports.streamHub.notifyInboxChanged('command')
        sendJson(res, 200, { ok: true, data: { receipt } }, allowedOrigin)
        return
      }
    }

    if (method === 'GET' && segments.length === 1 && segments[0] === 'approvals') {
      sendJson(res, 200, { ok: true, data: this.ports.conversation.listAllPendingRequests() }, allowedOrigin)
      return
    }

    if (method === 'GET' && segments.length === 1 && segments[0] === 'tasks') {
      const projectId = url.searchParams.get('projectId') || undefined
      const target = this.resolveTasksProject(projectId)
      if (!target) {
        sendJson(res, 200, { ok: true, data: { projectId: null, projectName: null, tasks: [], todos: [] } }, allowedOrigin)
        return
      }
      const snapshot = scanProject(target.cwd)
      const mapTask = (t: (typeof snapshot.tasks)[number]): MobileTaskSummary => ({
        dirName: t.dirName,
        title: t.record?.title ?? t.dirName,
        status: t.record?.status ?? 'planning',
        priority: t.record?.priority ?? 'P2',
        assignee: t.record?.assignee ?? '',
        branch: t.record?.branch ?? null,
        phase: t.phase,
        archived: Boolean(t.archived),
        ...(t.jiraKey ? { jiraKey: t.jiraKey } : {}),
        projectId: target.projectId,
        projectName: target.name,
        cwd: target.cwd,
        updatedAt: t.taskJsonMtime,
      })
      const tasks = [...snapshot.tasks.map(mapTask), ...snapshot.archived.slice(0, 30).map(mapTask)]
      const todos: MobileTodoItem[] = listTodos(target.cwd).map(item => ({
        ...item,
        projectId: target.projectId,
        projectName: target.name,
      }))
      sendJson(res, 200, {
        ok: true,
        data: {
          projectId: target.projectId,
          projectName: target.name,
          tasks,
          todos,
        },
      }, allowedOrigin)
      return
    }

    if (method === 'POST' && segments.length === 1 && segments[0] === 'todos') {
      const input = mobileTodoCreateRequestSchema.parse(await readJsonBody(req))
      const target = this.resolveTasksProject(input.projectId)
      if (!target) throw new HttpRouteError(404, 'E_NO_PROJECT', '未找到可用的本地工程目录。')
      const saved = saveTodo(target.cwd, {
        id: input.id,
        title: input.title,
        description: input.description,
        priority: input.priority ?? 'P2',
        status: input.status ?? 'pending',
        source: 'manual',
      })
      sendJson(res, 200, {
        ok: true,
        data: {
          todo: { ...saved, projectId: target.projectId, projectName: target.name } satisfies MobileTodoItem,
        },
      }, allowedOrigin)
      return
    }

    if (method === 'PATCH' && segments.length === 2 && segments[0] === 'todos') {
      const todoId = segments[1]
      const patch = mobileTodoPatchRequestSchema.parse(await readJsonBody(req))
      const target = this.resolveTasksProject(patch.projectId)
      if (!target) throw new HttpRouteError(404, 'E_NO_PROJECT', '未找到可用的本地工程目录。')
      const existing = listTodos(target.cwd).find(item => item.id === todoId)
      if (!existing) throw new HttpRouteError(404, 'E_NOT_FOUND', '待办事项不存在。')
      const saved = saveTodo(target.cwd, {
        id: existing.id,
        title: patch.title ?? existing.title,
        description: patch.description ?? existing.description,
        priority: patch.priority ?? existing.priority,
        status: patch.status ?? existing.status,
        source: existing.source,
        jiraKey: existing.jiraKey,
        jiraUrl: existing.jiraUrl,
      })
      sendJson(res, 200, {
        ok: true,
        data: {
          todo: { ...saved, projectId: target.projectId, projectName: target.name } satisfies MobileTodoItem,
        },
      }, allowedOrigin)
      return
    }

    if (method === 'GET' && segments.length === 2 && segments[0] === 'devices' && segments[1] === 'self') {
      const publicDevice = this.ports.auth.toPublicDevice(
        device,
        this.ports.streamHub.connectionCountForDevice(device.deviceId),
      )
      sendJson(res, 200, {
        ok: true,
        data: {
          device: publicDevice,
          host: await this.buildHostInfo(),
        },
      }, allowedOrigin)
      return
    }

    if (method === 'POST' && segments.length === 3 && segments[0] === 'devices' && segments[1] === 'self' && segments[2] === 'disconnect') {
      this.ports.auth.revokeDevice(device.deviceId)
      this.ports.streamHub.revokeDevice(device.deviceId, 'Disconnected by mobile device')
      this.ports.onStateChanged?.()
      sendJson(res, 200, { ok: true, data: { disconnected: true } }, allowedOrigin)
      return
    }

    throw new HttpRouteError(404, 'E_NOT_FOUND', `未知移动网关接口：${method} ${url.pathname}`)
  }

  private resolveTasksProject(projectId?: string) {
    const projects = this.ports.conversation.listProjects()
    if (projectId) {
      return projects.find(p => p.projectId === projectId) ?? null
    }
    return projects.find(p => p.source === 'code' && p.isActive)
      ?? projects.find(p => p.source === 'code' && p.hasTrellis)
      ?? projects.find(p => p.source === 'code')
      ?? projects[0]
      ?? null
  }
}

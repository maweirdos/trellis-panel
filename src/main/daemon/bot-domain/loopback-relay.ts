import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { BotRelayStatus } from '../../../shared/bot-domain'

const MAX_BODY_BYTES = 64 * 1024
const MAX_RESPONSE_BYTES = 128 * 1024

export class RelayRedirectBlockedError extends Error {
  readonly code = 'RELAY_REDIRECT_BLOCKED'
  constructor(status: number) {
    super(`Loopback relay refused ${status} redirect to prevent credential leakage.`)
  }
}

interface RelayTokenEntry {
  readonly token: string
  readonly botId: string
  readonly allowedActions: Set<string>
  readonly expiresAtMs: number
  revoked: boolean
}

export type RelayActionContext = {
  readonly botId: string
  readonly action: string
  readonly params: Record<string, unknown>
  readonly fetchNoRedirect: (url: string, init?: RequestInit) => Promise<Response>
}

export type RelayActionHandler = (ctx: RelayActionContext) => Promise<unknown> | unknown

function sameToken(supplied: string, expected: string): boolean {
  const a = Buffer.from(supplied, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(text)
}

async function readJsonBody(req: IncomingMessage): Promise<{ action: string; params: Record<string, unknown> }> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > MAX_BODY_BYTES) throw new Error('PAYLOAD_TOO_LARGE')
    chunks.push(buf)
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { action?: unknown; params?: unknown }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.action !== 'string' || !parsed.action.trim()) {
    throw new Error('INVALID_ACTION')
  }
  const params = parsed.params && typeof parsed.params === 'object' && !Array.isArray(parsed.params)
    ? parsed.params as Record<string, unknown>
    : {}
  return { action: parsed.action.trim(), params }
}

/** 强制拒绝 3xx 重定向的只读外发请求封装 */
export async function fetchWithNoRedirect(url: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(url, { ...init, redirect: 'manual' })
  if (response.status >= 300 && response.status < 400) {
    throw new RelayRedirectBlockedError(response.status)
  }
  return response
}

/**
 * 进程内本地环回只读代理（仅监听 127.0.0.1:0，不落盘接入文件）。
 * 真密钥留在 Daemon 进程内存内，支持按令牌白名单与瞬时撤权。
 */
export class DaemonBotRelayServer {
  private server: Server | null = null
  private listenUrl: string | null = null
  private closed = false
  private readonly tokens = new Map<string, RelayTokenEntry>()
  private readonly handlers = new Map<string, RelayActionHandler>()

  constructor() {
    this.handlers.set('health', ({ botId }) => ({ ok: true, botId, at: new Date().toISOString() }))
  }

  registerActionHandler(action: string, handler: RelayActionHandler): void {
    this.handlers.set(action, handler)
  }

  async start(): Promise<string> {
    if (this.closed) throw new Error('Relay server is closed.')
    if (this.listenUrl) return this.listenUrl
    const server = createServer((req, res) => { void this.handleRequest(req, res) })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
      server.close()
      throw new Error('Failed to bind loopback relay address.')
    }
    this.server = server
    this.listenUrl = `http://127.0.0.1:${address.port}`
    return this.listenUrl
  }

  issueToken(input: { botId: string; allowedActions: readonly string[]; ttlMs: number }): {
    token: string; listenUrl: string; expiresAt: string
  } {
    if (this.closed || !this.listenUrl) {
      throw new Error('Loopback relay server is not running.')
    }
    const now = Date.now()
    for (const [key, item] of this.tokens) {
      if (item.revoked || item.expiresAtMs <= now) this.tokens.delete(key)
    }
    const token = randomBytes(24).toString('hex')
    const expiresAtMs = now + input.ttlMs
    this.tokens.set(token, {
      token,
      botId: input.botId,
      allowedActions: new Set(input.allowedActions),
      expiresAtMs,
      revoked: false,
    })
    return { token, listenUrl: this.listenUrl, expiresAt: new Date(expiresAtMs).toISOString() }
  }

  revoke(token?: string): number {
    if (!token) return this.revokeAll()
    let revoked = 0
    for (const entry of this.tokens.values()) {
      if (!entry.revoked && sameToken(token, entry.token)) {
        entry.revoked = true
        this.tokens.delete(entry.token)
        revoked++
      }
    }
    return revoked
  }

  revokeAll(): number {
    let count = 0
    for (const entry of this.tokens.values()) {
      if (!entry.revoked) { entry.revoked = true; count++ }
    }
    this.tokens.clear()
    return count
  }

  status(): BotRelayStatus {
    const now = Date.now()
    let activeTokens = 0
    for (const entry of this.tokens.values()) {
      if (!entry.revoked && entry.expiresAtMs > now) activeTokens++
    }
    return {
      running: Boolean(this.server && !this.closed && this.listenUrl),
      listenUrl: this.listenUrl,
      activeTokens,
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.revokeAll()
    const current = this.server
    this.server = null
    this.listenUrl = null
    if (!current) return
    current.closeAllConnections?.()
    await new Promise<void>((resolve) => {
      current.close(() => resolve())
    })
  }

  private findAuthorizedEntry(authHeader: string | undefined): RelayTokenEntry | null {
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null
    const supplied = authHeader.slice(7).trim()
    if (!supplied) return null
    const now = Date.now()
    for (const entry of this.tokens.values()) {
      if (sameToken(supplied, entry.token)) {
        if (entry.revoked || entry.expiresAtMs <= now) {
          this.tokens.delete(entry.token)
          return null
        }
        return entry
      }
    }
    return null
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.closed) { sendJson(res, 503, { ok: false, error: 'Relay closed' }); return }
    if (req.method !== 'POST' || req.url !== '/relay/invoke') {
      sendJson(res, 404, { ok: false, error: 'Not found' })
      return
    }
    const entry = this.findAuthorizedEntry(req.headers.authorization)
    if (!entry) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized or revoked token' })
      return
    }
    let payload: { action: string; params: Record<string, unknown> }
    try {
      payload = await readJsonBody(req)
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === 'PAYLOAD_TOO_LARGE'
      sendJson(res, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'Payload too large' : 'Invalid JSON request' })
      return
    }
    if (!entry.allowedActions.has(payload.action)) {
      sendJson(res, 403, { ok: false, error: `Action '${payload.action}' is outside token allowlist` })
      return
    }
    const handler = this.handlers.get(payload.action)
    if (!handler) {
      sendJson(res, 404, { ok: false, error: `No relay handler registered for '${payload.action}'` })
      return
    }
    try {
      const result = await handler({
        botId: entry.botId,
        action: payload.action,
        params: payload.params,
        fetchNoRedirect: fetchWithNoRedirect,
      })
      if (result && typeof result === 'object' && 'upstreamStatus' in result) {
        const status = Number((result as { upstreamStatus?: unknown }).upstreamStatus)
        if (status >= 300 && status < 400) throw new RelayRedirectBlockedError(status)
      }
      const rawJson = JSON.stringify(result ?? null)
      if (Buffer.byteLength(rawJson, 'utf8') > MAX_RESPONSE_BYTES) {
        const clipped = Buffer.from(rawJson, 'utf8').subarray(0, MAX_RESPONSE_BYTES - 512).toString('utf8')
        sendJson(res, 200, { ok: true, truncated: true, preview: clipped })
        return
      }
      sendJson(res, 200, { ok: true, truncated: false, data: result ?? null })
    } catch (error) {
      if (error instanceof RelayRedirectBlockedError) {
        sendJson(res, 502, { ok: false, code: error.code, error: error.message })
        return
      }
      sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : 'Relay invocation failed' })
    }
  }
}

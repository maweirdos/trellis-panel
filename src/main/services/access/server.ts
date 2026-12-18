/**
 * crux Access Protocol (TPAP) v1 —— 本地控制面。
 *
 * 设计要点（详见 docs/access-protocol.md）：
 * 1. 仅环回：listen('127.0.0.1') 硬编码，不提供任何局域网开关。
 * 2. Bearer token：全部路由先过鉴权，失败 401。
 * 3. confirm 门槛：变更类操作（mutating）请求体必须 confirm:true，否则 422。
 * 4. 幂等：变更操作支持 requestId，重复请求返回首次结果，不产生二次变更。
 * 5. 游标事件：events 路由凭 {epoch,seq} 游标增量拉取，跨重启/丢区间返回 reset。
 * 6. 复用同一实现：工具调用与面板内 gateway:testTool 走同一 GatewayManager.executeTool，
 *    不另建第二套权限/持久化逻辑。
 *
 * Clean-room 声明：本协议为独立设计，未复制任何第三方代码或文档原文。
 */
import { createHash } from 'node:crypto'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { app } from 'electron'
import { listSessions, openSession } from '@main/services/chat-store'
import { GatewayManager } from '@main/services/gateway/manager'
import { getSettings } from '@main/services/store'
import type { withDesktopTeamService } from '@main/services/team-desktop'
import { getSnapshot } from '@main/state'
import { ApplicationAccessRoutes } from './app-routes'
import { EditorTaskMcpBridge } from './editor-task-mcp'
import { writeAccessEndpoint } from './endpoint'
import { accessEventLog, type Cursor } from './event-log'
import { IdempotencyCache } from './idempotency'
import { getAccessToken, issueClientToken, revokeClientToken, rotateAccessToken, verifyToken } from './token'

const PROTOCOL_VERSION = 'tpap/1'
const MAX_BODY_BYTES = 1024 * 1024

class AccessRequestError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) { super(message) }
}

interface AccessMeta {
  running: boolean
  port: number | null
  enabled: boolean
  error?: string
}

class AccessServer {
  private server: Server | null = null
  private port: number | null = null
  private idempotency = new IdempotencyCache()
  private lastError: string | undefined
  private applications = new ApplicationAccessRoutes()
  private readonly editorTaskMcp = new EditorTaskMcpBridge()

  configureEditorTaskMcp(withService: typeof withDesktopTeamService): void { this.editorTaskMcp.configure(withService) }

  status(): AccessMeta {
    return { running: this.server?.listening === true, port: this.server?.listening ? this.port : null, enabled: !!getSettings().access?.enabled, ...(this.lastError ? { error: this.lastError } : {}) }
  }

  /** 面板内 IPC 与启动流程统一入口：按 settings 同步启停 */
  syncFromSettings(): void {
    const cfg = getSettings().access
    if (cfg?.enabled) {
      if (this.server && this.port === cfg.port) return
      this.stop()
      this.start(cfg.port)
    } else {
      this.stop()
    }
  }

  private start(port: number): void {
    try { getAccessToken() }
    catch {
      this.lastError = '本地接入凭据不可用，请检查系统凭据保护和数据目录权限'
      this.publishEndpoint()
      return
    }
    const server = createServer((req, res) => {
      void this.route(req, res)
    })
    this.server = server
    this.port = port
    this.lastError = undefined
    server.once('error', () => {
      if (this.server === server) {
        this.lastError = '本地接入服务启动失败，请检查端口和本地数据目录权限'
        this.stop()
      }
    })
    // 安全底线：无条件环回绑定
    server.listen(port, '127.0.0.1', () => {
      if (this.server !== server) { server.close(); return }
      const address = server.address()
      this.port = typeof address === 'object' && address ? address.port : port
      try { issueClientToken() }
      catch {
        this.lastError = '无法建立本地客户端凭据，请检查应用数据目录'
        this.stop()
        return
      }
      this.publishEndpoint()
    })
  }

  stop(): void {
    revokeClientToken()
    if (this.server) {
      this.server.close()
      this.server = null
      this.port = null
    }
    this.editorTaskMcp.close()
    this.publishEndpoint()
  }

  private publishEndpoint(): void {
    const state = this.status()
    try { writeAccessEndpoint(state.running, state.port, state.enabled) }
    catch { this.lastError = '接入信息未能保存，请检查本地数据目录权限' }
  }

  /* ---------------- routing ---------------- */

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (!this.authorize(req, url.pathname)) {
        return this.json(res, 401, { ok: false, error: { code: 'E_UNAUTHORIZED', message: '缺少或无效的 Bearer token' } })
      }
      const segments = url.pathname.split('/').filter(Boolean)
      if (segments[0] !== 'tpap' || segments[1] !== 'v1') {
        return this.json(res, 404, { ok: false, error: { code: 'E_NOT_FOUND', message: '未知路径' } })
      }
      const op = segments.slice(2).join('/')

      if (op === 'mcp') {
        const authorization = req.headers.authorization ?? ''
        const mcpSession = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].slice(0, 200) : ''
        const sessionKey = createHash('sha256').update(`${authorization}\0${mcpSession}`, 'utf8').digest('hex')
        await this.editorTaskMcp.handle(req, res, sessionKey)
        return
      }

      if (segments[2] === 'apps') {
        const reply = await this.applications.route(req.method ?? '', segments.slice(3).join('/'), url, () => this.readBody(req))
        return this.json(res, reply.status, reply.payload)
      }

      switch (`${req.method} /${op}`) {
        case 'GET /host':
          return this.json(res, 200, { ok: true, data: this.hostInfo(), cursor: accessEventLog.latest() })
        case 'GET /session':
          return this.json(res, 200, { ok: true, data: getSnapshot(), cursor: accessEventLog.latest() })
        case 'GET /events':
          return this.json(res, 200, { ok: true, ...accessEventLog.since(this.parseCursor(url.searchParams.get('cursor'))) })
        case 'GET /tools': {
          // deferred 模式（roadmap #6）：仅暴露 tool_search 元工具，按需检索激活
          const mode = url.searchParams.get('mode')
          if (mode === 'deferred') {
            return this.json(res, 200, { ok: true, data: GatewayManager.getDeferredCatalog() })
          }
          return this.json(res, 200, { ok: true, data: GatewayManager.getStandardTools() })
        }
        case 'GET /chat/sessions':
          // 对话只读面（roadmap #8）：复用 chat-store 单一实现，恒只读
          return this.json(res, 200, { ok: true, data: listSessions(app), cursor: accessEventLog.latest() })
        case 'GET /chat/session': {
          const id = url.searchParams.get('id') ?? ''
          const session = openSession(app, id)
          if (!session) {
            return this.json(res, 404, { ok: false, error: { code: 'E_NOT_FOUND', message: '会话不存在' } })
          }
          return this.json(res, 200, { ok: true, data: session, cursor: accessEventLog.latest() })
        }
        case 'POST /tool_search': {
          // tool_search 元工具执行（只读，不进 confirm 门槛）
          const body = await this.readBody(req)
          const matches = GatewayManager.searchTools(String(body.query ?? ''))
          return this.json(res, 200, { ok: true, data: matches })
        }
        case 'POST /spec/read':
        case 'POST /task/read': {
          const body = await this.readBody(req)
          const tool = op === 'spec/read' ? 'crux_get_spec' : 'crux_get_task'
          const args = op === 'spec/read' ? { name: body.name } : { taskDir: body.taskDir }
          const result = await GatewayManager.executeTool(tool, args, getSnapshot()?.meta.root ?? '')
          return this.json(res, result.ok ? 200 : 502, { ...result })
        }
        case 'POST /tools/call': {
          const body = await this.readBody(req)
          if (!this.ensureConfirmed(res, body)) return
          const requestId = this.requestIdOf(body)
          if (this.idempotency.has(requestId)) {
            return this.json(res, 200, { ok: true, data: this.idempotency.peek(requestId), idempotentReplay: true })
          }
          const result = await GatewayManager.executeTool(String(body.toolName ?? ''), (body.args ?? {}) as Record<string, unknown>, getSnapshot()?.meta.root ?? '')
          this.idempotency.put(requestId, result)
          accessEventLog.append('access.mutated', { op: 'tools/call', toolName: String(body.toolName ?? ''), ok: result.ok })
          return this.json(res, result.ok ? 200 : 502, { ...result })
        }
        case 'POST /token/rotate': {
          const body = await this.readBody(req)
          if (!this.ensureConfirmed(res, body)) return
          const requestId = this.requestIdOf(body)
          if (this.idempotency.has(requestId)) {
            return this.json(res, 200, { ok: true, data: { rotated: true }, idempotentReplay: true })
          }
          rotateAccessToken()
          this.idempotency.put(requestId, { rotated: true })
          accessEventLog.append('access.mutated', { op: 'token/rotate' })
          return this.json(res, 200, { ok: true, data: { rotated: true } })
        }
        default:
          return this.json(res, 404, { ok: false, error: { code: 'E_NOT_FOUND', message: '未知操作' } })
      }
    } catch (error) {
      const known = error instanceof AccessRequestError
      this.json(res, known ? error.status : 500, { ok: false, error: { code: known ? error.code : 'E_UNKNOWN', message: known ? error.message : '接入请求未完成，请检查面板中的实际状态' } })
    }
  }

  private hostInfo() {
    const snap = getSnapshot()
    return {
      name: 'crux',
      protocol: PROTOCOL_VERSION,
      project: snap ? { name: snap.meta.name, root: snap.meta.root } : null,
      capabilities: ['session.read', 'events.pull', 'tools.list', 'tools.deferred', 'tools.call', 'tool_search', 'spec.read', 'task.read', 'token.rotate', 'chat.read', 'apps.read', 'apps.start', 'apps.stop', 'apps.restart', 'apps.logs', 'editor-task-mcp'],
      editorTaskMcp: { transport: 'streamable-http', path: '/tpap/v1/mcp', authentication: 'same-bearer', guiSelection: 'captured-on-first-request' }
    }
  }

  private authorize(req: IncomingMessage, pathname: string): boolean {
    const header = req.headers.authorization ?? ''
    const match = /^Bearer\s+(.+)$/i.exec(header)
    return verifyToken(match?.[1]?.trim(), pathname === '/tpap/v1/mcp' || pathname.startsWith('/tpap/v1/apps/'))
  }

  /** confirm 门槛：变更操作缺 confirm:true 时直接 422 拒绝（未执行任何变更） */
  private ensureConfirmed(res: ServerResponse, body: Record<string, unknown>): boolean {
    if (body.confirm === true) return true
    this.json(res, 422, { ok: false, error: { code: 'E_DENIED', message: '变更操作必须显式携带 confirm: true' } })
    return false
  }

  private requestIdOf(body: Record<string, unknown>): string {
    const raw = typeof body.requestId === 'string' && body.requestId ? body.requestId : `auto-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    return raw.slice(0, 64)
  }

  private async readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > MAX_BODY_BYTES) throw new AccessRequestError('E_INVALID_ARG', 413, '请求体超过 1MB')
      chunks.push(chunk as Buffer)
    }
    const raw = Buffer.concat(chunks).toString('utf-8').trim()
    if (!raw) return {}
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { throw new AccessRequestError('E_INVALID_ARG', 422, '请求体不是有效 JSON') }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new AccessRequestError('E_INVALID_ARG', 422, '请求体必须为 JSON 对象')
    return parsed as Record<string, unknown>
  }

  private parseCursor(raw: string | null): Cursor | null {
    if (!raw) return null
    const [epoch, seqRaw] = raw.split(':')
    const seq = Number(seqRaw)
    if (!epoch || !Number.isFinite(seq)) return null
    return { epoch, seq }
  }

  private json(res: ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(payload))
  }
}

export const accessServer = new AccessServer()

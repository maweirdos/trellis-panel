import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { McpServer as McpServerInstance } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { StreamableHTTPServerTransport as StreamableHTTPServerTransportInstance } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import type { SessionParams, ToolCallResult } from '@open-artifact/protocol'

type ArtifactMcpSdk = {
  readonly McpServer: typeof import('@modelcontextprotocol/sdk/server/mcp.js').McpServer
  readonly StreamableHTTPServerTransport: typeof import('@modelcontextprotocol/sdk/server/streamableHttp.js').StreamableHTTPServerTransport
}
let artifactMcpSdkPromise: Promise<ArtifactMcpSdk> | undefined
function loadArtifactMcpSdk(): Promise<ArtifactMcpSdk> {
  if (!artifactMcpSdkPromise) {
    artifactMcpSdkPromise = Promise.all([
      import('@modelcontextprotocol/sdk/server/mcp.js'),
      import('@modelcontextprotocol/sdk/server/streamableHttp.js')
    ]).then(([mcp, http]) => ({
      McpServer: mcp.McpServer,
      StreamableHTTPServerTransport: http.StreamableHTTPServerTransport
    })).catch((error) => {
      artifactMcpSdkPromise = undefined
      throw error
    })
  }
  return artifactMcpSdkPromise
}

const MAX_BODY_BYTES = 4 * 1024 * 1024
const MAX_REQUESTS = 32
const MAX_GRANTS = 32

export interface ArtifactMcpDescriptor {
  type: 'http'
  name: 'open-artifact'
  url: string
  headers: Array<{ name: 'Authorization'; value: string }>
}

export interface ArtifactMcpGrantIdentity {
  readonly threadId: string
  readonly workspace: string
}

export interface ArtifactMcpToolExecutor {
  callTool(
    toolName: 'Artifact' | 'ArtifactData' | 'ArtifactComments',
    args: Record<string, unknown>,
    caller: SessionParams
  ): Promise<ToolCallResult>
  instructions(): string
}

interface ActiveGrant {
  readonly path: string
  readonly secret: string
  readonly identity: ArtifactMcpGrantIdentity
  readonly abort: AbortController
}

const ARTIFACT_TOOL_SCHEMA = {
  action: z.enum(['quickstart', 'list', 'publish', 'read', 'open', 'call', 'adopt', 'delete', 'share']).optional()
    .describe('Artifact action to perform. Start with quickstart(intent) or publish(type_url, title, files).'),
  intent: z.string().optional().describe('What the user wants to create or edit (for quickstart).'),
  scope: z.enum(['types', 'mine', 'all']).optional(),
  type_url: z.string().optional(),
  type: z.string().optional(),
  title: z.string().optional(),
  folder: z.string().optional(),
  location: z.enum(['home', 'workspace']).optional(),
  url: z.string().optional(),
  files: z.record(z.string(), z.unknown()).optional(),
  path: z.string().optional(),
  paths: z.array(z.string()).optional(),
  query: z.string().optional(),
  limit: z.number().int().positive().optional(),
  cursor: z.string().optional(),
  if_match: z.record(z.string(), z.union([z.string(), z.null()])).optional(),
  check: z.boolean().optional(),
  capabilities: z.record(z.string(), z.unknown()).optional(),
  open: z.enum(['after_first_write', 'now', 'never']).optional(),
  related: z.boolean().optional(),
  name: z.string().optional(),
  args: z.record(z.string(), z.unknown()).optional(),
  panel: z.enum(['share', 'export']).optional()
}

const ARTIFACT_DATA_SCHEMA = {
  action: z.enum(['get', 'list', 'query', 'set', 'update', 'delete', 'str_replace', 'batch']),
  url: z.string(),
  collection: z.string().optional(),
  doc_id: z.string().optional(),
  path: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  writes: z.array(z.record(z.string(), z.unknown())).optional(),
  where: z.array(z.record(z.string(), z.unknown())).optional(),
  order_by: z.object({ field: z.string(), dir: z.enum(['asc', 'desc']).optional() }).optional(),
  limit: z.number().int().positive().optional(),
  cursor: z.string().optional(),
  if_match: z.union([z.string(), z.null()]).optional(),
  field: z.string().optional(),
  old: z.string().optional(),
  new: z.string().optional()
}

const ARTIFACT_COMMENTS_SCHEMA = {
  action: z.enum(['read', 'reply', 'resolve', 'reopen', 'wait']),
  url: z.string().optional(),
  thread_id: z.string().optional(),
  text: z.string().optional(),
  resolve: z.boolean().optional(),
  all: z.boolean().optional(),
  timeout_ms: z.number().int().positive().optional(),
  since: z.union([z.string(), z.number()]).optional(),
  acknowledge_duplicate: z.boolean().optional()
}

function replyJsonError(response: ServerResponse, status: number, message: string): void {
  if (response.headersSent || response.destroyed) return
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(status === 405 ? { Allow: 'POST' } : {})
  })
  response.end(JSON.stringify({ error: message }))
}

function formatToolResult(result: ToolCallResult): { content: Array<{ type: 'text'; text: string }>; isError?: boolean } {
  const isError = Boolean(result.error)
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    ...(isError ? { isError: true } : {})
  }
}

/**
 * Loopback-only allowlisted MCP bridge modeled after KnowledgeMcpBridge.
 * Exposes ONLY Open Artifact's three protocol tools (`Artifact`, `ArtifactData`, `ArtifactComments`)
 * bound to a verified crux conversation session and workspace directory.
 */
export class ArtifactMcpBridge {
  private server?: Server
  private starting?: Promise<void>
  private address?: string
  private readonly grants = new Map<string, ActiveGrant>()
  private readonly byThread = new Map<string, string>()
  private readonly sessionAliases = new Map<string, string>()
  private readonly secrets = new Set<string>()
  private activeRequests = 0
  private closing = false

  constructor(private readonly executor: ArtifactMcpToolExecutor) {}

  async ensureStarted(): Promise<string> {
    if (this.closing) throw new Error('Artifact MCP bridge is shutting down')
    if (this.address) return this.address
    if (!this.starting) {
      this.starting = new Promise<void>((resolveStart, rejectStart) => {
        const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
          void this.handle(req, res)
        })
        server.maxConnections = 64
        server.headersTimeout = 5000
        server.requestTimeout = 60_000
        server.keepAliveTimeout = 1000
        server.on('clientError', (_err, socket) => { socket.destroy() })
        server.once('error', rejectStart)
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address()
          if (!addr || typeof addr === 'string') {
            server.close()
            rejectStart(new Error('Artifact MCP loopback listener unavailable'))
            return
          }
          this.server = server
          this.address = `127.0.0.1:${addr.port}`
          server.unref()
          resolveStart()
        })
      }).finally(() => {
        this.starting = undefined
      })
    }
    await this.starting
    if (!this.address) throw new Error('Artifact MCP bridge failed to bind')
    return this.address
  }

  async issueForThread(identity: ArtifactMcpGrantIdentity): Promise<ArtifactMcpDescriptor> {
    const address = await this.ensureStarted()
    const existingPath = this.byThread.get(identity.threadId)
    if (existingPath) {
      const existing = this.grants.get(existingPath)
      if (existing && existing.identity.workspace === identity.workspace && !existing.abort.signal.aborted) {
        return {
          type: 'http',
          name: 'open-artifact',
          url: `http://${address}${existing.path}`,
          headers: [{ name: 'Authorization', value: `Bearer ${existing.secret}` }]
        }
      }
      this.revokeThread(identity.threadId)
    }
    if (this.grants.size >= MAX_GRANTS) {
      const oldest = this.grants.keys().next().value
      if (oldest) {
        const removed = this.grants.get(oldest)
        removed?.abort.abort()
        this.grants.delete(oldest)
        if (removed) this.byThread.delete(removed.identity.threadId)
      }
    }
    const path = `/open-artifact/mcp/${randomBytes(16).toString('hex')}`
    const secret = randomBytes(32).toString('hex')
    const grant: ActiveGrant = { path, secret, identity, abort: new AbortController() }
    this.grants.set(path, grant)
    this.byThread.set(identity.threadId, path)
    this.secrets.add(secret)
    while (this.secrets.size > 256) {
      const first = this.secrets.values().next().value
      if (!first) break
      this.secrets.delete(first)
    }
    return {
      type: 'http',
      name: 'open-artifact',
      url: `http://${address}${path}`,
      headers: [{ name: 'Authorization', value: `Bearer ${secret}` }]
    }
  }

  bindSessionAlias(aliasThreadId: string, realThreadId: string): void {
    if (!aliasThreadId || !realThreadId || aliasThreadId === realThreadId) return
    this.sessionAliases.set(aliasThreadId, realThreadId)
    const path = this.byThread.get(aliasThreadId)
    if (path && !this.byThread.has(realThreadId)) {
      this.byThread.set(realThreadId, path)
    }
  }

  private resolveSessionId(threadId: string): string {
    return this.sessionAliases.get(threadId) ?? threadId
  }

  revokeThread(threadId: string): void {
    const path = this.byThread.get(threadId)
    if (!path) return
    const grant = this.grants.get(path)
    grant?.abort.abort()
    this.grants.delete(path)
    this.byThread.delete(threadId)
    for (const [alias, real] of this.sessionAliases) {
      if (alias === threadId || real === threadId) this.sessionAliases.delete(alias)
    }
  }

  redactText(text: string): string {
    let out = text
    for (const secret of this.secrets) {
      out = out.replaceAll(secret, '[open-artifact-bridge-redacted]')
    }
    return out
  }

  private authorized(request: IncomingMessage): ActiveGrant | undefined {
    if (request.socket.remoteAddress !== '127.0.0.1' || request.headers.host !== this.address || request.headers.origin !== undefined) {
      return undefined
    }
    const headerNames = request.rawHeaders.filter((_v, idx) => idx % 2 === 0).map((n) => n.toLowerCase())
    if (headerNames.filter((n) => n === 'authorization').length !== 1 || headerNames.filter((n) => n === 'host').length !== 1) {
      return undefined
    }
    const grant = this.grants.get(request.url ?? '')
    const token = request.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
    if (!grant || !token || grant.abort.signal.aborted) return undefined
    if (!timingSafeEqual(Buffer.from(token), Buffer.from(grant.secret))) return undefined
    return grant
  }

  private createMcpServer(McpServer: ArtifactMcpSdk['McpServer'], grant: ActiveGrant): McpServerInstance {
    const server = new McpServer(
      { name: 'crux-open-artifact', version: '0.17.0' },
      { instructions: this.executor.instructions() }
    )
    const caller = (): SessionParams => ({
      session: this.resolveSessionId(grant.identity.threadId),
      workspace: grant.identity.workspace
    })
    const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }

    server.registerTool(
      'Artifact',
      {
        description: 'Create, inspect, update, call actions on, or open rich interactive Open Artifact items (docs, slides, whiteboard, design, design-system, sheets, data, motion, page). Call action="quickstart" with intent first to select the best type and reuse existing artifacts.',
        inputSchema: ARTIFACT_TOOL_SCHEMA,
        annotations
      },
      async (input) => {
        const result = await this.executor.callTool('Artifact', input as Record<string, unknown>, caller())
        return formatToolResult(result)
      }
    )

    server.registerTool(
      'ArtifactData',
      {
        description: 'Read, query, and atomically update structured live-store collections inside an Open Artifact (such as whiteboard elements, data dashboards, or motion timelines).',
        inputSchema: ARTIFACT_DATA_SCHEMA,
        annotations
      },
      async (input) => {
        const result = await this.executor.callTool('ArtifactData', input as Record<string, unknown>, caller())
        return formatToolResult(result)
      }
    )

    server.registerTool(
      'ArtifactComments',
      {
        description: 'Read, reply to, resolve, or reopen user annotations and review comments anchored to an Open Artifact.',
        inputSchema: ARTIFACT_COMMENTS_SCHEMA,
        annotations
      },
      async (input) => {
        const result = await this.executor.callTool('ArtifactComments', input as Record<string, unknown>, caller())
        return formatToolResult(result)
      }
    )

    return server
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    const grant = this.authorized(request)
    if (!grant || this.closing) { replyJsonError(response, 401, 'Unauthorized'); request.resume(); return }
    if (request.method !== 'POST') { replyJsonError(response, 405, 'Method not allowed'); request.resume(); return }
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' || request.headers['content-encoding']) {
      replyJsonError(response, 415, 'Unsupported media type')
      request.resume()
      return
    }
    if (this.activeRequests >= MAX_REQUESTS) { replyJsonError(response, 429, 'Too many requests'); request.resume(); return }
    this.activeRequests += 1
    let mcpServer: McpServerInstance | undefined
    let transport: StreamableHTTPServerTransportInstance | undefined
    try {
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of request) {
        bytes += Buffer.byteLength(chunk)
        if (bytes > MAX_BODY_BYTES) { replyJsonError(response, 413, 'Payload too large'); return }
        chunks.push(Buffer.from(chunk))
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        replyJsonError(response, 400, 'Invalid JSON-RPC payload')
        return
      }
      const { McpServer, StreamableHTTPServerTransport } = await loadArtifactMcpSdk()
      mcpServer = this.createMcpServer(McpServer, grant)
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      await mcpServer.connect(transport)
      await transport.handleRequest(request, response, body)
    } catch {
      replyJsonError(response, 400, 'Artifact MCP request failed')
    } finally {
      await mcpServer?.close().catch(() => undefined)
      await transport?.close().catch(() => undefined)
      this.activeRequests -= 1
    }
  }

  async close(): Promise<void> {
    this.closing = true
    for (const grant of this.grants.values()) grant.abort.abort()
    this.grants.clear()
    this.byThread.clear()
    this.sessionAliases.clear()
    const server = this.server
    this.server = undefined
    this.address = undefined
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  }
}

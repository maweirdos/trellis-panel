import { createHash } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { TextDecoder } from 'node:util'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 1024 * 1024
const MAX_WRITE_BUFFER_BYTES = 4 * 1024 * 1024
const MAX_CLOSE_REASON_BYTES = 123
const CLOSE_GRACE_MS = 200
const SHUTDOWN_CLOSE_GRACE_MS = 25
const HEARTBEAT_INTERVAL_MS = 20_000
const HEARTBEAT_TIMEOUT_MS = 45_000

const OPCODE_CONTINUATION = 0x0
const OPCODE_TEXT = 0x1
const OPCODE_BINARY = 0x2
const OPCODE_CLOSE = 0x8
const OPCODE_PING = 0x9
const OPCODE_PONG = 0xa

export interface WsConnection<TContext = unknown> {
  readonly id: string
  readonly context: TContext
  readonly remoteAddress: string
  readonly isOpen: boolean
  sendText(text: string): boolean
  sendJson(value: unknown): boolean
  sendPing(payload?: Buffer): boolean
  close(code?: number, reason?: string): void
  onMessage: (text: string) => void
  onClose: (code: number, reason: string) => void
}

export type WsUpgradeAuthResult<TContext> =
  | { readonly ok: true; readonly context: TContext }
  | { readonly ok: false; readonly status: number; readonly message: string }

export interface PureWsServerOptions<TContext> {
  readonly path: string
  readonly maxConnections?: number
  authenticate(req: IncomingMessage, url: URL): Promise<WsUpgradeAuthResult<TContext>> | WsUpgradeAuthResult<TContext>
  onConnection(connection: WsConnection<TContext>): void
}

function writeHttpRejection(socket: Duplex, status: number, message: string): void {
  const statusText = status === 401 ? 'Unauthorized'
    : status === 403 ? 'Forbidden'
    : status === 404 ? 'Not Found'
    : status === 429 ? 'Too Many Requests'
    : status === 503 ? 'Service Unavailable'
    : 'Bad Request'
  const body = JSON.stringify({ ok: false, error: message })
  const response = [
    `HTTP/1.1 ${status} ${statusText}`,
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    'Cache-Control: no-store',
    '',
    body,
  ].join('\r\n')
  try { socket.write(response) } catch { /* ignore */ }
  try { socket.end() } catch { /* ignore */ }
  socket.destroy()
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function truncateUtf8Bytes(text: string, maxBytes: number): Buffer {
  if (!text) return Buffer.alloc(0)
  const raw = Buffer.from(text, 'utf8')
  if (raw.length <= maxBytes) return raw
  let out = ''
  let bytes = 0
  for (const ch of text) {
    const len = Buffer.byteLength(ch, 'utf8')
    if (bytes + len > maxBytes) break
    out += ch
    bytes += len
  }
  return Buffer.from(out, 'utf8')
}

function encodeClosePayload(code: number, reason: string): Buffer {
  const reasonBytes = truncateUtf8Bytes(reason, MAX_CLOSE_REASON_BYTES)
  const buf = Buffer.allocUnsafe(2 + reasonBytes.length)
  buf.writeUInt16BE(code, 0)
  reasonBytes.copy(buf, 2)
  return buf
}

/**
 * Pure-Node RFC 6455 WebSocket server with zero external dependencies.
 * Enforces masked client frames, 1 MiB frame/message limit, fragmented text reassembly,
 * interleaved control frames, write-backpressure termination, and dead-socket pruning.
 */
export class PureWsServer<TContext = unknown> {
  private readonly connections = new Set<{
    conn: WsConnection<TContext>
    lastSeenAt: number
    terminate: () => void
    shutdownClose: (code: number, reason: string) => void
  }>()
  private readonly maxConnections: number
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private seq = 0
  private closed = false

  constructor(private readonly options: PureWsServerOptions<TContext>) {
    this.maxConnections = options.maxConnections ?? 64
  }

  attach(server: Server): void {
    server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head)
    })
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now()
      for (const entry of [...this.connections]) {
        if (!entry.conn.isOpen || now - entry.lastSeenAt > HEARTBEAT_TIMEOUT_MS) {
          entry.terminate()
          continue
        }
        entry.conn.sendPing()
      }
    }, HEARTBEAT_INTERVAL_MS)
    this.heartbeatTimer.unref()
  }

  closeAll(code = 1001, reason = 'Server shutting down'): void {
    this.closed = true
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    for (const entry of [...this.connections]) {
      entry.shutdownClose(code, reason)
    }
    this.connections.clear()
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (this.closed) {
      writeHttpRejection(socket, 503, 'Gateway is shutting down')
      return
    }
    let url: URL
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host || '127.0.0.1'}`)
    } catch {
      writeHttpRejection(socket, 400, 'Malformed request URL')
      return
    }
    if (url.pathname !== this.options.path) {
      writeHttpRejection(socket, 404, 'WebSocket path not found')
      return
    }
    const upgradeHeader = String(req.headers.upgrade ?? '').toLowerCase()
    const connectionHeader = String(req.headers.connection ?? '').toLowerCase()
    const wsVersion = String(req.headers['sec-websocket-version'] ?? '')
    const wsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : ''
    if (upgradeHeader !== 'websocket' || !connectionHeader.includes('upgrade') || wsVersion !== '13' || !wsKey) {
      writeHttpRejection(socket, 400, 'Invalid WebSocket upgrade headers')
      return
    }
    if (this.connections.size >= this.maxConnections) {
      writeHttpRejection(socket, 503, 'Too many active WebSocket connections')
      return
    }

    let authResult: WsUpgradeAuthResult<TContext>
    try {
      authResult = await this.options.authenticate(req, url)
    } catch {
      writeHttpRejection(socket, 500, 'WebSocket authentication error')
      return
    }
    if (!authResult.ok || this.closed || socket.destroyed) {
      if (!socket.destroyed) writeHttpRejection(socket, authResult.ok ? 503 : authResult.status, authResult.ok ? 'Gateway closed' : authResult.message)
      return
    }

    const accept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64')
    const handshake = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n')
    try {
      socket.write(handshake)
      if ('setNoDelay' in socket && typeof (socket as { setNoDelay?: (v: boolean) => void }).setNoDelay === 'function') {
        (socket as { setNoDelay: (v: boolean) => void }).setNoDelay(true)
      }
    } catch {
      socket.destroy()
      return
    }

    const id = `ws-${++this.seq}`
    const remoteAddress = req.socket.remoteAddress ?? ''
    const utf8 = new TextDecoder('utf-8', { fatal: true })
    let open = true
    let closingSent = false
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    let fragmentedChunks: Buffer[] | null = null
    let fragmentedBytes = 0

    const entry = {
      conn: null as unknown as WsConnection<TContext>,
      lastSeenAt: Date.now(),
      terminate: () => finish(1006, 'Heartbeat timeout', true),
      shutdownClose: (code: number, reason: string) => finish(code, reason, false, SHUTDOWN_CLOSE_GRACE_MS),
    }

    const writeRaw = (frame: Buffer): boolean => {
      if (!open || socket.destroyed) return false
      if (socket.writableLength + frame.length > MAX_WRITE_BUFFER_BYTES) {
        finish(1008, 'Slow consumer buffer limit exceeded', true)
        return false
      }
      try {
        socket.write(frame)
        return true
      } catch {
        finish(1006, 'Write failed', true)
        return false
      }
    }

    const finish = (code: number, reason: string, forceDestroy = false, graceMs = CLOSE_GRACE_MS): void => {
      if (!open) return
      open = false
      this.connections.delete(entry)
      buffer = Buffer.alloc(0)
      fragmentedChunks = null
      fragmentedBytes = 0
      if (!closingSent && !socket.destroyed && !forceDestroy) {
        closingSent = true
        try { socket.write(encodeFrame(OPCODE_CLOSE, encodeClosePayload(code, reason))) } catch { /* ignore */ }
      }
      try {
        if (forceDestroy) {
          socket.destroy()
        } else {
          socket.end()
          const destroyTimer = setTimeout(() => {
            if (!socket.destroyed) socket.destroy()
          }, graceMs)
          destroyTimer.unref()
          socket.once('close', () => clearTimeout(destroyTimer))
        }
      } catch { /* ignore */ }
      try { conn.onClose(code, reason) } catch { /* isolate listener */ }
    }

    const conn: WsConnection<TContext> = {
      id,
      context: authResult.context,
      remoteAddress,
      get isOpen() { return open && !socket.destroyed },
      sendText(text: string): boolean {
        const bytes = Buffer.from(text, 'utf8')
        return writeRaw(encodeFrame(OPCODE_TEXT, bytes))
      },
      sendJson(value: unknown): boolean {
        return conn.sendText(JSON.stringify(value))
      },
      sendPing(payload = Buffer.alloc(0)): boolean {
        return writeRaw(encodeFrame(OPCODE_PING, payload.subarray(0, 125)))
      },
      close(code = 1000, reason = ''): void {
        if (!open) return
        if (!closingSent && !socket.destroyed) {
          closingSent = true
          try { socket.write(encodeFrame(OPCODE_CLOSE, encodeClosePayload(code, reason))) } catch { /* ignore */ }
        }
        finish(code, reason, false)
      },
      onMessage: () => {},
      onClose: () => {},
    }

    entry.conn = conn
    this.connections.add(entry)

    const processBuffer = (): void => {
      while (open && buffer.length >= 2) {
        const first = buffer[0]
        const second = buffer[1]
        const fin = (first & 0x80) !== 0
        const rsv = first & 0x70
        const opcode = first & 0x0f
        const masked = (second & 0x80) !== 0
        let payloadLen = second & 0x7f
        let offset = 2

        if (rsv !== 0) {
          conn.close(1002, 'Unsupported RSV bits')
          return
        }
        if (!masked) {
          conn.close(1002, 'Client frames must be masked')
          return
        }
        const isControl = (opcode & 0x08) !== 0
        if (isControl && (!fin || payloadLen > 125)) {
          conn.close(1002, 'Invalid control frame')
          return
        }

        if (payloadLen === 126) {
          if (buffer.length < 4) return
          payloadLen = buffer.readUInt16BE(2)
          offset = 4
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return
          const bigLen = buffer.readBigUInt64BE(2)
          if (bigLen > BigInt(MAX_FRAME_BYTES)) {
            conn.close(1009, 'Frame exceeds 1 MiB limit')
            return
          }
          payloadLen = Number(bigLen)
          offset = 10
        }

        if (payloadLen > MAX_FRAME_BYTES) {
          conn.close(1009, 'Frame exceeds 1 MiB limit')
          return
        }

        const totalLen = offset + 4 + payloadLen
        if (buffer.length < totalLen) return

        const maskKey = buffer.subarray(offset, offset + 4)
        const payload = Buffer.allocUnsafe(payloadLen)
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = buffer[offset + 4 + i] ^ maskKey[i & 3]
        }
        buffer = buffer.subarray(totalLen)
        entry.lastSeenAt = Date.now()

        if (opcode === OPCODE_PING) {
          writeRaw(encodeFrame(OPCODE_PONG, payload))
          continue
        }
        if (opcode === OPCODE_PONG) {
          continue
        }
        if (opcode === OPCODE_CLOSE) {
          const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000
          const closeReason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
          if (!closingSent) {
            closingSent = true
            try { socket.write(encodeFrame(OPCODE_CLOSE, encodeClosePayload(closeCode, closeReason))) } catch { /* ignore */ }
          }
          finish(closeCode, closeReason, false)
          return
        }
        if (opcode === OPCODE_BINARY) {
          conn.close(1003, 'Binary frames are not supported')
          return
        }
        if (opcode === OPCODE_TEXT) {
          if (fragmentedChunks !== null) {
            conn.close(1002, 'Unexpected new frame during fragmented message')
            return
          }
          if (fin) {
            let text: string
            try { text = utf8.decode(payload) } catch { conn.close(1007, 'Invalid UTF-8 payload'); return }
            try { conn.onMessage(text) } catch { /* isolate handler */ }
          } else {
            fragmentedChunks = [payload]
            fragmentedBytes = payload.length
          }
          continue
        }
        if (opcode === OPCODE_CONTINUATION) {
          if (fragmentedChunks === null) {
            conn.close(1002, 'Unexpected continuation frame')
            return
          }
          fragmentedBytes += payload.length
          if (fragmentedBytes > MAX_FRAME_BYTES) {
            conn.close(1009, 'Fragmented message exceeds 1 MiB limit')
            return
          }
          fragmentedChunks.push(payload)
          if (fin) {
            const combined = Buffer.concat(fragmentedChunks, fragmentedBytes)
            fragmentedChunks = null
            fragmentedBytes = 0
            let text: string
            try { text = utf8.decode(combined) } catch { conn.close(1007, 'Invalid UTF-8 payload'); return }
            try { conn.onMessage(text) } catch { /* isolate handler */ }
          }
          continue
        }
        conn.close(1002, 'Unsupported WebSocket opcode')
        return
      }
    }

    socket.on('data', (chunk: Buffer) => {
      if (!open) return
      if (buffer.length + chunk.length > MAX_FRAME_BYTES + 64 * 1024) {
        conn.close(1009, 'Input buffer overflow')
        return
      }
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      processBuffer()
    })
    socket.on('error', () => finish(1006, 'Socket error', true))
    socket.on('close', () => finish(1006, 'Socket closed', true))

    this.options.onConnection(conn)

    if (head && head.length > 0 && open) {
      buffer = Buffer.from(head)
      processBuffer()
    }
  }
}

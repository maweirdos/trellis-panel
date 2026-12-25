import {
  MOBILE_GATEWAY_WS_PATH,
  type MobileWsClientFrame,
  type MobileWsServerFrame,
} from '@shared/mobile-gateway'
import { MobileApiRequestError, mobileApi, type SavedHost } from './client'

export type WsConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'revoked'

export interface ThreadSubscriptionTarget {
  readonly threadId: string
  readonly storageId?: string
  readonly sinceSequence: number
}

export interface MobileWsCallbacks {
  readonly onStateChange: (state: WsConnectionState) => void
  readonly onLatency: (latencyMs: number) => void
  readonly onEndpointSwitch: (nextUrl: string, latencyMs: number) => void
  readonly onFrame: (frame: MobileWsServerFrame) => void
  readonly onRevoked: (reason: string) => void
  readonly getThreadSubscription: () => ThreadSubscriptionTarget | null
}

const HEARTBEAT_INTERVAL_MS = 15_000
const PONG_TIMEOUT_MS = 5_000
const BASE_BACKOFF_MS = 500
const MAX_BACKOFF_MS = 8_000

function toWsUrl(httpBaseUrl: string, ticket: string): string {
  const origin = httpBaseUrl.replace(/\/+$/, '')
  const wsOrigin = origin.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:')
  return `${wsOrigin}${MOBILE_GATEWAY_WS_PATH}?ticket=${encodeURIComponent(ticket)}`
}

/**
 * Mobile-grade WebSocket manager engineered for iOS Safari / WKWebView & Android background kills:
 * - Short-lived 30s single-use WS ticket fetched right before each handshake
 * - 15s application-layer ping / 5s pong watchdog to detect silent zombie sockets
 * - Immediate destroy-and-reconnect on foreground resume (`forceReconnect`)
 * - Exponential backoff (500ms -> 8s) with jitter
 */
export class MobileWsManager {
  private host: SavedHost | null = null
  private ws: WebSocket | null = null
  private state: WsConnectionState = 'disconnected'
  private attempt = 0
  private generation = 0
  private reconnectTimer: number | null = null
  private pingTimer: number | null = null
  private pongTimer: number | null = null
  private subscribedThreadId: string | null = null
  private disposed = false

  constructor(private readonly callbacks: MobileWsCallbacks) {}

  private setState(next: WsConnectionState): void {
    if (this.state === next) return
    this.state = next
    this.callbacks.onStateChange(next)
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (this.pongTimer !== null) {
      window.clearTimeout(this.pongTimer)
      this.pongTimer = null
    }
  }

  private teardownSocket(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (this.pongTimer !== null) {
      window.clearTimeout(this.pongTimer)
      this.pongTimer = null
    }
    const current = this.ws
    this.ws = null
    this.subscribedThreadId = null
    if (current) {
      current.onopen = null
      current.onmessage = null
      current.onerror = null
      current.onclose = null
      try {
        if (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING) {
          current.close(1000, 'client-reset')
        }
      } catch {
        // ignore close errors on dead sockets
      }
    }
  }

  setHost(host: SavedHost | null): void {
    const prevKey = this.host ? `${this.host.hostId}:${this.host.deviceToken}` : null
    const nextKey = host ? `${host.hostId}:${host.deviceToken}` : null
    this.host = host
    if (!host) {
      this.generation += 1
      this.clearTimers()
      this.teardownSocket()
      this.attempt = 0
      this.setState('disconnected')
      return
    }
    if (prevKey !== nextKey || this.state === 'disconnected' || this.state === 'revoked') {
      this.forceReconnect()
    }
  }

  forceReconnect(): void {
    if (this.disposed || !this.host) return
    this.generation += 1
    this.attempt = 0
    this.clearTimers()
    this.teardownSocket()
    void this.connect(this.generation)
  }

  syncThreadSubscription(target: ThreadSubscriptionTarget | null): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    if (this.subscribedThreadId && this.subscribedThreadId !== target?.threadId) {
      this.send({ type: 'unsubscribe.thread', threadId: this.subscribedThreadId })
      this.subscribedThreadId = null
    }
    if (target) {
      this.subscribedThreadId = target.threadId
      this.send({
        type: 'subscribe.thread',
        threadId: target.threadId,
        ...(target.storageId ? { storageId: target.storageId } : {}),
        sinceSequence: target.sinceSequence,
      })
    }
  }

  dispose(): void {
    this.disposed = true
    this.generation += 1
    this.clearTimers()
    this.teardownSocket()
    this.setState('disconnected')
  }

  private send(frame: MobileWsClientFrame): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    try {
      this.ws.send(JSON.stringify(frame))
    } catch {
      // Let close/watchdog handle broken pipe
    }
  }

  private scheduleReconnect(gen: number): void {
    if (this.disposed || gen !== this.generation || !this.host || this.state === 'revoked') return
    this.clearTimers()
    const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.min(this.attempt, 4))
    const jitter = Math.round(exp * Math.random() * 0.25)
    this.attempt += 1
    this.setState('reconnecting')
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      if (this.disposed || gen !== this.generation) return
      void this.connect(gen)
    }, exp + jitter)
  }

  private startHeartbeat(gen: number): void {
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer)
    this.pingTimer = window.setInterval(() => {
      if (this.disposed || gen !== this.generation || !this.ws || this.ws.readyState !== WebSocket.OPEN) return
      const sentAt = Date.now()
      this.send({ type: 'ping', ts: sentAt })
      if (this.pongTimer !== null) window.clearTimeout(this.pongTimer)
      this.pongTimer = window.setTimeout(() => {
        if (this.disposed || gen !== this.generation) return
        // Watchdog fired: zombie mobile TCP socket — destroy & reconnect immediately
        this.teardownSocket()
        this.scheduleReconnect(gen)
      }, PONG_TIMEOUT_MS)
    }, HEARTBEAT_INTERVAL_MS)
  }

  private async connect(gen: number): Promise<void> {
    const host = this.host
    if (this.disposed || !host || gen !== this.generation) return
    this.setState(this.attempt === 0 ? 'connecting' : 'reconnecting')

    let wsUrl: string
    try {
      const { ticket, usedUrl, latencyMs } = await mobileApi.createWsTicket(host, (nextUrl, lat) => {
        if (this.host && this.host.hostId === host.hostId) {
          this.host = { ...this.host, activeUrl: nextUrl, lastLatencyMs: lat }
        }
        this.callbacks.onEndpointSwitch(nextUrl, lat)
      })
      if (this.disposed || gen !== this.generation) return
      this.callbacks.onLatency(latencyMs)
      wsUrl = toWsUrl(usedUrl, ticket.ticket)
    } catch (error) {
      if (this.disposed || gen !== this.generation) return
      if (error instanceof MobileApiRequestError && error.isAuthRevoked) {
        this.setState('revoked')
        this.callbacks.onRevoked(error.message)
        return
      }
      this.scheduleReconnect(gen)
      return
    }

    const socket = new WebSocket(wsUrl)
    this.ws = socket

    socket.onopen = () => {
      if (this.disposed || gen !== this.generation || this.ws !== socket) {
        socket.close()
        return
      }
      this.attempt = 0
      this.setState('connected')
      this.send({ type: 'subscribe.inbox' })
      const target = this.callbacks.getThreadSubscription()
      if (target) this.syncThreadSubscription(target)
      this.startHeartbeat(gen)
    }

    socket.onmessage = (event) => {
      if (this.disposed || gen !== this.generation || this.ws !== socket) return
      if (typeof event.data !== 'string') return
      let frame: MobileWsServerFrame
      try {
        frame = JSON.parse(event.data) as MobileWsServerFrame
      } catch {
        return
      }
      if (frame.type === 'pong') {
        if (this.pongTimer !== null) {
          window.clearTimeout(this.pongTimer)
          this.pongTimer = null
        }
        if (typeof frame.ts === 'number' && frame.ts > 0) {
          this.callbacks.onLatency(Math.max(1, Date.now() - frame.ts))
        }
        return
      }
      if (frame.type === 'host.revoked') {
        this.setState('revoked')
        this.clearTimers()
        this.teardownSocket()
        this.callbacks.onRevoked(frame.reason || '设备已被桌面端撤销授权')
        return
      }
      this.callbacks.onFrame(frame)
    }

    socket.onerror = () => {
      // Wait for onclose to schedule reconnect cleanly
    }

    socket.onclose = (ev) => {
      if (this.disposed || gen !== this.generation || this.ws !== socket) return
      this.teardownSocket()
      if (ev.code === 4401 || ev.code === 4001 || ev.code === 4003) {
        this.setState('revoked')
        this.callbacks.onRevoked('设备连接授权已失效，请重新配对。')
        return
      }
      this.scheduleReconnect(gen)
    }
  }
}

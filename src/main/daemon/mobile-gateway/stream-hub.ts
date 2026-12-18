import type { MobileConversationPort } from '@main/daemon/capabilities/ports'
import {
  mobileWsClientFrameSchema,
  type MobileWsServerFrame,
} from '@shared/mobile-gateway'
import type { WsConnection } from './ws-server'

const COALESCE_MS = 30
const INBOX_MIN_INTERVAL_MS = 400
const MAX_SUBSCRIBED_THREADS_PER_CLIENT = 12
const MAX_DRAIN_PAGES = 4

export interface MobileWsClientContext {
  readonly deviceId: string
  readonly deviceName: string
}

interface ThreadSubState {
  storageId?: string
  sequence: number
  draining: boolean
  dirty: boolean
}

interface ClientSession {
  readonly conn: WsConnection<MobileWsClientContext>
  readonly deviceId: string
  inboxSubscribed: boolean
  readonly threads: Map<string, ThreadSubState>
}

export class MobileStreamHub {
  private readonly clients = new Map<string, ClientSession>()
  private readonly dirtyThreads = new Set<string>()
  private activityTimer: ReturnType<typeof setTimeout> | null = null
  private inboxTimer: ReturnType<typeof setTimeout> | null = null
  private lastInboxPushAt = 0
  private lastPendingApprovalCount = -1
  private disposeActivity: (() => void) | null = null
  private closed = false

  constructor(
    private readonly hostId: string,
    private readonly conversation: MobileConversationPort,
    private readonly onConnectionsChanged?: () => void,
  ) {
    this.disposeActivity = this.conversation.onThreadActivity((threadIds) => {
      if (this.closed || this.clients.size === 0) return
      for (const id of threadIds) this.dirtyThreads.add(id)
      this.scheduleFlush()
      this.scheduleInboxNotify('activity')
    })
  }

  attachConnection(conn: WsConnection<MobileWsClientContext>): void {
    if (this.closed) {
      conn.close(1001, 'Gateway closing')
      return
    }
    const session: ClientSession = {
      conn,
      deviceId: conn.context.deviceId,
      inboxSubscribed: false,
      threads: new Map(),
    }
    this.clients.set(conn.id, session)
    this.onConnectionsChanged?.()

    conn.onMessage = (raw) => {
      this.handleClientMessage(session, raw)
    }
    conn.onClose = () => {
      if (this.clients.delete(conn.id)) {
        this.onConnectionsChanged?.()
      }
    }

    this.send(session, {
      type: 'ready',
      deviceId: session.deviceId,
      hostId: this.hostId,
      serverTime: new Date().toISOString(),
    })
  }

  connectionCountForDevice(deviceId: string): number {
    let count = 0
    for (const client of this.clients.values()) {
      if (client.deviceId === deviceId && client.conn.isOpen) count += 1
    }
    return count
  }

  connectedDeviceCount(): number {
    const unique = new Set<string>()
    for (const client of this.clients.values()) {
      if (client.conn.isOpen) unique.add(client.deviceId)
    }
    return unique.size
  }

  revokeDevice(deviceId: string, reason = 'Device access was revoked from desktop'): void {
    for (const client of [...this.clients.values()]) {
      if (client.deviceId !== deviceId) continue
      this.send(client, { type: 'host.revoked', reason })
      client.conn.close(4401, reason)
      this.clients.delete(client.conn.id)
    }
    this.onConnectionsChanged?.()
  }

  revokeAll(reason = 'All paired mobile devices were revoked'): void {
    for (const client of [...this.clients.values()]) {
      this.send(client, { type: 'host.revoked', reason })
      client.conn.close(4401, reason)
    }
    this.clients.clear()
    this.onConnectionsChanged?.()
  }

  notifyInboxChanged(reason = 'update'): void {
    this.scheduleInboxNotify(reason)
  }

  close(): void {
    this.closed = true
    this.disposeActivity?.()
    this.disposeActivity = null
    if (this.activityTimer) {
      clearTimeout(this.activityTimer)
      this.activityTimer = null
    }
    if (this.inboxTimer) {
      clearTimeout(this.inboxTimer)
      this.inboxTimer = null
    }
    this.dirtyThreads.clear()
    for (const client of [...this.clients.values()]) {
      client.conn.close(1001, 'Gateway stopped')
    }
    this.clients.clear()
  }

  private send(session: ClientSession, frame: MobileWsServerFrame): void {
    if (!session.conn.isOpen) return
    session.conn.sendJson(frame)
  }

  private handleClientMessage(session: ClientSession, raw: string): void {
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(raw)
    } catch {
      this.send(session, { type: 'error', code: 'E_INVALID_ARG', message: 'Invalid JSON WebSocket frame.' })
      return
    }
    const parsed = mobileWsClientFrameSchema.safeParse(parsedJson)
    if (!parsed.success) {
      this.send(session, { type: 'error', code: 'E_INVALID_ARG', message: 'Unsupported or malformed WebSocket frame.' })
      return
    }
    const frame = parsed.data
    switch (frame.type) {
      case 'ping':
        this.send(session, { type: 'pong', ts: frame.ts ?? Date.now() })
        return
      case 'subscribe.inbox': {
        session.inboxSubscribed = true
        try {
          const { approvals } = this.conversation.listAllPendingRequests()
          this.send(session, {
            type: 'inbox.changed',
            pendingApprovalCount: approvals.length,
            reason: 'subscribed',
          })
        } catch {
          this.send(session, { type: 'inbox.changed', pendingApprovalCount: 0, reason: 'subscribed' })
        }
        return
      }
      case 'subscribe.thread': {
        if (!session.threads.has(frame.threadId) && session.threads.size >= MAX_SUBSCRIBED_THREADS_PER_CLIENT) {
          const oldest = session.threads.keys().next().value
          if (oldest) session.threads.delete(oldest)
        }
        const state: ThreadSubState = {
          storageId: frame.storageId,
          sequence: frame.sinceSequence,
          draining: false,
          dirty: true,
        }
        session.threads.set(frame.threadId, state)
        this.drainThread(session, frame.threadId)
        return
      }
      case 'unsubscribe.thread':
        session.threads.delete(frame.threadId)
        return
    }
  }

  private scheduleFlush(): void {
    if (this.activityTimer || this.closed) return
    this.activityTimer = setTimeout(() => {
      this.activityTimer = null
      if (this.closed || this.dirtyThreads.size === 0) return
      const threads = [...this.dirtyThreads]
      this.dirtyThreads.clear()
      for (const client of this.clients.values()) {
        if (!client.conn.isOpen) continue
        for (const threadId of threads) {
          const sub = client.threads.get(threadId)
          if (!sub) continue
          sub.dirty = true
          if (!sub.draining) this.drainThread(client, threadId)
        }
      }
    }, COALESCE_MS)
    this.activityTimer.unref()
  }

  private drainThread(session: ClientSession, threadId: string): void {
    const sub = session.threads.get(threadId)
    if (!sub || sub.draining || !session.conn.isOpen || this.closed) return
    sub.draining = true
    try {
      for (let pageIndex = 0; pageIndex < MAX_DRAIN_PAGES; pageIndex++) {
        sub.dirty = false
        if (!session.conn.isOpen || session.threads.get(threadId) !== sub) return

        // Missing storageId or sequence=0 triggers a full snapshot hydration.
        if (!sub.storageId || sub.sequence === 0) {
          const detail = this.conversation.readThread(threadId)
          if (!detail) {
            this.send(session, { type: 'error', code: 'E_NOT_FOUND', message: '会话不存在或已删除。' })
            session.threads.delete(threadId)
            return
          }
          sub.storageId = detail.snapshot.cursor.storageId
          sub.sequence = detail.snapshot.cursor.sequence
          this.send(session, { type: 'thread.reset', threadId, snapshot: detail.snapshot })
          return
        }

        const page = this.conversation.readEventDelta(threadId, {
          storageId: sub.storageId,
          threadId,
          sequence: sub.sequence,
        }, 100)
        if (!page) {
          this.send(session, { type: 'error', code: 'E_NOT_FOUND', message: '会话不存在或已删除。' })
          session.threads.delete(threadId)
          return
        }
        if (page.kind === 'reset') {
          sub.storageId = page.snapshot.cursor.storageId
          sub.sequence = page.snapshot.cursor.sequence
          this.send(session, { type: 'thread.reset', threadId, snapshot: page.snapshot })
          return
        }
        if (page.events.length > 0) {
          sub.storageId = page.cursor.storageId
          sub.sequence = page.cursor.sequence
          this.send(session, {
            type: 'thread.delta',
            threadId,
            cursor: page.cursor,
            events: page.events,
            nextSequence: page.nextSequence,
            hasMore: page.hasMore,
          })
        }
        if (!page.hasMore && !sub.dirty) break
        if (page.hasMore) sub.dirty = true
      }
      if (sub.dirty && session.conn.isOpen) {
        this.dirtyThreads.add(threadId)
        this.scheduleFlush()
      }
    } catch {
      this.send(session, { type: 'error', code: 'E_UNAVAILABLE', message: '读取会话增量失败。' })
    } finally {
      sub.draining = false
    }
  }

  private scheduleInboxNotify(reason: string): void {
    if (this.closed) return
    const hasInboxListeners = [...this.clients.values()].some(c => c.conn.isOpen && c.inboxSubscribed)
    if (!hasInboxListeners) return
    const now = Date.now()
    const waitMs = Math.max(0, INBOX_MIN_INTERVAL_MS - (now - this.lastInboxPushAt))
    if (this.inboxTimer) return
    this.inboxTimer = setTimeout(() => {
      this.inboxTimer = null
      if (this.closed) return
      let pendingApprovalCount = 0
      try {
        pendingApprovalCount = this.conversation.listAllPendingRequests().approvals.length
      } catch {
        return
      }
      this.lastInboxPushAt = Date.now()
      const approvalChanged = pendingApprovalCount !== this.lastPendingApprovalCount
      this.lastPendingApprovalCount = pendingApprovalCount
      const effectiveReason = approvalChanged ? 'approval' : reason
      for (const client of this.clients.values()) {
        if (client.conn.isOpen && client.inboxSubscribed) {
          this.send(client, { type: 'inbox.changed', pendingApprovalCount, reason: effectiveReason })
        }
      }
    }, waitMs)
    this.inboxTimer.unref()
  }
}

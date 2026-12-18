import { directoryIdentity, pathKey } from '@main/services/private-conversations/files'
import { isActiveTaskExecutionStatus, type TaskExecutionSession } from '@shared/task-execution-session'

interface ReconciliationPorts {
  current(id: string): TaskExecutionSession | undefined
  directory(session: TaskExecutionSession): string
  read(root: string, threadId: string, current: () => boolean): Promise<{ ok: true } | { ok: false; code?: string }>
  retire(id: string, current: () => boolean): Promise<unknown>
}

interface ThreadInventory {
  succeededRootKeys: ReadonlySet<string>
  liveThreadIds: ReadonlySet<string>
}

interface QueuedVerification {
  session: TaskExecutionSession
  root: string
  thread: string
}

const MAX_CONCURRENT_ORPHAN_CHECKS = 2

export class OrphanReconciler {
  private readonly pending = new Set<string>()
  private readonly queue: QueuedVerification[] = []
  private active = 0
  private lastScan = -Infinity

  constructor(private readonly ports: ReconciliationPorts) {}

  scan(sessions: Iterable<TaskExecutionSession>, inventory?: ThreadInventory, force = false): void {
    if (!inventory) {
      const now = performance.now()
      if (!force && now - this.lastScan < 15_000) return
      this.lastScan = now
    }
    for (const session of sessions) {
      const thread = session.threadId
      if (!thread || this.pending.has(session.id) || inventory?.liveThreadIds.has(thread)) continue
      if (isActiveTaskExecutionStatus(session.status) || session.botDelegation?.state === 'driving') continue
      let root: string
      try {
        root = this.ports.directory(session)
      } catch {
        continue
      }
      if (inventory && !inventory.succeededRootKeys.has(pathKey(root))) continue
      this.pending.add(session.id)
      this.queue.push({ session, root, thread })
    }
    this.pump()
  }

  private pump(): void {
    while (this.active < MAX_CONCURRENT_ORPHAN_CHECKS && this.queue.length > 0) {
      const next = this.queue.shift()
      if (!next) break
      this.active += 1
      void this.verify(next.session, next.root, next.thread).finally(() => {
        this.active -= 1
        this.pump()
      })
    }
  }

  private yieldBackpressure(): void {
    while (this.queue.length > 0) {
      const dropped = this.queue.shift()
      if (dropped) this.pending.delete(dropped.session.id)
    }
  }

  private async verify(session: TaskExecutionSession, root: string, thread: string): Promise<void> {
    try {
      const identity = directoryIdentity(root)
      const current = () => this.ports.current(session.id) === session && session.threadId === thread &&
        !isActiveTaskExecutionStatus(session.status) && session.botDelegation?.state !== 'driving' &&
        this.ports.directory(session) === root && directoryIdentity(root) === identity
      if (!current()) return
      const result = await this.ports.read(root, thread, current)
      if (!result.ok && result.code === 'E_BUSY') {
        this.yieldBackpressure()
        return
      }
      if (!result.ok && result.code === 'E_NOT_FOUND' && current()) await this.ports.retire(session.id, current)
    } catch {
      return
    } finally {
      this.pending.delete(session.id)
    }
  }
}

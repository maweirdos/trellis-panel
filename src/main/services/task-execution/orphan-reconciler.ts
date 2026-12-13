import { isActiveTaskExecutionStatus, type TaskExecutionSession } from '../../../shared/task-execution-session'
import { directoryIdentity, pathKey } from '../private-conversations/files'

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

export class OrphanReconciler {
  private readonly pending = new Set<string>()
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
      void this.verify(session, root, thread)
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
      if (!result.ok && result.code === 'E_NOT_FOUND' && current()) await this.ports.retire(session.id, current)
    } catch {
      return
    } finally {
      this.pending.delete(session.id)
    }
  }
}

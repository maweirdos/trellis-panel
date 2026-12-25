/**
 * Coalesces high-throughput PTY output chunks before writing into xterm.js:
 * - Uses `requestAnimationFrame` when visible for 60/120Hz frame alignment.
 * - Falls back to a 50ms timer when backgrounded/hidden so ACK credits never stall.
 * - Guards against stale attach/replay races via a monotonic `attachRevision`.
 */

const HIDDEN_FALLBACK_DELAY_MS = 50
const MAX_BATCH_CHARS = 128 * 1024

export interface TerminalWriteBatcherOptions {
  readonly write: (data: string, onDone: () => void) => void
  readonly onAck?: (bytes: number) => void
}

export class TerminalWriteBatcher {
  private readonly writeFn: (data: string, onDone: () => void) => void
  private readonly onAck?: (bytes: number) => void
  private queue: string[] = []
  private queuedChars = 0
  private queuedBytes = 0
  private rafId: number | null = null
  private timerId: number | null = null
  private revision = 0
  private disposed = false

  constructor(options: TerminalWriteBatcherOptions) {
    this.writeFn = options.write
    this.onAck = options.onAck
  }

  get currentRevision(): number {
    return this.revision
  }

  /** Advance attachment generation, discarding any queued chunks from an older attach. */
  beginRevision(): number {
    this.revision += 1
    this.clearScheduled()
    this.queue = []
    this.queuedChars = 0
    this.queuedBytes = 0
    return this.revision
  }

  enqueue(chunk: string, byteLength: number, revision = this.revision): void {
    if (this.disposed || revision !== this.revision || !chunk) return
    this.queue.push(chunk)
    this.queuedChars += chunk.length
    this.queuedBytes += byteLength
    if (this.queuedChars >= MAX_BATCH_CHARS) {
      this.flush()
      return
    }
    this.scheduleFlush()
  }

  flush(): void {
    this.clearScheduled()
    if (this.disposed || this.queue.length === 0) return
    const payload = this.queue.length === 1 ? this.queue[0] : this.queue.join('')
    const bytes = this.queuedBytes
    const expectedRevision = this.revision
    this.queue = []
    this.queuedChars = 0
    this.queuedBytes = 0
    this.writeFn(payload, () => {
      if (this.disposed || expectedRevision !== this.revision) return
      if (bytes > 0) this.onAck?.(bytes)
    })
  }

  dispose(): void {
    this.disposed = true
    this.revision += 1
    this.clearScheduled()
    this.queue = []
    this.queuedChars = 0
    this.queuedBytes = 0
  }

  private scheduleFlush(): void {
    if (this.rafId !== null || this.timerId !== null) return
    if (typeof document !== 'undefined' && document.hidden) {
      this.timerId = window.setTimeout(() => {
        this.timerId = null
        this.flush()
      }, HIDDEN_FALLBACK_DELAY_MS)
      return
    }
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = null
      this.flush()
    })
    this.timerId = window.setTimeout(() => {
      this.timerId = null
      if (this.rafId !== null) {
        window.cancelAnimationFrame(this.rafId)
        this.rafId = null
      }
      this.flush()
    }, HIDDEN_FALLBACK_DELAY_MS)
  }

  private clearScheduled(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    if (this.timerId !== null) {
      window.clearTimeout(this.timerId)
      this.timerId = null
    }
  }
}

import { StringDecoder } from 'node:string_decoder'
import {
  TERMINAL_HIGH_WATERMARK_BYTES,
  TERMINAL_LOW_WATERMARK_BYTES,
  TERMINAL_REPLAY_MAX_BYTES,
  TERMINAL_REPLAY_PRESSURE_BYTES,
} from '@shared/terminal'

const FLUSH_INTERVAL_MS = 16
const FLUSH_MAX_BYTES = 65_536
// eslint-disable-next-line no-control-regex
const OSC_TITLE_RE = /\x1b\](?:0|2);([^\x07\x1b]{1,200})(?:\x07|\x1b\\)/gu

export interface TerminalOutputBatch {
  readonly data: string
  readonly seq: number
  readonly byteLength: number
}

export interface TerminalOutputPipelineHooks {
  readonly isAttached: () => boolean
  readonly onFlush: (batch: TerminalOutputBatch) => void
  readonly onTitle: (title: string) => void
  readonly onPause: () => void
  readonly onResume: () => void
}

/**
 * 裁剪缓冲前缀后对齐安全 ANSI/行边界，避免回放时在转义序列中间截断输出乱码。
 */
function alignAnsiBoundary(text: string): string {
  if (!text) return text
  let aligned = text
  // 截断后的首行可能处于不完整 CSI/OSC 转义序列中，优先对齐至首个换行符之后
  const firstNewline = aligned.indexOf('\n')
  if (firstNewline >= 0 && firstNewline < 512) {
    aligned = aligned.slice(firstNewline + 1)
  } else {
    const firstEsc = aligned.indexOf('\x1b')
    if (firstEsc > 0 && firstEsc < 512) {
      aligned = aligned.slice(firstEsc)
    }
  }
  // 防止截在 UTF-16 代理对低位
  if (aligned.length > 0) {
    const firstCode = aligned.charCodeAt(0)
    if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
      aligned = aligned.slice(1)
    }
  }
  return aligned
}

export class TerminalOutputPipeline {
  private readonly decoder = new StringDecoder('utf8')
  private readonly hooks: TerminalOutputPipelineHooks
  private readonly replayChunks: Array<{ text: string; bytes: number }> = []
  private replayBytes = 0
  private maxReplayBytes = TERMINAL_REPLAY_MAX_BYTES
  private replayTruncated = false

  private pendingChunks: string[] = []
  private pendingBytes = 0
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private seq = 0

  private unackedBytes = 0
  private paused = false
  private closed = false

  constructor(hooks: TerminalOutputPipelineHooks) {
    this.hooks = hooks
  }

  get currentSeq(): number {
    return this.seq
  }

  get isPaused(): boolean {
    return this.paused
  }

  get totalReplayBytes(): number {
    return this.replayBytes
  }

  setPressureMode(pressure: boolean): void {
    this.maxReplayBytes = pressure ? TERMINAL_REPLAY_PRESSURE_BYTES : TERMINAL_REPLAY_MAX_BYTES
    this.trimReplayBuffer()
  }

  push(raw: string | Buffer): void {
    if (this.closed) return
    const text = typeof raw === 'string' ? raw : this.decoder.write(raw)
    if (!text) return
    this.ingestDecoded(text)
  }

  finish(): void {
    if (this.closed) return
    const tail = this.decoder.end()
    if (tail) {
      this.ingestDecoded(tail)
    }
    this.flushNow()
    this.closed = true
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
  }

  ack(bytes: number): boolean {
    if (bytes > 0) {
      this.unackedBytes = Math.max(0, this.unackedBytes - bytes)
    }
    if (this.paused && (!this.hooks.isAttached() || this.unackedBytes <= TERMINAL_LOW_WATERMARK_BYTES)) {
      this.paused = false
      this.hooks.onResume()
    }
    return this.paused
  }

  resetFlowControl(): void {
    this.unackedBytes = 0
    if (this.paused) {
      this.paused = false
      this.hooks.onResume()
    }
  }

  clearScrollback(): void {
    this.replayChunks.length = 0
    this.replayBytes = 0
    this.replayTruncated = false
  }

  snapshot(): { readonly snapshot: string; readonly seq: number; readonly truncated: boolean } {
    this.flushNow()
    const joined = this.replayChunks.map((item) => item.text).join('')
    return {
      snapshot: this.replayTruncated ? alignAnsiBoundary(joined) : joined,
      seq: this.seq,
      truncated: this.replayTruncated,
    }
  }

  flushNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.pendingChunks.length === 0) return
    const data = this.pendingChunks.join('')
    const byteLength = this.pendingBytes
    this.pendingChunks = []
    this.pendingBytes = 0

    this.seq += 1
    if (!this.hooks.isAttached()) {
      if (this.paused) {
        this.paused = false
        this.unackedBytes = 0
        this.hooks.onResume()
      }
      return
    }

    this.unackedBytes += byteLength
    if (!this.paused && this.unackedBytes >= TERMINAL_HIGH_WATERMARK_BYTES) {
      this.paused = true
      this.hooks.onPause()
    }
    this.hooks.onFlush({ data, seq: this.seq, byteLength })
  }

  private ingestDecoded(text: string): void {
    const byteLength = Buffer.byteLength(text, 'utf8')
    this.appendReplay(text, byteLength)
    this.extractOscTitles(text)

    this.pendingChunks.push(text)
    this.pendingBytes += byteLength

    if (this.pendingBytes >= FLUSH_MAX_BYTES) {
      this.flushNow()
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null
        this.flushNow()
      }, FLUSH_INTERVAL_MS)
      this.flushTimer.unref()
    }
  }

  private appendReplay(text: string, byteLength: number): void {
    if (byteLength >= this.maxReplayBytes) {
      const raw = Buffer.from(text, 'utf8')
      let start = raw.length - this.maxReplayBytes
      // 跳过 UTF-8 续字节（10xxxxxx），避免截断在多字节字符中间产生 U+FFFD
      while (start < raw.length && (raw[start] & 0xc0) === 0x80) {
        start += 1
      }
      const sliced = raw.subarray(start).toString('utf8')
      this.replayChunks.length = 0
      this.replayChunks.push({ text: sliced, bytes: Buffer.byteLength(sliced, 'utf8') })
      this.replayBytes = this.replayChunks[0].bytes
      this.replayTruncated = true
      return
    }
    this.replayChunks.push({ text, bytes: byteLength })
    this.replayBytes += byteLength
    this.trimReplayBuffer()
  }

  private trimReplayBuffer(): void {
    while (this.replayBytes > this.maxReplayBytes && this.replayChunks.length > 0) {
      const removed = this.replayChunks.shift()
      if (!removed) break
      this.replayBytes -= removed.bytes
      this.replayTruncated = true
    }
  }

  private extractOscTitles(text: string): void {
    if (!text.includes('\x1b]')) return
    OSC_TITLE_RE.lastIndex = 0
    let lastTitle: string | null = null
    let match: RegExpExecArray | null = OSC_TITLE_RE.exec(text)
    while (match !== null) {
      const candidate = match[1]?.trim()
      if (candidate) lastTitle = candidate
      match = OSC_TITLE_RE.exec(text)
    }
    if (lastTitle) {
      this.hooks.onTitle(lastTitle)
    }
  }
}

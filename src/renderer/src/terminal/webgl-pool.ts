import { WebglAddon } from '@xterm/addon-webgl'
import type { Terminal } from '@xterm/xterm'

/**
 * Bounded LRU pool for xterm.js WebGL renderers.
 *
 * Chromium enforces a per-document WebGL context cap (~8-16 contexts). Keeping
 * at most 4 active WebGL contexts across all terminal panes prevents context
 * eviction glitches while gracefully falling back to xterm's DOM renderer when
 * panes are hidden, evicted, or hit GPU context loss.
 *
 * Each entry tracks its exact `Terminal` instance so a closing viewport during
 * a 130ms exit transition can never collide with or dispose a newly mounted
 * viewport sharing the same `paneId` (e.g. Right Panel -> Stage Bottom move).
 */

export const MAX_ACTIVE_WEBGL = 4

interface PoolEntry {
  readonly paneId: string
  readonly terminal: Terminal
  readonly addon: WebglAddon
  readonly disposeLossListener: () => void
  lastUsed: number
}

class TerminalWebglPool {
  private readonly entries = new Map<string, PoolEntry>()
  private tick = 0
  private gpuDisabled = false

  acquire(paneId: string, terminal: Terminal): boolean {
    if (this.gpuDisabled) return false
    const existing = this.entries.get(paneId)
    if (existing) {
      if (existing.terminal === terminal) {
        existing.lastUsed = ++this.tick
        return true
      }
      // Same paneId re-mounted in another slot while previous slot is still closing:
      // immediately release the stale instance before attaching WebGL to the new one.
      this.releaseEntry(existing)
    }

    if (this.entries.size >= MAX_ACTIVE_WEBGL) {
      this.evictOldest()
    }

    try {
      const addon = new WebglAddon()
      const lossDisposable = addon.onContextLoss(() => {
        this.release(paneId, terminal)
      })
      terminal.loadAddon(addon)
      this.entries.set(paneId, {
        paneId,
        terminal,
        addon,
        disposeLossListener: () => lossDisposable.dispose(),
        lastUsed: ++this.tick,
      })
      return true
    } catch {
      // WebGL unavailable (headless / software GPU policy): keep DOM renderer cleanly.
      this.gpuDisabled = true
      return false
    }
  }

  touch(paneId: string, terminal?: Terminal): void {
    const entry = this.entries.get(paneId)
    if (!entry) return
    if (terminal && entry.terminal !== terminal) return
    entry.lastUsed = ++this.tick
  }

  release(paneId: string, terminal?: Terminal): void {
    const entry = this.entries.get(paneId)
    if (!entry) return
    if (terminal && entry.terminal !== terminal) return
    this.releaseEntry(entry)
  }

  clearTextureAtlas(paneId: string, terminal?: Terminal): void {
    const entry = this.entries.get(paneId)
    if (!entry) return
    if (terminal && entry.terminal !== terminal) return
    const candidate = entry.addon as WebglAddon & { clearTextureAtlas?: () => void }
    if (typeof candidate.clearTextureAtlas === 'function') {
      try {
        candidate.clearTextureAtlas()
      } catch {
        // Ignore transient atlas errors.
      }
    }
  }

  private releaseEntry(entry: PoolEntry): void {
    if (this.entries.get(entry.paneId) === entry) {
      this.entries.delete(entry.paneId)
    }
    try {
      entry.disposeLossListener()
    } catch {
      // Ignore already disposed listener.
    }
    try {
      entry.addon.dispose()
    } catch {
      // Ignore disposal errors when terminal already unmounted.
    }
  }

  private evictOldest(): void {
    let oldest: PoolEntry | null = null
    for (const entry of this.entries.values()) {
      if (!oldest || entry.lastUsed < oldest.lastUsed) oldest = entry
    }
    if (oldest) this.releaseEntry(oldest)
  }
}

export const terminalWebglPool = new TerminalWebglPool()

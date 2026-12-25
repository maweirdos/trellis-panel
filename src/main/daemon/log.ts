import { join } from 'node:path'
import { z } from 'zod'
import { fileVersion, readBounded, writeAtomic, writeExclusiveAtomic } from '@main/platform/files'

const maxEntries = 500
const maxBytes = 128 * 1024
const eventCode = z.enum(['DAEMON_STARTED', 'DAEMON_STOPPING', 'TRANSPORT_FAILED', 'REQUEST_REJECTED', 'SCHEDULER_FAILED', 'PROVIDER_POLL_FAILED'])
const logSchema = z.array(z.object({
  sequence: z.number().int().positive().safe(),
  at: z.number().int().nonnegative().safe(),
  code: eventCode
}).strict()).max(maxEntries).refine(entries =>
  entries.every((entry, index) => index === 0 || entry.sequence === entries[index - 1].sequence + 1))

function load(file: string, version: string): z.infer<typeof logSchema> {
  const entries = logSchema.parse(JSON.parse(readBounded(file, maxBytes)))
  if (fileVersion(file) !== version) throw new Error('读取期间日志文件已变化')
  return entries
}

/** Codes only. Never accepts arbitrary error text, URLs, message bodies or credentials. */
export class DaemonLog {
  private entries: z.infer<typeof logSchema> = []
  private target?: { file: string; version?: string }

  constructor(directory: string, legacyDirectory = directory) {
    const file = join(directory, 'daemon.log.json')
    try {
      const version = fileVersion(file)
      if (version) {
        try {
          this.entries = load(file, version)
          this.target = { file, version }
        } catch {
          const recovery = join(directory, 'daemon.log.recovery.json')
          const saved = fileVersion(recovery)
          if (saved) this.entries = load(recovery, saved)
          this.target = { file: recovery, version: saved }
          process.emitWarning('原诊断日志无法读取，已保留原文件并启用恢复日志。', { code: 'CRUX_DAEMON_LOG_RECOVERY' })
        }
      } else {
        this.target = { file }
        if (legacyDirectory !== directory) {
          const legacy = join(legacyDirectory, 'daemon.log.json')
          const saved = fileVersion(legacy)
          if (saved) this.entries = load(legacy, saved)
        }
      }
    } catch {
      process.emitWarning('诊断日志无法载入，已有文件保持不变。', { code: 'CRUX_DAEMON_LOG_UNAVAILABLE' })
    }
  }

  private get sequence(): number { return this.entries.at(-1)?.sequence ?? 0 }

  append(code: z.infer<typeof eventCode>): void {
    if (this.sequence === Number.MAX_SAFE_INTEGER) this.entries = []
    this.entries.push({ sequence: this.sequence + 1, at: Date.now(), code: eventCode.parse(code) })
    if (this.entries.length > maxEntries) this.entries.shift()
    if (!this.target) return
    const { file, version } = this.target
    try {
      if (fileVersion(file) !== version) throw new Error('日志目标已变化')
      const text = JSON.stringify(this.entries)
      if (version) writeAtomic(file, text)
      else writeExclusiveAtomic(file, text)
      this.target.version = fileVersion(file)
      if (!this.target.version) throw new Error('日志写入后文件不可用')
    } catch {
      this.target = undefined
      process.emitWarning('诊断日志保存失败，本次运行仅保留内存记录。', { code: 'CRUX_DAEMON_LOG_UNAVAILABLE' })
    }
  }
  page(after: number, limit: number): { entries: DaemonLog['entries']; next: number; resetRequired: boolean } {
    const oldest = this.entries[0]?.sequence ?? 1
    const resetRequired = after > this.sequence || after < oldest - 1
    const entries = this.entries.filter((entry) => entry.sequence > (resetRequired ? 0 : after)).slice(0, limit)
    return { entries: structuredClone(entries), next: entries.at(-1)?.sequence ?? this.sequence, resetRequired }
  }
}

import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { daemonErrorCodeSchema } from '../../shared/daemon/envelope.ts'
import type { BootstrapSnapshot } from '../../shared/bootstrap'
import { readBounded, writeAtomic, writeExclusiveAtomic } from './files.ts'
import { profileDirectory, profilePaths, type ProfileMode } from './storage-paths.ts'

const outcomes = z.enum(['cancelled', 'forwarded', 'handoff-failed', 'window-failed', 'preload-failed',
  'renderer-failed', 'native', 'desktop', 'ready'])
export const desktopStartupSchema = z.object({
  version: z.literal(1),
  at: z.number().int().nonnegative().safe(),
  outcome: outcomes,
  code: daemonErrorCodeSchema.optional(),
  visibleMs: z.number().int().nonnegative().safe().optional(),
  readyMs: z.number().int().nonnegative().safe().optional()
}).strict()

export const desktopStartupFile = 'desktop-startup.json'

export function recordDesktopStartup(root: string, mode: ProfileMode, outcome: z.infer<typeof outcomes>, snapshot?: BootstrapSnapshot): void {
  try {
    const elapsed = (time?: number): number | undefined => time === undefined
      ? undefined : Math.max(0, Math.round(time - (snapshot?.marks.processStartMs ?? 0)))
    const record = desktopStartupSchema.parse({
      version: 1, at: Date.now(), outcome, code: snapshot?.failure?.code,
      visibleMs: elapsed(snapshot?.marks.firstVisibleMs), readyMs: elapsed(snapshot?.marks.desktopReadyMs)
    })
    const directory = profileDirectory(root, profilePaths(root, mode).state)
    const file = join(directory, desktopStartupFile)
    const entry = lstatSync(file, { throwIfNoEntry: false })
    if (!entry) writeExclusiveAtomic(file, JSON.stringify(record))
    else {
      if (!entry.isFile() || entry.nlink !== 1) throw new Error('启动记录路径异常')
      desktopStartupSchema.parse(JSON.parse(readBounded(file, 1024)))
      writeAtomic(file, JSON.stringify(record), { retryWindowsRename: true })
    }
  } catch {
    process.emitWarning('无法保存桌面启动诊断，已保留原记录', { code: 'CRUX_STARTUP_RECORD_UNAVAILABLE' })
  }
}

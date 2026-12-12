import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporaryRoot } from './temporary.mts'

function prefix(checkout: string): string {
  const path = realpathSync.native(checkout)
  const key = createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path).digest('hex')
  return `build-${key}-`
}

function register(key: string): string {
  const file = join(temporaryRoot(), `${key}${process.pid}-${randomUUID()}`)
  writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
  process.once('exit', () => {
    try { unlinkSync(file) } catch { return }
  })
  return file
}

function assertIdle(key: string, dryRun: boolean, own?: string): void {
  const root = temporaryRoot(false)
  if (!lstatSync(root, { throwIfNoEntry: false })) return
  for (const name of readdirSync(root)) {
    if (!name.startsWith(key) || join(root, name) === own) continue
    const match = /^([1-9]\d{0,9})-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.exec(name.slice(key.length))
    if (!match) continue
    const pid = Number(match[1])
    try { process.kill(pid, 0) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      const file = join(root, name)
      const stat = lstatSync(file, { throwIfNoEntry: false })
      if (!dryRun && stat?.isFile() && stat.nlink === 1 && stat.size === 0) unlinkSync(file)
      continue
    }
    throw new Error(`进程 ${pid} 正在使用或清理当前工作副本的构建产物`)
  }
}

export function useBuild(checkout: string, developmentWriter = false): void {
  const key = prefix(checkout)
  register(key)
  assertIdle(`${key}clean-`, false)
  if (developmentWriter) {
    const writer = `${key}dev-`
    assertIdle(writer, false, register(writer))
  }
}

export function reserveBuildCleanup(checkout: string, dryRun: boolean): void {
  const key = prefix(checkout)
  const cleaner = `${key}clean-`
  assertIdle(cleaner, dryRun, dryRun ? undefined : register(cleaner))
  assertIdle(key, dryRun)
}

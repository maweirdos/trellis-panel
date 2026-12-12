import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporaryRoot } from './temporary.mts'

function prefix(checkout: string): string {
  const path = realpathSync.native(checkout)
  const key = createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path).digest('hex')
  return `build-${key}-`
}

export function useBuild(checkout: string): void {
  const file = join(temporaryRoot(), `${prefix(checkout)}${process.pid}-${randomUUID()}`)
  writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
  process.once('exit', () => {
    try { unlinkSync(file) } catch { return }
  })
}

export function assertBuildIdle(checkout: string, dryRun: boolean): void {
  const root = temporaryRoot(false)
  if (!lstatSync(root, { throwIfNoEntry: false })) return
  const key = prefix(checkout)
  for (const name of readdirSync(root)) {
    if (!name.startsWith(key)) continue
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
    throw new Error(`进程 ${pid} 正在使用当前工作副本的构建产物，请先退出桌面、后台和团队服务`)
  }
}

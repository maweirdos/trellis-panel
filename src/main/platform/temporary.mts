import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const operationName = /^prompt-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const retention = 24 * 60 * 60 * 1000

export function temporaryRoot(create = true): string {
  const directory = join(realpathSync.native(tmpdir()), 'crux')
  if (create) {
    try { mkdirSync(directory, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  const stat = lstatSync(directory, { throwIfNoEntry: false })
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink() ||
    (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)))) {
    throw new Error('临时目录归属或权限异常')
  }
  return directory
}

function owner(directory: string, name: string): { pid: number; created: number } | undefined {
  if (!operationName.test(name)) return
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) return
  const files = readdirSync(directory)
  if (!files.includes('owner.json')) return
  for (const file of files) {
    if (file !== 'owner.json' && file !== 'prompt.md') return
    const info = lstatSync(join(directory, file))
    if (!info.isFile() || info.nlink !== 1 || (file === 'owner.json' && info.size > 512)) return
  }
  const record = JSON.parse(readFileSync(join(directory, 'owner.json'), 'utf8'))
  if (record.version !== 1 || record.name !== name || !Number.isSafeInteger(record.pid) || record.pid < 1 ||
    !Number.isSafeInteger(record.created) || record.created <= 0 || record.inode !== String(stat.ino) ||
    record.device !== String(stat.dev)) return
  return { pid: record.pid, created: record.created }
}

function release(directory: string): void {
  const prompt = join(directory, 'prompt.md')
  if (lstatSync(prompt, { throwIfNoEntry: false })) unlinkSync(prompt)
  unlinkSync(join(directory, 'owner.json'))
  rmdirSync(directory)
}

export async function withTemporaryPrompt<Result>(text: string, send: (path: string) => Promise<Result>): Promise<Result> {
  const name = `prompt-${randomUUID()}`
  const directory = join(temporaryRoot(), name)
  mkdirSync(directory, { mode: 0o700 })
  const stat = lstatSync(directory)
  const created = Date.now()
  const marker = { version: 1, name, pid: process.pid, created, inode: String(stat.ino), device: String(stat.dev) }
  writeFileSync(join(directory, 'owner.json'), JSON.stringify(marker), { flag: 'wx', mode: 0o600 })
  try {
    const file = join(directory, 'prompt.md')
    writeFileSync(file, text, { flag: 'wx', mode: 0o600 })
    return await send(file)
  } finally {
    try {
      const current = owner(join(temporaryRoot(false), name), name)
      if (current?.pid === process.pid && current.created === created) release(directory)
    } catch { process.emitWarning('临时指令文件清理未完成', { code: 'PROMPT_CLEANUP_FAILED' }) }
  }
}

export function collectExpiredPrompts(dryRun: boolean, includeRecent: boolean): string[] {
  const root = temporaryRoot(false)
  if (!lstatSync(root, { throwIfNoEntry: false })) return []
  const items: string[] = []
  for (const name of readdirSync(root)) {
    try {
      const directory = join(root, name)
      const record = owner(directory, name)
      if (!record || (!includeRecent && Date.now() - record.created < retention)) continue
      try { process.kill(record.pid, 0); continue }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue }
      const current = owner(join(temporaryRoot(false), name), name)
      if (!current || current.pid !== record.pid || current.created !== record.created) continue
      if (!dryRun) release(directory)
      items.push(name)
    } catch { continue }
  }
  return items
}

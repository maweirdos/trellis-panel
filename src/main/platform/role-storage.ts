import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { readBounded, writeExclusive } from './files'

const ephemeralName = /^(?:gui-launcher|control|maintenance)-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const retention = 10 * 60 * 1000
const marker = '.crux-owner.json'

function identity(directory: string): string {
  const stat = lstatSync(directory, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync.native(directory) !== directory) {
    throw new Error('进程会话目录已被重定向')
  }
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

function removeRole(root: string, name: string, expected?: string): void {
  if (!ephemeralName.test(name)) return
  const directory = join(root, name)
  try {
    const key = identity(directory)
    const file = join(directory, marker)
    const text = readBounded(file, 512)
    const owner = JSON.parse(text)
    if (owner.name !== name || owner.key !== key || !Number.isSafeInteger(owner.pid) || owner.pid < 1) return
    if (expected !== undefined) {
      if (text !== expected || owner.pid !== process.pid) return
    } else {
      if (!Number.isSafeInteger(owner.created) || owner.created <= 0 || Date.now() - owner.created < retention) return
      try { process.kill(owner.pid, 0); return }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return }
    }
    if (identity(directory) === key && readBounded(file, 512) === text) rmSync(directory, { recursive: true })
  } catch { return }
}

export function createRoleSession(root: string, role: string): string {
  const name = `${role}-${randomUUID()}`
  if (!ephemeralName.test(name)) throw new Error('无效的临时进程角色')
  const directory = join(root, name)
  mkdirSync(directory, { mode: 0o700 })
  const text = JSON.stringify({ name, key: identity(directory), pid: process.pid, created: Date.now() })
  writeExclusive(join(directory, marker), text)
  process.once('exit', () => removeRole(root, name, text))
  return directory
}

export function collectRoleSessions(root: string): void {
  for (const name of readdirSync(root)) removeRole(root, name)
}

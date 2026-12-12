import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { readBounded, writeExclusiveAtomic } from './files.ts'

export type ProfileMode = 'development' | 'production'

export function appDataDirectory(): string {
  if (process.platform === 'win32') return process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support')
  return process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
}

export function installationRoot(): string {
  const base = process.env.LOCALAPPDATA || join(homedir(), '.local', 'share')
  if (!isAbsolute(base)) throw new Error('安装身份目录必须是绝对路径')
  for (const name of ['crux', 'Crux', 'TrellisPanel']) {
    const directory = join(base, name)
    const stat = lstatSync(directory, { throwIfNoEntry: false })
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('安装身份目录不可用')
    if (lstatSync(join(directory, 'installation.json'), { throwIfNoEntry: false })) return directory
  }
  return join(base, 'crux')
}

export function resolveProfileRoot(legacy: string, mode: ProfileMode, appPath: string, claim = false): string {
  const local = process.env.LOCALAPPDATA
  if (process.platform !== 'win32' || !local || !isAbsolute(local)) return legacy
  const development = mode === 'development'
  const checkout = development ? createHash('sha256').update(realpathSync.native(appPath).toLowerCase()).digest('hex') : 'default'
  let fresh = local
  const previous = join(legacy, 'daemon-v1', mode)
  const has = (file: string): boolean => Boolean(lstatSync(file, { throwIfNoEntry: false }))
  for (const part of ['crux', 'profiles', mode, checkout.slice(0, 16)]) {
    fresh = join(fresh, part)
    const stat = lstatSync(fresh, { throwIfNoEntry: false })
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('应用配置目录已被重定向')
  }
  if (has(join(fresh, 'daemon-v1', mode)) || has(join(fresh, 'settings.json'))) return fresh
  if (!has(previous)) {
    if (!development && !has(join(legacy, 'daemon-v1', 'development')) &&
      ['settings.json', 'acp', 'team-platform', 'crux', 'task-worktrees', 'access-token', 'access-token.protected'].some(name => has(join(legacy, name)))) return legacy
    return fresh
  }
  if (!development) return legacy
  if (has(join(legacy, 'daemon-v1', 'production'))) return fresh
  const directory = profileDirectory(legacy, previous, false)
  const binding = join(directory, 'checkout.sha256')
  if (!has(binding)) {
    const lease = join(directory, 'owner', 'lease.json')
    const active = has(lease) ? JSON.parse(readBounded(lease, 8192)).identity?.installationId : undefined
    if (active && active !== checkout) return fresh
    if (!claim) return legacy
    try { writeExclusiveAtomic(binding, checkout) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  const owner = readBounded(binding, 64)
  if (!/^[a-f0-9]{64}$/.test(owner)) throw new Error('开发数据目录的工作副本标识损坏，请保留原目录')
  return owner === checkout ? legacy : fresh
}

export function profileRoot(app: { getPath(name: 'userData'): string }): string {
  const root = app.getPath('userData')
  if (!isAbsolute(root)) throw new Error('应用数据目录必须使用绝对路径')
  return root
}

export function profileData(root: string) {
  if (!isAbsolute(root)) throw new Error('应用数据目录必须使用绝对路径')
  return {
    root,
    team: join(root, 'team-platform'),
    workspace: join(root, 'conversation-v2-workspace'),
    worktrees: join(root, 'task-worktrees'),
    sessions: join(root, 'task-execution-sessions'),
    speech: join(root, 'speech'),
    endpoint: join(root, 'access-endpoint.json')
  }
}

export function profilePaths(root: string, mode: ProfileMode) {
  const runtime = join(root, 'daemon-v1', mode)
  const cache = join(root, 'cache', mode)
  return {
    ...profileData(root), runtime, cache,
    plugins: join(root, 'plugins', mode),
    compileCache: join(cache, 'v8'),
    logs: join(root, 'logs', mode),
    state: join(root, 'state', mode)
  }
}

export function modelCatalogPath(root: string, mode: ProfileMode, create: boolean): string {
  const legacy = join(root, 'models-dev.json')
  const path = lstatSync(legacy, { throwIfNoEntry: false }) ? legacy
    : join(profileDirectory(root, profilePaths(root, mode).cache, create), 'models-dev.json')
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink())) throw new Error('模型目录缓存不是安全的普通文件')
  return path
}

export function profileDirectory(root: string, target: string, create = true): string {
  const parts = relative(root, target).split(sep)
  if (!isAbsolute(root) || !isAbsolute(target) || parts.some(part => !part || part === '..' || part.includes(':'))) {
    throw new Error('无效的应用数据子目录')
  }
  let current = realpathSync.native(root)
  for (const part of parts) {
    current = join(current, part)
    if (create) {
      try { mkdirSync(current, { mode: 0o700 }) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    }
    const stat = lstatSync(current)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('应用数据子目录已被重定向')
  }
  return current
}

export function projectRuntimePath(root: string): string {
  if (!isAbsolute(root)) throw new Error('工程数据目录必须以绝对路径定位')
  let directory = root
  for (const name of ['.trellis', '.panel', 'runtime']) {
    directory = join(directory, name)
    const stat = lstatSync(directory, { throwIfNoEntry: false })
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('工程运行目录已被重定向')
  }
  return directory
}

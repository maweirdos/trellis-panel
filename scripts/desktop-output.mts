import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readBounded, writeAtomic, writeExclusive } from '../src/main/platform/files.ts'
import { profileDirectory } from '../src/main/platform/storage-paths.ts'
import { selectedNativeBuild } from '../src/main/platform/native-build.mts'
import { preloadEntries } from '../src/main/platform/preload-entries.mts'

const buildId = /^[a-f0-9]{24}$/
const ownershipVersion = 2
const retention = 24 * 60 * 60 * 1000
export const desktopEntries = [
  'main/index.js', 'main/gui.js', 'main/gui-scope.js', 'main/daemon-host.js', 'main/daemon-cli.js',
  'main/daemon-control.js', 'main/daemon-maintenance.js', ...preloadEntries.map(entry => `preload/${entry}.js`)
]
const required = [
  ...desktopEntries, 'main/plugin-worker.js',
  'renderer/index.html', 'renderer/docx-preview.html', 'pi-engine/engine.mjs', 'pi-engine/text-completion.mjs',
  'project-tools/manifest.json', 'open-artifact/runtime-manifest.json'
]

function base(root: string, create = false): string {
  return profileDirectory(root, join(root, 'dist', 'desktop'), create)
}

function identity(directory: string) {
  const stat = lstatSync(directory, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync.native(directory) !== directory) {
    throw new Error('构建目录已重定向')
  }
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

function record(directory: string, name: string) {
  const path = join(directory, name)
  if (lstatSync(path).nlink !== 1) throw new Error('构建记录存在其他链接')
  return JSON.parse(readBounded(path, 2048))
}

function locate(root: string, id: string) {
  if (typeof id !== 'string' || !buildId.test(id)) throw new Error('无效的桌面构建编号')
  const directory = join(base(root), id)
  const key = identity(directory)
  const output = profileDirectory(directory, join(directory, 'out'), false)
  return { directory, output, key }
}

function owned(root: string, id: string) {
  const { directory, output, key } = locate(root, id)
  const owner = record(directory, 'owner.json')
  if (owner.version !== ownershipVersion || owner.id !== id || owner.key !== key ||
      !Number.isSafeInteger(owner.pid) || owner.pid < 1 || !Number.isSafeInteger(owner.created) || owner.created < 1) {
    throw new Error('无法确认桌面构建目录归属')
  }
  return { directory, output, owner }
}

export function beginDesktopBuild(root: string): string {
  const id = randomBytes(12).toString('hex')
  const directory = join(base(root, true), id)
  mkdirSync(directory)
  writeExclusive(join(directory, 'owner.json'), JSON.stringify({
    version: ownershipVersion, id, pid: process.pid, created: Date.now(), key: identity(directory)
  }))
  mkdirSync(join(directory, 'out'))
  return id
}

export function desktopOutput(root: string, production = false): string {
  const id = process.env.CRUX_BUILD_ID
  if (id === undefined && !production) return profileDirectory(root, join(root, 'out'))
  if (!id) throw new Error('请通过 npm run build 或 npm run dist:dir 构建桌面应用')
  const { output, directory, owner } = owned(root, id)
  if (owner.pid !== process.pid || lstatSync(join(directory, 'manifest.json'), { throwIfNoEntry: false })) {
    throw new Error('拒绝修改其他进程或已经发布的构建')
  }
  return output
}

async function inventory(output: string) {
  const digest = createHash('sha256')
  const names: string[] = []
  function visit(parent: string, prefix: string): void {
    for (const item of readdirSync(parent, { withFileTypes: true }).sort((left, right) => left.name < right.name ? -1 : 1)) {
      if (item.isDirectory() && !item.isSymbolicLink()) visit(join(parent, item.name), `${prefix}${item.name}/`)
      else if (item.isFile()) names.push(prefix + item.name)
      else throw new Error('构建包含重定向或无效文件')
    }
  }
  visit(output, '')
  const hashes: Buffer[] = []
  let next = 0
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < names.length) {
      const index = next++
      const path = join(output, names[index])
      const stat = await lstat(path)
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('构建包含重定向或共享文件')
      hashes[index] = createHash('sha256').update(await readFile(path)).digest()
    }
  }))
  names.forEach((name, index) => digest.update(name).update('\0').update(hashes[index]))
  return { files: names.length, sha256: digest.digest('hex') }
}

export async function inspectDesktopBuild(root: string, packaged: boolean) {
  const output = desktopOutput(root, true)
  const assets = packaged ? [...required, 'pi-engine/sdk-manifest.json', 'speech/worker.mjs'] : required
  for (const file of assets) {
    const stat = lstatSync(join(output, file))
    if (!stat.isFile() || !stat.size) throw new Error(`桌面构建产物无效 ${file}`)
  }
  if (process.platform === 'win32') selectedNativeBuild(join(output, 'daemon-native'))
  return { version: 1, id: process.env.CRUX_BUILD_ID!, packaged, ...await inventory(output) }
}

export async function publishDesktopBuild(root: string, build: Awaited<ReturnType<typeof inspectDesktopBuild>>): Promise<void> {
  const { id } = build
  const output = desktopOutput(root, true)
  const parent = base(root)
  if (id !== process.env.CRUX_BUILD_ID || (build.packaged && (await inventory(output)).sha256 !== build.sha256)) {
    throw new Error('桌面构建在打包期间发生变化')
  }
  writeExclusive(join(parent, id, 'manifest.json'), JSON.stringify(build))
  writeAtomic(join(parent, 'current.json'), JSON.stringify({ version: 1, id }), { retryWindowsRename: true })
}

function currentId(root: string): string {
  const current = record(base(root), 'current.json')
  if (current.version !== 1 || typeof current.id !== 'string' || !buildId.test(current.id)) throw new Error('桌面构建指针无效')
  return current.id
}

export async function verifyDesktopBuild(root: string, id = currentId(root)) {
  const { directory, output } = locate(root, id)
  const manifest = record(directory, 'manifest.json')
  const actual = await inventory(output)
  if (manifest.version !== 1 || manifest.id !== id || typeof manifest.packaged !== 'boolean' ||
      manifest.files !== actual.files || manifest.sha256 !== actual.sha256) throw new Error('桌面构建清单与文件不一致')
  return actual
}

export async function pruneDesktopBuilds(root: string, dryRun: boolean, all: boolean): Promise<string[]> {
  const parent = join(root, 'dist', 'desktop')
  if (!lstatSync(parent, { throwIfNoEntry: false })) return []
  const names = readdirSync(base(root))
  const current = names.includes('current.json') ? currentId(root) : undefined
  const candidates: string[] = []
  for (const id of names) {
    if (!buildId.test(id) || (!all && id === current)) continue
    const candidate = join(parent, id)
    identity(candidate)
    if (!lstatSync(join(candidate, 'owner.json'), { throwIfNoEntry: false }) ||
        record(candidate, 'owner.json').version !== ownershipVersion) continue
    const { directory, owner } = owned(root, id)
    if (!all && Date.now() - owner.created < retention) continue
    try { process.kill(owner.pid, 0); continue }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    const entries = readdirSync(directory)
    if (entries.some(name => !['out', 'manifest.json', 'owner.json'].includes(name))) continue
    if (entries.includes('manifest.json')) await verifyDesktopBuild(root, id)
    else if (id === current) throw new Error('当前桌面构建缺少清单')
    else await inventory(join(directory, 'out'))
    candidates.push(id)
  }
  if (!dryRun) {
    if (current && candidates.includes(current)) rmSync(join(base(root), 'current.json'))
    for (const id of candidates) rmSync(owned(root, id).directory, { recursive: true, maxRetries: 2 })
  }
  return candidates
}

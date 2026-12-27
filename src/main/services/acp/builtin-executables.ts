import { createHash } from 'node:crypto'
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync, type BigIntStats } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { readBounded } from '@main/platform/files'
import { isPackagedApp } from '@main/platform/host-env'
import release from '@main/platform/node-runtime-release.json'
import { ACP_PRESETS, type AcpPresetId } from './runtime-catalog'
import { resolveZcodeOverride } from './zcode-installation'

const digests = new Map<string, { stamp: string; hash: string }>()
const npmManifest = z.object({
  name: z.string(), version: z.string(), bin: z.union([z.string(), z.record(z.string(), z.string())]),
})

export function regularFile(path: string): boolean {
  try { return statSync(path).isFile() } catch { return false }
}

export function findExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (isAbsolute(command)) return regularFile(command) ? command : undefined
  if (!command || /[\\/]/.test(command)) return undefined
  const suffixes = process.platform === 'win32' && !extname(command) ? ['.exe', '.cmd', '.bat'] : ['']
  for (const raw of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    const directory = raw.replace(/^"|"$/g, '')
    if (!isAbsolute(directory)) continue
    for (const suffix of suffixes) {
      const candidate = join(directory, `${command}${suffix}`)
      if (regularFile(candidate)) return candidate
    }
  }
  return undefined
}

function physicalStamp(physical: string, entry: BigIntStats): string {
  if (!entry.isFile()) throw new Error('启动文件不是普通文件')
  return JSON.stringify([physical, ...[entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs, entry.birthtimeNs].map(String)])
}

export function fileStamp(path: string): string {
  return physicalStamp(realpathSync.native(path), statSync(path, { bigint: true }))
}

export function executableIdentity(path: string, maxBytes = 256 * 1024 * 1024): { stamp: string; hash: string } {
  const physical = realpathSync.native(path)
  const file = statSync(physical, { bigint: true })
  const stamp = physicalStamp(physical, file)
  if (file.size <= 0n || file.size > BigInt(maxBytes)) throw new Error('启动文件为空或超过大小限制，请核对安装')
  const cached = digests.get(physical)
  if (cached?.stamp === stamp) return cached
  const hash = createHash('sha256')
  const limit = Number(file.size)
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1))
  const descriptor = openSync(physical, 'r')
  try {
    const unchanged = (): boolean => physicalStamp(physical, fstatSync(descriptor, { bigint: true })) === stamp
    if (!unchanged()) throw new Error('启动文件已变化，请重新探测')
    let total = 0
    while (total <= limit) {
      const length = readSync(descriptor, buffer, 0, Math.min(buffer.length, limit + 1 - total), total)
      if (!length) break
      hash.update(buffer.subarray(0, length))
      total += length
    }
    if (total !== limit || !unchanged() || fileStamp(path) !== stamp) throw new Error('启动文件已变化，请重新探测')
  } finally { closeSync(descriptor) }
  const result = { stamp, hash: hash.digest('hex') }
  if (digests.size >= 128) digests.clear()
  digests.set(physical, result)
  return result
}

function inside(root: string, path: string): boolean {
  const local = relative(root, path)
  return !!local && local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local)
}

function bundledNode(): string | undefined {
  if (!isPackagedApp() || process.platform !== release.platform || process.arch !== release.arch || !process.resourcesPath) return undefined
  try {
    const resources = realpathSync.native(process.resourcesPath)
    const root = realpathSync.native(join(resources, 'node-runtime', 'win-x64'))
    const node = realpathSync.native(join(root, release.executable))
    const license = realpathSync.native(join(root, 'LICENSE'))
    if (inside(resources, root) && inside(root, node) && inside(root, license)
      && executableIdentity(node, 150 * 1024 * 1024).hash === release.sha256
      && executableIdentity(license, 1024 * 1024).hash === release.licenseSha256) return node
  } catch { return undefined }
  return undefined
}

export function builtinNode(explicit: string | undefined, env: NodeJS.ProcessEnv): string {
  const selected = explicit || bundledNode() || findExecutable(process.platform === 'win32' ? 'node.exe' : 'node', env)
  if (!selected || !isAbsolute(selected) || !regularFile(selected)) {
    throw new Error(explicit ? '手动指定的 Node.js 路径不可用，请重新选择' : '未找到可用的独立 Node.js')
  }
  const physical = realpathSync.native(selected)
  if (process.platform === 'win32' && extname(physical).toLowerCase() !== '.exe'
    || process.versions.electron && physical.toLowerCase() === realpathSync.native(process.execPath).toLowerCase()) {
    throw new Error('请选择独立 Node.js 可执行文件')
  }
  return physical
}

export function resolveZcodeExecutableFor(manual: string | undefined, env: NodeJS.ProcessEnv): { path: string; manual: boolean } | undefined {
  const configured = manual || env.CRUX_ZCODE_BIN || env.TRELLIS_ZCODE_BIN || env.ZCODE_BIN
  if (configured) {
    const path = resolveZcodeOverride(configured)
    return path ? { path, manual: true } : undefined
  }
  const onPath = findExecutable(ACP_PRESETS.zcode.commandName, env)
  if (onPath) return { path: onPath, manual: false }
  const standard = process.platform === 'win32' && env.LOCALAPPDATA
    ? join(env.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs')
    : process.platform === 'darwin' ? '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs' : undefined
  return standard && isAbsolute(standard) && regularFile(standard) ? { path: standard, manual: false } : undefined
}

export function resolveAntigravityExecutableFor(manual: string | undefined, env: NodeJS.ProcessEnv): { path: string; manual: boolean } | undefined {
  const configured = manual || env.AGY_EXECUTABLE?.trim()
  if (configured) {
    return isAbsolute(configured) && regularFile(configured) ? { path: configured, manual: true } : undefined
  }
  const onPath = findExecutable(ACP_PRESETS.antigravity.commandName, env)
  if (onPath) return { path: onPath, manual: false }
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
  const candidates = process.platform === 'win32'
    ? (() => {
        const localAppData = Object.entries(env).findLast(([key]) => key.toUpperCase() === 'LOCALAPPDATA')?.[1]?.trim() || join(home, 'AppData', 'Local')
        return [join(localAppData, 'agy', 'bin', 'agy.exe'), join(localAppData, 'agy', 'bin', 'agy.EXE')]
      })()
    : [join(home, '.local', 'bin', 'agy')]
  const standard = candidates.find(candidate => isAbsolute(candidate) && regularFile(candidate))
  return standard ? { path: standard, manual: false } : undefined
}

type CliId = AcpPresetId | 'pi'
export type BuiltinCli = {
  path: string
  entry: string
  script: boolean
  manifest?: string
  version?: string
}

function verifyPiShim(contents: string, target: string): void {
  const lines = contents.split(/\r?\n/).map(line => line.trim().toLowerCase()).filter(Boolean)
  const invocation = lines.pop()
  const script = target.trim().toLowerCase()
  const prefix = lines.join('\n')
  const simple = prefix === '@echo off\nset dp0=%~dp0' && invocation === `node ${script}`
  const npm = prefix === [
    '@echo off', 'goto start', ':find_dp0', 'set dp0=%~dp0', 'exit /b', ':start', 'setlocal', 'call :find_dp0',
    'if exist "%dp0%\\node.exe" (', 'set "_prog=%dp0%\\node.exe"', ') else (', 'set "_prog=node"',
    'set pathext=%pathext:;.js;=;%', ')',
  ].join('\n') && invocation?.replace(/ +/g, ' ') === `endlocal & goto #_undefined_# 2>nul || title %comspec% & "%_prog%" ${script}`
  if (!simple && !npm) throw new Error('无法核实 Pi CLI 的批处理启动命令，请使用 npm 安装的 pi.cmd 或 pi.exe')
}

function npmEntry(shim: string, id: CliId): string {
  const contents = readBounded(shim, 16 * 1024)
  const targets = [...contents.matchAll(/"(?:%dp0%|%~dp0)[\\/]*([^"%\r\n]+)"\s+%\*\s*$/gim)]
  if (targets.length !== 1 || !/\bnode(?:\.exe)?["\s]/i.test(contents)) throw new Error('无法核实 npm 启动脚本，请指定已安装的 CLI 入口')
  if (id === 'pi') verifyPiShim(contents, targets[0][0])
  return realpathSync.native(resolve(dirname(shim), targets[0][1]))
}

function verifyPackageBin(entry: string, id: Exclude<CliId, 'zcode'>): { manifest: string; version: string } {
  const expected = id === 'pi' ? ACP_PRESETS['pi-acp'].dependency : ACP_PRESETS[id]
  if (!expected.npmPackage) {
    throw new Error(`${expected.name} 需要官方原生可执行文件 (${expected.commandName})，不能使用脚本入口`)
  }
  for (let root = dirname(entry), depth = 0; depth < 6; depth++, root = dirname(root)) {
    const manifest = join(root, 'package.json')
    if (!regularFile(manifest)) continue
    try {
      const data = npmManifest.parse(JSON.parse(readBounded(manifest, 512 * 1024)))
      const bin = typeof data.bin === 'string' ? data.bin : data.bin[expected.commandName]
      if (data.name === expected.npmPackage && bin && !isAbsolute(bin) && inside(root, entry)
        && realpathSync.native(resolve(root, bin)) === entry) return { manifest, version: data.version }
    } catch { break }
  }
  throw new Error(`无法核实 ${expected.npmPackage} 的 ${expected.commandName} 入口，请检查所选安装`)
}

export function builtinCli(id: CliId, selected: string): BuiltinCli {
  if (!isAbsolute(selected) || !regularFile(selected)) throw new Error(`所选 ${id} 路径不可用，请重新指定`)
  const path = realpathSync.native(selected)
  const shim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(path)
  if (id === 'antigravity' && shim) {
    throw new Error('Antigravity CLI 需要原生可执行文件 (agy.exe)，不支持批处理脚本')
  }
  const entry = shim ? npmEntry(path, id) : path
  if (id === 'antigravity' && /^gemini(?:\.exe)?$/i.test(basename(entry))) {
    throw new Error('所选程序是 Gemini CLI，请选择 Antigravity CLI 的 agy 可执行文件')
  }
  if (/\.[cm]?js$/i.test(entry)) {
    if (id === 'zcode') {
      if (shim && basename(entry).toLowerCase() !== 'zcode.cjs') throw new Error('请指定 ZCode 官方安装目录')
      return { path, entry, script: true }
    }
    return { path, entry, script: true, ...verifyPackageBin(entry, id) }
  }
  if (shim || process.platform === 'win32' && !/\.exe$/i.test(entry)) throw new Error(`无法直接启动 ${id}，请选择可执行文件或已安装的 npm 入口`)
  accessSync(entry, constants.X_OK)
  return { path, entry, script: false }
}

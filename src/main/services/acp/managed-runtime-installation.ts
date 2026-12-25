import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { readBounded } from '@main/platform/files'
import { executableIdentity } from './builtin-executables'
import { MANAGED_ADAPTERS, type ManagedAdapterId } from './runtime-catalog'
import { objectValue } from './types'

export const MANAGED_RUNTIME_SETUP_TIMEOUT_MS = 600_000
export const MANAGED_RUNTIME_RECEIPT = 'crux-runtime.json'

const zcodeFiles = {
  'cli.js': '47df5e22a37433579fd791913014e53d9ce25e6dd8190d4eb13d33c8b3515146',
  'utils.js': '696a372e67f8ae64361757ff4c55c812aa45f92c003bb865b83a25c4e2d0c6e5',
  'config/account-provider.js': 'cb7b057f32ecdaf4bbb49fc4f7bdc4f9e6f957b0d444f6f3a68fa1d669e6967c',
  'config/bridge-accounts.js': '7de2265461435fed2dc7379e4c92cb99b9a2af3da74356dd40e9ec5e0b2b0709',
  'config/team-plan-verdict.js': '1e8b073d4e225f034942105a7149361598614f2f0f0858dcb5da5fe13d000bd6',
  'config/official-mcp-auth.js': 'a62b353b5c1ff55c9776d8c7fad327c7e3198ae15edd7d88e4949543f9ad4bdb',
}

export type ManagedRuntimeInspection =
  | { status: 'ready'; entry: string }
  | { status: 'missing' }
  | { status: 'incomplete'; issue: string }

interface CodexPlatformTarget {
  packageName: string
  targetTriple: string
  binaryName: string
}

function regularFile(path: string): boolean {
  try { return statSync(path).isFile() } catch { return false }
}

function codexPlatformTarget(platform: NodeJS.Platform, arch: string): CodexPlatformTarget | undefined {
  if (platform === 'win32') {
    if (arch === 'x64') return { packageName: '@openai/codex-win32-x64', targetTriple: 'x86_64-pc-windows-msvc', binaryName: 'codex.exe' }
    if (arch === 'arm64') return { packageName: '@openai/codex-win32-arm64', targetTriple: 'aarch64-pc-windows-msvc', binaryName: 'codex.exe' }
    return undefined
  }
  if (platform === 'darwin') {
    if (arch === 'x64') return { packageName: '@openai/codex-darwin-x64', targetTriple: 'x86_64-apple-darwin', binaryName: 'codex' }
    if (arch === 'arm64') return { packageName: '@openai/codex-darwin-arm64', targetTriple: 'aarch64-apple-darwin', binaryName: 'codex' }
    return undefined
  }
  if (platform === 'linux' || platform === 'android') {
    if (arch === 'x64') return { packageName: '@openai/codex-linux-x64', targetTriple: 'x86_64-unknown-linux-musl', binaryName: 'codex' }
    if (arch === 'arm64') return { packageName: '@openai/codex-linux-arm64', targetTriple: 'aarch64-unknown-linux-musl', binaryName: 'codex' }
  }
  return undefined
}

function checkCodexPlatformDependency(adapterEntry: string, platform: NodeJS.Platform, arch: string): string | undefined {
  let codexEntry: string
  try { codexEntry = createRequire(adapterEntry).resolve('@openai/codex/bin/codex.js') }
  catch { return '缺少 @openai/codex 入口文件' }
  const target = codexPlatformTarget(platform, arch)
  if (!target) return undefined
  let vendorRoot: string
  try {
    const platformManifest = createRequire(codexEntry).resolve(`${target.packageName}/package.json`)
    vendorRoot = join(dirname(platformManifest), 'vendor')
  } catch {
    vendorRoot = join(dirname(codexEntry), '..', 'vendor')
  }
  const binary = join(vendorRoot, target.targetTriple, 'bin', target.binaryName)
  return regularFile(binary) ? undefined : `缺少平台依赖 ${target.packageName} 或可执行文件 ${target.binaryName}`
}

function checkClaudePlatformDependency(adapterEntry: string, platform: NodeJS.Platform, arch: string): string | undefined {
  let sdkEntryPath: string
  try { sdkEntryPath = createRequire(adapterEntry).resolve('@anthropic-ai/claude-agent-sdk') }
  catch { return '缺少 @anthropic-ai/claude-agent-sdk 依赖' }
  const sdkManifestPath = join(dirname(sdkEntryPath), 'package.json')
  let optionalDeps: Record<string, unknown>
  try { optionalDeps = objectValue(objectValue(JSON.parse(readFileSync(sdkManifestPath, 'utf8'))).optionalDependencies) }
  catch { return '无法读取 @anthropic-ai/claude-agent-sdk 清单' }
  const basePackage = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`
  const candidates = platform === 'linux' ? [basePackage, `${basePackage}-musl`] : [basePackage]
  const declared = candidates.filter((name) => typeof optionalDeps[name] === 'string')
  if (declared.length === 0) return undefined
  const sdkRequire = createRequire(sdkManifestPath)
  const binaryName = platform === 'win32' ? 'claude.exe' : 'claude'
  for (const packageName of declared) {
    try {
      const platformManifest = sdkRequire.resolve(`${packageName}/package.json`)
      if (regularFile(join(dirname(platformManifest), binaryName))) return undefined
    } catch { /* Continue checking alternative platform variants such as musl. */ }
  }
  return `缺少平台依赖 ${declared[0]} 或可执行文件 ${binaryName}`
}

function checkManagedReceipt(directory: string, id: ManagedAdapterId): string | undefined {
  const spec = MANAGED_ADAPTERS[id]
  const current = join(directory, MANAGED_RUNTIME_RECEIPT)
  const receiptPath = existsSync(current) ? current : join(directory, 'trellis-runtime.json')
  if (!regularFile(receiptPath)) return `缺少安装完成标记 ${MANAGED_RUNTIME_RECEIPT}`
  try {
    const receipt = objectValue(JSON.parse(readFileSync(receiptPath, 'utf8')))
    if (receipt.schemaVersion !== 1 || receipt.packageName !== spec.packageName || receipt.version !== spec.version) {
      return '安装完成标记与目标版本不匹配'
    }
    return undefined
  } catch {
    return '安装完成标记损坏'
  }
}

export function inspectManagedRuntime(
  id: ManagedAdapterId,
  directory: string,
  options: { requireReceipt?: boolean; platform?: NodeJS.Platform; arch?: string } = {}
): ManagedRuntimeInspection {
  if (!existsSync(directory)) return { status: 'missing' }
  const spec = MANAGED_ADAPTERS[id]
  const packageDir = join(directory, 'node_modules', ...spec.packageName.split('/'))
  let entry: string
  try {
    const manifest = objectValue(JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')))
    if (manifest.version !== spec.version || manifest.name !== spec.packageName) {
      return { status: 'incomplete', issue: `适配器版本不匹配，预期 ${spec.packageName}@${spec.version}` }
    }
    const bin = typeof manifest.bin === 'string' ? manifest.bin : objectValue(manifest.bin)[spec.bin]
    if (typeof bin !== 'string') return { status: 'incomplete', issue: `缺少入口定义 ${spec.bin}` }
    if (id === 'zcode' && bin !== 'dist/cli.js') return { status: 'incomplete', issue: 'ZCode 社区适配器入口不匹配' }
    entry = join(packageDir, bin)
    if (!regularFile(entry)) return { status: 'incomplete', issue: `缺少适配器入口文件 ${bin}` }
    if (id === 'zcode') {
      if (existsSync(join(directory, 'config', 'zcode-acp', 'config.json'))) {
        return { status: 'incomplete', issue: 'ZCode 社区适配器的隔离配置已变化' }
      }
      const lock = JSON.parse(readBounded(join(directory, 'package-lock.json'), 2 * 1024 * 1024))
      const integrity = lock.packages?.['node_modules/zcode-acp-server']?.integrity
      if (integrity !== 'sha512-ZLKaTumeJEaSWVrPUHTMxfZzVkmY8ML03aoD9wxfbFZrcUIMAKuOgoNTnbsGGnQY4F2lkGwj8///Rr0f+u1Y1w=='
        || Object.entries(zcodeFiles).some(([name, hash]) => executableIdentity(join(dirname(entry), name)).hash !== hash)) {
        return { status: 'incomplete', issue: 'ZCode 社区适配器与指定发布包不匹配' }
      }
    }
  } catch {
    return { status: 'incomplete', issue: `缺少 ${spec.packageName} 清单文件` }
  }
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const platformIssue = id === 'codex'
    ? checkCodexPlatformDependency(entry, platform, arch)
    : id === 'claude'
      ? checkClaudePlatformDependency(entry, platform, arch)
      : undefined
  if (platformIssue) return { status: 'incomplete', issue: platformIssue }
  if (options.requireReceipt !== false) {
    const receiptIssue = checkManagedReceipt(directory, id)
    if (receiptIssue) return { status: 'incomplete', issue: receiptIssue }
  }
  return { status: 'ready', entry }
}

export function removeDirectoryQuietly(directory: string): void {
  try { rmSync(directory, { recursive: true, force: true }) } catch { /* Best-effort staging/backup cleanup. */ }
}

export function prepareManagedStagingDirectory(targetDirectory: string): string {
  const parent = dirname(targetDirectory)
  const staging = join(parent, `.${stageDirectoryPrefix(targetDirectory)}-${process.pid}`)
  mkdirSync(parent, { recursive: true })
  removeDirectoryQuietly(staging)
  mkdirSync(staging, { recursive: true })
  return staging
}

function stageDirectoryPrefix(targetDirectory: string): string {
  const parts = targetDirectory.split(/[\\/]/).filter(Boolean)
  const version = parts.at(-1) ?? 'runtime'
  return `${version}.stage`
}

export function promoteStagedDirectory(stagingDirectory: string, targetDirectory: string): void {
  if (!existsSync(targetDirectory)) {
    renameSync(stagingDirectory, targetDirectory)
    return
  }
  const backupDirectory = join(dirname(targetDirectory), `.${stageDirectoryPrefix(targetDirectory)}.old-${process.pid}-${Date.now()}`)
  renameSync(targetDirectory, backupDirectory)
  try {
    renameSync(stagingDirectory, targetDirectory)
  } catch (error) {
    if (!existsSync(targetDirectory) && existsSync(backupDirectory)) {
      try { renameSync(backupDirectory, targetDirectory) } catch { /* Preserve original failure. */ }
    }
    throw error
  }
  removeDirectoryQuietly(backupDirectory)
}

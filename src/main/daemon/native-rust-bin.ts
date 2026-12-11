import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

type RustHelperBinary = 'crux-guardian.exe' | 'crux-pipe.exe'

const DAEMON_NATIVE_DIR = 'daemon-native'

function normalizeWindowsPath(value: string): string {
  return value.toLowerCase()
}

/**
 * 验证候选目录及目标可执行文件均为非重解析点真实路径且严格归属预期根目录，
 * 防止符号链接/目录联接劫持原生辅助进程执行。
 */
function resolveVerifiedBinary(baseRoot: string, binary: RustHelperBinary): string | undefined {
  try {
    const resolvedRoot = resolve(baseRoot)
    if (!existsSync(resolvedRoot)) return undefined
    const rootStat = lstatSync(resolvedRoot)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return undefined
    const canonicalRoot = realpathSync.native(resolvedRoot)

    const nativeDir = join(canonicalRoot, DAEMON_NATIVE_DIR)
    if (!existsSync(nativeDir)) return undefined
    const dirStat = lstatSync(nativeDir)
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return undefined
    const canonicalDir = realpathSync.native(nativeDir)
    if (normalizeWindowsPath(canonicalDir) !== normalizeWindowsPath(join(canonicalRoot, DAEMON_NATIVE_DIR))) {
      return undefined
    }

    const candidate = join(canonicalDir, binary)
    if (!existsSync(candidate)) return undefined
    const fileStat = lstatSync(candidate)
    if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size <= 0) return undefined
    const canonicalFile = realpathSync.native(candidate)
    if (normalizeWindowsPath(canonicalFile) !== normalizeWindowsPath(join(canonicalDir, binary))) {
      return undefined
    }
    return canonicalFile
  } catch {
    return undefined
  }
}

function candidateBaseRoots(): string[] {
  const roots: string[] = []
  const bundleRoot = dirname(dirname(__dirname))
  const isPackagedBundle = ['app.asar', 'app.asar.unpacked'].includes(basename(bundleRoot))
  if (isPackagedBundle) {
    if (
      typeof process.resourcesPath === 'string' &&
      process.resourcesPath.length > 0 &&
      normalizeWindowsPath(resolve(dirname(bundleRoot))) === normalizeWindowsPath(resolve(process.resourcesPath))
    ) {
      roots.push(process.resourcesPath)
    }
    return roots
  }
  if (typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0) {
    roots.push(process.resourcesPath)
  }
  // 构建产物位于 out/main/*.js -> 上一级即 out/
  roots.push(resolve(__dirname, '..'))
  // 直接从源码路径 src/main/daemon 运行时 -> 上溯三级到仓库根下的 out/
  roots.push(resolve(__dirname, '../../../out'))
  return roots
}

function resolveRustHelper(binary: RustHelperBinary): string | undefined {
  if (process.platform !== 'win32') return undefined
  for (const baseRoot of candidateBaseRoots()) {
    const verified = resolveVerifiedBinary(baseRoot, binary)
    if (verified) return verified
  }
  return undefined
}

/**
 * 解析无窗原生 Rust `crux-guardian.exe` 路径（优先打包态 resources/daemon-native，其次开发态 out/daemon-native）。
 * 未构建或未通过路径归属/非重解析点核验时返回 undefined，由调用方无缝回退既有 C#/PowerShell 路径。
 */
export function resolveRustGuardianExecutable(): string | undefined {
  return resolveRustHelper('crux-guardian.exe')
}

/**
 * 解析无窗原生 Rust `crux-pipe.exe` 路径（优先打包态 resources/daemon-native，其次开发态 out/daemon-native）。
 * 未构建或未通过路径归属/非重解析点核验时返回 undefined，由调用方无缝回退既有 C#/PowerShell 路径。
 */
export function resolveRustPipeExecutable(): string | undefined {
  return resolveRustHelper('crux-pipe.exe')
}

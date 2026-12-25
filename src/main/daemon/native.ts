import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fastIsDirectoryProtected, fastProtectDirectory } from '@main/platform/win32-fast'
import { nativeResource } from '@main/platform/windows-native'
import { resolveRustGuardianExecutable, resolveRustPipeExecutable } from './native-rust-bin'

let cachedGuardianHash: string | null | undefined
function guardianBinaryHash(): string | null {
  if (cachedGuardianHash !== undefined) return cachedGuardianHash
  try {
    const core = readFileSync(nativeResource('windows-lifecycle-native.cs'))
    const entry = readFileSync(nativeResource('windows-guardian-main.cs'))
    const archTag = process.arch === 'ia32' ? 'x86' : 'x64'
    cachedGuardianHash = createHash('sha256').update(core).update(entry).update(`|guardian-v1|${archTag}`).digest('hex')
    return cachedGuardianHash
  } catch {
    cachedGuardianHash = null
    return null
  }
}

/**
 * 优先返回无窗原生 Rust `crux-guardian.exe`（零 CLR、零 conhost、WaitForMultipleObjects 0% 空载 CPU），
 * 缺失时回退至受保护 native-cache 目录内预编译的 C# guardian，仍不可用时由调用方回退 PowerShell 脚本。
 */
export function cachedGuardianExecutable(cacheDir: string): string | undefined {
  if (process.platform !== 'win32') return undefined
  const rustExe = resolveRustGuardianExecutable()
  if (rustExe) return rustExe
  const hash = guardianBinaryHash()
  if (!hash) return undefined
  try {
    if (!existsSync(cacheDir) || lstatSync(cacheDir).isSymbolicLink()) return undefined
    if (!fastIsDirectoryProtected(cacheDir) && !fastProtectDirectory(cacheDir)) return undefined
    const candidate = join(cacheDir, `crux-guardian-${hash}.exe`)
    if (!existsSync(candidate)) return undefined
    const stat = lstatSync(candidate)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return undefined
    return candidate
  } catch {
    return undefined
  }
}

let cachedPipeHash: string | null | undefined
export function pipeBinaryHash(): string | null {
  if (cachedPipeHash !== undefined) return cachedPipeHash
  try {
    const source = readFileSync(nativeResource('windows-pipe-main.cs'))
    const archTag = process.arch === 'ia32' ? 'x86' : 'x64'
    cachedPipeHash = createHash('sha256').update(source).update(`|pipe-v1|${archTag}`).digest('hex')
    return cachedPipeHash
  } catch {
    cachedPipeHash = null
    return null
  }
}

/**
 * 优先返回无窗原生 Rust `crux-pipe.exe`（零 CLR、零 conhost），
 * 缺失时回退至受保护 native-cache 目录内预编译的 C# 管道助手，仍不可用时由调用方回退 windows-pipe.ps1。
 */
export function cachedPipeExecutable(cacheDir?: string): string | undefined {
  if (process.platform !== 'win32') return undefined
  const rustExe = resolveRustPipeExecutable()
  if (rustExe) return rustExe
  if (!cacheDir) return undefined
  const hash = pipeBinaryHash()
  if (!hash) return undefined
  try {
    if (!existsSync(cacheDir) || lstatSync(cacheDir).isSymbolicLink()) return undefined
    if (!fastIsDirectoryProtected(cacheDir) && !fastProtectDirectory(cacheDir)) return undefined
    const candidate = join(cacheDir, `crux-pipe-${hash}.exe`)
    if (!existsSync(candidate)) return undefined
    const stat = lstatSync(candidate)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return undefined
    return candidate
  } catch {
    return undefined
  }
}

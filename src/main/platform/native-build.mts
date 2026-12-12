import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

export const nativeBuildSchema = 3
export const nativeBinaries = ['crux-guardian.exe', 'crux-pipe.exe'] as const
export type NativeBinary = typeof nativeBinaries[number]
type BinaryInfo = { size: number; sha256: string; subsystem: number }
type NativeManifest = {
  schemaVersion: number
  fingerprint: string
  arch: string
  binaries: Record<NativeBinary, BinaryInfo>
}

function checkedEntry(file: string, directory: boolean): number {
  const stat = lstatSync(file)
  if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile()) ||
    realpathSync.native(file).toLowerCase() !== file.toLowerCase()) {
    throw new Error(`原生组件路径无效 ${file}`)
  }
  return stat.size
}

export function nativeBuildId(manifest: NativeManifest): string {
  const digest = createHash('sha256')
  for (const binary of nativeBinaries) {
    const hash = manifest.binaries[binary].sha256
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('原生组件摘要无效')
    digest.update(hash)
  }
  return digest.digest('hex')
}

export function verifyNativeBuild(directory: string, manifest: NativeManifest): void {
  checkedEntry(directory, true)
  for (const binary of nativeBinaries) {
    const file = join(directory, binary)
    const entry = manifest.binaries[binary]
    const size = checkedEntry(file, false)
    if (size < 1 || size > 64 * 1024 * 1024 || size !== entry.size || entry.subsystem !== 2 ||
      createHash('sha256').update(readFileSync(file)).digest('hex') !== entry.sha256) {
      throw new Error(`原生组件校验失败 ${binary}`)
    }
  }
}

export function selectedNativeBuild(output: string): { directory: string; manifest: NativeManifest } | undefined {
  checkedEntry(output, true)
  const file = join(output, 'manifest.json')
  if (checkedEntry(file, false) > 8192) throw new Error('原生组件清单过大')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  if (manifest.schemaVersion !== nativeBuildSchema || manifest.arch !== process.arch) throw new Error('原生组件清单与当前平台不匹配')
  if (manifest.available === false) return
  const directory = join(output, nativeBuildId(manifest))
  verifyNativeBuild(directory, manifest)
  return { directory, manifest }
}

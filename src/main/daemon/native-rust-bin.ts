import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { getAppPath, isPackagedApp } from '@main/platform/host-env'
import { selectedNativeBuild, type NativeBinary } from '@main/platform/native-build.mts'

let selectedDirectory: string | null | undefined

function helperDirectory(): string | undefined {
  if (isPackagedApp()) {
    const directory = join(realpathSync.native(process.resourcesPath), 'daemon-native')
    if (lstatSync(directory).isSymbolicLink()) return
    return directory
  }
  if (selectedDirectory === undefined) {
    const output = join(realpathSync.native(getAppPath()), 'out', 'daemon-native')
    selectedDirectory = selectedNativeBuild(output)?.directory ?? null
  }
  return selectedDirectory ?? undefined
}

function resolveRustHelper(binary: NativeBinary): string | undefined {
  if (process.platform !== 'win32') return
  try {
    const directory = helperDirectory()
    if (!directory) return
    const candidate = join(directory, binary)
    const fileStat = lstatSync(candidate)
    if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size <= 0) return undefined
    const canonicalFile = realpathSync.native(candidate)
    if (canonicalFile.toLowerCase() !== candidate.toLowerCase()) return undefined
    return canonicalFile
  } catch {
    return undefined
  }
}

export function resolveRustGuardianExecutable(): string | undefined {
  return resolveRustHelper('crux-guardian.exe')
}

export function resolveRustPipeExecutable(): string | undefined {
  return resolveRustHelper('crux-pipe.exe')
}

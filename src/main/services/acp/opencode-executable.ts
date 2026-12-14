import { accessSync, closeSync, constants, openSync, readSync, realpathSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { readBounded } from '../../platform/files'
import { findExecutable, regularFile } from './builtin-executables'
import { OPENCODE_V2_PACKAGE } from './native-releases'

export function openCodeNpmEntry(prefix: string): string {
  return join(prefix, 'node_modules', OPENCODE_V2_PACKAGE, 'bin', 'opencode.exe')
}

export function openCodeInstallConflict(env: NodeJS.ProcessEnv, prefix?: string): boolean {
  if (findExecutable('opencode', env)) return true
  if (!prefix) return false
  const bin = process.platform === 'win32' ? prefix : join(prefix, 'bin')
  return ['', '.exe', '.cmd', '.bat', '.ps1'].some(suffix => regularFile(join(bin, `opencode${suffix}`)))
}

function executable(path: string): string | undefined {
  if (!isAbsolute(path) || !regularFile(path)) return undefined
  try {
    const physical = realpathSync.native(path)
    if (process.platform === 'win32') {
      if (!/\.exe$/i.test(physical)) return undefined
      const handle = openSync(physical, 'r')
      try {
        const header = Buffer.alloc(2)
        if (readSync(handle, header) !== 2 || header.toString() !== 'MZ') return undefined
      } finally { closeSync(handle) }
    } else accessSync(physical, constants.X_OK)
    return physical
  } catch { return undefined }
}

function npmExecutable(prefix: string): string | undefined {
  const entry = openCodeNpmEntry(prefix)
  if (!regularFile(entry)) return undefined
  try {
    const manifest = JSON.parse(readBounded(join(dirname(entry), '..', 'package.json'), 512 * 1024))
    if (manifest.name !== OPENCODE_V2_PACKAGE || !/^(?:\.\/)?bin\/opencode\.exe$/.test(manifest.bin?.opencode)) return undefined
    return executable(entry)
  } catch { return undefined }
}

export function resolveOpenCodeExecutable(manual: string | undefined, env: NodeJS.ProcessEnv): { path: string; manual: boolean } | undefined {
  const selected = manual || env.OPENCODE_EXECUTABLE
  if (selected) {
    const path = executable(selected)
    return path ? { path, manual: true } : undefined
  }
  const windows = process.platform === 'win32'
  const directories = (env.PATH ?? env.Path ?? '').split(delimiter).map(raw => raw.replace(/^"|"$/g, ''))
  if (windows && env.APPDATA) directories.push(join(env.APPDATA, 'npm'))
  for (const directory of new Set(directories.filter(isAbsolute))) {
    const path = executable(join(directory, windows ? 'opencode.exe' : 'opencode'))
      ?? (windows ? npmExecutable(directory) : undefined)
    if (path) return { path, manual: false }
  }
  return undefined
}

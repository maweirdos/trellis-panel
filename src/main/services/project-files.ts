import { statSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { FileEntry } from '../../shared/types'

export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

export function readFileEntry(dir: string, name: string): FileEntry | null {
  const p = join(dir, name)
  try {
    const st = statSync(p)
    return {
      name,
      path: p,
      kind: st.isDirectory() ? 'dir' : 'file',
      size: st.size,
      mtime: st.mtimeMs,
      ext: st.isDirectory() ? '' : extname(name).toLowerCase()
    }
  } catch {
    return null
  }
}

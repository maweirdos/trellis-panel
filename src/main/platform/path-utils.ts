import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'

export function canonicalDirectory(directory: string): string {
  let value: string
  try { value = realpathSync(resolve(directory)) } catch { value = resolve(directory) }
  return process.platform === 'win32' ? value.replace(/[\\/]+$/, '').toLowerCase() : value
}

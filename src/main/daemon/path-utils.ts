import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'

/** 规范化物理目录路径，纯 Node 零业务依赖，供 daemon 内核与各能力域共用。 */
export function canonicalDirectory(directory: string): string {
  let value: string
  try { value = realpathSync(resolve(directory)) } catch { value = resolve(directory) }
  return process.platform === 'win32' ? value.replace(/[\\/]+$/, '').toLowerCase() : value
}

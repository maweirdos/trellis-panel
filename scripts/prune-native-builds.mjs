import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { nativeBinaries, selectedNativeBuild } from '../src/main/platform/native-build.mts'

function expired(parent, id) {
  const directory = join(parent, id)
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync.native(directory) !== directory ||
      Date.now() - stat.mtimeMs < 24 * 60 * 60 * 1000) return false
  const entries = readdirSync(directory)
  if (entries.length !== nativeBinaries.length || !nativeBinaries.every(name => entries.includes(name))) return false
  const digest = createHash('sha256')
  for (const name of nativeBinaries) {
    const file = join(directory, name)
    const info = lstatSync(file)
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 64 * 1024 * 1024) return false
    digest.update(createHash('sha256').update(readFileSync(file)).digest('hex'))
  }
  return digest.digest('hex') === id
}

export function pruneNativeBuilds(parent, dryRun) {
  const current = selectedNativeBuild(parent)
  if (!current) return []
  const candidates = readdirSync(parent).filter(id =>
    /^[a-f0-9]{64}$/.test(id) && join(parent, id) !== current.directory && expired(parent, id))
  if (!dryRun) for (const id of candidates) {
    if (selectedNativeBuild(parent)?.directory !== current.directory || !expired(parent, id)) {
      throw new Error('原生组件版本已变更，停止清理')
    }
    const directory = join(parent, id)
    for (const name of nativeBinaries) unlinkSync(join(directory, name))
    rmdirSync(directory)
  }
  return candidates
}

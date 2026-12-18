import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ProjectImportError, type NativeImportIdentity } from '@main/services/trellis-import/types'
import { IMPORT_LIMITS } from '@shared/team-import'
import { teamRelativePathSchema } from '@shared/team-platform'

function fail(message: string): never { throw new ProjectImportError('IMPORT_SOURCE_CHANGED', message) }
export function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink
}
export function captureRoot(selected: string): NativeImportIdentity {
  const root = realpathSync.native(resolve(selected)), stat = lstatSync(root, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink() || lstatSync(resolve(selected)).isSymbolicLink()) fail('Selected root must be a real directory')
  return { root, device: String(stat.dev), inode: String(stat.ino), birthtime: String(stat.birthtimeNs) }
}
export function assertRoot(identity: NativeImportIdentity): void {
  const stat = lstatSync(identity.root, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync.native(identity.root) !== identity.root ||
    String(stat.dev) !== identity.device || String(stat.ino) !== identity.inode || String(stat.birthtimeNs) !== identity.birthtime) fail('Selected native root was replaced')
}
/** Check each component and repeat after IO. Never use a renderer path as authority. */
export function checkedPath(identity: NativeImportIdentity, path: string): { path: string; components: Array<{ path: string; stat: BigIntStats }> } {
  teamRelativePathSchema.parse(path)
  if (path.includes('\\')) fail('Source paths must use canonical forward slashes')
  assertRoot(identity)
  const target = join(identity.root, ...path.split('/')), rel = relative(identity.root, target)
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) fail('Source path escaped its selected root')
  const components: Array<{ path: string; stat: BigIntStats }> = []
  let current = identity.root
  for (const part of path.split('/')) {
    current = join(current, part)
    const stat = lstatSync(current, { bigint: true })
    if (stat.isSymbolicLink() || realpathSync.native(current) !== current) fail('Linked source paths are not followed')
    components.push({ path: current, stat })
  }
  return { path: target, components }
}
export function assertComponents(identity: NativeImportIdentity, components: Array<{ path: string; stat: BigIntStats }>): void {
  assertRoot(identity)
  for (const component of components) {
    const stat = lstatSync(component.path, { bigint: true })
    if (stat.isSymbolicLink() || realpathSync.native(component.path) !== component.path ||
      stat.dev !== component.stat.dev || stat.ino !== component.stat.ino || stat.birthtimeNs !== component.stat.birthtimeNs) fail('A source path component changed during reading')
  }
}
export function readSource(identity: NativeImportIdentity, path: string): Buffer {
  const source = checkedPath(identity, path), before = source.components.at(-1)?.stat
  if (!before || !before.isFile() || before.nlink !== 1n) fail('Source must be a regular file with no link aliases')
  if (before.size > IMPORT_LIMITS.fileBytes) throw new ProjectImportError('IMPORT_FILE_LIMIT', 'Source exceeds the visible per-file byte limit')
  const fd = openSync(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!sameFile(before, fstatSync(fd, { bigint: true }))) fail('Source was replaced before reading')
    const bytes = Buffer.alloc(Number(before.size) + 1)
    let offset = 0
    while (offset < bytes.length) { const n = readSync(fd, bytes, offset, bytes.length - offset, offset); if (!n) break; offset += n }
    const after = fstatSync(fd, { bigint: true })
    assertComponents(identity, source.components)
    if (offset !== Number(before.size) || !sameFile(before, after) || !sameFile(before, lstatSync(source.path, { bigint: true }))) fail('Source bytes changed during reading')
    return bytes.subarray(0, offset)
  } finally { closeSync(fd) }
}

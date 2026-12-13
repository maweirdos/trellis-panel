import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { isCollaborationFile } from '../../../../shared/collaboration-api-models'
import { DaemonError } from '../../../platform/errors'
import { readRegular } from '../../../services/private-conversations/files'
import { assertIncluded, conflict, contentsDigest, digest, directoryId, oid, validatePath, type GitSnapshot } from './workspaces-git'

const limit = 64 * 1024
const pathSchema = z.string().max(512)
const pathsSchema = z.array(pathSchema).min(1).max(8)
const filesSchema = z.array(z.strictObject({ path: pathSchema, content: z.string().max(limit) })).min(1).max(8)
const checksum = z.string().regex(/^[a-f0-9]{64}$/)
export const apiReceiptSchema = z.strictObject({ paths: pathsSchema, revision: checksum })
export const apiWriteSchema = z.strictObject({
  version: z.literal(1), initial: checksum, input: checksum, index: checksum,
  patch: checksum, tree: z.string().regex(oid), diff: checksum, preserved: checksum,
  output: z.array(z.strictObject({ path: pathSchema, hash: checksum.nullable() })).min(1).max(8),
})
export type ApiWrite = z.infer<typeof apiWriteSchema>

export function preservedContents(root: string, paths: string[], observed: GitSnapshot): string {
  return contentsDigest(root, observed.changes.filter(change => !paths.includes(change.path)))
}

export function verifyApiOutput(root: string, paths: string[], expected: ApiWrite, observed: GitSnapshot): void {
  assertIncluded(root, paths)
  const files = expected.output.map(file => ({ path: file.path, kind: file.hash === null ? 'D' as const : 'M' as const }))
  if (JSON.stringify(paths) !== JSON.stringify(files.map(file => file.path)) ||
    observed.index !== expected.index || observed.tree !== expected.tree || digest(observed.diff) !== expected.diff ||
    preservedContents(root, paths, observed) !== expected.preserved ||
    contentsDigest(root, files) !== digest(JSON.stringify(expected.output.map(file => [file.path, file.hash])))) {
    conflict('API 写入结果与已固定的文件内容不符。')
  }
}

function denied(): never {
  throw new DaemonError('E_DENIED', 'API 开发只接受已核实的普通文本文件，合计不能超过 64 KiB。')
}

export function apiPaths(input: string[]): string[] {
  const result = pathsSchema.safeParse(input)
  if (!result.success) denied()
  const seen = new Map<string, string>()
  const files = new Set<string>()
  for (const path of result.data) {
    validatePath(path)
    if (!isCollaborationFile(path) || /[\p{Cs}\p{Zl}\p{Zp}]/u.test(path) || /^git\.(exe|com|bat|cmd)(?:\/|$)/i.test(path)) denied()
    const parts = path.split('/')
    for (let index = 0; index < parts.length; index++) {
      if (/^(?:con(?:in\$|out\$)?|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(parts[index])) denied()
      const prefix = parts.slice(0, index + 1).join('/')
      const key = prefix.toUpperCase().normalize('NFC')
      const file = index === parts.length - 1
      if (seen.has(key) && (file || files.has(key) || seen.get(key) !== prefix)) denied()
      seen.set(key, prefix)
      if (file) files.add(key)
    }
  }
  return result.data
}

export function apiChanges(input: { path: string; content: string }[], paths: string[]) {
  const result = filesSchema.safeParse(input)
  if (!result.success) denied()
  const selected = apiPaths(result.data.map(file => file.path))
  if (selected.some(path => !paths.includes(path))) denied()
  let total = 0
  for (const { content } of result.data) {
    total += Buffer.byteLength(content)
    if (total > limit || !content.trim() || /[\0\p{Cs}]/u.test(content)) denied()
  }
  return result.data
}

export function apiInputs(root: string, paths: string[]) {
  const physical: string[] = []
  const targets = paths.map(path => {
    let target = root
    const parts = path.split('/')
    for (const [index, part] of parts.entries()) {
      target = join(target, part)
      const entry = lstatSync(target, { throwIfNoEntry: false })
      if (!entry) return null
      if (entry.isSymbolicLink() || realpathSync.native(target) !== target) denied()
      if (index === parts.length - 1) {
        if (!entry.isFile() || entry.nlink !== 1) denied()
      } else {
        if (!entry.isDirectory() || lstatSync(join(target, '.git'), { throwIfNoEntry: false })) denied()
        physical.push(directoryId(target))
      }
    }
    return target
  })
  assertIncluded(root, paths)
  let total = 0
  const files = paths.map((path, index) => {
    if (!targets[index]) return { path, content: null }
    try {
      const { bytes, fileIdentity } = readRegular(root, path, limit - total)
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      if (content.includes('\0')) denied()
      total += bytes.length
      physical.push(fileIdentity)
      return { path, content }
    } catch { denied() }
  })
  return { files, revision: digest(JSON.stringify([physical, files])) }
}

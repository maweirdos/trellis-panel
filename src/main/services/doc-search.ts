import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync, type BigIntStats } from 'node:fs'
import { join, sep } from 'node:path'
import { BoundedMap } from '../../shared/collections/bounded-map'
import { noProject, type IpcFail } from '../../shared/ipc-errors'
import type { DocSearchHit } from '../../shared/types'
import { isDir } from './project-files'

const DOC_EXTS = /\.(md|markdown|txt)$/i
const DOC_MAX_BYTES = 512 * 1024
const DOC_LIMIT = 60
const SNIPPET_LENGTH = 150
const PREVIEW_BYTES = (SNIPPET_LENGTH + 1) * 4
const CACHE_QUERY_LIMIT = 128
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)
export const SNIPPET_MARK = { start: '\u0000', end: '\u0001' } as const

export type DocScope = 'all' | 'spec' | 'workspace'
export type DocSearchResult = { ok: true; hits: DocSearchHit[] } | (IpcFail & { hits: DocSearchHit[] })
type Candidate = Omit<DocSearchHit, 'snippet'> & { titleMatch: boolean; version: string; rootPrefix: string }
type DocText = { content: string; lower: string }

const bodies = new BoundedMap<string, DocText>({
  maxEntries: 256,
  maxBytes: 4 * 1024 * 1024,
  maxSingleEntryRatio: 1 / 32,
  sizeOf: (body, key) => 256 + 2 * (key.length + body.content.length + body.lower.length)
})

const snippets = new BoundedMap<string, string | null>({
  maxEntries: 4096,
  maxBytes: 3 * 1024 * 1024,
  sizeOf: (text, key) => 192 + 2 * (key.length + (text?.length ?? 0))
})

const characterFilters = new BoundedMap<string, Uint32Array | null>({
  maxEntries: 512,
  maxBytes: 3 * 1024 * 1024,
  sizeOf: (value, key) => 192 + key.length * 2 + (value?.byteLength ?? 0)
})

const PAIR_MASK = 0xffff
const UNIT_MASK = 0x1fff
const PAIR_WORDS = (PAIR_MASK + 1) / 32

function characterFilter(text: string): Uint32Array {
  const bits = new Uint32Array(PAIR_WORDS + (UNIT_MASK + 1) / 32)
  let previous = 0
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index)
    const pair = (previous * 257 + unit) & PAIR_MASK
    bits[pair >>> 5] |= 1 << (pair & 31)
    bits[PAIR_WORDS + ((unit & UNIT_MASK) >>> 5)] |= 1 << (unit & 31)
    previous = unit
  }
  return bits
}

function mayContain(bits: Uint32Array, query: string): boolean {
  let previous = query.charCodeAt(0)
  if (!(bits[PAIR_WORDS + ((previous & UNIT_MASK) >>> 5)] & (1 << (previous & 31)))) return false
  for (let index = 1; index < query.length; index++) {
    const unit = query.charCodeAt(index)
    const pair = (previous * 257 + unit) & PAIR_MASK
    if (!(bits[pair >>> 5] & (1 << (pair & 31)))) return false
    previous = unit
  }
  return true
}

let scratch: Buffer | undefined

export function clearDocSearchCache(): void {
  bodies.clear()
  snippets.clear()
  characterFilters.clear()
  scratch = undefined
}

function versionOf(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`
}

function candidates(root: string, scope: DocScope, query: string, cancelled: () => boolean): Candidate[] {
  const files: Candidate[] = []
  const metadata = join(root, '.trellis')
  const physicalRoot = realpathSync.native(root)
  const prefix = physicalRoot.endsWith(sep) ? physicalRoot : physicalRoot + sep
  function walk(dir: string, group: DocSearchHit['group'], remaining: number): void {
    let entries
    try {
      if (!realpathSync.native(dir).startsWith(prefix)) return
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (cancelled()) return
      const name = entry.name
      if (name.startsWith('.')) continue
      const path = join(dir, name)
      if (entry.isDirectory()) {
        if (remaining > 0) walk(path, group, remaining - 1)
        continue
      }
      if (!entry.isSymbolicLink() && !DOC_EXTS.test(name)) continue
      try {
        if (entry.isSymbolicLink() && !realpathSync.native(path).startsWith(prefix)) continue
        const stat = statSync(path, { bigint: true })
        if (stat.isDirectory() && remaining > 0) walk(path, group, remaining - 1)
        if (!stat.isFile() || !DOC_EXTS.test(name) || stat.size > DOC_MAX_BYTES) continue
        const mtime = Number(stat.mtimeNs / 1_000_000n) + Number(stat.mtimeNs % 1_000_000n) / 1_000_000
        const titleMatch = !!query && name.toLowerCase().includes(query)
        files.push({ path, name, group, mtime, size: Number(stat.size), version: versionOf(stat), titleMatch, rootPrefix: prefix })
      } catch {
        continue
      }
    }
  }
  if (scope !== 'workspace') walk(join(metadata, 'spec'), 'spec', 4)
  if (scope !== 'spec') {
    walk(join(metadata, 'workspace'), 'workspace', 4)
    walk(metadata, 'shared', 0)
  }
  return files.sort((left, right) => Number(right.titleMatch) - Number(left.titleMatch) || right.mtime - left.mtime)
}

function snippet(content: string, index: number, length: number): string {
  const from = Math.max(0, index - 40)
  const raw = content.slice(from, from + SNIPPET_LENGTH).replace(/\s+/g, ' ').trim()
  const at = index - from
  const text = index < 0 ? raw : raw.slice(0, at) + SNIPPET_MARK.start + raw.slice(at, at + length) + SNIPPET_MARK.end + raw.slice(at + length)
  return Buffer.from(text, 'utf16le').toString('utf16le')
}

function openCandidate(file: Candidate): number | undefined {
  const path = realpathSync.native(file.path)
  if (!path.startsWith(file.rootPrefix)) return
  return openSync(path, READ_FLAGS)
}

function match(file: Candidate, query: string): string | null {
  const key = file.path + '\0' + file.version
  const resultKey = query && query.length <= CACHE_QUERY_LIMIT ? key + '\0' + query : ''
  const cached = resultKey ? snippets.get(resultKey) : undefined
  if (cached !== undefined) return cached
  if (resultKey && query.length > 1 && snippets.peek(resultKey.slice(0, -1)) === null) {
    snippets.set(resultKey, null)
    return null
  }
  const filter = resultKey && !file.titleMatch ? characterFilters.get(key) : undefined
  if (filter && !mayContain(filter, query)) return null
  let body = bodies.get(key)
  if (!body) {
    const descriptor = openCandidate(file)
    if (descriptor === undefined) return null
    try {
      if (versionOf(fstatSync(descriptor, { bigint: true })) !== file.version) return null
      const size = query ? file.size : Math.min(PREVIEW_BYTES, file.size)
      const buffer = scratch ??= Buffer.allocUnsafe(DOC_MAX_BYTES)
      let offset = 0
      while (offset < size) {
        const count = readSync(descriptor, buffer, offset, size - offset, offset)
        if (!count) return null
        offset += count
      }
      if (versionOf(statSync(file.path, { bigint: true })) !== file.version) return null
      const content = buffer.toString('utf8', 0, size).replace(/^\uFEFF/, '')
      body = { content, lower: query ? content.toLowerCase() : '' }
      if (query && !bodies.set(key, body) && resultKey && !file.titleMatch && !filter) {
        characterFilters.set(key, filter === null ? characterFilter(body.lower) : null)
      }
    } finally {
      closeSync(descriptor)
    }
  }
  const index = query ? body.lower.indexOf(query) : -1
  const text = query && !file.titleMatch && index < 0 ? null : snippet(body.content, index, query.length)
  if (resultKey) snippets.set(resultKey, text)
  return text
}

function readable(file: Candidate): boolean {
  const descriptor = openCandidate(file)
  if (descriptor === undefined) return false
  try {
    return versionOf(fstatSync(descriptor, { bigint: true })) === file.version
  } finally {
    closeSync(descriptor)
  }
}

export function searchDocs(root: string, query: string, scope: DocScope, cancelled: () => boolean = () => false): DocSearchResult {
  if (!isDir(join(root, '.trellis'))) return { ...noProject(), hits: [] }
  const word = query.trim().toLowerCase()
  const files = candidates(root, scope, word, cancelled)
  const found = new Map<Candidate, string>()
  let cursor = 0
  do {
    while (cursor < files.length && found.size < DOC_LIMIT) {
      if (cancelled()) return { ok: true, hits: [] }
      const file = files[cursor++]
      try {
        const text = match(file, word)
        if (text !== null) found.set(file, text)
      } catch {
        continue
      }
    }
    for (const file of found.keys()) {
      if (cancelled()) return { ok: true, hits: [] }
      try {
        if (!readable(file)) found.delete(file)
      } catch {
        found.delete(file)
      }
    }
  } while (cursor < files.length && found.size < DOC_LIMIT)
  const hits = Array.from(found, ([{ path, name, group, mtime, size }, text]) => ({ path, name, group, mtime, size, snippet: text }))
  return { ok: true, hits }
}

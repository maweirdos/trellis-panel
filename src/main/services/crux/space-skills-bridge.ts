/**
 * 空间本地技能发现桥接：扫描空间已绑定仓库与用户主目录下的 SKILL.md，
 * 供空间技能页导入与主对话统一复用。
 */
import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { LocalSkillCandidate } from '@shared/space-context'
import { getSpaceRepoState } from './space-context-store'

const SKILL_ROOT_SUBDIRS = [
  '.agents/skills',
  '.claude/skills',
  '.codex/skills'
] as const

const MAX_SKILL_FILE_BYTES = 64 * 1024
const MAX_FALLBACK_DESC_CHARS = 200

interface ScanRoot {
  rootDir: string
  source: 'repo' | 'user'
  sourceLabel: string
}

interface ParsedFrontmatter {
  name?: string
  description?: string
  body: string
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .trim()
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'").trim()
  }
  return trimmed
}

function parseSkillMarkdown(rawText: string): ParsedFrontmatter {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { body: normalized.trim() }
  }
  const closingIndex = normalized.indexOf('\n---', 4)
  if (closingIndex < 0) {
    return { body: normalized.trim() }
  }
  const afterClosing = normalized.slice(closingIndex + 4)
  if (afterClosing.length > 0 && !afterClosing.startsWith('\n') && !afterClosing.startsWith(' ')) {
    return { body: normalized.trim() }
  }

  const frontmatterBlock = normalized.slice(4, closingIndex)
  const body = afterClosing.replace(/^[^\n]*\n?/, '').trim()
  const lines = frontmatterBlock.split('\n')
  const fields: Record<string, string> = {}

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    const rest = match[2].trim()

    if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
      const folded = rest.startsWith('>')
      const blockLines: string[] = []
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        i++
        blockLines.push(lines[i].trim())
      }
      fields[key] = (folded ? blockLines.filter(Boolean).join(' ') : blockLines.join('\n')).trim()
    } else if (rest) {
      fields[key] = unquoteYamlScalar(rest)
    }
  }

  return {
    name: fields.name || undefined,
    description: fields.description || undefined,
    body
  }
}

function extractFallbackDescription(body: string): string {
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('```') || trimmed.startsWith('---')) {
      continue
    }
    return trimmed.length > MAX_FALLBACK_DESC_CHARS
      ? `${trimmed.slice(0, MAX_FALLBACK_DESC_CHARS - 1)}…`
      : trimmed
  }
  return ''
}

function trimIncompleteTrailingUtf8(buffer: Buffer, length: number): number {
  if (length <= 0) return 0
  let idx = length - 1
  const floor = Math.max(0, length - 4)
  while (idx > floor && (buffer[idx] & 0xc0) === 0x80) {
    idx--
  }
  const lead = buffer[idx]
  let expectedLen: number
  if ((lead & 0x80) === 0x00) expectedLen = 1
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4
  else return idx
  return length - idx < expectedLen ? idx : length
}

async function readBoundedUtf8(filePath: string, maxBytes: number): Promise<string | null> {
  try {
    const fileStat = await stat(filePath)
    if (!fileStat.isFile() || fileStat.size <= 0) return null
    const bytesToRead = Math.min(fileStat.size, maxBytes)
    const handle = await open(filePath, 'r')
    try {
      const buffer = Buffer.alloc(bytesToRead)
      const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0)
      if (bytesRead <= 0) return null
      const safeEnd = fileStat.size > bytesRead
        ? trimIncompleteTrailingUtf8(buffer, bytesRead)
        : bytesRead
      if (safeEnd <= 0) return null
      return buffer.subarray(0, safeEnd).toString('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

function canonicalKey(filePath: string): string {
  const resolved = resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export async function discoverLocalSkillsForSpace(input: {
  scopeKey: string
  spaceId: string
}): Promise<LocalSkillCandidate[]> {
  const roots: ScanRoot[] = []

  try {
    const repoState = getSpaceRepoState(input.scopeKey, input.spaceId)
    for (const repo of repoState.repos) {
      for (const subdir of SKILL_ROOT_SUBDIRS) {
        roots.push({
          rootDir: join(repo.path, ...subdir.split('/')),
          source: 'repo',
          sourceLabel: `${repo.name} · ${subdir}`
        })
      }
    }
  } catch {
    // 仓库状态异常时不中断用户目录扫描。
  }

  const userHome = homedir()
  if (userHome) {
    for (const subdir of SKILL_ROOT_SUBDIRS) {
      roots.push({
        rootDir: join(userHome, ...subdir.split('/')),
        source: 'user',
        sourceLabel: `~/${subdir}`
      })
    }
  }

  const results: LocalSkillCandidate[] = []
  const seenPaths = new Set<string>()
  const seenNames = new Set<string>()

  for (const scanRoot of roots) {
    let entries: Dirent[]
    try {
      entries = await readdir(scanRoot.rootDir, { withFileTypes: true })
    } catch {
      continue
    }

    entries.sort((left, right) => left.name.localeCompare(right.name))

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const skillFilePath = join(scanRoot.rootDir, entry.name, 'SKILL.md')
      let resolvedFilePath: string
      try {
        resolvedFilePath = await realpath(skillFilePath)
      } catch {
        continue
      }

      const pathDedupKey = canonicalKey(resolvedFilePath)
      if (seenPaths.has(pathDedupKey)) continue

      const rawText = await readBoundedUtf8(resolvedFilePath, MAX_SKILL_FILE_BYTES)
      if (!rawText || !rawText.trim()) continue

      const parsed = parseSkillMarkdown(rawText)
      const name = (parsed.name || entry.name).trim()
      if (!name) continue

      const nameDedupKey = name.toLowerCase()
      if (seenNames.has(nameDedupKey)) continue

      const content = parsed.body || rawText.trim()
      const description = parsed.description || extractFallbackDescription(content)
      const id = `local-skill-${createHash('sha1').update(pathDedupKey).digest('hex').slice(0, 12)}`

      seenPaths.add(pathDedupKey)
      seenNames.add(nameDedupKey)
      results.push({
        id,
        name,
        description,
        content,
        source: scanRoot.source,
        sourceLabel: scanRoot.sourceLabel,
        filePath: resolvedFilePath
      })
    }
  }

  return results
}

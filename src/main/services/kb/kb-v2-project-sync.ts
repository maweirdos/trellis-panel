/**
 * 本机项目规范（.trellis/spec）与目录资料（README / docs / .trellis/notes）同步与编辑服务。
 *
 * 严格遵循最小聚焦原则：仅索引两个清晰合集，不生成合成 `task.json` 噪声文档：
 * 1. `项目规范`（`sourceKind: 'trellis-spec'`, `format: 'spec'`）：`.trellis/spec/**\/*.{md,markdown,txt}`，支持 CAS 编辑与反链统计。
 * 2. `目录资料`（`sourceKind: 'project-folder'`）：根目录核心文档 + `docs/**` + `.trellis/notes/**`。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import type { KbEngine } from '@kb-engine'
import { writeSpecFile } from '@main/services/scan'
import {
  KB_V2_SUPPORTED_EXTENSIONS,
  type KbDocument,
  type KbDocumentBacklink,
  type KbSyncProjectInput,
  type KbSyncResult
} from '@shared/kb-v2'
import { emitKbProgress, withKbProgressJob } from './kb-v2-core'

const ROOT_DOC_CANDIDATES = [
  'README.md',
  'readme.md',
  'DESIGN.md',
  'PRODUCT.md',
  'AGENTS.md',
  'GLOSSARY.md',
  'ARCHITECTURE.md',
  'CONTRIBUTING.md',
  'CLAUDE.md'
] as const

const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'out',
  'build',
  'release',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'target',
  'vendor',
  '__pycache__'
])

const SPEC_EXTS = new Set(['.md', '.markdown', '.txt'])
const SUPPORTED_EXTS = new Set<string>(KB_V2_SUPPORTED_EXTENSIONS)
const MAX_SYNC_FILES = 2000
const MAX_FILE_BYTES = 16 * 1024 * 1024
const MAX_BACKLINK_SCAN_BYTES = 512 * 1024
const MAX_BACKLINKS = 50

export function canonicalProjectRoot(projectRoot: string): string {
  const abs = resolve(projectRoot)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

export function projectRootHash(projectRoot: string): string {
  return createHash('sha256').update(canonicalProjectRoot(projectRoot)).digest('hex').slice(0, 12)
}

export function projectSpecCollectionId(projectRoot: string): string {
  return `project-spec:${projectRootHash(projectRoot)}`
}

export function projectDocsCollectionId(projectRoot: string): string {
  return `project-docs:${projectRootHash(projectRoot)}`
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

function toPosixRelative(fromDir: string, absPath: string): string {
  return relative(fromDir, absPath).split(sep).join('/')
}

function isPathInsideDir(parentDir: string, candidatePath: string): boolean {
  const parent = canonicalProjectRoot(parentDir)
  const candidate = canonicalProjectRoot(candidatePath)
  const prefix = parent.endsWith(sep) ? parent : parent + sep
  return candidate.startsWith(prefix)
}

interface DiscoveredFile {
  absPath: string
  relPath: string
  size: number
  mtimeMs: number
}

function walkFiles(
  baseDir: string,
  rootForRelative: string,
  allowedExts: ReadonlySet<string>,
  maxDepth: number,
  acc: DiscoveredFile[],
  depth = 0
): void {
  if (depth > maxDepth || acc.length >= MAX_SYNC_FILES || !isDir(baseDir)) return
  let names: string[]
  try {
    names = readdirSync(baseDir).sort()
  } catch {
    return
  }
  for (const name of names) {
    if (acc.length >= MAX_SYNC_FILES) break
    if (name.startsWith('.')) continue
    const full = join(baseDir, name)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      if (!IGNORE_DIRS.has(name)) walkFiles(full, rootForRelative, allowedExts, maxDepth, acc, depth + 1)
    } else if (st.isFile()) {
      if (st.size > MAX_FILE_BYTES) continue
      const ext = extname(name).toLowerCase()
      if (!allowedExts.has(ext)) continue
      acc.push({
        absPath: full,
        relPath: toPosixRelative(rootForRelative, full),
        size: st.size,
        mtimeMs: st.mtimeMs
      })
    }
  }
}

function ensureCollection(
  engine: KbEngine,
  spec: {
    id: string
    name: string
    icon: string
    sourceKind: 'trellis-spec' | 'project-folder'
    sourcePath: string
  }
): void {
  const existing = engine.getCollection(spec.id)
  if (!existing) {
    engine.createCollection({
      id: spec.id,
      name: spec.name,
      icon: spec.icon,
      scope: 'project',
      visibility: 'project',
      sourceKind: spec.sourceKind,
      sourcePath: spec.sourcePath,
      autoSync: true,
      readonly: false
    })
  } else if (existing.sourcePath !== spec.sourcePath || existing.name !== spec.name) {
    engine.updateCollection(spec.id, {
      name: spec.name,
      sourcePath: spec.sourcePath,
      autoSync: true
    })
  }
}

export async function syncProjectKnowledge(
  engine: KbEngine,
  projectRoot: string,
  input?: KbSyncProjectInput
): Promise<KbSyncResult> {
  const t0 = Date.now()
  const root = resolve(projectRoot)
  if (!isDir(root)) {
    throw new Error(`项目目录不存在：${root}`)
  }

  const includeSpecs = input?.includeSpecs !== false
  const includeDocs = input?.includeDocs !== false
  const includeNotes = input?.includeNotes !== false
  const force = Boolean(input?.force)

  let indexed = 0
  let updated = 0
  let skipped = 0
  let removed = 0
  let failed = 0
  const errors: Array<{ source: string; error: string }> = []

  const { parseDocumentBuffer } = await import('@kb-engine')

  await withKbProgressJob({ scope: 'project' }, async (jobId) => {
    // 1. 项目规范 (.trellis/spec/**/*.md)
    const specDir = join(root, '.trellis', 'spec')
    const specColId = projectSpecCollectionId(root)
    if (includeSpecs && isDir(specDir)) {
      ensureCollection(engine, {
        id: specColId,
        name: '项目规范',
        icon: 'shield',
        sourceKind: 'trellis-spec',
        sourcePath: specDir
      })

      const specFiles: DiscoveredFile[] = []
      walkFiles(specDir, root, SPEC_EXTS, 8, specFiles)

      const existingDocs = engine.listDocuments({ collectionId: specColId, limit: 5000 })
      const existingByRel = new Map<string, KbDocument>()
      for (const doc of existingDocs) {
        if (doc.relativePath) existingByRel.set(doc.relativePath, doc)
      }

      emitKbProgress({
        jobId,
        scope: 'project',
        collectionId: specColId,
        phase: 'scanning',
        processed: 0,
        total: specFiles.length,
        message: '正在扫描项目规范'
      })

      const seenRel = new Set<string>()
      for (let i = 0; i < specFiles.length; i += 1) {
        const file = specFiles[i]
        seenRel.add(file.relPath)
        const prev = existingByRel.get(file.relPath)

        // 快速增量跳过：mtime + size 与已有就绪文档一致时免重读
        if (!force && prev && prev.status === 'ready' && prev.chunkCount > 0 && prev.sizeBytes === file.size) {
          const prevDetail = engine.getDocument(prev.id)
          if (prevDetail && prevDetail.diskMtimeMs === file.mtimeMs) {
            skipped += 1
            continue
          }
        }

        emitKbProgress({
          jobId,
          scope: 'project',
          collectionId: specColId,
          documentTitle: file.relPath,
          phase: 'parsing',
          processed: i,
          total: specFiles.length
        })

        try {
          const bytes = readFileSync(file.absPath)
          const parsed = await parseDocumentBuffer(basename(file.absPath), bytes)
          const res = await engine.upsertDocument({
            id: prev?.id,
            collectionId: specColId,
            title: parsed.title,
            content: parsed.markdown,
            format: 'spec',
            sourceKind: 'trellis-spec',
            sourceUri: file.absPath,
            relativePath: file.relPath,
            scope: 'project',
            visibility: 'project',
            tags: parsed.tags,
            frontmatter: parsed.frontmatter,
            covers: parsed.covers,
            stale: parsed.stale,
            staleReason: parsed.staleReason,
            diskMtimeMs: file.mtimeMs,
            sizeBytes: bytes.byteLength,
            processorFingerprint: `${parsed.processorFingerprint}:spec`,
            forceReindex: force
          })
          if (res.skipped) skipped += 1
          else if (prev) updated += 1
          else indexed += 1
        } catch (err) {
          failed += 1
          errors.push({ source: file.relPath, error: err instanceof Error ? err.message : String(err) })
        }
      }

      for (const doc of existingDocs) {
        if (doc.relativePath && !seenRel.has(doc.relativePath)) {
          if (engine.deleteDocument(doc.id)) removed += 1
        }
      }

      emitKbProgress({
        jobId,
        scope: 'project',
        collectionId: specColId,
        phase: 'completed',
        processed: specFiles.length,
        total: specFiles.length
      })
    }

    // 2. 目录资料 (README/DESIGN/PRODUCT/AGENTS/GLOSSARY + docs/** + .trellis/notes/**)
    if (includeDocs || includeNotes) {
      const docsColId = projectDocsCollectionId(root)
      const docFiles: DiscoveredFile[] = []
      const seenAbs = new Set<string>()

      if (includeDocs) {
        for (const name of ROOT_DOC_CANDIDATES) {
          const full = join(root, name)
          const key = canonicalProjectRoot(full)
          if (seenAbs.has(key) || !existsSync(full)) continue
          try {
            const st = statSync(full)
            if (!st.isFile() || st.size > MAX_FILE_BYTES) continue
            seenAbs.add(key)
            docFiles.push({
              absPath: full,
              relPath: name,
              size: st.size,
              mtimeMs: st.mtimeMs
            })
          } catch {
            // 忽略不可读文件
          }
        }
        const docsDir = join(root, 'docs')
        if (isDir(docsDir)) {
          const sub: DiscoveredFile[] = []
          walkFiles(docsDir, root, SUPPORTED_EXTS, 8, sub)
          for (const item of sub) {
            const key = canonicalProjectRoot(item.absPath)
            if (!seenAbs.has(key)) {
              seenAbs.add(key)
              docFiles.push(item)
            }
          }
        }
      }

      if (includeNotes) {
        const notesDir = join(root, '.trellis', 'notes')
        if (isDir(notesDir)) {
          const sub: DiscoveredFile[] = []
          walkFiles(notesDir, root, SUPPORTED_EXTS, 6, sub)
          for (const item of sub) {
            const key = canonicalProjectRoot(item.absPath)
            if (!seenAbs.has(key)) {
              seenAbs.add(key)
              docFiles.push(item)
            }
          }
        }
      }

      if (docFiles.length > 0 || engine.getCollection(docsColId)) {
        ensureCollection(engine, {
          id: docsColId,
          name: '目录资料',
          icon: 'folder',
          sourceKind: 'project-folder',
          sourcePath: root
        })

        const existingDocs = engine.listDocuments({ collectionId: docsColId, limit: 5000 })
        const existingByRel = new Map<string, KbDocument>()
        for (const doc of existingDocs) {
          if (doc.relativePath) existingByRel.set(doc.relativePath, doc)
        }

        emitKbProgress({
          jobId,
          scope: 'project',
          collectionId: docsColId,
          phase: 'scanning',
          processed: 0,
          total: docFiles.length,
          message: '正在扫描目录资料'
        })

        const seenRel = new Set<string>()
        for (let i = 0; i < docFiles.length; i += 1) {
          const file = docFiles[i]
          seenRel.add(file.relPath)
          const prev = existingByRel.get(file.relPath)

          emitKbProgress({
            jobId,
            scope: 'project',
            collectionId: docsColId,
            documentTitle: file.relPath,
            phase: 'parsing',
            processed: i,
            total: docFiles.length
          })

          try {
            const res = await engine.ingestFile({
              id: prev?.id,
              collectionId: docsColId,
              filePath: file.absPath,
              relativePath: file.relPath,
              sourceKind: 'project-folder',
              sourceUri: file.absPath,
              scope: 'project',
              visibility: 'project',
              forceReindex: force
            })
            if (res.document.status === 'error') {
              failed += 1
              errors.push({ source: file.relPath, error: res.document.errorMessage ?? '解析失败' })
            } else if (res.skipped) {
              skipped += 1
            } else if (prev) {
              updated += 1
            } else {
              indexed += 1
            }
          } catch (err) {
            failed += 1
            errors.push({ source: file.relPath, error: err instanceof Error ? err.message : String(err) })
          }
        }

        for (const doc of existingDocs) {
          if (doc.relativePath && !seenRel.has(doc.relativePath)) {
            if (engine.deleteDocument(doc.id)) removed += 1
          }
        }

        emitKbProgress({
          jobId,
          scope: 'project',
          collectionId: docsColId,
          phase: 'completed',
          processed: docFiles.length,
          total: docFiles.length
        })
      }
    }
  })

  return {
    indexed,
    updated,
    skipped,
    removed,
    failed,
    errors,
    durationMs: Date.now() - t0
  }
}

export function resolveSpecBacklinks(projectRoot: string, targetAbsPath: string): KbDocumentBacklink[] {
  const root = resolve(projectRoot)
  const specDir = join(root, '.trellis', 'spec')
  const target = resolve(targetAbsPath)
  if (!isPathInsideDir(specDir, target)) return []

  const relFromSpec = toPosixRelative(specDir, target)
  const relFromRoot = toPosixRelative(root, target)
  const base = basename(target)
  const needles = Array.from(new Set([relFromRoot, relFromSpec, base].filter((s) => s.length >= 3)))
  if (needles.length === 0) return []

  const candidates: string[] = []
  const workflowFile = join(root, '.trellis', 'workflow.md')
  if (existsSync(workflowFile)) candidates.push(workflowFile)

  const collectTextFiles = (dir: string, maxDepth: number): void => {
    const found: DiscoveredFile[] = []
    walkFiles(dir, root, SPEC_EXTS, maxDepth, found)
    for (const item of found) candidates.push(item.absPath)
  }

  collectTextFiles(specDir, 6)
  collectTextFiles(join(root, '.trellis', 'notes'), 4)

  // 任务目录里的关键 Markdown 文档（不扫 task.json）
  const tasksDir = join(root, '.trellis', 'tasks')
  if (isDir(tasksDir)) {
    try {
      const entries = readdirSync(tasksDir).sort().slice(0, 300)
      for (const name of entries) {
        if (name.startsWith('.') || name === 'archive') continue
        const taskPath = join(tasksDir, name)
        if (!isDir(taskPath)) continue
        for (const docName of ['prd.md', 'PRD.md', 'design.md', 'README.md']) {
          const file = join(taskPath, docName)
          if (existsSync(file)) candidates.push(file)
        }
      }
    } catch {
      // 忽略任务目录读取异常
    }
  }

  const targetKey = canonicalProjectRoot(target)
  const backlinks: KbDocumentBacklink[] = []
  const seenFiles = new Set<string>()

  for (const filePath of candidates) {
    if (backlinks.length >= MAX_BACKLINKS) break
    const fileKey = canonicalProjectRoot(filePath)
    if (fileKey === targetKey || seenFiles.has(fileKey)) continue
    seenFiles.add(fileKey)

    let text: string
    try {
      const st = statSync(filePath)
      if (!st.isFile() || st.size > MAX_BACKLINK_SCAN_BYTES) continue
      text = readFileSync(filePath, 'utf8')
    } catch {
      continue
    }

    if (!needles.some((needle) => text.includes(needle))) continue
    const lines = text.split(/\r?\n/)
    let title = basename(filePath)
    for (let i = 0; i < Math.min(lines.length, 20); i += 1) {
      const headingMatch = /^#\s+(.{1,100})\s*$/.exec(lines[i].trim())
      if (headingMatch) {
        title = headingMatch[1].trim()
        break
      }
    }

    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i]
      if (!needles.some((needle) => lineText.includes(needle))) continue
      backlinks.push({
        path: toPosixRelative(root, filePath),
        title,
        line: i + 1,
        excerpt: lineText.trim().slice(0, 180)
      })
      break
    }
  }

  return backlinks
}

export interface EditableDiskTarget {
  kind: 'trellis-spec' | 'trellis-note'
  projectRoot: string
  absPath: string
}

export function resolveEditableDiskTarget(
  doc: Pick<KbDocument, 'sourceKind' | 'sourceUri' | 'relativePath'>,
  projectRoot: string | null
): EditableDiskTarget | null {
  if (!projectRoot || !doc.sourceUri) return null
  const root = resolve(projectRoot)
  const absPath = resolve(doc.sourceUri)
  if (!SPEC_EXTS.has(extname(absPath).toLowerCase())) return null

  if (doc.sourceKind === 'trellis-spec' && isPathInsideDir(join(root, '.trellis', 'spec'), absPath)) {
    return { kind: 'trellis-spec', projectRoot: root, absPath }
  }
  if (doc.sourceKind === 'project-folder' && isPathInsideDir(join(root, '.trellis', 'notes'), absPath)) {
    return { kind: 'trellis-note', projectRoot: root, absPath }
  }
  return null
}

export function isEditableKbDocument(
  doc: Pick<KbDocument, 'sourceKind' | 'sourceUri' | 'relativePath'>,
  collectionReadonly: boolean,
  projectRoot: string | null
): boolean {
  if (collectionReadonly) return false
  if (doc.sourceKind === 'note') return true
  return resolveEditableDiskTarget(doc, projectRoot) !== null
}

export function readFreshDiskMtime(absPath?: string): number | undefined {
  if (!absPath) return undefined
  try {
    const st = statSync(absPath)
    return st.isFile() ? st.mtimeMs : undefined
  } catch {
    return undefined
  }
}

export function saveEditableDiskTarget(
  target: EditableDiskTarget,
  content: string,
  expectedMtimeMs?: number
): { diskMtimeMs: number; sizeBytes: number } {
  if (target.kind === 'trellis-spec') {
    writeSpecFile(target.projectRoot, target.absPath, content, expectedMtimeMs)
    const st = statSync(target.absPath)
    return { diskMtimeMs: st.mtimeMs, sizeBytes: st.size }
  }

  // .trellis/notes/** 原子保存 + mtime CAS 校验
  if (Buffer.byteLength(content, 'utf8') > 1024 * 1024) {
    throw new Error('内容超过 1MB')
  }
  if (expectedMtimeMs !== undefined) {
    let cur = 0
    try {
      cur = statSync(target.absPath).mtimeMs
    } catch {
      // 文件不存在则允许创建
    }
    if (cur && Math.abs(cur - expectedMtimeMs) > 50) {
      const err = new Error('文件已被外部修改，请刷新后重试') as Error & { conflict?: boolean }
      err.conflict = true
      throw err
    }
  }
  mkdirSync(dirname(target.absPath), { recursive: true })
  const tmp = join(dirname(target.absPath), `.kb-v2-${randomUUID()}.tmp`)
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, target.absPath)
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      // 忽略临时文件清理失败
    }
    throw err
  }
  const st = statSync(target.absPath)
  return { diskMtimeMs: st.mtimeMs, sizeBytes: st.size }
}

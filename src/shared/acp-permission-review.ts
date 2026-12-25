import { z } from 'zod'

export const ACP_PERMISSION_REVIEW_BYTES = 32 * 1024
const text = z.string().max(ACP_PERMISSION_REVIEW_BYTES)
const pathText = z.string().min(1).max(4096)
const editOperation = z.enum(['add', 'modify', 'delete', 'move'])
export const acpPermissionReviewSchema = z.object({
  command: z.string().min(1).max(8192).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  changes: z.array(z.object({
    path: pathText, oldPath: pathText.optional(), operation: editOperation.optional(), oldText: text.nullable().optional(),
    newText: text.nullable().optional(), patch: text.optional()
  }).strict()).max(64).optional(),
  details: text,
  unavailable: z.string().min(1).max(500).optional()
}).strict().refine(value => new TextEncoder().encode(JSON.stringify(value)).length <= ACP_PERMISSION_REVIEW_BYTES, 'Permission review exceeds its byte limit')
export type AcpPermissionReview = z.infer<typeof acpPermissionReviewSchema>
export type AcpPermissionToolFacts = {
  kind?: unknown; rawInput?: unknown; content?: unknown; locations?: unknown; _meta?: unknown
  unavailable?: string
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const unavailable = (reason: string): AcpPermissionReview => ({ details: '', unavailable: reason })

/** Exact JSON facts only; never clip text and then claim that an operation is reviewable. */
function boundedJson(value: unknown): string {
  let nodes = 0
  const walk = (item: unknown, depth: number): void => {
    if (++nodes > 4096 || depth > 12) throw Error('oversized')
    if (typeof item === 'string' && item.length > ACP_PERMISSION_REVIEW_BYTES) throw Error('oversized')
    if (item && typeof item === 'object') {
      const entries = Object.entries(item)
      if (entries.length > 256) throw Error('oversized')
      for (const [key, child] of entries) { if (key.length > 1000) throw Error('oversized'); walk(child, depth + 1) }
    }
  }
  walk(value, 0)
  const json = JSON.stringify(value)
  if (json === undefined || new TextEncoder().encode(json).length > ACP_PERMISSION_REVIEW_BYTES) throw Error('oversized')
  return json
}

/** Called on original current-turn tool events, before presentation/history clipping. */
export function captureAcpPermissionToolFacts(value: unknown): AcpPermissionToolFacts {
  const tool = object(value) ?? {}
  const facts: AcpPermissionToolFacts = {}
  for (const key of ['kind', 'rawInput', 'content', 'locations', '_meta'] as const) {
    if (tool[key] !== undefined && tool[key] !== null) facts[key] = tool[key]
  }
  try { return JSON.parse(boundedJson(facts)) as AcpPermissionToolFacts }
  catch { return { unavailable: '操作内容超过可完整展示的范围，请拒绝或停止后核对。' } }
}

const nativeChange = z.object({
  operation: editOperation, path: pathText, oldPath: pathText.optional(),
  fileType: z.literal('text').nullish(), mimeType: z.string().nullish(), _meta: z.record(z.string(), z.unknown()).nullish()
}).strict()
const nativeDiff = z.object({
  type: z.literal('diff'), changes: z.tuple([nativeChange]),
  patch: z.object({ format: z.literal('git_patch'), text: text.min(1) }).strict(),
  _meta: z.record(z.string(), z.unknown()).nullish()
}).strict()

/** Match the adapter's single-file Git patch to the exact paths in the ACP change.
 * Only regular text patches with complete, counted hunks are reviewable. */
function matchesGitPatch(change: z.infer<typeof nativeChange>, patch: string): boolean {
  const { operation, path, oldPath } = change
  if (operation === 'move' ? !oldPath || oldPath === path : oldPath !== undefined) return false
  const paths = oldPath ? [oldPath, path] : [path]
  if (paths.some(name => !/^(?:[A-Za-z]:[\\/]|\/)/.test(name) || /[\u0000-\u001f\u007f]/.test(name))) return false
  const quote = (name: string): string => /["\\]/.test(name) ? JSON.stringify(name) : name
  const from = quote(oldPath ?? path), to = quote(path)
  const header = (name: string): string => name.includes(' ') && !name.startsWith('"') ? `${name}\t` : name
  const normalized = patch.replace(/\r\n/g, '\n')
  if (/[\0\r]/.test(normalized)) return false
  const lines = normalized.split('\n')
  if (lines.at(-1) === '') lines.pop()
  let index = 0
  if (lines[index++] !== `diff --git ${from} ${to}`) return false
  if (operation === 'add' || operation === 'delete') {
    if (lines[index++] !== `${operation === 'add' ? 'new' : 'deleted'} file mode 100644`) return false
    if (index === lines.length) return true // Empty file.
  }
  if (operation === 'move') {
    const renameOnly = lines[index] === 'similarity index 100%'
    if (renameOnly) index++
    if (lines[index++] !== `rename from ${from}` || lines[index++] !== `rename to ${to}`) return false
    if (renameOnly) return index === lines.length
  }
  if (lines[index++] !== `--- ${operation === 'add' ? '/dev/null' : header(from)}`
    || lines[index++] !== `+++ ${operation === 'delete' ? '/dev/null' : header(to)}`) return false
  let changed = false
  while (index < lines.length) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(lines[index++])
    if (!hunk) return false
    let before = Number(hunk[2] ?? 1), after = Number(hunk[4] ?? 1)
    if (operation === 'add' && (before || hunk[1] !== '0') || operation === 'delete' && (after || hunk[3] !== '0')) return false
    while (before || after) {
      const sign = lines[index++]?.[0]
      if (sign !== ' ' && sign !== '+' && sign !== '-') return false
      if (sign !== '+') before--
      if (sign !== '-') after--
      if (before < 0 || after < 0) return false
      if (sign !== ' ') changed = true
      if (lines[index] === '\\ No newline at end of file') index++
    }
  }
  return changed
}

export function hasNativeEditContent(content: unknown): boolean {
  return Array.isArray(content) && content.length > 0 && content.every(item => {
    const diff = object(item)
    return diff?.type === 'diff' && Array.isArray(diff.changes) && diff.patch != null
  })
}

/** A display projection of adapter facts, not a command/path authorization policy. */
export function formatAcpPermissionReview(tool: unknown, nativeMeta: unknown, prior: AcpPermissionToolFacts | undefined,
  redact: (text: string) => string): AcpPermissionReview {
  const request = captureAcpPermissionToolFacts(tool)
  if (request.unavailable) return unavailable(request.unavailable)
  for (const key of ['content', 'locations', 'kind'] as const) {
    if (prior?.[key] !== undefined && request[key] !== undefined && JSON.stringify(prior[key]) !== JSON.stringify(request[key])) {
      return unavailable('文件变更内容与原操作不一致，无法核对完整操作，请拒绝或停止后核对。')
    }
  }
  const facts = { ...prior, ...request }
  if (facts.unavailable) return unavailable(facts.unavailable)
  try {
    const details = boundedJson({ tool: facts, ...(nativeMeta == null ? {} : { nativeMeta }) })
    if (redact(details) !== details) return unavailable('操作内容包含受保护的连接信息，无法完整展示，请拒绝或停止后核对。')
    const input = object(facts.rawInput), changes: NonNullable<AcpPermissionReview['changes']> = []
    if (facts.content !== undefined && !Array.isArray(facts.content)) return unavailable('文件操作内容无法核对。')
    for (const item of Array.isArray(facts.content) ? facts.content : []) {
      const content = object(item)
      if (content?.type !== 'diff') {
        if (facts.kind === 'edit') return unavailable('文件操作包含无法核对的内容。')
        continue
      }
      if ('changes' in content || 'patch' in content) {
        const parsed = nativeDiff.safeParse(content)
        if (!parsed.success || facts.kind !== 'edit' || request.kind !== 'edit'
          || facts.rawInput !== undefined && (!input || Object.keys(input).length > 0)) {
          return unavailable('文件变更格式暂不可审查。')
        }
        const { changes: [change], patch } = parsed.data
        const kind = parsed.data._meta?.kind
        const expected = change.operation === 'modify' || change.operation === 'move' ? 'update' : change.operation
        if (kind !== undefined && kind !== expected) return unavailable('文件操作类型与补丁不一致。')
        if (!matchesGitPatch(change, patch.text)) return unavailable('补丁与文件路径或变更内容不一致。')
        changes.push({ path: change.path, operation: change.operation, ...(change.oldPath && { oldPath: change.oldPath }), patch: patch.text })
        continue
      }
      if (typeof content.path !== 'string') return unavailable('文件变更缺少原始路径。')
      const meta = object(content._meta), air = object(object(meta?.jetbrains)?.air), patch = object(air?.diffPatch)
      if (patch) {
        if (patch.version !== 1 || patch.format !== 'git_patch' || typeof patch.text !== 'string') return unavailable('文件变更格式暂不可审查。')
        changes.push({ path: content.path, patch: patch.text })
      } else {
        if (content.oldText !== null && typeof content.oldText !== 'string'
          || content.newText !== null && typeof content.newText !== 'string') return unavailable('文件变更正文不完整。')
        if (typeof content.oldText !== 'string' && typeof content.newText !== 'string') return unavailable('文件变更正文未提供。')
        changes.push({ path: content.path, oldText: content.oldText, newText: content.newText })
      }
    }
    if (facts.kind === 'edit') {
      if (changes.some(change => change.operation) && changes.some(change => !change.operation)) return unavailable('文件变更混用了不同的补丁格式。')
      const locations = Array.isArray(request.locations) ? request.locations : []
      const paths = locations.map(location => typeof location === 'string' ? location : object(location)?.path)
      const targets = changes.flatMap(change => change.oldPath ? [change.oldPath, change.path] : [change.path])
      if (!targets.length || targets.length !== paths.length || new Set(paths).size !== paths.length
        || new Set(targets).size !== targets.length || targets.some(path => !paths.includes(path))) {
        return unavailable('执行引擎未提供全部文件变更内容，请拒绝或停止后核对。')
      }
    }
    const command = typeof input?.command === 'string' ? input.command : undefined
    const cwd = typeof input?.cwd === 'string' ? input.cwd : undefined
    if (facts.kind === 'execute' && !command && !changes.length
      && !(typeof input?.server === 'string' && typeof input?.tool === 'string')) return unavailable('执行引擎未提供本次操作的具体内容。')
    if (command !== undefined && !cwd) return unavailable('执行引擎未提供本次命令的运行目录。')
    if (!command && !changes.length && (!input || Object.keys(input).length === 0)) return unavailable('执行引擎未提供可审查的操作内容，请拒绝或停止后核对。')
    const result = acpPermissionReviewSchema.safeParse({
      ...(command === undefined ? {} : { command }), ...(cwd === undefined ? {} : { cwd }),
      ...(changes.length ? { changes } : {}), details
    })
    return result.success ? result.data : unavailable('操作内容超过可完整展示的范围，请拒绝或停止后核对。')
  } catch { return unavailable('操作内容无法完整展示，请拒绝或停止后核对。') }
}

export function isAcpPermissionReviewable(value: AcpPermissionReview | undefined): boolean {
  return Boolean(value && !value.unavailable && (value.command && value.cwd || value.changes?.length || value.details))
}

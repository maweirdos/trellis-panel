/**
 * 本机空间上下文持久化存储（<userData>/crux/space-context.json）。
 * 承载设备本地物理状态：空间绑定仓库、团队代码资源本地映射、本机 Agent 执行槽与活跃空间指针。
 * 绝不写入团队协作快照（CruxSnapshot）。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { writeAtomic, writeExclusiveAtomic } from '@main/platform/files'
import { getUserDataPath } from '@main/platform/host-env'
import {
  normalizeAgentRuntimeKind,
  resolveSpaceWorkingDirectory,
  type LocalAgentExecutionSlotRecord,
  type SpaceActiveContext,
  type SpaceRepoBinding,
  type SpaceRepoState
} from '@shared/space-context'

interface SpaceContextDocument {
  version: 1
  activeSpace: SpaceActiveContext
  spaceRepos: Record<string, Record<string, SpaceRepoState>>
  agentSlots: Record<string, LocalAgentExecutionSlotRecord>
}

interface CachedSpaceContext {
  directory: string
  document: SpaceContextDocument
}

const EPOCH_ISO = '1970-01-01T00:00:00.000Z'
const VALID_APPROVAL_MODES = new Set(['suggest', 'auto-edit', 'full-auto'])
const VALID_ISOLATION_MODES = new Set(['worktree', 'direct', 'managed'])
const VALID_WORKING_DIRS = new Set(['managed', 'repo'])

let cache: CachedSpaceContext | null = null
let writing = false
const changeListeners = new Set<() => void>()

function nowIso(): string {
  return new Date().toISOString()
}

function storeDir(): string {
  const override = process.env.CRUX_STORE_DIR
  if (override) return resolve(override)
  return join(getUserDataPath(), 'crux')
}

function storeFilePath(directory: string): string {
  return join(directory, 'space-context.json')
}

function normalizeRepoPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) throw new Error('仓库路径不能为空')
  if (trimmed.includes('\0')) throw new Error('仓库路径包含非法字符')
  let normalized = resolve(trimmed)
  if (process.platform === 'win32') {
    if (/^[a-z]:\\/.test(normalized)) {
      normalized = normalized[0].toUpperCase() + normalized.slice(1)
    }
    if (normalized.length > 3 && /[\\/]+$/.test(normalized)) {
      normalized = normalized.replace(/[\\/]+$/, '')
    }
  } else if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.replace(/\/+$/, '')
  }
  return normalized
}

function repoPathKey(normalizedPath: string): string {
  return process.platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath
}

function defaultRepoName(normalizedPath: string): string {
  const base = basename(normalizedPath)
  return base || normalizedPath
}

function emptyDocument(): SpaceContextDocument {
  return {
    version: 1,
    activeSpace: { scopeKey: 'local', spaceId: null, updatedAt: EPOCH_ISO },
    spaceRepos: {},
    agentSlots: {}
  }
}

function emptyRepoState(scopeKey: string, spaceId: string): SpaceRepoState {
  return {
    scopeKey,
    spaceId,
    repos: [],
    defaultRepoPath: null,
    selectedRepoPath: null,
    updatedAt: EPOCH_ISO
  }
}

function sanitizeRepoBinding(raw: unknown): SpaceRepoBinding | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.path !== 'string' || !record.path.trim()) return null
  try {
    const normalizedPath = normalizeRepoPath(record.path)
    const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : `sr-${randomUUID().slice(0, 8)}`
    const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : defaultRepoName(normalizedPath)
    const addedAt = typeof record.addedAt === 'string' && record.addedAt.trim() ? record.addedAt.trim() : nowIso()
    const binding: SpaceRepoBinding = { id, path: normalizedPath, name, addedAt }
    if (typeof record.defaultBranch === 'string' && record.defaultBranch.trim()) {
      binding.defaultBranch = record.defaultBranch.trim()
    }
    if (typeof record.codeResourceId === 'string' && record.codeResourceId.trim()) {
      binding.codeResourceId = record.codeResourceId.trim()
    }
    return binding
  } catch {
    return null
  }
}

function sanitizeRepoState(scopeKey: string, spaceId: string, raw: unknown): SpaceRepoState {
  if (!raw || typeof raw !== 'object') return emptyRepoState(scopeKey, spaceId)
  const record = raw as Record<string, unknown>
  const seenKeys = new Set<string>()
  const repos: SpaceRepoBinding[] = []
  if (Array.isArray(record.repos)) {
    for (const item of record.repos) {
      const binding = sanitizeRepoBinding(item)
      if (!binding) continue
      const key = repoPathKey(binding.path)
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      repos.push(binding)
    }
  }
  const matchCanonical = (candidate: unknown): string | null => {
    if (typeof candidate !== 'string' || !candidate.trim()) return null
    try {
      const normalized = normalizeRepoPath(candidate)
      const key = repoPathKey(normalized)
      const matched = repos.find((item) => repoPathKey(item.path) === key)
      return matched ? matched.path : null
    } catch {
      return null
    }
  }
  const defaultRepoPath = matchCanonical(record.defaultRepoPath) ?? (repos[0]?.path ?? null)
  const selectedRepoPath = matchCanonical(record.selectedRepoPath) ?? defaultRepoPath
  const updatedAt = typeof record.updatedAt === 'string' && record.updatedAt.trim() ? record.updatedAt.trim() : EPOCH_ISO
  return { scopeKey, spaceId, repos, defaultRepoPath, selectedRepoPath, updatedAt }
}

function sanitizeAgentSlot(agentId: string, raw: unknown): LocalAgentExecutionSlotRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const trimmedId = agentId.trim()
  if (!trimmedId) return null
  const updatedAt = typeof record.updatedAt === 'string' && record.updatedAt.trim() ? record.updatedAt.trim() : nowIso()
  const slot: LocalAgentExecutionSlotRecord = { agentId: trimmedId, updatedAt }
  const runtimeKind = normalizeAgentRuntimeKind(typeof record.runtimeKind === 'string' ? record.runtimeKind : null)
  if (runtimeKind) slot.runtimeKind = runtimeKind
  if (typeof record.engineInstanceId === 'string' && record.engineInstanceId.trim()) {
    slot.engineInstanceId = record.engineInstanceId.trim()
  }
  if (typeof record.model === 'string' && record.model.trim()) {
    slot.model = record.model.trim()
  }
  if (typeof record.approvalMode === 'string' && VALID_APPROVAL_MODES.has(record.approvalMode)) {
    slot.approvalMode = record.approvalMode as LocalAgentExecutionSlotRecord['approvalMode']
  }
  if (typeof record.isolationMode === 'string' && VALID_ISOLATION_MODES.has(record.isolationMode)) {
    slot.isolationMode = record.isolationMode as LocalAgentExecutionSlotRecord['isolationMode']
  }
  if (typeof record.workingDirectory === 'string' && VALID_WORKING_DIRS.has(record.workingDirectory)) {
    slot.workingDirectory = record.workingDirectory as LocalAgentExecutionSlotRecord['workingDirectory']
  }
  if (typeof record.localWorkdirPath === 'string' && record.localWorkdirPath.trim()) {
    try {
      slot.localWorkdirPath = normalizeRepoPath(record.localWorkdirPath)
    } catch {
      // 忽略非法路径字段，保留其余有效配置。
    }
  }
  return slot
}

function sanitizeDocument(raw: unknown): SpaceContextDocument {
  if (!raw || typeof raw !== 'object') return emptyDocument()
  const record = raw as Record<string, unknown>
  const doc = emptyDocument()

  if (record.activeSpace && typeof record.activeSpace === 'object') {
    const active = record.activeSpace as Record<string, unknown>
    const scopeKey = typeof active.scopeKey === 'string' && active.scopeKey.trim() ? active.scopeKey.trim() : 'local'
    const spaceId = typeof active.spaceId === 'string' && active.spaceId.trim() ? active.spaceId.trim() : null
    const updatedAt = typeof active.updatedAt === 'string' && active.updatedAt.trim() ? active.updatedAt.trim() : EPOCH_ISO
    doc.activeSpace = { scopeKey, spaceId, updatedAt }
  }

  if (record.spaceRepos && typeof record.spaceRepos === 'object') {
    for (const [scopeKey, bySpace] of Object.entries(record.spaceRepos as Record<string, unknown>)) {
      const trimmedScope = scopeKey.trim()
      if (!trimmedScope || !bySpace || typeof bySpace !== 'object') continue
      const bucket: Record<string, SpaceRepoState> = {}
      for (const [spaceId, stateRaw] of Object.entries(bySpace as Record<string, unknown>)) {
        const trimmedSpace = spaceId.trim()
        if (!trimmedSpace) continue
        bucket[trimmedSpace] = sanitizeRepoState(trimmedScope, trimmedSpace, stateRaw)
      }
      if (Object.keys(bucket).length > 0) doc.spaceRepos[trimmedScope] = bucket
    }
  }

  if (record.agentSlots && typeof record.agentSlots === 'object') {
    for (const [agentId, slotRaw] of Object.entries(record.agentSlots as Record<string, unknown>)) {
      const slot = sanitizeAgentSlot(agentId, slotRaw)
      if (slot) doc.agentSlots[slot.agentId] = slot
    }
  }

  return doc
}

function loadState(): CachedSpaceContext {
  const directory = storeDir()
  if (cache?.directory === directory) return cache
  const file = storeFilePath(directory)
  let document: SpaceContextDocument
  if (existsSync(file)) {
    try {
      const text = readFileSync(file, 'utf8')
      const parsed: unknown = JSON.parse(text)
      document = sanitizeDocument(parsed)
    } catch {
      try {
        const backup = join(directory, `space-context.corrupt-${Date.now()}.json`)
        writeExclusiveAtomic(backup, readFileSync(file, 'utf8'))
      } catch {
        // 备份失败不影响回退为空状态。
      }
      document = emptyDocument()
    }
  } else {
    document = emptyDocument()
  }
  cache = { directory, document }
  return cache
}

function notifyChanged(): void {
  for (const listener of changeListeners) {
    try {
      listener()
    } catch {
      // 单个监听器异常不得阻断其他订阅方。
    }
  }
}

function mutateDocument<T>(fn: (draft: SpaceContextDocument) => T): T {
  if (writing) throw new Error('空间上下文不支持嵌套写事务')
  const state = loadState()
  const draft = structuredClone(state.document)
  writing = true
  try {
    const result = fn(draft)
    if (!existsSync(state.directory)) {
      mkdirSync(state.directory, { recursive: true, mode: 0o700 })
    }
    const committed = structuredClone(draft)
    writeAtomic(storeFilePath(state.directory), JSON.stringify(committed, null, 2), {
      retryWindowsRename: true
    })
    cache = { directory: state.directory, document: committed }
    notifyChanged()
    return result
  } finally {
    writing = false
  }
}

function requireKey(value: string, label: string): string {
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`${label}不能为空`)
  return trimmed
}

function ensureSpaceBucket(draft: SpaceContextDocument, scopeKey: string, spaceId: string): SpaceRepoState {
  const byScope = (draft.spaceRepos[scopeKey] ??= {})
  const existing = byScope[spaceId]
  if (existing) return existing
  const created = emptyRepoState(scopeKey, spaceId)
  byScope[spaceId] = created
  return created
}

export function getSpaceRepoState(scopeKey: string, spaceId: string): SpaceRepoState {
  const scope = requireKey(scopeKey, '工作区标识')
  const space = requireKey(spaceId, '空间标识')
  const state = loadState().document.spaceRepos[scope]?.[space]
  return state ? structuredClone(state) : emptyRepoState(scope, space)
}

export function listAllSpaceRepoStates(scopeKey: string): SpaceRepoState[] {
  const scope = requireKey(scopeKey, '工作区标识')
  const bucket = loadState().document.spaceRepos[scope]
  if (!bucket) return []
  return Object.values(bucket)
    .map((item) => structuredClone(item))
    .sort((left, right) => left.spaceId.localeCompare(right.spaceId))
}

export function bindSpaceRepo(input: {
  scopeKey: string
  spaceId: string
  path: string
  name?: string
  defaultBranch?: string
  codeResourceId?: string
  setAsDefault?: boolean
}): SpaceRepoState {
  const scopeKey = requireKey(input.scopeKey, '工作区标识')
  const spaceId = requireKey(input.spaceId, '空间标识')
  const repoPath = normalizeRepoPath(input.path)
  const key = repoPathKey(repoPath)
  const explicitName = input.name?.trim()
  const defaultBranch = input.defaultBranch?.trim() || undefined
  const codeResourceId = input.codeResourceId?.trim() || undefined

  return mutateDocument((draft) => {
    const state = ensureSpaceBucket(draft, scopeKey, spaceId)
    const now = nowIso()

    if (codeResourceId) {
      for (const item of state.repos) {
        if (item.codeResourceId === codeResourceId && repoPathKey(item.path) !== key) {
          delete item.codeResourceId
        }
      }
    }

    const existing = state.repos.find((item) => repoPathKey(item.path) === key)
    if (existing) {
      existing.path = repoPath
      if (explicitName) existing.name = explicitName
      if (defaultBranch !== undefined) existing.defaultBranch = defaultBranch
      if (codeResourceId !== undefined) existing.codeResourceId = codeResourceId
    } else {
      const binding: SpaceRepoBinding = {
        id: `sr-${randomUUID().slice(0, 8)}`,
        path: repoPath,
        name: explicitName || defaultRepoName(repoPath),
        ...(defaultBranch ? { defaultBranch } : {}),
        ...(codeResourceId ? { codeResourceId } : {}),
        addedAt: now
      }
      state.repos.push(binding)
    }

    if (input.setAsDefault || !state.defaultRepoPath) {
      state.defaultRepoPath = repoPath
    }
    if (!state.selectedRepoPath) {
      state.selectedRepoPath = repoPath
    }
    state.updatedAt = now
    return structuredClone(state)
  })
}

export function unbindSpaceRepo(input: {
  scopeKey: string
  spaceId: string
  repoPath: string
}): SpaceRepoState {
  const scopeKey = requireKey(input.scopeKey, '工作区标识')
  const spaceId = requireKey(input.spaceId, '空间标识')
  const normalized = normalizeRepoPath(input.repoPath)
  const key = repoPathKey(normalized)

  return mutateDocument((draft) => {
    const state = ensureSpaceBucket(draft, scopeKey, spaceId)
    state.repos = state.repos.filter((item) => repoPathKey(item.path) !== key)
    if (state.defaultRepoPath && repoPathKey(state.defaultRepoPath) === key) {
      state.defaultRepoPath = state.repos[0]?.path ?? null
    }
    if (state.selectedRepoPath && repoPathKey(state.selectedRepoPath) === key) {
      state.selectedRepoPath = state.defaultRepoPath ?? state.repos[0]?.path ?? null
    }
    state.updatedAt = nowIso()
    return structuredClone(state)
  })
}

export function setDefaultSpaceRepo(input: {
  scopeKey: string
  spaceId: string
  repoPath: string | null
}): SpaceRepoState {
  const scopeKey = requireKey(input.scopeKey, '工作区标识')
  const spaceId = requireKey(input.spaceId, '空间标识')
  const normalized = input.repoPath && input.repoPath.trim() ? normalizeRepoPath(input.repoPath) : null

  return mutateDocument((draft) => {
    const state = ensureSpaceBucket(draft, scopeKey, spaceId)
    if (normalized === null) {
      state.defaultRepoPath = null
    } else {
      const key = repoPathKey(normalized)
      const matched = state.repos.find((item) => repoPathKey(item.path) === key)
      if (!matched) throw new Error('目标仓库尚未绑定到当前空间')
      state.defaultRepoPath = matched.path
    }
    state.updatedAt = nowIso()
    return structuredClone(state)
  })
}

export function setSelectedSpaceRepo(input: {
  scopeKey: string
  spaceId: string
  repoPath: string | null
}): SpaceRepoState {
  const scopeKey = requireKey(input.scopeKey, '工作区标识')
  const spaceId = requireKey(input.spaceId, '空间标识')
  const normalized = input.repoPath && input.repoPath.trim() ? normalizeRepoPath(input.repoPath) : null

  return mutateDocument((draft) => {
    const state = ensureSpaceBucket(draft, scopeKey, spaceId)
    if (normalized === null) {
      state.selectedRepoPath = null
    } else {
      const key = repoPathKey(normalized)
      const matched = state.repos.find((item) => repoPathKey(item.path) === key)
      state.selectedRepoPath = matched ? matched.path : normalized
    }
    state.updatedAt = nowIso()
    return structuredClone(state)
  })
}

export function mapCodeResourceToLocalRepo(input: {
  scopeKey: string
  spaceId: string
  codeResourceId: string
  localPath: string
  name?: string
  defaultBranch?: string
}): SpaceRepoState {
  const codeResourceId = requireKey(input.codeResourceId, '代码资源标识')
  return bindSpaceRepo({
    scopeKey: input.scopeKey,
    spaceId: input.spaceId,
    path: input.localPath,
    name: input.name,
    defaultBranch: input.defaultBranch,
    codeResourceId
  })
}

export function getLocalAgentSlot(agentId: string): LocalAgentExecutionSlotRecord | null {
  const id = agentId.trim()
  if (!id) return null
  const slot = loadState().document.agentSlots[id]
  return slot ? structuredClone(slot) : null
}

export function listLocalAgentSlots(): Record<string, LocalAgentExecutionSlotRecord> {
  return structuredClone(loadState().document.agentSlots)
}

export function saveLocalAgentSlot(
  record: Omit<LocalAgentExecutionSlotRecord, 'updatedAt'>
): LocalAgentExecutionSlotRecord {
  const agentId = requireKey(record.agentId, 'Agent 标识')
  const next: LocalAgentExecutionSlotRecord = {
    agentId,
    updatedAt: nowIso()
  }
  const runtimeKind = normalizeAgentRuntimeKind(record.runtimeKind)
  if (runtimeKind) next.runtimeKind = runtimeKind
  if (record.engineInstanceId?.trim()) next.engineInstanceId = record.engineInstanceId.trim()
  if (record.model?.trim()) next.model = record.model.trim()
  if (record.approvalMode && VALID_APPROVAL_MODES.has(record.approvalMode)) {
    next.approvalMode = record.approvalMode
  }
  if (record.isolationMode && VALID_ISOLATION_MODES.has(record.isolationMode)) {
    next.isolationMode = record.isolationMode
  }
  if (record.workingDirectory && VALID_WORKING_DIRS.has(record.workingDirectory)) {
    next.workingDirectory = record.workingDirectory
  }
  if (record.localWorkdirPath?.trim()) {
    next.localWorkdirPath = normalizeRepoPath(record.localWorkdirPath)
  }

  return mutateDocument((draft) => {
    draft.agentSlots[agentId] = next
    return structuredClone(next)
  })
}

export function removeLocalAgentSlot(agentId: string): boolean {
  const id = agentId.trim()
  if (!id) return false
  if (!loadState().document.agentSlots[id]) return false
  return mutateDocument((draft) => {
    if (!draft.agentSlots[id]) return false
    delete draft.agentSlots[id]
    return true
  })
}

export function getActiveSpaceContext(): SpaceActiveContext {
  return structuredClone(loadState().document.activeSpace)
}

export function setActiveSpaceContext(scopeKey: string, spaceId: string | null): SpaceActiveContext {
  const scope = requireKey(scopeKey, '工作区标识')
  const normalizedSpaceId = spaceId && spaceId.trim() ? spaceId.trim() : null
  return mutateDocument((draft) => {
    draft.activeSpace = {
      scopeKey: scope,
      spaceId: normalizedSpaceId,
      updatedAt: nowIso()
    }
    return structuredClone(draft.activeSpace)
  })
}

export function resolveSpaceExecutionRepo(input: {
  scopeKey?: string
  spaceId?: string | null
  agentId?: string | null
  explicitRepoPath?: string | null
  preferRepo?: boolean
}): ReturnType<typeof resolveSpaceWorkingDirectory> {
  const active = getActiveSpaceContext()
  const scopeKey = input.scopeKey?.trim() || active.scopeKey || 'local'
  const spaceId = input.spaceId !== undefined ? (input.spaceId?.trim() || null) : active.spaceId
  const agentSlot = input.agentId?.trim() ? getLocalAgentSlot(input.agentId.trim()) : null
  const spaceRepos = spaceId ? getSpaceRepoState(scopeKey, spaceId) : null

  const resolved = resolveSpaceWorkingDirectory({
    explicitRepoPath: input.explicitRepoPath,
    agentSlot,
    spaceRepos,
    preferRepo: input.preferRepo
  })

  if (resolved.mode === 'directory' && resolved.repoPath) {
    try {
      return { ...resolved, repoPath: normalizeRepoPath(resolved.repoPath) }
    } catch {
      return resolved
    }
  }
  return resolved
}

export function onSpaceContextChanged(listener: () => void): () => void {
  changeListeners.add(listener)
  return () => {
    changeListeners.delete(listener)
  }
}

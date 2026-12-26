import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { projectRootKey } from '@/my/navigation'
import type { RouteStopId } from './workspaceRouteModel'

export type ConversationThreadSurface = { readonly id: `thread:${string}`; readonly kind: 'thread'; readonly threadId: string }
export type ConversationArtifactSurface = {
  readonly id: `artifact:${string}`
  readonly kind: 'artifact'
  readonly artifactId: string
  readonly url: string
  readonly title: string
  readonly viewUrl: string
  readonly artifactType?: string
}
export type ConversationChangesScope = 'turn' | 'workspace' | 'branch'
export type ConversationChangesViewMode = 'diff' | 'source'
export type ConversationChangesSurface = {
  readonly id: 'changes'
  readonly kind: 'changes'
  readonly scope?: ConversationChangesScope
  readonly runId?: string
  readonly focusPath?: string
  readonly focusLine?: number
  readonly viewMode?: ConversationChangesViewMode
  readonly repoPath?: string
  readonly inspectCode?: boolean
  /** Route stop the card asked to see; not kept across restarts. */
  readonly focusStop?: RouteStopId
}
export type ConversationFilesSurface = {
  readonly id: 'files'
  readonly kind: 'files'
  readonly directory?: string
}
export type ConversationTerminalSurface = {
  readonly id: 'terminal'
  readonly kind: 'terminal'
}
export type ConversationRequestsSurface = {
  readonly id: 'requests'
  readonly kind: 'requests'
}
export type ConversationRightPanelSurface =
  | ConversationThreadSurface
  | ConversationArtifactSurface
  | ConversationChangesSurface
  | ConversationFilesSurface
  | ConversationTerminalSurface
  | ConversationRequestsSurface
  | { readonly id: `file:${string}`; readonly kind: 'file'; readonly path: string; readonly line?: number }

export interface ConversationRightPanelState {
  readonly isOpen: boolean
  readonly surfaces: readonly ConversationRightPanelSurface[]
  readonly activeSurfaceId: string | null
}

const EMPTY_PANEL: ConversationRightPanelState = { isOpen: false, surfaces: [], activeSurfaceId: null }
const MAX_SURFACES = 24
const STORAGE_PREFIX = 'crux.conversation.right-panel.v3:'
const panels = new Map<string, ConversationRightPanelState>()
const listeners = new Map<string, Set<() => void>>()

export function conversationPanelScope(scopeKey: string): string {
  const fields: unknown = JSON.parse(scopeKey)
  if (!Array.isArray(fields) || fields.length !== 5) return scopeKey
  const [root, workspace, actor, instance, epoch] = fields
  return workspace === 'local' && actor === 'local-owner' && instance === null && epoch === null
    ? JSON.stringify([root, workspace, null, instance, epoch])
    : scopeKey
}

export function conversationPanelKey(scopeKey: string, root: string, hostThreadId: string, storageId: string): string {
  return JSON.stringify([conversationPanelScope(scopeKey), projectRootKey(root) ?? root, hostThreadId, storageId])
}

export function conversationThreadSurface(threadId: string): ConversationThreadSurface {
  return { id: `thread:${threadId}`, kind: 'thread', threadId }
}

export function conversationFileSurface(path: string, line?: number): Extract<ConversationRightPanelSurface, { kind: 'file' }> {
  return { id: `file:${path}`, kind: 'file', path, ...(line !== undefined && { line }) }
}

export function conversationFilesSurface(directory?: string): ConversationFilesSurface {
  const cleaned = directory?.trim()
  return { id: 'files', kind: 'files', ...(cleaned ? { directory: cleaned } : {}) }
}

export function conversationRequestsSurface(): ConversationRequestsSurface {
  return { id: 'requests', kind: 'requests' }
}

export function conversationTerminalSurface(): ConversationTerminalSurface {
  return { id: 'terminal', kind: 'terminal' }
}

export function conversationChangesSurface(options?: {
  readonly scope?: ConversationChangesScope
  readonly runId?: string
  readonly focusPath?: string
  readonly focusLine?: number
  readonly viewMode?: ConversationChangesViewMode
  readonly repoPath?: string
  readonly inspectCode?: boolean
  readonly focusStop?: RouteStopId
}): ConversationChangesSurface {
  const focusLine = options?.focusLine !== undefined && Number.isSafeInteger(options.focusLine) && options.focusLine > 0
    ? options.focusLine
    : undefined
  return {
    id: 'changes',
    kind: 'changes',
    ...(options?.scope ? { scope: options.scope } : {}),
    ...(options?.runId ? { runId: options.runId } : {}),
    ...(options?.focusPath ? { focusPath: options.focusPath } : {}),
    ...(focusLine !== undefined ? { focusLine } : {}),
    ...(options?.viewMode ? { viewMode: options.viewMode } : {}),
    ...(options?.repoPath !== undefined ? { repoPath: options.repoPath } : {}),
    ...(options?.inspectCode ? { inspectCode: true } : {}),
    ...(options?.focusStop ? { focusStop: options.focusStop } : {}),
  }
}

export function conversationArtifactSurface(input: {
  readonly artifactId: string
  readonly url: string
  readonly title: string
  readonly viewUrl: string
  readonly artifactType?: string
}): ConversationArtifactSurface {
  return {
    id: `artifact:${input.artifactId}`,
    kind: 'artifact',
    artifactId: input.artifactId,
    url: input.url,
    title: input.title || input.artifactId,
    viewUrl: input.viewUrl,
    ...(input.artifactType ? { artifactType: input.artifactType } : {})
  }
}

function decodeSurface(value: unknown): ConversationRightPanelSurface | undefined {
  if (!value || typeof value !== 'object' || !('kind' in value)) return undefined
  switch (value.kind) {
    case 'changes': {
      const scope = 'scope' in value && (value.scope === 'turn' || value.scope === 'workspace' || value.scope === 'branch')
        ? value.scope : undefined
      const runId = 'runId' in value && typeof value.runId === 'string' && /^[\w.-]{1,200}$/u.test(value.runId)
        ? value.runId : undefined
      const focusPath = 'focusPath' in value && typeof value.focusPath === 'string' && value.focusPath.length > 0 && value.focusPath.length <= 4096
        ? value.focusPath : undefined
      const focusLine = 'focusLine' in value && typeof value.focusLine === 'number' && Number.isSafeInteger(value.focusLine) && value.focusLine > 0
        ? value.focusLine : undefined
      const viewMode = 'viewMode' in value && (value.viewMode === 'diff' || value.viewMode === 'source')
        ? value.viewMode : undefined
      const repoPath = 'repoPath' in value && typeof value.repoPath === 'string' && value.repoPath.length <= 250
        ? value.repoPath : undefined
      const inspectCode = 'inspectCode' in value && value.inspectCode === true ? true : undefined
      return conversationChangesSurface({ scope, runId, focusPath, focusLine, viewMode, repoPath, inspectCode })
    }
    case 'files': {
      const directory = 'directory' in value && typeof value.directory === 'string' && value.directory.length <= 4096
        && !/[\0:]/u.test(value.directory) && value.directory.split(/[\\/]/u).every(part => part && part !== '.' && part !== '..')
        ? value.directory : undefined
      return conversationFilesSurface(directory)
    }
    case 'requests':
      return conversationRequestsSurface()
    case 'diff':
      return conversationChangesSurface({ scope: 'branch' })
    case 'checkpoints':
      return conversationChangesSurface({
        scope: 'turn',
        runId: 'focusRunId' in value && typeof value.focusRunId === 'string' && /^[\w.-]{1,200}$/u.test(value.focusRunId)
          ? value.focusRunId
          : undefined,
      })
    case 'thread':
      return 'threadId' in value && typeof value.threadId === 'string' && /^[\w.-]{1,200}$/u.test(value.threadId)
        ? conversationThreadSurface(value.threadId) : undefined
    case 'artifact':
      return 'artifactId' in value && typeof value.artifactId === 'string' && value.artifactId.length <= 200
        && 'url' in value && typeof value.url === 'string' && value.url.length <= 2048
        && 'viewUrl' in value && typeof value.viewUrl === 'string' && /^http:\/\/127\.0\.0\.1:\d+\//u.test(value.viewUrl)
        ? conversationArtifactSurface({
            artifactId: value.artifactId,
            url: value.url,
            title: 'title' in value && typeof value.title === 'string' ? value.title.slice(0, 200) : value.artifactId,
            viewUrl: value.viewUrl,
            artifactType: 'artifactType' in value && typeof value.artifactType === 'string' ? value.artifactType.slice(0, 64) : undefined
          }) : undefined
    case 'file':
      return 'path' in value && typeof value.path === 'string' && value.path.length <= 8192 &&
        !/[\0:]/u.test(value.path) && value.path.split(/[\\/]/u).every(part => part && part !== '.' && part !== '..')
        ? conversationFileSurface(value.path, 'line' in value && typeof value.line === 'number' &&
          Number.isSafeInteger(value.line) && value.line > 0 ? value.line : undefined) : undefined
  }
}

function read(ownerKey: string | null): ConversationRightPanelState {
  if (ownerKey === null) return EMPTY_PANEL
  const existing = panels.get(ownerKey)
  if (existing) return existing
  let result = EMPTY_PANEL
  try {
    const saved = localStorage.getItem(STORAGE_PREFIX + ownerKey)
    if (saved && saved.length <= 256_000) {
      const parsed: { surfaces?: unknown; activeSurfaceId?: unknown; isOpen?: unknown } = JSON.parse(saved)
      const entries = Array.isArray(parsed?.surfaces) ? parsed.surfaces.slice(0, MAX_SURFACES).map(decodeSurface) : []
      const surfaces = Array.from(new Map(entries.flatMap(surface => surface ? [[surface.id, surface] as const] : [])).values())
      const activeSurface = parsed.activeSurfaceId === null
        ? undefined
        : surfaces.find(surface => surface.id === parsed.activeSurfaceId)
      result = {
        surfaces,
        activeSurfaceId: parsed.activeSurfaceId === null ? null : (activeSurface?.id ?? surfaces[0]?.id ?? null),
        isOpen: parsed.isOpen === true,
      }
    }
  } catch {}
  panels.set(ownerKey, result)
  return result
}

function write(ownerKey: string, update: (state: ConversationRightPanelState) => ConversationRightPanelState): void {
  const state = read(ownerKey)
  const next = update(state)
  if (next === state) return
  panels.set(ownerKey, next)
  try { localStorage.setItem(STORAGE_PREFIX + ownerKey, JSON.stringify(next)) } catch {}
  for (const notify of listeners.get(ownerKey) ?? []) notify()
}

export function openConversationSurface(state: ConversationRightPanelState, surface: ConversationRightPanelSurface): ConversationRightPanelState {
  const existing = state.surfaces.find(item => item.id === surface.id)
  const shouldReplace = Boolean(existing && (
    (surface.kind === 'file' && existing.kind === 'file' && existing.line !== surface.line)
    || (surface.kind === 'files' && existing.kind === 'files' && existing.directory !== surface.directory)
    || (surface.kind === 'changes' && existing.kind === 'changes' && (
      existing.scope !== surface.scope
      || existing.runId !== surface.runId
      || existing.focusPath !== surface.focusPath
      || existing.focusLine !== surface.focusLine
      || existing.viewMode !== surface.viewMode
      || existing.repoPath !== surface.repoPath
      || existing.inspectCode !== surface.inspectCode
    ))
    || (surface.kind === 'artifact' && existing.kind === 'artifact' && (
      existing.viewUrl !== surface.viewUrl
      || existing.title !== surface.title
      || existing.url !== surface.url
      || existing.artifactType !== surface.artifactType
    ))
  ))
  const surfaces = !existing ? [...state.surfaces.slice(-(MAX_SURFACES - 1)), surface]
    : shouldReplace
      ? state.surfaces.map(item => item.id === surface.id ? surface : item)
      : state.surfaces
  return { surfaces, activeSurfaceId: surface.id, isOpen: true }
}

export function closeConversationSurface(state: ConversationRightPanelState, surfaceId: string): ConversationRightPanelState {
  const index = state.surfaces.findIndex(surface => surface.id === surfaceId)
  if (index < 0) return state
  const surfaces = state.surfaces.filter(surface => surface.id !== surfaceId)
  const fallback = surfaces[Math.min(index, surfaces.length - 1)]
  return {
    surfaces,
    isOpen: surfaces.length > 0 ? state.isOpen : false,
    activeSurfaceId: state.activeSurfaceId === surfaceId ? (fallback?.id ?? null) : state.activeSurfaceId,
  }
}

function visiblePanel(state: ConversationRightPanelState, relatedThreads: ReadonlySet<string>): ConversationRightPanelState {
  const surfaces = state.surfaces.filter(surface => surface.kind !== 'thread' || relatedThreads.has(surface.threadId))
  if (surfaces.length === state.surfaces.length) return state
  const selected = state.activeSurfaceId === null
    ? undefined
    : (surfaces.find(surface => surface.id === state.activeSurfaceId) ?? surfaces[0])
  return {
    surfaces,
    activeSurfaceId: state.activeSurfaceId === null ? null : (selected?.id ?? null),
    isOpen: surfaces.length > 0 ? state.isOpen : false,
  }
}

export function useConversationRightPanel(
  ownerKey: string | null,
  hostThreadId: string | null,
  relatedThreads: ReadonlySet<string>,
  options?: { readonly restoreOpen?: boolean },
) {
  const restoreOpen = options?.restoreOpen ?? true
  const latestOwner = useRef(ownerKey)
  latestOwner.current = ownerKey
  const [allowedOwner, setAllowedOwner] = useState<string | null>(null)
  useEffect(() => {
    setAllowedOwner(null)
  }, [ownerKey, restoreOpen])
  const subscribe = useCallback((notify: () => void) => {
    if (ownerKey === null) return () => {}
    const current = listeners.get(ownerKey) ?? new Set()
    current.add(notify)
    listeners.set(ownerKey, current)
    return () => {
      current.delete(notify)
      if (!current.size) {
        listeners.delete(ownerKey)
        panels.delete(ownerKey)
      }
    }
  }, [ownerKey])
  const snapshot = useCallback(() => read(ownerKey), [ownerKey])
  const stored = useSyncExternalStore(subscribe, snapshot, () => EMPTY_PANEL)
  const rawState = visiblePanel(stored, relatedThreads)
  const effectiveOpen = restoreOpen ? rawState.isOpen : (rawState.isOpen && allowedOwner === ownerKey)
  const state: ConversationRightPanelState = effectiveOpen === rawState.isOpen
    ? rawState
    : { ...rawState, isOpen: effectiveOpen }
  const update = useCallback((change: (state: ConversationRightPanelState) => ConversationRightPanelState) => {
    if (ownerKey !== null && latestOwner.current === ownerKey) write(ownerKey, change)
  }, [ownerKey])
  const open = useCallback((surface: ConversationRightPanelSurface) => {
    if (surface.kind === 'thread' && surface.threadId === hostThreadId) return
    if (!restoreOpen && ownerKey !== null) setAllowedOwner(ownerKey)
    update(current => openConversationSurface(current, surface))
  }, [hostThreadId, ownerKey, restoreOpen, update])
  const activate = (surfaceId: string): void => {
    if (!restoreOpen && ownerKey !== null) setAllowedOwner(ownerKey)
    update(current => current.surfaces.some(surface => surface.id === surfaceId)
      ? { ...current, activeSurfaceId: surfaceId, isOpen: true } : current)
  }
  const close = (surfaceId: string): void => {
    let closedAll = false
    update(current => {
      const next = closeConversationSurface(current, surfaceId)
      closedAll = !next.isOpen
      return next
    })
    if (closedAll && !restoreOpen) setAllowedOwner(null)
  }
  const hide = (): void => {
    if (!restoreOpen) setAllowedOwner(null)
    update(current => current.isOpen ? { ...current, isOpen: false } : current)
  }
  const show = (): void => {
    if (!restoreOpen && ownerKey !== null) setAllowedOwner(ownerKey)
    update(current => {
      const visible = visiblePanel(current, relatedThreads)
      const keepActive = current.activeSurfaceId !== null && visible.surfaces.some(s => s.id === current.activeSurfaceId)
        ? current.activeSurfaceId
        : (visible.surfaces[0]?.id ?? null)
      return { ...current, isOpen: true, activeSurfaceId: keepActive }
    })
  }
  const openLauncher = (): void => {
    if (!restoreOpen && ownerKey !== null) setAllowedOwner(ownerKey)
    update(current => ({ ...current, isOpen: true, activeSurfaceId: null }))
  }
  const move = (surfaceId: string, toIndex: number): void => update(current => {
    const target = visiblePanel(current, relatedThreads).surfaces[toIndex]
    const fromIndex = current.surfaces.findIndex(surface => surface.id === surfaceId)
    if (fromIndex < 0 || !target || target.id === surfaceId) return current
    const targetIndex = current.surfaces.findIndex(surface => surface.id === target.id)
    const surfaces = [...current.surfaces]
    surfaces.splice(targetIndex, 0, ...surfaces.splice(fromIndex, 1))
    return { ...current, surfaces }
  })
  const active = state.isOpen && state.activeSurfaceId !== null
    ? state.surfaces.find(surface => surface.id === state.activeSurfaceId)
    : undefined
  return { state, active, open, activate, close, hide, show, openLauncher, move }
}

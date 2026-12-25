import { useCallback, useSyncExternalStore } from 'react'
import { projectRootKey } from '@/my/navigation'
import { registerChatColdParkBlocker } from '@/utils/memory-hygiene'
import type { StagedConversationAttachment } from '@shared/conversation/attachments'
import { isComposerCodeTaskSelection } from '@shared/conversation/code-task-action'
import type { ComposerDraft } from './useComposerSend'

export const CONVERSATION_TEXT_LIMIT = 120_000

const storagePrefix = 'crux.conversation-draft.v1:'
const maxStoredDrafts = 32

/** A persisted task preselect is only reused when every field the main process re-checks is intact. */
function isWorkTaskSelection(value: unknown): value is ComposerDraft['workTask'] & object {
  if (!value || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  return typeof item.authority === 'string' && typeof item.commandId === 'string' &&
    typeof item.authorizationRevision === 'number' && Number.isFinite(item.authorizationRevision) &&
    typeof item.spaceId === 'string' && typeof item.taskId === 'string' && typeof item.taskCreatedAt === 'string'
}

interface ComposerReferenceBase {
  readonly id: string
  readonly label: string
  readonly kind?: 'quote' | 'context'
}

export type ComposerReference = ComposerReferenceBase & (
  | { readonly text: string; readonly threadId?: never; readonly messageIds?: never }
  | { readonly threadId: string; readonly messageIds?: readonly string[]; readonly text?: never }
)

export function isQuoteReference(reference: ComposerReference): boolean {
  if (!reference.text) return false
  if (reference.kind === 'quote') return true
  if (reference.kind === 'context') return false
  return !reference.id.startsWith('thread:') && !reference.id.startsWith('artifact-')
}

export interface ComposerDraftContent {
  readonly text: string
  readonly attachments: readonly StagedConversationAttachment[]
  readonly references: readonly ComposerReference[]
}

export const emptyDraftContent: ComposerDraftContent = { text: '', attachments: [], references: [] }

export function hasComposerDraftContent(draft: ComposerDraftContent): boolean {
  return Boolean(draft.text || draft.attachments.length || draft.references.length)
}

const emptyDraft: ComposerDraft = { ...emptyDraftContent, draftId: null, state: { phase: 'idle' }, model: null, stash: null }
const MAX_MEMORY_ENTRIES = 48
const entries = new Map<string, { serialized: string | null; draft: ComposerDraft; inMemory?: boolean }>()
const listeners = new Map<string, Set<() => void>>()

function pruneMemoryEntries(keepKey?: string): void {
  if (entries.size <= MAX_MEMORY_ENTRIES) return
  for (const key of entries.keys()) {
    if (entries.size <= MAX_MEMORY_ENTRIES) break
    if (key === keepKey) continue
    const subs = listeners.get(key)
    if (subs && subs.size > 0) continue
    const item = entries.get(key)
    if (item?.inMemory) continue
    entries.delete(key)
  }
}

export function composerDraftKey(root: string, threadId: string | null, scopeKey?: string): string {
  return `${storagePrefix}${JSON.stringify([scopeKey ?? 'local', projectRootKey(root) ?? root, threadId])}`
}

function storageValue(key: string): string | null | undefined {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return undefined
  }
}

function readStoredDraft(serialized: string | null): ComposerDraft {
  if (!serialized) return emptyDraft
  try {
    const value = JSON.parse(serialized) as ComposerDraft
    if (typeof value.text !== 'string' || !value.state || !('model' in value) || !('stash' in value)) return emptyDraft
    const state = value.state
    if (state.phase !== 'idle' && (!state.submission || typeof state.submission !== 'object')) return emptyDraft
    const draft: ComposerDraft = {
      ...emptyDraft, ...value,
      ...(value.workTask !== undefined && !isWorkTaskSelection(value.workTask) ? { workTask: undefined } : {}),
      ...(value.codeTask !== undefined && !isComposerCodeTaskSelection(value.codeTask) ? { codeTask: undefined } : {}),
      state: state.phase === 'idle' ? state : {
        ...state,
        submission: {
          ...state.submission,
          workTask: isWorkTaskSelection(state.submission.workTask) ? state.submission.workTask : undefined,
          codeTask: isComposerCodeTaskSelection(state.submission.codeTask) ? state.submission.codeTask : undefined,
        },
      },
      stash: typeof value.stash === 'string' ? { ...emptyDraftContent, text: value.stash } : value.stash,
    }
    if (draft.state.phase === 'rejected' && draft.state.restored) {
      return { ...draft, state: { phase: 'idle' } }
    }
    if (draft.state.phase === 'submitting') {
      const reason = '窗口关闭前未取得受理回执。'
      return { ...draft, state: { phase: 'unknown', submission: draft.state.submission, reason, checking: false } }
    }
    if (draft.state.phase === 'unknown' && draft.state.checking) {
      return { ...draft, state: { ...draft.state, checking: false } }
    }
    return draft
  } catch {
    return emptyDraft
  }
}

export function readComposerDraft(key: string): ComposerDraft {
  const cached = entries.get(key)
  if (cached) {
    entries.delete(key)
    entries.set(key, cached)
    return cached.draft
  }
  const serialized = storageValue(key) ?? null
  const draft = readStoredDraft(serialized)
  if (serialized !== null) {
    entries.set(key, { serialized, draft })
    pruneMemoryEntries(key)
  }
  return draft
}

function notify(key: string): void {
  for (const listener of listeners.get(key) ?? []) listener()
}

/** Earlier desktop builds saved some private drafts under the then-connected account. */
export function recoverPrivateDraft(key: string, previousKey: string): void {
  if (key === previousKey) return
  const previous = readComposerDraft(previousKey)
  if (previous === emptyDraft || previous.state.phase === 'submitting') return
  const restored = updateComposerDraft(key, current => {
    if (current.state.phase !== 'idle' || hasComposerDraftContent(current) || current.stash ||
      current.workTask || current.codeTask) return current
    if (current.model && !hasComposerDraftContent(previous) && !previous.stash && previous.state.phase === 'idle') return current
    return previous
  })
  if (restored !== previous || entries.get(key)?.inMemory) return
  updateComposerDraft(previousKey, draft => draft === previous ? emptyDraft : draft)
}

function persistDraft(key: string, serialized: string | null): boolean {
  let storage: Storage
  let isNew: boolean
  try {
    storage = window.localStorage
    if (serialized === null) {
      storage.removeItem(key)
      return true
    }
    isNew = storage.getItem(key) === null
    storage.setItem(key, serialized)
  } catch { return false }
  if (!isNew) return true
  // The new draft is already saved. Cleanup cannot change that result.
  let storedKeys: string[]
  try {
    if (storage.length <= maxStoredDrafts) return true
    storedKeys = Object.keys(storage).filter((entry) => entry.startsWith(storagePrefix))
  } catch { return true }
  let excess = storedKeys.length - maxStoredDrafts
  for (const candidate of storedKeys) {
    if (excess <= 0) break
    if (candidate === key || listeners.has(candidate) || entries.get(candidate)?.inMemory) continue
    try {
      const draft = readStoredDraft(storage.getItem(candidate))
      if (hasComposerDraftContent(draft) || draft.workTask || draft.codeTask || draft.stash || draft.state.phase !== 'idle') continue
      storage.removeItem(candidate)
      entries.delete(candidate)
      excess--
    } catch {
      // Keep the untouched candidate counted; a later save can try again.
    }
  }
  return true
}

function reconcileStoredDraft(key: string, serialized: string | null): void {
  const local = entries.get(key)
  if (local?.serialized === serialized || local?.inMemory) return
  const stored = readStoredDraft(serialized)
  if (local?.draft.state.phase === 'submitting' ||
    (local?.draft.state.phase === 'unknown' && local.draft.state.checking)) {
    entries.set(key, { serialized, draft: { ...stored, state: local.draft.state } })
  } else if (serialized === null) {
    entries.delete(key)
  } else {
    entries.set(key, { serialized, draft: stored })
  }
}

export function updateComposerDraft(key: string, update: (current: ComposerDraft) => ComposerDraft): ComposerDraft {
  const cached = entries.get(key)?.draft
  const stored = storageValue(key)
  if (stored !== undefined) reconcileStoredDraft(key, stored)
  const current = readComposerDraft(key)
  const draft = update(current)
  if (draft === current) {
    if (cached && cached !== current) notify(key)
    return current
  }
  const persistedDraft: ComposerDraft = draft.state.phase === 'rejected' && draft.state.restored
    ? { ...draft, state: { phase: 'idle' } }
    : draft
  const serialized = hasComposerDraftContent(persistedDraft) || persistedDraft.workTask || persistedDraft.codeTask || persistedDraft.draftId || persistedDraft.model || persistedDraft.stash || persistedDraft.state.phase !== 'idle'
    ? JSON.stringify(persistedDraft)
    : null
  const cleared = serialized === null && draft.state.phase === 'idle'
  if (persistDraft(key, serialized)) {
    if (cleared) entries.delete(key)
    else entries.set(key, { serialized, draft })
  } else {
    entries.set(key, { serialized, draft, inMemory: true })
  }
  notify(key)
  return draft
}

function onStorage(event: StorageEvent): void {
  if (!event.key?.startsWith(storagePrefix)) return
  const serialized = storageValue(event.key)
  if (serialized === undefined || entries.get(event.key)?.serialized === serialized) return
  reconcileStoredDraft(event.key, serialized)
  notify(event.key)
}

if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)

// 常规空闲草稿已在每次输入时同步写入 localStorage 与模块级 entries；
// 仅当存在未落盘（inMemory）或正在发送/核对回执中的草稿时阻塞对话冷停放卸载。
registerChatColdParkBlocker('composer-draft', () => {
  for (const item of entries.values()) {
    if (item.inMemory) return true
    const { phase } = item.draft.state
    if (phase === 'submitting' || phase === 'accepted') return true
    if (phase === 'unknown' && item.draft.state.checking) return true
  }
  return false
})

function subscribeToDraft(key: string, listener: () => void): () => void {
  const group = listeners.get(key) ?? new Set()
  group.add(listener)
  listeners.set(key, group)
  return () => {
    group.delete(listener)
    if (!group.size) listeners.delete(key)
  }
}

export function useComposerDraft(key: string): ComposerDraft {
  const subscribe = useCallback((listener: () => void) => subscribeToDraft(key, listener), [key])
  const read = useCallback(() => readComposerDraft(key), [key])
  return useSyncExternalStore(subscribe, read, () => emptyDraft)
}

/** Tracks whether the current draft could not be persisted and only lives in this window. */
export function useComposerDraftInMemory(key: string): boolean {
  const subscribe = useCallback((listener: () => void) => subscribeToDraft(key, listener), [key])
  const read = useCallback(() => entries.get(key)?.inMemory === true, [key])
  return useSyncExternalStore(subscribe, read, () => false)
}

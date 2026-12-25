import { useCallback, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react'
import { useCrux } from '@/crux/store'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import type { CruxWorkspaceContext } from '@shared/crux-remote'
import { canReadTaskSpace, taskSourceKey } from './use-task-source'

interface DraftScope {
  owner: string
  generation: number
  key: string
  spaceId: string
  taskId?: string
  taskCreatedAt?: string
  base?: string
}
interface DraftEntry extends DraftScope {
  fields: ReadonlyMap<string, { value: unknown }>
}
const MAX_DRAFTS = 32
const drafts = new Map<string, DraftEntry>()
const listeners = new Set<() => void>()
const sourceOwner = (): string | null => {
  const state = useCrux.getState()
  return state.snapshot && state.workspaceContext.state !== 'access-revoked' ? taskSourceKey(state.snapshot, state.workspaceContext) : null
}
let owner = sourceOwner()
let generation = 0
const emit = (): void => { for (const listener of listeners) listener() }
const subscribe = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
function valid(scope: DraftScope): boolean {
  const state = useCrux.getState()
  return scope.owner === owner && scope.generation === generation && Boolean(state.snapshot &&
    canReadTaskSpace(state.snapshot, state.workspaceContext, scope.spaceId) &&
    (!scope.taskId || state.snapshot.tasks.some((task) => task.id === scope.taskId && task.createdAt === scope.taskCreatedAt && task.spaceId === scope.spaceId)))
}
// Memory belongs to one current authority. Synchronous observation fences batched A → B → A.
useCrux.subscribe(() => {
  const nextOwner = sourceOwner()
  let changed = false
  if (nextOwner !== owner) { owner = nextOwner; generation++; changed = drafts.size > 0; drafts.clear() }
  for (const [key, entry] of drafts) if (!valid(entry)) { drafts.delete(key); changed = true }
  if (changed) emit()
})

function sameDraftValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameDraftValue(item, b[index]))
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const aObj = a as Record<string, unknown>
    const bObj = b as Record<string, unknown>
    const keysA = Object.keys(aObj)
    const keysB = Object.keys(bObj)
    if (keysA.length !== keysB.length) return false
    return keysA.every((k) => Object.prototype.hasOwnProperty.call(bObj, k) && sameDraftValue(aObj[k], bObj[k]))
  }
  return false
}

export interface TaskDraft extends DraftScope {
  hasDraft: boolean
  stale: boolean
  discard(): void
  /** Capture current dirty fields so a local undo toast can restore them under the same authority. */
  snapshot(): ReadonlyMap<string, { value: unknown }> | null
  restore(fields: ReadonlyMap<string, { value: unknown }>): boolean
  review(): void
  /** A known success clears only the exact submitted fields, including after a close. */
  acknowledge(fields?: readonly string[]): () => void
}

/** Bounded volatile drafts: never serialized, and never revived under another authority. */
export function useTaskDraft(snapshot: CruxSnapshot, context: CruxWorkspaceContext, scope: {
  kind: 'create' | 'details' | 'workflow' | 'progress' | 'conversation'
  spaceId: string
  task?: Pick<CruxTask, 'id' | 'createdAt'>
  creationContext?: readonly unknown[]
  base?: string
}): TaskDraft {
  const identity = taskSourceKey(snapshot, context)
  const key = JSON.stringify([identity, generation, scope.spaceId, scope.kind, scope.task?.id, scope.task?.createdAt, scope.creationContext])
  const read = useCallback(() => drafts.get(key), [key])
  const entry = useSyncExternalStore(subscribe, read, () => undefined)
  const captured: DraftScope = { owner: identity, generation, key, spaceId: scope.spaceId, taskId: scope.task?.id, taskCreatedAt: scope.task?.createdAt, base: scope.base }
  return {
    ...captured, hasDraft: Boolean(entry?.fields.size), stale: Boolean(entry && entry.base !== scope.base),
    discard: () => { if (valid(captured) && drafts.delete(key)) emit() },
    snapshot: () => {
      const current = drafts.get(key)
      return current?.fields.size ? new Map(current.fields) : null
    },
    restore: (fields) => {
      if (!valid(captured) || !fields.size) return false
      drafts.delete(key)
      drafts.set(key, { ...captured, fields: new Map(fields) })
      while (drafts.size > MAX_DRAFTS) { const oldest = drafts.keys().next(); if (oldest.done) break; drafts.delete(oldest.value) }
      emit()
      return true
    },
    review: () => { if (valid(captured) && entry) { drafts.set(key, { ...entry, base: scope.base }); emit() } },
    acknowledge: (fields) => {
      const submitted = drafts.get(key)
      return () => {
        if (!valid(captured) || !submitted) return
        const current = drafts.get(key)
        if (!current) return
        const remaining = new Map(current.fields)
        for (const [field, value] of submitted.fields) if ((!fields || fields.includes(field)) && remaining.get(field) === value) remaining.delete(field)
        if (remaining.size) drafts.set(key, { ...current, fields: remaining })
        else drafts.delete(key)
        emit()
      }
    }
  }
}

export function useTaskDraftField<T>(scope: TaskDraft, field: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const [fallback] = useState(initial)
  const read = useCallback(() => {
    const stored = drafts.get(scope.key)?.fields.get(field)
    return stored ? stored.value as T : fallback
  }, [scope.key, field, fallback])
  const value = useSyncExternalStore(subscribe, read, () => fallback)
  const setValue: Dispatch<SetStateAction<T>> = (action) => {
    if (!valid(scope)) return
    const previous = drafts.get(scope.key)
    const stored = previous?.fields.get(field)
    const next = typeof action === 'function' ? (action as (previous: T) => T)(stored ? stored.value as T : fallback) : action
    if (sameDraftValue(next, fallback)) {
      if (!stored) return
      const fields = new Map(previous?.fields)
      fields.delete(field)
      if (fields.size && previous) drafts.set(scope.key, { ...previous, fields })
      else drafts.delete(scope.key)
      emit()
      return
    }
    if (stored && sameDraftValue(stored.value, next)) return
    const fields = new Map(previous?.fields)
    fields.set(field, { value: next })
    drafts.delete(scope.key)
    const { owner, generation, key, spaceId, taskId, taskCreatedAt, base } = scope
    drafts.set(scope.key, { ...(previous ?? { owner, generation, key, spaceId, taskId, taskCreatedAt, base }), fields })
    while (drafts.size > MAX_DRAFTS) { const oldest = drafts.keys().next(); if (oldest.done) break; drafts.delete(oldest.value) }
    emit()
  }
  return [value, setValue]
}

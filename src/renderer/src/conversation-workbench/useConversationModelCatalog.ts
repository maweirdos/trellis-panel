import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BoundedMap } from '@shared/collections/bounded-map'
import type { ConversationDriverDescriptor, ConversationDriverModel, ConversationDriverOption, ConversationDriverSkill } from '../../../shared/conversation/driverCatalog'
import type { ConversationTaskLocator } from '../../../shared/conversation/task-scope'
import { api } from '../api'
import { normalizeFeedbackDiagnostic } from '../my/FeedbackNotice'
import { projectRootKey } from '../my/navigation'
import { registerBoundedMap } from '../utils/memory-hygiene'
import { conversationError } from './conversation-error'
import type { ComposerModel } from './useComposerSend'

type DescriptorRead =
  | { status: 'loading'; previousSkills?: readonly ConversationDriverSkill[] }
  | { status: 'ready'; descriptor: ConversationDriverDescriptor }
  | { status: 'failed'; error: string }

type DriverList = Extract<Awaited<ReturnType<typeof api.conversationDrivers>>, { ok: true }>['drivers']

type CatalogRead =
  | { status: 'loading'; request: symbol; previousDrivers?: DriverList }
  | { status: 'ready'; drivers: DriverList }
  | { status: 'failed'; error: string }

export interface ConversationModelOption extends ConversationDriverModel, ComposerModel {
  readonly driverKind: string
}

export interface ConversationInstanceCatalog {
  readonly instanceId: string
  readonly driverKind: string
  readonly read?: DescriptorRead
}

type CatalogSource = {
  list(): Promise<Awaited<ReturnType<typeof api.conversationDrivers>>>
  describe(instanceId: string): Promise<Awaited<ReturnType<typeof api.conversationDescribeDriver>>>
}

const STORAGE_PREFIX = 'crux.conversation.catalog.v1:'
const STORAGE_INDEX_KEY = 'crux.conversation.catalog.v1:__index'
const STORAGE_TTL_MS = 24 * 60 * 60_000
const STORAGE_MAX_SCOPES = 12

// Eviction releases the entire catalog, including skills and revalidation state.
// Active views retain their own current scope independently of this reuse budget.
const retainedLists = new BoundedMap<string, CatalogRead>({ maxEntries: STORAGE_MAX_SCOPES })
const retainedReads = new BoundedMap<string, DescriptorRead>({
  maxEntries: 48,
  maxBytes: 4 * 1024 * 1024,
  sizeOf: read => JSON.stringify(read).length * 2
})
registerBoundedMap('conversation-driver-lists', retainedLists, { backgroundRatio: 0.5 })
registerBoundedMap('conversation-descriptors', retainedReads, { backgroundRatio: 0.5 })
let revalidated = new WeakSet<CatalogRead | DescriptorRead>()

interface PersistedCatalogSnapshot {
  readonly cachedAt: number
  readonly drivers?: DriverList
  readonly descriptors?: Record<string, ConversationDriverDescriptor>
}

function readPersistedCatalog(scopeKey: string): PersistedCatalogSnapshot | undefined {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + scopeKey)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as Partial<PersistedCatalogSnapshot> | null
    if (!parsed || typeof parsed.cachedAt !== 'number' || Date.now() - parsed.cachedAt >= STORAGE_TTL_MS) return undefined
    const validDescriptors: Record<string, ConversationDriverDescriptor> = {}
    if (parsed.descriptors && typeof parsed.descriptors === 'object') {
      for (const [id, desc] of Object.entries(parsed.descriptors)) {
        // 过滤任何历史误落盘的静态兜底目录（仅含 3 个内置模型且无 skills 的早期快照或 provisional 快照）
        const looksLikeLegacyFallback = !desc?.skills && desc?.actions?.chat?.detail?.includes('已加载内置默认模型目录')
        if (desc && !desc.provisional && !looksLikeLegacyFallback) validDescriptors[id] = desc
      }
    }
    return {
      cachedAt: parsed.cachedAt,
      ...(Array.isArray(parsed.drivers) ? { drivers: parsed.drivers } : {}),
      descriptors: validDescriptors,
    }
  } catch {
    return undefined
  }
}

function updateStorageIndex(scopeKey: string): void {
  const indexRaw = localStorage.getItem(STORAGE_INDEX_KEY)
  const parsed = JSON.parse(indexRaw ?? '[]') as unknown
  const index: string[] = Array.isArray(parsed) ? (parsed as string[]) : []
  const updated = [scopeKey, ...index.filter(item => item !== scopeKey)]
  while (updated.length > STORAGE_MAX_SCOPES) {
    const evicted = updated.pop()
    if (evicted) localStorage.removeItem(STORAGE_PREFIX + evicted)
  }
  localStorage.setItem(STORAGE_INDEX_KEY, JSON.stringify(updated))
}

function writePersistedCatalog(scopeKey: string, patch: { drivers?: DriverList | null; descriptor?: { instanceId: string; value: ConversationDriverDescriptor | null } }): void {
  try {
    const existing = readPersistedCatalog(scopeKey)
    const descriptors: Record<string, ConversationDriverDescriptor> = { ...(existing?.descriptors ?? {}) }
    if (patch.descriptor) {
      if (patch.descriptor.value && !patch.descriptor.value.provisional) {
        descriptors[patch.descriptor.instanceId] = patch.descriptor.value
      } else {
        delete descriptors[patch.descriptor.instanceId]
      }
    }
    const drivers = patch.drivers === null ? undefined : (patch.drivers ?? existing?.drivers)
    if (!drivers && Object.keys(descriptors).length === 0) {
      localStorage.removeItem(STORAGE_PREFIX + scopeKey)
      return
    }
    const next: PersistedCatalogSnapshot = { cachedAt: Date.now(), ...(drivers ? { drivers } : {}), descriptors }
    localStorage.setItem(STORAGE_PREFIX + scopeKey, JSON.stringify(next))
    updateStorageIndex(scopeKey)
  } catch { /* localStorage 配额或隐私模式异常不影响主流程 */ }
}

function hydrateScopeList(scopeKey: string): CatalogRead | undefined {
  const inMem = retainedLists.get(scopeKey)
  if (inMem?.status === 'ready') return inMem
  const persisted = readPersistedCatalog(scopeKey)
  if (!persisted?.drivers?.length) return undefined
  const hydrated: CatalogRead = { status: 'ready', drivers: persisted.drivers }
  retainedLists.set(scopeKey, hydrated)
  return hydrated
}

function hydrateInstanceRead(scopeKey: string, instanceId: string): DescriptorRead | undefined {
  const readKey = JSON.stringify([scopeKey, instanceId])
  const inMem = retainedReads.get(readKey)
  if (inMem?.status === 'ready') return inMem
  const descriptor = readPersistedCatalog(scopeKey)?.descriptors?.[instanceId]
  if (!descriptor) return undefined
  const hydrated: DescriptorRead = { status: 'ready', descriptor }
  retainedReads.set(readKey, hydrated)
  return hydrated
}

export function useConversationModelCatalog(root: string, interactive: boolean, scopeKey?: string, task?: ConversationTaskLocator, source?: CatalogSource) {
  const key = JSON.stringify([scopeKey, projectRootKey(root) ?? root, task ?? null])
  const [listState, setList] = useState<{ key: string; value?: CatalogRead }>(() => ({
    key, value: source ? undefined : hydrateScopeList(key)
  }))
  const [reads, setReads] = useState<ReadonlyMap<string, DescriptorRead>>(() => new Map())
  if (listState.key !== key) {
    setList({ key, value: source ? undefined : hydrateScopeList(key) })
    setReads(new Map())
  }
  const list = listState.value
  const listRef = useRef(list)
  listRef.current = list
  const readsRef = useRef(reads)
  readsRef.current = reads
  const mountedRef = useRef(true)
  const scope = useMemo(() => ({ key, pending: new Set<string>(), refreshQueued: false }), [key])
  const activeScope = useRef(scope)
  activeScope.current = scope
  const interactiveRef = useRef(interactive)
  interactiveRef.current = interactive

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const refresh = useCallback(async (force = false): Promise<void> => {
    if (!interactive || !interactiveRef.current || activeScope.current !== scope) return
    if (scope.pending.has(key)) {
      if (force) scope.refreshQueued = true
      return
    }
    const currentList = listRef.current
    if (!force && currentList?.status === 'ready' && (source || revalidated.has(currentList))) return
    const generation = revalidated
    scope.pending.add(key)
    const request = Symbol()
    const keepVisible = !force && currentList?.status === 'ready'
    if (!keepVisible) {
      setList({ key, value: { status: 'loading', request,
        previousDrivers: currentList?.status === 'ready' ? currentList.drivers : undefined } })
    }
    let next: CatalogRead
    try {
      const result = await (source ? source.list() : api.conversationDrivers(root, task))
      next = result.ok ? { status: 'ready', drivers: result.drivers } : { status: 'failed', error: normalizeFeedbackDiagnostic(result.error) }
    } catch (error) {
      next = { status: 'failed', error: normalizeFeedbackDiagnostic(conversationError(error)) }
    } finally {
      scope.pending.delete(key)
    }
    if (activeScope.current !== scope || !mountedRef.current) return
    if (!source && generation === revalidated) {
      if (next.status === 'ready') {
        revalidated.add(next)
        retainedLists.set(key, next)
        writePersistedCatalog(key, { drivers: next.drivers })
      } else {
        retainedLists.delete(key)
        writePersistedCatalog(key, { drivers: null })
      }
    }
    setList(previous => previous.key === key && (keepVisible || previous.value?.status === 'loading' && previous.value.request === request)
      ? { key, value: next } : previous)
    if (scope.refreshQueued) {
      scope.refreshQueued = false
      void refresh(true)
    }
  }, [interactive, key, root, task, source, scope])

  const ensure = useCallback(async (instanceId: string, force = false): Promise<void> => {
    const readKey = JSON.stringify([key, instanceId])
    const current = readsRef.current.get(readKey) ?? (!source ? hydrateInstanceRead(key, instanceId) : undefined)
    // A provisional catalog or failure completes the passive read too. Only a
    // user action can ask the daemon to open the driver and replace that result.
    const settled = current && (source || revalidated.has(current))
    if (!interactive || !interactiveRef.current || activeScope.current !== scope || scope.pending.has(readKey) || current?.status === 'loading' || (!force && settled)) return
    const generation = revalidated
    scope.pending.add(readKey)
    const keepVisible = !force && current?.status === 'ready'
    const loading = { status: 'loading', previousSkills: current?.status === 'ready' ? current.descriptor.skills : undefined } as const
    if (!keepVisible) {
      setReads((previous) => new Map(previous).set(readKey, loading))
    }
    let next: DescriptorRead
    try {
      const result = await (source ? source.describe(instanceId) : api.conversationDescribeDriver({
        cwd: root, instanceId, ...(task ? { task } : {}), ...(force ? { refresh: true } : {})
      }))
      next = result.ok ? { status: 'ready', descriptor: result.descriptor } : { status: 'failed', error: normalizeFeedbackDiagnostic(result.error) }
    } catch (error) {
      next = { status: 'failed', error: normalizeFeedbackDiagnostic(conversationError(error)) }
    } finally {
      scope.pending.delete(readKey)
    }
    if (!mountedRef.current || activeScope.current !== scope) return
    if (!source && generation === revalidated) {
      revalidated.add(next)
      if (next.status === 'ready') {
        retainedReads.set(readKey, next)
        if (!next.descriptor.provisional) {
          writePersistedCatalog(key, { descriptor: { instanceId, value: next.descriptor } })
        }
      } else {
        retainedReads.delete(readKey)
        writePersistedCatalog(key, { descriptor: { instanceId, value: null } })
      }
    }
    setReads((previous) => {
      if (!keepVisible) return previous.get(readKey) === loading ? new Map(previous).set(readKey, next) : previous
      return new Map(previous).set(readKey, next)
    })
  }, [interactive, key, root, task, source, scope])

  const resolveRead = useCallback((instanceId: string): DescriptorRead | undefined => {
    const readKey = JSON.stringify([key, instanceId])
    return reads.get(readKey) ?? (!source ? hydrateInstanceRead(key, instanceId) : undefined)
  }, [key, reads, source])

  const instances = useMemo<readonly ConversationInstanceCatalog[]>(() => {
    if (list?.status !== 'ready') return []
    return list.drivers.map(driver => ({ ...driver, read: resolveRead(driver.instanceId) }))
  }, [list, resolveRead])
  const models = useMemo<readonly ConversationModelOption[]>(() => instances.flatMap(({ instanceId, driverKind, read }) =>
    read?.status === 'ready' && read.descriptor.actions.chat.state !== 'unsupported'
      ? read.descriptor.models.map(model => ({ ...model, instanceId, driverKind }))
      : [],
  ), [instances])

  const suggestionDrivers = list?.status === 'ready' ? list.drivers : list?.status === 'loading' ? list.previousDrivers : undefined
  const suggestionSkills = !interactive || task || source ? undefined : (instanceId: string) => {
    if (!suggestionDrivers?.some(driver => driver.instanceId === instanceId)) return undefined
    const read = resolveRead(instanceId)
    return read?.status === 'ready' ? read.descriptor.skills : read?.status === 'loading' ? read.previousSkills : undefined
  }
  return { status: list?.status ?? 'idle', error: list?.status === 'failed' ? list.error : undefined,
    instances, models, scopeAllowsSkills: !task && !source, suggestionSkills, refresh, ensure } as const
}

export type ConversationModelCatalog = Omit<ReturnType<typeof useConversationModelCatalog>, 'suggestionSkills'> & {
  readonly suggestionSkills?: (instanceId: string) => readonly ConversationDriverSkill[] | undefined
}

export function isSameComposerModel(left: ComposerModel | null, right: ComposerModel): boolean {
  return left?.instanceId === right.instanceId && left.id === right.id
}

export function invalidateConversationModelCatalog(): void {
  retainedLists.clear()
  retainedReads.clear()
  revalidated = new WeakSet()
}

export function turnOptionsForModel(descriptor: ConversationDriverDescriptor, model: ComposerModel): readonly ConversationDriverOption[] {
  return descriptor.options.filter(option => option.turnSelectable && (!option.modelId || option.modelId === model.id))
}

export function unavailableModelReason(catalog: ConversationModelCatalog, model: ComposerModel): string | undefined {
  if (catalog.status !== 'ready') return undefined
  const instance = catalog.instances.find(item => item.instanceId === model.instanceId)
  if (!instance) return '选择的引擎实例已不可用。'
  if (instance.read?.status === 'failed') return instance.read.error
  if (instance.read?.status !== 'ready') return undefined
  const { descriptor } = instance.read
  // 临时静态兜底目录仅用于冷启动占位，不得提前误判历史或已选模型不可用。
  if (descriptor.provisional) return undefined
  if (descriptor.actions.chat.state === 'unsupported') return descriptor.actions.chat.detail
  if (!descriptor.models.some(item => item.id === model.id)) return '这个模型已不在所选实例的目录中。'
  if (model.options?.length) {
    const options = turnOptionsForModel(descriptor, model)
    if (model.options.some(selected => !options.some(option => option.id === selected.id &&
      option.choices.some(choice => choice.value === selected.value)))) return '此模型的所选参数已不可用，请重新选择。'
  }
  return undefined
}

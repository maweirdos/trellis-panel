import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ConversationDriverDescriptor, ConversationDriverModel, ConversationDriverOption, ConversationDriverSkill, ConversationDriverSummary } from '../../../shared/conversation/driverCatalog'
import type { ConversationTaskLocator } from '../../../shared/conversation/task-scope'
import { api } from '../api'
import { normalizeFeedbackDiagnostic } from '../my/FeedbackNotice'
import { projectRootKey } from '../my/navigation'
import { conversationError } from './conversation-error'
import type { ComposerModel } from './useComposerSend'

type DescriptorRead =
  | { status: 'loading' }
  | { status: 'ready'; descriptor: ConversationDriverDescriptor; refreshing?: boolean; refreshError?: string; error?: string }
  | { status: 'failed'; error: string }

type DriverList = Extract<Awaited<ReturnType<typeof api.conversationDrivers>>, { ok: true }>['drivers']

type CatalogRead =
  | { status: 'loading' }
  | { status: 'ready'; drivers: DriverList }
  | { status: 'failed'; error: string }

export interface ConversationModelOption extends ConversationDriverModel, ComposerModel {
  readonly driverKind: string
}

export interface ConversationInstanceCatalog extends ConversationDriverSummary {
  readonly read?: DescriptorRead
}

type CatalogSource = {
  list(): Promise<Awaited<ReturnType<typeof api.conversationDrivers>>>
  describe(instanceId: string): Promise<Awaited<ReturnType<typeof api.conversationDescribeDriver>>>
}

export function useConversationModelCatalog(root: string, interactive: boolean, scopeKey?: string, task?: ConversationTaskLocator, source?: CatalogSource) {
  const key = JSON.stringify([scopeKey, projectRootKey(root) ?? root, task ?? null, interactive])
  const scope = useMemo(() => ({ key, pending: new Set<string>(), liveRequests: new Set<string>() }), [key, source])
  const activeScope = useRef(scope)
  activeScope.current = scope
  const [state, setState] = useState<{ scope: typeof scope; list?: CatalogRead; reads: ReadonlyMap<string, DescriptorRead> }>(
    () => ({ scope, reads: new Map() })
  )
  const { list, reads } = state.scope === scope ? state : { list: undefined, reads: new Map<string, DescriptorRead>() }
  if (state.scope !== scope) setState({ scope, reads })
  const listRef = useRef(list)
  listRef.current = list
  const readsRef = useRef(reads)
  readsRef.current = reads
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const refresh = useCallback(async (force = false): Promise<void> => {
    if (!interactive || activeScope.current !== scope || scope.pending.has(key)) return
    if (!force && listRef.current?.status === 'ready') return
    scope.pending.add(key)
    setState(previous => previous.scope === scope ? { ...previous, list: { status: 'loading' } } : previous)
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
    setState(previous => previous.scope === scope ? { ...previous, list: next } : previous)
  }, [interactive, key, root, task, source, scope])

  const ensure = useCallback(async (instanceId: string, force: boolean | 'local' = false): Promise<void> => {
    const current = readsRef.current.get(instanceId)
    if (!interactive || activeScope.current !== scope || (!force && current)) return
    if (force === 'local' && current?.status === 'ready' && current.refreshError &&
      listRef.current?.status === 'ready' && listRef.current.drivers.some(driver => driver.instanceId === instanceId && driver.driverKind === 'acp')) return
    if (scope.pending.has(instanceId)) {
      if (force === true) scope.liveRequests.add(instanceId)
      return
    }
    scope.pending.add(instanceId)
    const loading: DescriptorRead = current?.status === 'ready' && !current.descriptor.provisional
      ? { status: 'ready', descriptor: current.descriptor, refreshing: true, refreshError: current.refreshError }
      : { status: 'loading' }
    setState(previous => previous.scope === scope
      ? { ...previous, reads: new Map(previous.reads).set(instanceId, loading) } : previous)
    const describe = async (live: boolean): Promise<DescriptorRead> => {
      try {
        const result = await (source ? source.describe(instanceId) : api.conversationDescribeDriver({
          cwd: root, instanceId, ...(task ? { task } : {}), ...(live ? { refresh: true } : {})
        }))
        return result.ok ? { status: 'ready', descriptor: result.descriptor } : { status: 'failed', error: normalizeFeedbackDiagnostic(result.error) }
      } catch (error) {
        return { status: 'failed', error: normalizeFeedbackDiagnostic(conversationError(error)) }
      }
    }
    let next = await describe(force === true)
    const live = force === true || scope.liveRequests.has(instanceId)
    if (live && force !== true && mountedRef.current && activeScope.current === scope) next = await describe(true)
    if (live && !source && next.status === 'failed' && mountedRef.current && activeScope.current === scope) {
      const local = await describe(false)
      if (local.status === 'ready') next = { ...local, refreshError: next.error }
    }
    if (source && next.status === 'failed' && loading.status === 'ready') {
      next = { status: 'ready', descriptor: loading.descriptor, refreshError: next.error }
    }
    scope.pending.delete(instanceId)
    scope.liveRequests.delete(instanceId)
    if (!mountedRef.current || activeScope.current !== scope) return
    setState(previous => previous.scope === scope && previous.reads.get(instanceId) === loading
      ? { ...previous, reads: new Map(previous.reads).set(instanceId, next) } : previous)
  }, [interactive, root, task, source, scope])

  const instances = useMemo<readonly ConversationInstanceCatalog[]>(() => {
    if (list?.status !== 'ready') return []
    return list.drivers.map(driver => ({ ...driver, read: reads.get(driver.instanceId) }))
  }, [list, reads])
  const models = useMemo<readonly ConversationModelOption[]>(() => instances.flatMap(({ instanceId, driverKind, read }) =>
    read?.status === 'ready' && !read.error && !(driverKind === 'acp' && read.refreshError)
      && !read.descriptor.provisional && read.descriptor.actions.chat.state !== 'unsupported'
      ? read.descriptor.models.map(model => ({ ...model, instanceId, driverKind }))
      : [],
  ), [instances])

  const suggestionSkills = !interactive || task || source ? undefined : (instanceId: string) => {
    const read = instances.find(instance => instance.instanceId === instanceId)?.read
    return read?.status === 'ready' && !read.descriptor.provisional ? read.descriptor.skills : undefined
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

export function turnOptionsForModel(descriptor: ConversationDriverDescriptor, model: ComposerModel): readonly ConversationDriverOption[] {
  return descriptor.options.filter(option => option.turnSelectable && (!option.modelId || option.modelId === model.id))
}

export function unavailableModelReason(catalog: ConversationModelCatalog, model: ComposerModel): string | undefined {
  if (catalog.status !== 'ready') return undefined
  const instance = catalog.instances.find(item => item.instanceId === model.instanceId)
  if (!instance) return '选择的引擎实例已不可用。'
  if (instance.read?.status === 'failed') return instance.read.error
  if (instance.read?.status !== 'ready') return undefined
  if (instance.read.error) return instance.read.error
  if (instance.driverKind === 'acp' && instance.read.refreshError) return instance.read.refreshError
  const { descriptor } = instance.read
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

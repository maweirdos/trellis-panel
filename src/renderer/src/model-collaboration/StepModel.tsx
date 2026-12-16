import { useEffect, useLayoutEffect, useMemo, useRef, type JSX } from 'react'
import { CircleAlert, FileUp, RefreshCw } from 'lucide-react'
import { isCollaborationApi } from '@shared/collaboration-api-models'
import type { CollaborationPlan, CollaborationPolicy, CollaborationStep, CollaborationTarget } from '@shared/model-collaboration'
import type { ConversationDriverDescriptor, ConversationDriverOption } from '@shared/conversation/driverCatalog'
import { hasIpc } from '../api'
import { Select } from '../components/Select'
import { ConversationModelPicker } from '../conversation-workbench/ConversationModelPicker'
import {
  turnOptionsForModel, unavailableModelReason, useConversationModelCatalog,
  type ConversationInstanceCatalog, type ConversationModelCatalog
} from '../conversation-workbench/useConversationModelCatalog'
import type { ComposerModel } from '../conversation-workbench/useComposerSend'
import { Button } from '../my/ui'
import { useApp } from '../store'
import { useInteractionActive } from '../utils/interaction-scope'
import { collaborationApiCatalog } from './api-models'

type PolicyStep = CollaborationPolicy['steps'][number]

function scopeProblem(instance: ConversationInstanceCatalog, kind?: CollaborationStep['kind']): string | undefined {
  if (isCollaborationApi(instance.instanceId) !== (instance.driverKind === 'api')) return '模型来源与实例类型不一致，请重新选择。'
  if (instance.taskAccess?.discussion === false) return '此实例不支持受限协作。'
  if (kind === 'implement' && instance.driverKind === 'acp') {
    return '此 ACP 实例无法在协作副本中写入。请选用支持隔离写入的内置 Codex。'
  }
  if (kind === 'implement' && !instance.taskAccess?.execution) {
    return '此实例不支持在工作副本中开发。'
  }
}

function validSelection(descriptor: ConversationDriverDescriptor, modelId: string, selection: { id: string; value: string | boolean }) {
  const candidates = descriptor.options.filter(item => item.id === selection.id && (!item.modelId || item.modelId === modelId))
  const option = candidates[0]
  if (candidates.length !== 1 || !option?.turnSelectable) return false
  return typeof selection.value === 'boolean'
    ? typeof option.current === 'boolean' && option.choices.length === 0
    : option.choices.filter(choice => choice.value === selection.value).length === 1
}

export function usePlanCatalog(cwd: string, steps: CollaborationPlan['steps']): ConversationModelCatalog {
  const active = useInteractionActive()
  const revision = useApp(state => state.settingsRevision)
  const ai = useApp(state => state.settings?.ai)
  const catalog = useConversationModelCatalog(cwd, active && hasIpc && Boolean(cwd), `collaboration:${revision}`)
  const { refresh, ensure } = catalog
  const local = useMemo(() => collaborationApiCatalog(ai), [ai])
  const instances = useMemo(() => [...catalog.instances, ...local.instances], [catalog.instances, local])
  const models = useMemo(() => [...catalog.models, ...local.models], [catalog.models, local])
  useEffect(() => { void refresh() }, [refresh])
  useEffect(() => {
    for (const instance of instances) {
      if (!instance.read && steps.some(step => step.target?.instanceId === instance.instanceId)) {
        void ensure(instance.instanceId)
      }
    }
  }, [ensure, instances, steps])

  const selectable = useMemo(() => {
    const keys = new Set<string>()
    const ambiguous = new Set<string>()
    const identity = (model: ComposerModel) => JSON.stringify([model.instanceId, model.id])
    for (const model of models) {
      const key = identity(model)
      if (keys.has(key)) ambiguous.add(key)
      keys.add(key)
    }
    return models.filter(model => !ambiguous.has(identity(model)))
  }, [models])
  return {
    ...catalog, instances, models: selectable,
    ensure: (instanceId, force) => isCollaborationApi(instanceId) ? Promise.resolve() : ensure(instanceId, force),
    error: catalog.error ?? (selectable.length !== models.length ? '同一实例中有重复的模型 ID，已排除这些选项。' : undefined)
  }
}

export function describeTarget(catalog: ConversationModelCatalog, target: CollaborationTarget, kind?: CollaborationStep['kind']) {
  const instance = catalog.instances.find(item => item.instanceId === target.instanceId)
  const { read } = instance ?? {}
  const match = catalog.models.find(item => item.instanceId === target.instanceId && item.id === target.modelId)
  const wrongProvider = match?.providerId !== target.providerId
  const model: ComposerModel = {
    instanceId: target.instanceId, id: target.modelId, options: target.options,
    displayName: !wrongProvider && match ? match.displayName : target.modelId
  }
  const invalid = unavailableModelReason(catalog, { ...model, options: undefined })
  const pending = catalog.status === 'loading' || catalog.status === 'idle' ||
    (instance && (!read || read.status === 'loading' || (read.status === 'ready' && read.refreshing)))
  const descriptor = read?.status === 'ready' && !read.descriptor.provisional && match && !wrongProvider
    ? read.descriptor : undefined
  const options = descriptor ? turnOptionsForModel(descriptor, model) : []
  const validOptions = descriptor ? target.options?.filter(selection => validSelection(descriptor, target.modelId, selection)) : undefined
  const needsRepair = descriptor && !pending && validOptions?.length !== target.options?.length
  const problem = catalog.status === 'failed' ? catalog.error
    : pending ? undefined
    : read?.status === 'ready' && read.descriptor.provisional ? '尚未取得原生目录，请刷新模型。'
    : match && wrongProvider ? '模型供应商已变化，请重新选择。'
    : invalid ?? (instance && scopeProblem(instance, kind)) ?? (!match ? '模型来源不唯一，请重新选择。'
      : needsRepair ? '所选参数已失效或不唯一。'
      : read?.status === 'ready' && read.refreshError ? '刷新失败，当前目录可能已过期。' : undefined)
  const multi = options.filter(field => field.choices.length > 1)
  const primary = multi.find(field => field.category === 'reasoning') ?? multi[0]
  const parameters: string[] = []
  const details: string[] = []
  for (const selection of target.options ?? []) {
    const field = options.find(item => item.id === selection.id)
    const choice = field?.choices.find(item => item.value === selection.value)
    const label = `${field?.label ?? selection.id} ${choice?.label ?? String(selection.value)}`
    parameters.push(label)
    if (problem || (field !== primary && field && field.choices.length > 1)) details.push(label)
  }
  const reasoning = options.find(item => item.category === 'reasoning')
  if (reasoning && !target.options?.some(item => item.id === reasoning.id)) {
    parameters.push(`${reasoning.label}随引擎`)
    details.push(`${reasoning.label}随引擎`)
  }
  const source = [instance?.displayName, target.instanceId, target.providerId && !isCollaborationApi(target.instanceId) && target.providerId,
    model.displayName !== target.modelId && target.modelId, ...details]
    .filter((entry, index, entries) => entry && entries.indexOf(entry) === index).join(' · ')
  const extra = options.filter(option => option.choices.length === 1 || (!option.choices.length && typeof option.current === 'boolean'))
  return { model, source, problem, pending, parameters, validOptions, needsRepair, extra }
}

export function StepModel({ catalog, cwd, target, kind, fixed, fileNoticeId, disabled, onChange }: {
  catalog: ConversationModelCatalog
  cwd: string
  target?: CollaborationTarget
  kind?: CollaborationStep['kind']
  fixed?: PolicyStep
  fileNoticeId?: string
  disabled: boolean
  onChange: (target: CollaborationTarget) => void
}): JSX.Element {
  const anchor = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  useLayoutEffect(() => {
    if (restoreFocus.current) trigger.current?.focus({ preventScroll: true })
    restoreFocus.current = false
  }, [target])
  const selection = target && describeTarget(catalog, target, kind)
  const required = fixed?.modelId
  const unavailable = !cwd ? '请先选择工作目录。' : !hasIpc ? '请在桌面端选择模型。' : undefined
  const requested = useMemo(() => new Set<string>(), [catalog.refresh])
  const restricted = useMemo<ConversationModelCatalog>(() => {
    return {
      ...catalog,
      ensure: (instanceId, force) => {
        if (!force && requested.has(instanceId)) return Promise.resolve()
        requested.add(instanceId)
        return catalog.ensure(instanceId, force)
      },
      models: required ? catalog.models.filter(item => {
        if (item.id !== required) return false
        const read = catalog.instances.find(instance => instance.instanceId === item.instanceId)?.read
        return read?.status === 'ready' && !fixed.options?.some(option => !validSelection(read.descriptor, required, option))
      }) : catalog.models,
      instances: catalog.instances.map(instance => {
        const read = instance.read
        if (read?.status !== 'ready') return instance
        const error = scopeProblem(instance, kind)
        if (error) return { ...instance, read: { ...read, error } }
        if (!required && !selection?.problem) return instance
        return { ...instance, read: { ...read, descriptor: { ...read.descriptor, options: [] } } }
      })
    }
  }, [catalog, fixed, kind, requested, required, selection?.problem])
  const problem = unavailable ?? selection?.problem ?? (catalog.status === 'failed' ? catalog.error
    : catalog.status === 'ready' && !catalog.instances.length ? '没有已登记的引擎实例。'
    : required && !restricted.models.length && catalog.instances.length && catalog.instances.every(item =>
      item.read && item.read.status !== 'loading') ? '当前目录中没有符合流程要求的模型和参数。' : undefined)

  function select(model: ComposerModel): void {
    const match = restricted.models.find(item => item.instanceId === model.instanceId && item.id === model.id)
    const instance = restricted.instances.find(item => item.instanceId === model.instanceId)
    if (!match || disabled || !instance || scopeProblem(instance, kind)) return
    const options = required ? fixed.options : model.options
    restoreFocus.current = Boolean(selection?.problem || target?.modelId !== model.id || target.instanceId !== model.instanceId)
    onChange({
      instanceId: match.instanceId, modelId: match.id,
      ...(match.providerId !== undefined && { providerId: match.providerId }),
      ...(options?.length && { options: options.map(({ id, value }) => ({ id, value })) })
    })
  }

  function optionField(option: ConversationDriverOption): JSX.Element {
    const current = target?.options?.find(item => item.id === option.id)?.value
    const boolean = typeof option.current === 'boolean' && !option.choices.length
    return <Select key={option.id} size="sm" ariaLabel={option.label} disabled={disabled}
      value={current === undefined ? '' : String(current)}
      options={[{ value: '', label: `${option.label}随引擎` },
        ...(boolean ? [{ value: 'true', label: `${option.label}开` }, { value: 'false', label: `${option.label}关` }]
          : option.choices.map(choice => ({ value: choice.value, label: `${option.label} ${choice.label}` })))]}
      onChange={value => {
        if (!selection || disabled) return
        const options = target?.options?.filter(item => item.id !== option.id) ?? []
        if (value) options.push({ id: option.id, value: boolean ? value === 'true' : value })
        select({ ...selection.model, options })
      }} />
  }

  return <div className="min-w-0 space-y-1" role="group" aria-label="模型与思考强度">
    <div className="collaboration-step-model flex min-w-0 flex-wrap items-center gap-1.5">
      <span className="text-my-xs text-my-secondary">模型</span>
      <div ref={anchor} className="min-w-0 max-w-full">
        <ConversationModelPicker key={cwd} root={cwd} catalog={restricted} anchor={anchor} triggerRef={trigger}
          disabled={disabled || Boolean(unavailable)} value={selection?.model ?? null}
          onChange={select} suppressStatusHint
          onCurrentModelSelected={() => { if (selection) select(selection.model) }} />
      </div>
      {!required && !problem && selection?.extra.map(optionField)}
      {selection && <span className="my-item-description min-w-0 break-all" title={target?.modelId}>{selection.source}</span>}
    </div>
    {isCollaborationApi(target?.instanceId) && (kind === 'implement'
      ? <p id={fileNoticeId} role="status" className="flex items-start gap-1.5 text-my-xs text-my-secondary">
          <FileUp size={14} className="shrink-0" aria-hidden="true" />
          <span>清单中已有文件的内容将随目标、材料、岗位指令和前置结果发给所选供应商。模型不能使用本机工具。</span>
        </p>
      : <p className="my-item-description break-words">
          仅发送目标、所选材料、岗位指令和前置结果。模型无法访问工程或使用工具，思考强度以供应商回执为准。
        </p>)}
    {required && <p className="my-item-description break-words">流程指定 {required}
      {fixed.options?.map(option => ` · ${option.id} ${option.value}`)}</p>}
    {problem ? <div className="flex flex-wrap items-center gap-1.5 text-my-xs text-my-warning-text" role="status">
      <CircleAlert className="shrink-0" size={14} aria-hidden="true" />
      <span className="min-w-0 break-words">{problem}</span>
      {!disabled && !required && selection?.needsRepair && <Button size="sm" variant="ghost"
        onClick={() => select({ ...selection.model, options: selection.validOptions })}>移除失效参数</Button>}
      {!unavailable && !disabled && <Button size="sm" variant="ghost" className="shrink-0" onClick={() => {
        void catalog.refresh(true)
        if (target && catalog.instances.some(item => item.instanceId === target.instanceId)) void catalog.ensure(target.instanceId, true)
      }}><RefreshCw size={13} aria-hidden="true" />刷新</Button>}
    </div> : selection?.pending && <p role="status" className="my-item-description">正在核对模型…</p>}
  </div>
}

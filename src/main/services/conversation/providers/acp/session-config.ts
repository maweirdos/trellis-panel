import type { SessionConfigOption } from '@agentclientprotocol/sdk/experimental/v2'
import { z } from 'zod'
import { DaemonError } from '@main/platform/errors'
import { AcpProtocolError, normalizeSessionConfigOption, type AcpV2Client } from '@main/services/acp/v2'
import type { ConversationDriverModel, ConversationDriverOption } from '@shared/conversation/driverCatalog'
import type { ProviderOptionSelections } from '@shared/conversation/model'

export type SessionResult = {
  readonly sessionId?: string
  readonly configOptions?: readonly SessionConfigOption[] | null
  readonly models?: {
    readonly currentModelId: string
    readonly availableModels: readonly { readonly modelId: string; readonly name: string }[]
  } | null
}

export type ThoughtLevelCodec = {
  readonly configId: string
  readonly fromWire: (value: string) => string
  readonly toWire: (value: string) => string
}

type ModelCatalog = {
  readonly models: ConversationDriverModel[]
  readonly options: ConversationDriverOption[]
  readonly selectedModel?: string
  readonly configId?: string
  readonly catalogWarning?: string
}

const zcodeChoices = z.array(z.object({
  value: z.string().min(1),
  _meta: z.object({
    cruxZcodeProviderLabel: z.string().trim().min(1).optional(),
    cruxZcodeThoughtLevels: z.array(z.strictObject({ value: z.string().min(1), name: z.string().min(1) })).min(1).optional(),
  }).nullish(),
}))

const zcodeProviders = z.object({
  _meta: z.object({ zcode: z.object({ providers: z.array(z.object({ id: z.string(), name: z.string() })) }) }),
})

function assertUnique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length || values.some(value => !value.trim() || value.includes('\0'))) {
    throw new DaemonError('E_UNAVAILABLE', `ACP 返回的${label}标识为空或重复，无法确认选择。`)
  }
}

function readCatalog(
  rawOptions: readonly SessionConfigOption[],
  legacy: SessionResult['models'],
  supportsThoughtLevel: boolean,
  codec?: ThoughtLevelCodec,
  defaultModel?: string,
): ModelCatalog {
  const options: ConversationDriverOption[] = []
  for (const raw of rawOptions) {
    const option = normalizeSessionConfigOption(raw)
    if (!option) {
      if (raw.category === 'model') throw new DaemonError('E_UNAVAILABLE', 'ACP 模型配置格式无效。')
      continue
    }
    const groups = new Map<string, string>()
    if (raw.type === 'select' && Array.isArray(raw.options)) {
      for (const entry of raw.options) {
        if ('options' in entry && Array.isArray(entry.options)) {
          for (const choice of entry.options) groups.set(choice.value, entry.name)
        }
      }
    }
    const selectable = supportsThoughtLevel && option.category === 'thought_level' && option.type === 'select'
    const fromWire = selectable && codec?.configId === option.id ? codec.fromWire : undefined
    const choices = option.options.map(choice => ({
      value: fromWire?.(choice.value) ?? choice.value, label: choice.name || choice.value, group: groups.get(choice.value),
    }))
    if (selectable || option.category === 'model') assertUnique(choices.map(choice => choice.value), '选项')
    options.push({
      id: option.id, label: option.name, category: option.category, choices,
      current: fromWire && option.type === 'select' ? fromWire(option.currentValue) : option.currentValue,
      ...(selectable && { turnSelectable: true }),
    })
  }
  assertUnique(options.map(option => option.id), '配置')
  const selectors = options.filter(option => option.category === 'model')
  if (selectors.length > 1 || typeof selectors[0]?.current === 'boolean') {
    throw new DaemonError('E_UNAVAILABLE', 'ACP 实例未报告唯一可核对的模型选择器。')
  }
  const selector = selectors[0]
  const selectedModel = selector
    ? (typeof selector.current === 'string' && selector.current.length ? selector.current : undefined)
    : legacy?.currentModelId || undefined
  const models = selector
    ? selector.choices.map(({ value, label, group }) => ({ id: value, displayName: label, group, isDefault: value === defaultModel }))
    : (legacy?.availableModels ?? []).map(({ modelId, name }) => ({
        id: modelId, displayName: name || modelId, isDefault: modelId === defaultModel,
      }))
  if (!models.length) throw new DaemonError('E_UNAVAILABLE', 'ACP 会话没有返回可用模型，请检查该引擎的登录状态和模型配置。')
  if (!selector) assertUnique(models.map(model => model.id), '模型')
  return {
    models, selectedModel, configId: selector?.id,
    options: options.map(option => option.turnSelectable ? { ...option, modelId: selectedModel } : option),
  }
}

function assertSelection(catalog: ModelCatalog, model: string, configId: string, value: string, modelSelector: string | undefined): void {
  const selected = catalog.options.find(option => option.id === configId)
  if (catalog.configId !== modelSelector || catalog.selectedModel !== model || !catalog.models.some(candidate => candidate.id === model)
    || selected?.current !== value || !selected.choices.some(choice => choice.value === value)
    || (configId !== catalog.configId && !selected.turnSelectable)) {
    throw new DaemonError('E_CONFLICT', 'ACP 回执未确认所选模型或思考档位，请重新连接核对。')
  }
}

export class AcpSessionConfig {
  private options: readonly SessionConfigOption[]
  private legacy: SessionResult['models']
  private uncertain = false
  private changing = false
  private boundModel?: string
  private revision = 0
  private cached?: ModelCatalog
  private readonly defaultModel?: string
  observedAt = new Date().toISOString()

  constructor(
    readonly sessionId: string,
    result: SessionResult,
    private readonly supportsThoughtLevel: boolean,
    allowLegacy: boolean,
    isDefaultSession: boolean,
    private readonly codec?: ThoughtLevelCodec,
  ) {
    if (!sessionId.trim() || (result.sessionId !== undefined && result.sessionId !== sessionId)) {
      throw new DaemonError('E_CONFLICT', 'ACP 未确认原生会话身份。')
    }
    this.options = result.configOptions ?? []
    if (allowLegacy && !this.options.some(option => option.category === 'model')) this.legacy = result.models
    if (isDefaultSession) {
      const selector = this.options.find(option => option.category === 'model')
      const current = selector ? normalizeSessionConfigOption(selector)?.currentValue : this.legacy?.currentModelId
      if (typeof current === 'string' && current) this.defaultModel = current
    }
  }

  update(options: readonly SessionConfigOption[]): boolean {
    const clearsLegacy = this.legacy !== undefined && options.some(option => option.category === 'model')
    if (!clearsLegacy && JSON.stringify(this.options) === JSON.stringify(options)) return false
    if (clearsLegacy) this.legacy = undefined
    this.options = options
    this.revision++
    this.cached = undefined
    this.observedAt = new Date().toISOString()
    return true
  }

  catalog(): ModelCatalog {
    if (this.uncertain) throw new DaemonError('E_CONFLICT', 'ACP 配置变更结果未确认，请重新连接核对。')
    if (this.changing) throw new DaemonError('E_BUSY', 'ACP 正在确认配置变更。')
    return this.cached ??= readCatalog(this.options, this.legacy, this.supportsThoughtLevel, this.codec, this.defaultModel)
  }

  description(instanceId: string): ModelCatalog {
    const catalog = this.catalog()
    if (instanceId !== 'zcode') return catalog
    const selector = this.options.find(option => option.category === 'model')
    if (catalog.configId === 'model') {
      const meta = zcodeProviders.safeParse(selector)
      const names = new Map(meta.data?._meta.zcode.providers.map(provider => [provider.id, provider.name]))
      const models = catalog.models.map(model => {
        const separator = model.id.indexOf('\\')
        if (separator <= 0) return model
        const providerId = model.id.slice(0, separator)
        const family = /^account:(bigmodel|zai)-/.exec(providerId)?.[1]
        const group = names.get(providerId) || (family === 'bigmodel' ? 'BigModel' : family === 'zai' ? 'Z.AI' : model.group || 'ZCode')
        return { ...model, providerId, group }
      })
      return { ...catalog, models }
    }
    if (catalog.configId !== 'zcode.model') return catalog
    const choices = zcodeChoices.safeParse(selector?.type === 'select' ? selector.options : undefined)
    if (!choices.success) throw new DaemonError('E_UNAVAILABLE', 'ZCode 模型目录或思考档位格式无效。')
    const groups = new Map(choices.data.map(entry => [entry.value, entry._meta?.cruxZcodeProviderLabel ?? 'ZCode']))
    const options = catalog.options.filter(option => !option.turnSelectable || option.modelId !== undefined)
      .map(option => option.id === catalog.configId
        ? { ...option, choices: option.choices.map(choice => ({ ...choice, group: groups.get(choice.value) })) }
        : option)
    for (const entry of choices.data) {
      const levels = entry._meta?.cruxZcodeThoughtLevels
      if (!levels || entry.value === catalog.selectedModel) continue
      assertUnique(levels.map(level => level.value), '思考档位')
      options.push({
        id: 'zcode.thoughtLevel', label: '思考强度', category: 'thought_level', turnSelectable: true, modelId: entry.value,
        choices: levels.map(({ value, name }) => ({ value, label: name })),
      })
    }
    const models = catalog.models.map(model => ({
      ...model, providerId: model.id.split('/', 1)[0], group: groups.get(model.id),
    }))
    const catalogWarning = selector?.description?.trim()
    return { ...catalog, models, options, ...(catalogWarning && { catalogWarning }) }
  }

  assertBoundModel(model: string): ModelCatalog {
    const catalog = this.catalog()
    if (this.boundModel !== undefined && (catalog.selectedModel !== this.boundModel || !catalog.models.some(candidate => candidate.id === this.boundModel))) {
      throw new DaemonError('E_CONFLICT', 'ACP 原生会话的模型已变化，请重新连接核对。')
    }
    if (!catalog.models.some(candidate => candidate.id === model)) {
      throw new DaemonError('E_UNAVAILABLE', '所选模型不在该 ACP 会话返回的目录中。')
    }
    if (!catalog.configId && catalog.selectedModel !== model) {
      throw new DaemonError('E_CONFLICT', 'ACP 未确认目标模型，需以所选模型重新启动引擎并核对当前值。')
    }
    return catalog
  }

  async select(
    client: AcpV2Client,
    model: string,
    selections: ProviderOptionSelections | undefined,
    assertCurrent: () => void,
    requireModelReceipt = false,
  ): Promise<boolean> {
    let catalog = this.assertBoundModel(model)
    if (selections?.length && (selections.length > 1 || !this.supportsThoughtLevel)) {
      throw new DaemonError('E_INVALID_ARG', '该 ACP 会话不支持所选模型参数。')
    }
    const changed = catalog.selectedModel !== model
    if (requireModelReceipt && !catalog.configId) throw new DaemonError('E_CONFLICT', 'ACP 未提供可核对的模型选择器。')
    if ((changed || requireModelReceipt) && catalog.configId) {
      await this.write(client, model, catalog.configId, model, assertCurrent)
      catalog = this.catalog()
    }
    this.boundModel = model
    const selection = selections?.[0]
    if (selection) {
      const option = catalog.options.find(candidate => candidate.turnSelectable && candidate.id === selection.id)
      if (!option || typeof selection.value !== 'string' || !option.choices.some(choice => choice.value === selection.value)) {
        throw new DaemonError('E_INVALID_ARG', '所选思考档位不在该模型的原生选项中。')
      }
      if (option.current !== selection.value || catalog.configId === 'zcode.model') {
        await this.write(client, model, selection.id, selection.value, assertCurrent)
      }
    }
    this.assertReady(model, selections)
    return changed
  }

  assertReady(model: string, selections: ProviderOptionSelections = []): void {
    const catalog = this.assertBoundModel(model)
    if (this.boundModel !== model || catalog.selectedModel !== model) {
      throw new DaemonError('E_CONFLICT', 'ACP 尚未确认本轮模型。')
    }
    for (const selection of selections) {
      if (typeof selection.value !== 'string') throw new DaemonError('E_INVALID_ARG', 'ACP 思考档位格式无效。')
      assertSelection(catalog, model, selection.id, selection.value, catalog.configId)
    }
  }

  private async write(client: AcpV2Client, model: string, configId: string, value: string, assertCurrent: () => void): Promise<void> {
    assertCurrent()
    const revision = this.revision
    const modelSelector = this.catalog().configId
    this.changing = true
    try {
      const wireValue = configId !== modelSelector && this.codec?.configId === configId ? this.codec.toWire(value) : value
      const result = await client.setConfigOption({ sessionId: this.sessionId, configId, type: 'id', value: wireValue })
      if ('sessionId' in result && result.sessionId !== this.sessionId) throw new DaemonError('E_CONFLICT', 'ACP 配置回执来自其他会话。')
      const receipt = readCatalog(result.configOptions, undefined, this.supportsThoughtLevel, this.codec)
      assertSelection(receipt, model, configId, value, modelSelector)
      if (revision === this.revision) this.update(result.configOptions)
      else assertSelection(readCatalog(this.options, this.legacy, this.supportsThoughtLevel, this.codec), model, configId, value, modelSelector)
    } catch (cause) {
      if (cause instanceof AcpProtocolError && cause.type === 'E_REMOTE'
        && (cause.details.code === -32600 || cause.details.code === -32601 || cause.details.code === -32602)) {
        throw new DaemonError('E_UNAVAILABLE', 'ACP 明确拒绝了配置变更，请重新选择模型或思考档位。')
      }
      this.uncertain = true
      throw Object.assign(new DaemonError('E_CONFLICT', 'ACP 未确认配置变更，已暂停发送，请重新连接核对。'), { cause })
    } finally {
      this.changing = false
    }
  }
}

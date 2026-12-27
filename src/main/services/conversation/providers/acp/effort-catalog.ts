import { DaemonError } from '@main/platform/errors'
import { AcpProtocolError, type AcpV2Client } from '@main/services/acp/v2'
import { AcpSessionConfig, type ThoughtLevelCodec } from './session-config'

type Catalog = ReturnType<AcpSessionConfig['catalog']>
type Model = Catalog['models'][number]
type Efforts = Map<string, Catalog['options']>
const DSH_PROVIDER_DEFAULT = 'dsh:provider-default'

export const DSH_THOUGHT_LEVEL_CODEC: ThoughtLevelCodec = {
  configId: 'reasoning_effort',
  fromWire: value => value === '' || value.startsWith(DSH_PROVIDER_DEFAULT) ? DSH_PROVIDER_DEFAULT + value : value,
  toWire: value => value.startsWith(DSH_PROVIDER_DEFAULT) ? value.slice(DSH_PROVIDER_DEFAULT.length) : value,
}

function modelKey(model: Model): string {
  return JSON.stringify([model.id, model.group, model.displayName])
}

function remember(efforts: Efforts, catalog: Catalog): void {
  const model = catalog.models.find(candidate => candidate.id === catalog.selectedModel)
  if (!model || !catalog.configId) return
  efforts.set(modelKey(model), catalog.options.filter(option => option.turnSelectable && option.modelId === model.id))
}

/** 针对按模型动态返回思考档位的 ACP 实例（如 DSH、Antigravity），通过独立临时会话逐模采集并缓存档位。 */
export class PerModelEffortCatalog {
  private efforts: Efforts = new Map()
  private pending?: Promise<void>
  private probe?: AcpSessionConfig
  private readonly catalogWarning: string

  constructor(
    private readonly label: string,
    readonly codec?: ThoughtLevelCodec,
  ) {
    this.catalogWarning = `部分 ${label} 模型的思考档位未能确认，请刷新模型目录。`
  }

  probeFor(sessionId: string): AcpSessionConfig | undefined {
    return this.probe?.sessionId === sessionId ? this.probe : undefined
  }

  invalidate(): void {
    this.efforts = new Map()
  }

  async describe(catalog: Catalog, client: AcpV2Client, directory: () => string, inUse: (id: string) => boolean): Promise<Catalog> {
    const efforts = this.efforts
    const listed = new Set(catalog.models.map(modelKey))
    for (const key of efforts.keys()) if (!listed.has(key)) efforts.delete(key)
    const targets = catalog.models.filter(model => model.id !== catalog.selectedModel)
    if (!targets.length || !catalog.configId) return catalog
    const missing = targets.filter(model => !efforts.has(modelKey(model)))
    if (missing.length) {
      this.pending ??= this.collect(missing, client, directory, inUse, efforts).finally(() => { this.pending = undefined })
      await this.pending
      if (efforts !== this.efforts) throw new DaemonError('E_CONFLICT', `查询期间 ${this.label} 模型配置已变化，请刷新目录。`)
    }
    const options = [...catalog.options]
    let incomplete = false
    for (const model of targets) {
      const levels = efforts.get(modelKey(model))
      if (levels) options.push(...levels)
      else incomplete = true
    }
    return { ...catalog, options, ...(incomplete && { catalogWarning: this.catalogWarning }) }
  }

  private async collect(targets: Model[], client: AcpV2Client, directory: () => string, inUse: (id: string) => boolean, efforts: Efforts): Promise<void> {
    const result = await client.newSession({ cwd: directory(), mcpServers: [] }).catch(error => {
      if (error instanceof AcpProtocolError && error.type === 'E_REMOTE') return undefined
      throw error
    })
    if (!result) return
    const { sessionId } = result
    if (inUse(sessionId)) throw new DaemonError('E_CONFLICT', `${this.label} 目录查询返回了已占用的会话标识。`)
    const probe = new AcpSessionConfig(sessionId, result, true, false, false, this.codec)
    this.probe = probe
    const observed: Efforts = new Map()
    try {
      remember(observed, probe.catalog())
      for (const model of targets) {
        if (this.efforts !== efforts) break
        if (observed.has(modelKey(model))) continue
        try {
          await probe.select(client, model.id, undefined, directory)
          remember(observed, probe.catalog())
        } catch (error) {
          if (!(error instanceof DaemonError)) throw error
          if (error.code === 'E_UNAVAILABLE') continue
          if (error.code === 'E_CONFLICT') break
          throw error
        }
      }
    } catch (error) {
      if (!(error instanceof DaemonError && error.code === 'E_UNAVAILABLE')) throw error
    } finally {
      try { await client.closeSession({ sessionId }) }
      finally { this.probe = undefined }
    }
    for (const [key, options] of observed) efforts.set(key, options)
  }
}

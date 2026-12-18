import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { readBounded } from '@main/platform/files'
import { driverActionEvidence } from '@main/services/conversation/providers/core/catalog'
import { createCodexProvenanceResolver, readCodexConfig } from '@main/services/conversation/providers/core/model-provenance'
import type { ConversationDriverDescriptor } from '@shared/conversation/driverCatalog'

export const reasoningEffortLabels: Readonly<Record<string, string>> = {
  none: '关', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高',
}

const label = z.string().trim().min(1).max(512).regex(/^[^\u0000-\u001f\u007f]+$/)
const catalog = z.object({
  models: z.array(z.object({
    slug: label,
    display_name: label.nullish(),
    visibility: z.string(),
    default_reasoning_level: label.nullish(),
    supported_reasoning_levels: z.array(z.object({ effort: label })).max(32).optional(),
  })).max(512),
})

export function configuredCodexCatalog(configurationKey: string, env = process.env): ConversationDriverDescriptor | undefined {
  const home = env.CODEX_HOME || join(homedir(), '.codex')
  if (!isAbsolute(home)) return undefined
  const config = readCodexConfig(home)
  if (!config.modelCatalogJson || config.profile) return undefined
  const file = resolve(home, config.modelCatalogJson)
  if (dirname(file) !== resolve(home) || !/\.json$/i.test(file)) return undefined
  try {
    const entries = catalog.parse(JSON.parse(readBounded(file, 2 * 1024 * 1024))).models
      .filter(entry => entry.visibility === 'list')
    if (!entries.length || new Set(entries.map(entry => entry.slug)).size !== entries.length) return undefined
    const provenance = createCodexProvenanceResolver(env)
    return {
      source: 'native-catalog', observedAt: new Date().toISOString(), configurationKey,
      models: entries.map(entry => ({
        id: entry.slug, displayName: entry.display_name ?? entry.slug,
        isDefault: entry.slug === config.model, ...provenance(entry.slug),
      })),
      options: entries.flatMap(entry => {
        const choices = entry.supported_reasoning_levels?.map(({ effort }) => ({
          value: effort, label: Object.hasOwn(reasoningEffortLabels, effort) ? reasoningEffortLabels[effort] : effort,
        }))
        if (!choices?.length) return []
        return [{
          id: 'reasoningEffort', label: '推理强度', category: 'reasoning', modelId: entry.slug,
          turnSelectable: true as const, choices,
          current: choices.find(choice => choice.value === entry.default_reasoning_level)?.value,
        }]
      }),
      actions: driverActionEvidence({}),
    }
  } catch { return undefined }
}

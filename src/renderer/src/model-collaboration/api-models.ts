import type { AiConfig } from '@shared/types'
import type { ConversationDriverDescriptor, ConversationDriverEvidence } from '@shared/conversation/driverCatalog'
import { collaborationApiOptions, collaborationProviders } from '@shared/collaboration-api-models'
import type { ConversationInstanceCatalog, ConversationModelOption } from '../conversation-workbench/useConversationModelCatalog'

const disabled: ConversationDriverEvidence = { source: 'host-policy', state: 'unsupported', detail: '文字请求无此能力。' }
const text: ConversationDriverEvidence = { source: 'host-policy', state: 'verified', detail: '只发送指定文字，不启用本机工具。' }
const files: ConversationDriverEvidence = {
  source: 'host-policy', state: 'verified', detail: '仅在隔离工作副本生成指定文本文件的改动，需人工确认。'
}

export function collaborationApiCatalog(ai?: AiConfig) {
  const models: ConversationModelOption[] = []
  const instances: ConversationInstanceCatalog[] = []
  for (const provider of collaborationProviders(ai)) {
    const instanceId = `api.${provider.id}`
    const driverKind = 'api'
    const entries = provider.models.filter(model => model.enabled).map(model => ({
      instanceId, driverKind, id: model.id, displayName: model.name || model.id, isDefault: false,
      providerId: provider.id, group: `${provider.name} · API`,
    }))
    const descriptor: ConversationDriverDescriptor = {
      configurationKey: instanceId, observedAt: provider.lastTestedAt ?? '', source: 'native-catalog',
      models: entries, options: collaborationApiOptions(provider.apiFormat),
      actions: {
        chat: { state: 'unknown', source: 'host-policy', detail: '已启用的 API 模型，实际回复以供应商回执为准。' },
        planning: text, readOnly: text, execution: files, cancel: text, steer: disabled, resume: disabled,
        goal: disabled, goalPause: disabled, compact: disabled, nativeSubthreads: disabled, modelSwitch: disabled, toolApproval: disabled,
      },
    }
    instances.push({
      instanceId, driverKind, displayName: `${provider.name || provider.id} · 文字 API`,
      taskAccess: { discussion: true, planning: true, execution: true }, read: { status: 'ready', descriptor },
    })
    models.push(...entries)
  }
  return { instances, models }
}

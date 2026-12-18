import type { ConversationDriverOption } from './conversation/driverCatalog'
import type { AiApiFormat, AiConfig, ModelProvider } from './types'

export { isCollaborationApi, isCollaborationFile, validCollaborationFiles } from './collaboration-file-scope'

export function collaborationProviders(ai?: AiConfig): ModelProvider[] {
  const providers = ai?.providers ?? []
  return providers.filter(provider => provider.enabled && /^[a-zA-Z0-9_.-]{1,60}$/.test(provider.id) &&
    providers.filter(candidate => candidate.id === provider.id).length === 1 && provider.baseUrl.trim() &&
    provider.models.some(model => model.enabled))
}

export function collaborationApiOptions(format: AiApiFormat): ConversationDriverOption[] {
  if (format !== 'response' && format !== 'openai') return []
  return [{
    id: 'reasoning_effort', label: '请求思考强度', category: 'reasoning', turnSelectable: true,
    choices: [{ value: 'low', label: '低' }, { value: 'medium', label: '中' }, { value: 'high', label: '高' }],
  }]
}

import { z } from 'zod'
import { extensionIdPattern } from './contracts/extension-id'
import type { IpcFail } from './ipc-errors'
import type { JiraIssueDetail, JiraPagedSearchMeta, JiraTransition } from './jira-search'

export type IntegrationCategory = 'tasks' | 'repositories' | 'messaging' | 'knowledge'
export const integrationCapabilitySchema = z.enum(['task.search', 'task.import', 'task.comment', 'task.transition', 'task.tracker', 'repository.read', 'ci.read', 'ci.trigger', 'notification.send', 'knowledge.read', 'knowledge.publish'])
export type Capability = z.infer<typeof integrationCapabilitySchema>
export interface ConfigField { key: string; label: string; secret?: boolean; required?: boolean; placeholder?: string; defaultValue?: string; multiline?: boolean }
export interface AuthenticationMethod { id: 'basic' | 'token' | 'oauth2'; name: string; fields: ConfigField[]; oauth?: { registrationPath: string; redirectUri: string; scopes: string[] } }
interface Manifest<Id extends string> { id: Id; name: string; category: IntegrationCategory; description: string; capabilities: Capability[]; fields: ConfigField[]; instanceUrl?: string; authentication?: AuthenticationMethod[] }
export const GITLAB_OAUTH_REDIRECT_URI = 'http://127.0.0.1:17654/oauth/callback/gitlab'
export const GITLAB_OAUTH_APPS_PATH = '/-/user_settings/applications'
export const JIRA_OAUTH_SCOPES = ['READ', 'WRITE'] as const
export const JIRA_CLOUD_OAUTH_SCOPES = ['read:jira-work', 'write:jira-work', 'read:jira-user', 'offline_access'] as const
export const JIRA_CLOUD_OAUTH_AUTHORIZE_URL = 'https://auth.atlassian.com/authorize'
export const JIRA_CLOUD_OAUTH_TOKEN_URL = 'https://auth.atlassian.com/oauth/token'
export const JIRA_CLOUD_OAUTH_RESOURCES_URL = 'https://api.atlassian.com/oauth/token/accessible-resources'
export const ATLASSIAN_OAUTH_APPS_URL = 'https://developer.atlassian.com/console/myapps/'
export const JIRA_SERVER_APPLINKS_PATH = '/plugins/servlet/applinks/listApplicationLinks'
export const JIRA_OAUTH_CALLBACK_PATH = '/auth/jira/callback'
export const JIRA_OAUTH_REDIRECT_URI = 'http://127.0.0.1:17654/auth/jira/callback'
/** Native and renderer callers must agree on the exact supported callback routes. */
export function classifyJiraOAuthRedirectUri(value: string): 'local' | 'relay' | null {
  if (value === JIRA_OAUTH_REDIRECT_URI) return 'local'
  if (value.length > 2048 || !value.startsWith('https://') || /[\s\\?#@\u0000-\u001f\u007f]/.test(value)
    || value.slice(value.indexOf('/', 8)) !== JIRA_OAUTH_CALLBACK_PATH) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
      && url.pathname === JIRA_OAUTH_CALLBACK_PATH ? 'relay' : null
  } catch { return null }
}
export const GITLAB_OAUTH_SCOPES = ['read_api', 'read_user'] as const
export const JIHULAB_DEFAULT_BASE_URL = 'https://jihulab.com'
export const GITHUB_DEFAULT_API_URL = 'https://api.github.com'
export const GITHUB_GUIDED_TOKEN_URL = 'https://github.com/settings/tokens/new?description=Crux&scopes=repo,read:user'
export const GITEE_GUIDED_TOKEN_URL = 'https://gitee.com/profile/personal_access_tokens/new'
export const ATLASSIAN_API_TOKEN_URL = 'https://id.atlassian.com/manage-profile/security/api-tokens'
export const JIRA_DC_PAT_PATH = '/secure/ViewProfile.jspa?selectedTab=com.atlassian.pats.pats-plugin:jira-user-personal-access-tokens'
export const GITLAB_PAT_PATH = '/-/user_settings/personal_access_tokens?name=Crux&scopes=read_api,read_user'
export const JENKINS_SECURITY_PATH = '/me/security'

/** Atlassian Cloud hosts always live under *.atlassian.net; custom domains rely on serverInfo probe. */
export function isJiraCloudUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl.trim())
    if (!['http:', 'https:'].includes(url.protocol)) return false
    const host = url.hostname.toLowerCase()
    return host === 'atlassian.net' || host.endsWith('.atlassian.net')
  } catch {
    return false
  }
}

function normalizedHttpBase(raw?: string): string | null {
  if (!raw?.trim()) return null
  try {
    const url = new URL(raw.trim())
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null
    return url.href.replace(/\/+$/, '')
  } catch {
    return null
  }
}

/** Exact verified prefilled token-creation URL per provider; returns null when an instance URL is required first. */
export function guidedTokenUrlFor(
  providerId: ProviderId,
  options?: { baseUrl?: string; jiraDeployment?: 'cloud' | 'server' | 'unknown' }
): string | null {
  const base = normalizedHttpBase(options?.baseUrl)
  switch (providerId) {
    case 'github': {
      if (!base) return GITHUB_GUIDED_TOKEN_URL
      try {
        const parsed = new URL(base)
        const host = parsed.hostname.toLowerCase()
        if (host === 'api.github.com' || host === 'github.com') return GITHUB_GUIDED_TOKEN_URL
        return `${parsed.origin}/settings/tokens/new?description=Crux&scopes=repo,read:user`
      } catch {
        return GITHUB_GUIDED_TOKEN_URL
      }
    }
    case 'gitlab':
      return base ? `${base}${GITLAB_PAT_PATH}` : null
    case 'gitee':
      return GITEE_GUIDED_TOKEN_URL
    case 'jira': {
      const cloud = options?.jiraDeployment === 'cloud' || (options?.jiraDeployment !== 'server' && Boolean(base && isJiraCloudUrl(base)))
      if (cloud) return ATLASSIAN_API_TOKEN_URL
      return base ? `${base}${JIRA_DC_PAT_PATH}` : null
    }
    case 'jenkins':
      return base ? `${base}${JENKINS_SECURITY_PATH}` : null
    case 'weknora':
      return base
    default:
      return null
  }
}

/** Exact verified OAuth app creation/registration URL per provider; returns null when an instance URL is required first. */
export function guidedOAuthAppUrlFor(
  providerId: ProviderId,
  options?: { baseUrl?: string; jiraDeployment?: 'cloud' | 'server' | 'unknown' }
): string | null {
  const base = normalizedHttpBase(options?.baseUrl)
  if (providerId === 'jira') {
    const cloud = options?.jiraDeployment === 'cloud' || (options?.jiraDeployment !== 'server' && Boolean(base && isJiraCloudUrl(base)))
    if (cloud) return ATLASSIAN_OAUTH_APPS_URL
    return base ? `${base}${JIRA_SERVER_APPLINKS_PATH}` : null
  }
  if (providerId === 'gitlab') {
    return base ? `${base}${GITLAB_OAUTH_APPS_PATH}` : null
  }
  return null
}
const baseFields: ConfigField[] = [{ key: 'baseUrl', label: '实例地址', required: true, placeholder: 'https://…' }]
function defineCatalog<Id extends string>(providers: Manifest<Id>[]): readonly Manifest<Id>[] {
  return providers
}
export const INTEGRATION_CATALOG = defineCatalog([
  { id: 'jenkins', name: 'Jenkins', category: 'repositories', description: '按项目绑定的作业和环境触发指定提交，核对构建与部署回执。', capabilities: ['ci.read', 'ci.trigger'], fields: [...baseFields, { key: 'user', label: '用户名', required: true }, { key: 'token', label: 'API Token', required: true, secret: true }] },
  { id: 'weknora', name: 'WeKnora', category: 'knowledge', description: '项目知识检索与人工确认成果发布；不启用自动归档或规范同步。', capabilities: ['knowledge.read', 'knowledge.publish'], fields: [...baseFields, { key: 'apiKey', label: 'API Key', secret: true, required: true }] },
  { id: 'jira', name: 'Jira', category: 'tasks', description: '连接 Jira Cloud / Server / Data Center，查询、导入并回写工单。', capabilities: ['task.search', 'task.import', 'task.comment', 'task.transition', 'task.tracker'], fields: [...baseFields, { key: 'jql', label: '默认 JQL', multiline: true }, { key: 'statusMap', label: '状态映射（JSON 对象）', placeholder: '{"处理中":"in_progress"}' }], authentication: [
    { id: 'token', name: '个人访问令牌（PAT）', fields: [{ key: 'token', label: '访问令牌（PAT）', secret: true, required: true }] },
    { id: 'oauth2', name: '浏览器授权登录', fields: [{ key: 'clientId', label: 'OAuth Client ID', required: true }, { key: 'clientSecret', label: 'OAuth Client Secret', secret: true }], oauth: { registrationPath: JIRA_SERVER_APPLINKS_PATH, redirectUri: JIRA_OAUTH_REDIRECT_URI, scopes: [...JIRA_OAUTH_SCOPES] } },
    { id: 'basic', name: '用户名和密码', fields: [{ key: 'user', label: '用户名', required: true }, { key: 'password', label: '密码', secret: true, required: true }] }
  ] },
  { id: 'github', name: 'GitHub', category: 'repositories', description: '查询仓库与 Pull Request，关联到本地工作项。', capabilities: ['repository.read'], fields: [{ key: 'baseUrl', label: 'API 地址', placeholder: 'https://api.github.com', defaultValue: 'https://api.github.com' }, { key: 'token', label: '访问令牌', secret: true, required: true }] },
  { id: 'gitlab', name: 'GitLab', category: 'repositories', description: '通过浏览器授权连接自建实例，查询项目与 Merge Request。', capabilities: ['repository.read'], fields: [...baseFields], authentication: [
    { id: 'oauth2', name: '浏览器授权登录', fields: [{ key: 'clientId', label: 'OAuth Application ID', required: true }], oauth: { registrationPath: GITLAB_OAUTH_APPS_PATH, redirectUri: GITLAB_OAUTH_REDIRECT_URI, scopes: [...GITLAB_OAUTH_SCOPES] } },
    { id: 'token', name: '个人访问令牌（PAT）', fields: [{ key: 'token', label: '访问令牌（PAT）', secret: true, required: true }] }
  ] },
  { id: 'gitee', name: 'Gitee', category: 'repositories', instanceUrl: 'https://gitee.com', description: '查询授权仓库与 Pull Request，并保留来源链接。', capabilities: ['repository.read'], fields: [{ key: 'token', label: '访问令牌', secret: true, required: true }] },
  { id: 'dingtalk', name: '钉钉', category: 'messaging', description: '通过群机器人手动发送工作项摘要，支持加签。', capabilities: ['notification.send'], fields: [{ key: 'webhook', label: '群机器人 Webhook', secret: true, required: true }, { key: 'signingSecret', label: '加签密钥（可选）', secret: true }] },
  { id: 'feishu', name: '飞书', category: 'messaging', description: '通过自定义群机器人手动发送工作项摘要，支持签名校验。', capabilities: ['notification.send'], fields: [{ key: 'webhook', label: '群机器人 Webhook', secret: true, required: true }, { key: 'signingSecret', label: '签名密钥（可选）', secret: true }] }
])
export type ProviderId = typeof INTEGRATION_CATALOG[number]['id']
export type ProviderManifest = Manifest<ProviderId>
export const retainedProviderIdSchema = z.string().regex(extensionIdPattern)
export const providerIdSchema = z.enum(INTEGRATION_CATALOG.map(provider => provider.id))
/** Missing methods use provider-dependent legacy defaults; new forms select explicitly. */
export function connectionAuthentication(provider: ProviderManifest, config: Record<string, string>): AuthenticationMethod | undefined {
  return provider.authentication?.find((method) => method.id === (config.authMethod || (provider.id === 'jira' ? 'basic' : 'token')))
}
export function connectionFields(provider: ProviderManifest, config: Record<string, string>): ConfigField[] {
  return [...provider.fields, ...(connectionAuthentication(provider, config)?.fields ?? [])]
}
export const secretPatchSchema = z.discriminatedUnion('op', [z.object({ op: z.literal('keep') }), z.object({ op: z.literal('clear') }), z.object({ op: z.literal('replace'), value: z.string().min(1).max(8192) })])
export const saveConnectionSchema = z.object({
  id: z.string().max(128).optional(), revision: z.number().int().positive().optional(), providerId: providerIdSchema,
  name: z.string().trim().min(1).max(100), enabled: z.boolean(),
  config: z.record(z.string().max(100), z.string().max(8192)), secrets: z.record(z.string().max(100), secretPatchSchema)
})
export type SaveConnectionInput = z.infer<typeof saveConnectionSchema>
export const integrationConnectionSchema = z.object({ id: z.string(), providerId: providerIdSchema, name: z.string(), enabled: z.boolean(), revision: z.number().int().positive(), config: z.record(z.string(), z.string()), hasSecrets: z.array(z.string()), legacy: z.boolean(), checkedAt: z.number().nullable(), check: z.enum(['unverified', 'authenticated', 'configured', 'failed']), detail: z.string(), instanceId: z.string().min(1).max(256).optional() })
export type IntegrationConnection = z.infer<typeof integrationConnectionSchema>
export const projectContextSchema = z.object({ expectedRoot: z.string().min(1).max(4096) })
export type ProjectContext = z.infer<typeof projectContextSchema>
export const connectionRequestSchema = z.object({ connectionId: z.string().min(1).max(128), connectionRevision: z.number().int().positive() })
export type ConnectionRequest = z.infer<typeof connectionRequestSchema>
export const authorizationRequestSchema = connectionRequestSchema.extend({ requestId: z.string().uuid() })
export type AuthorizationRequest = z.infer<typeof authorizationRequestSchema>
export const knowledgeBindingSchema = z.object({ defaultCollectionIds: z.array(z.string().trim().min(1).max(256)).max(20).refine((ids) => new Set(ids).size === ids.length, '知识库不能重复') })
export const saveBindingSchema = projectContextSchema.extend({ id: z.string().optional(), revision: z.number().int().positive().optional(), connectionId: z.string().min(1), connectionRevision: z.number().int().positive(), label: z.string().trim().min(1).max(100), scope: z.string().trim().max(4000), enabled: z.boolean(), knowledge: knowledgeBindingSchema.optional() })
export type SaveBindingInput = z.infer<typeof saveBindingSchema>
export const integrationBindingSchema = z.object({ id: z.string(), root: z.string(), connectionId: z.string(), revision: z.number().int().positive(), label: z.string(), scope: z.string(), enabled: z.boolean(), knowledge: knowledgeBindingSchema.optional() })
export type IntegrationBinding = z.infer<typeof integrationBindingSchema>
export const bindingRequestSchema = projectContextSchema.extend({ bindingId: z.string().min(1), bindingRevision: z.number().int().positive(), connectionRevision: z.number().int().positive() })
export type BindingRequest = z.infer<typeof bindingRequestSchema>
export const pageRequestSchema = connectionRequestSchema.merge(projectContextSchema).extend({ page: z.number().int().min(1).max(200).default(1), query: z.string().max(300).default('') })
export type RepositoryRequest = z.input<typeof pageRequestSchema>
export interface RemoteRepository { id: string; name: string; fullName: string; url: string }
export const externalObjectSchema = z.object({ providerId: providerIdSchema, instanceId: z.string().min(1).max(256), repository: z.string().min(1).max(500), kind: z.literal('pull_request'), id: z.string().min(1).max(128), number: z.number().int().positive(), title: z.string().max(1000), state: z.string().max(100), url: z.string().url().max(3000), sourceBranch: z.string().max(500), targetBranch: z.string().max(500) })
export type ExternalObject = z.infer<typeof externalObjectSchema>
export interface PageResult<T> { items: T[]; page: number; hasMore: boolean }
export interface ExternalLink { id: number; object: ExternalObject; createdAt: number }
export const deliveryReceiptSchema = z.object({ requestId: z.string(), connectionId: z.string(), connectionRevision: z.number(), bindingId: z.string(), taskRef: z.string(), destination: z.string(), createdAt: z.number(), state: z.enum(['pending', 'delivered', 'failed', 'uncertain']), detail: z.string() })
export type DeliveryReceipt = z.infer<typeof deliveryReceiptSchema>
export interface IntegrationSnapshot { catalog: readonly ProviderManifest[]; authorizationProviders: ProviderId[]; connections: IntegrationConnection[]; bindings: IntegrationBinding[]; receipts: DeliveryReceipt[]; root: string | null }
export type IntegrationResult<T> = { ok: true; data: T } | IpcFail
export interface JiraContext extends BindingRequest { name: string; baseUrl: string; instanceId: string; jql: string; statusMap: Record<string, string>; legacy: boolean }
export interface JiraSearchData { issues: JiraIssueDetail[]; total: number; meta: JiraPagedSearchMeta }
export interface NotificationPreview { title: string; body: string; taskRef: string; destination: string; formatRevision?: string }
export const onboardingStrategyIdSchema = z.enum(['cli-import', 'oauth-pkce', 'guided-token', 'legacy-import', 'manual'])
export type OnboardingStrategyId = z.infer<typeof onboardingStrategyIdSchema>
export const localCredentialSourceSchema = z.enum(['gh-cli', 'git-credential'])
export type LocalCredentialSource = z.infer<typeof localCredentialSourceSchema>
export const jiraDeploymentSchema = z.enum(['cloud', 'server', 'unknown'])
export type JiraDeploymentKind = z.infer<typeof jiraDeploymentSchema>
/** Metadata only — detection never reads or returns raw secrets. */
export const detectedLocalCredentialSchema = z.object({
  source: localCredentialSourceSchema,
  host: z.string().min(1).max(255),
  baseUrl: z.string().url().max(2048),
  account: z.string().max(200).optional(),
  label: z.string().min(1).max(200),
  fromProjectRemote: z.boolean()
})
export type DetectedLocalCredential = z.infer<typeof detectedLocalCredentialSchema>
export const detectedLegacyConfigSchema = z.object({
  available: z.boolean(),
  baseUrl: z.string().max(2048),
  enabled: z.boolean(),
  alreadyImported: z.boolean(),
  collectionCount: z.number().int().nonnegative()
})
export type DetectedLegacyConfig = z.infer<typeof detectedLegacyConfigSchema>
export const jiraOAuthDiscoverySchema = z.object({
  localRedirectUri: z.string().url().max(2048),
  teamRelayRedirectUri: z.string().url().max(2048).optional(),
  cloudClientId: z.string().max(512).optional(),
  cloudHasManagedSecret: z.boolean().optional(),
  serverClientId: z.string().max(512).optional(),
  serverHasManagedSecret: z.boolean().optional(),
  serverRedirectUri: z.string().url().max(2048).optional()
}).strict()
export type JiraOAuthDiscovery = z.infer<typeof jiraOAuthDiscoverySchema>
export const onboardingStrategySchema = z.object({
  id: onboardingStrategyIdSchema,
  label: z.string().min(1).max(64),
  available: z.boolean(),
  recommended: z.boolean().optional(),
  guidedUrl: z.string().url().max(2048).optional(),
  scopes: z.array(z.string().max(64)).max(16).optional(),
  oauthClientId: z.string().max(512).optional(),
  oauthRedirectUri: z.string().max(2048).optional(),
  oauthHasManagedSecret: z.boolean().optional(),
  credentialCandidates: z.array(detectedLocalCredentialSchema).max(8).optional(),
  legacyConfig: detectedLegacyConfigSchema.optional()
})
export type OnboardingStrategyDescriptor = z.infer<typeof onboardingStrategySchema>
export const onboardingProbeRequestSchema = z.object({
  providerId: providerIdSchema,
  deployment: z.enum(['hosted', 'self-managed']).optional(),
  baseUrl: z.string().max(2048).optional()
}).strict()
export type OnboardingProbeRequest = z.infer<typeof onboardingProbeRequestSchema>
export const onboardingProbeResultSchema = z.object({
  providerId: providerIdSchema,
  suggestedBaseUrl: z.string().max(2048).optional(),
  jiraDeployment: jiraDeploymentSchema.optional(),
  jiraOAuth: jiraOAuthDiscoverySchema.optional(),
  remoteHosts: z.array(z.string().max(255)).max(8),
  strategies: z.array(onboardingStrategySchema).max(8)
})
export type OnboardingProbeResult = z.infer<typeof onboardingProbeResultSchema>
export const instanceProbeRequestSchema = z.object({
  providerId: providerIdSchema,
  baseUrl: z.string().trim().min(1).max(2048)
}).strict()
export type InstanceProbeRequest = z.infer<typeof instanceProbeRequestSchema>
export const instanceProbeResultSchema = z.object({
  providerId: providerIdSchema,
  baseUrl: z.string().max(2048),
  reachable: z.boolean(),
  jiraDeployment: jiraDeploymentSchema.optional(),
  version: z.string().max(64).optional(),
  serverTitle: z.string().max(128).optional(),
  guidedTokenUrl: z.string().url().max(2048).optional(),
  oauthRegistrationSupported: z.boolean().optional()
})
export type InstanceProbeResult = z.infer<typeof instanceProbeResultSchema>
export const importLocalCredentialRequestSchema = z.object({
  providerId: z.enum(['github', 'gitlab', 'gitee']),
  source: localCredentialSourceSchema,
  host: z.string().trim().min(1).max(255),
  baseUrl: z.string().trim().min(1).max(2048),
  name: z.string().trim().min(1).max(100).optional()
}).strict()
export type ImportLocalCredentialRequest = z.infer<typeof importLocalCredentialRequestSchema>
export const importLegacyWeKnoraRequestSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  bindProject: z.boolean().optional()
}).strict()
export type ImportLegacyWeKnoraRequest = z.infer<typeof importLegacyWeKnoraRequestSchema>

export interface IntegrationApi {
  onChanged: (callback: () => void) => () => void
  cancelRead: (requestId: string) => Promise<IntegrationResult<null>>
  list: () => Promise<IntegrationResult<IntegrationSnapshot>>
  probeOnboarding: (input: OnboardingProbeRequest) => Promise<IntegrationResult<OnboardingProbeResult>>
  probeInstance: (input: InstanceProbeRequest) => Promise<IntegrationResult<InstanceProbeResult>>
  importLocalCredential: (input: ImportLocalCredentialRequest) => Promise<IntegrationResult<IntegrationConnection>>
  importLegacyWeKnora: (input: ImportLegacyWeKnoraRequest) => Promise<IntegrationResult<IntegrationConnection>>
  saveConnection: (input: SaveConnectionInput) => Promise<IntegrationResult<IntegrationConnection>>
  removeConnection: (input: ConnectionRequest) => Promise<IntegrationResult<null>>
  inspect: (input: ConnectionRequest) => Promise<IntegrationResult<IntegrationConnection>>
  authorize: (input: AuthorizationRequest) => Promise<IntegrationResult<IntegrationConnection>>
  cancelAuthorization: (requestId: string) => Promise<IntegrationResult<null>>
  saveBinding: (input: SaveBindingInput) => Promise<IntegrationResult<IntegrationBinding>>
  removeBinding: (input: BindingRequest) => Promise<IntegrationResult<null>>
  repositories: (input: RepositoryRequest) => Promise<IntegrationResult<PageResult<RemoteRepository>>>
  pullRequests: (input: BindingRequest & { page?: number }) => Promise<IntegrationResult<PageResult<ExternalObject>>>
  links: (input: ProjectContext & { taskDir: string }) => Promise<IntegrationResult<ExternalLink[]>>
  attach: (input: BindingRequest & { taskDir: string; object: ExternalObject }) => Promise<IntegrationResult<ExternalLink[]>>
  unlink: (input: ProjectContext & { taskDir: string; linkId: number }) => Promise<IntegrationResult<ExternalLink[]>>
  previewNotification: (input: BindingRequest & { taskDir: string }) => Promise<IntegrationResult<NotificationPreview>>
  sendNotification: (input: BindingRequest & { taskDir: string; requestId: string; preview: NotificationPreview }) => Promise<IntegrationResult<DeliveryReceipt>>
  jiraContext: (input: ProjectContext) => Promise<IntegrationResult<JiraContext | null>>
  jiraSearch: (input: BindingRequest & { jql: string; requestId: string }) => Promise<IntegrationResult<JiraSearchData>>
  jiraTransitions: (input: BindingRequest & { key: string }) => Promise<IntegrationResult<JiraTransition[]>>
  jiraTransition: (input: BindingRequest & { key: string; transitionId: string; expectedToStatus: string }) => Promise<IntegrationResult<{ detail: string }>>
  jiraComment: (input: BindingRequest & { key: string; body: string }) => Promise<IntegrationResult<null>>
}

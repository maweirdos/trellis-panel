import { INTEGRATION_CATALOG, type IntegrationCategory, type ProviderId } from './integrations'

const roles = [
  { id: 'gitlab-issues-hosted', providerId: 'gitlab', category: 'tasks', deployment: 'hosted', name: '极狐 GitLab.cn Issues', description: '将 GitLab Issue 同步到项目。' },
  { id: 'gitlab-issues-self-managed', providerId: 'gitlab', category: 'tasks', deployment: 'self-managed', name: 'GitLab Issues（自部署版）', description: '连接自有 GitLab，同步 Issue。' },
  { id: 'gitlab-repositories', providerId: 'gitlab', category: 'repositories', name: 'GitLab', description: '关联项目与 Merge Request。' }
] as const
const summaries: Partial<Record<ProviderId, string>> = {
  jira: '同步 Jira 项目与任务。',
  github: '关联仓库与 Pull Request。',
  gitee: '关联仓库与 Pull Request。',
  dingtalk: '连接钉钉应用、账号与任务助手。',
  feishu: '绑定飞书应用和账号，在飞书使用任务助手与 Agent。',
  weknora: '检索项目知识，发布工作成果。'
}

export type IntegrationDirectoryId = ProviderId | typeof roles[number]['id']
export type IntegrationWorkspaceKind = IntegrationCategory
export interface IntegrationDirectoryEntry {
  id: IntegrationDirectoryId
  providerId: ProviderId
  category: IntegrationCategory
  name: string
  description: string
  kind: IntegrationWorkspaceKind
  deployment?: 'hosted' | 'self-managed'
}
export const INTEGRATION_DIRECTORY_GROUPS: ReadonlyArray<{ id: IntegrationCategory; name: string; description: string }> = [
  { id: 'tasks', name: '任务管理工具', description: '接入团队用于推进产品工作的任务与项目系统。' },
  { id: 'repositories', name: 'Git 仓库', description: '接入代码托管平台，将仓库中的研发工作与任务关联。' },
  { id: 'messaging', name: '即时通讯', description: '配置团队消息入口与工作项通知目的地。' },
  { id: 'knowledge', name: '知识服务', description: '为当前项目选择知识来源与成果发布范围。' }
]

const entries = INTEGRATION_CATALOG.flatMap<IntegrationDirectoryEntry>(({ id, name, category, description }) => {
  const custom = roles.filter(role => role.providerId === id)
  if (custom.length) return custom.map(role => ({ ...role, kind: role.category }))
  return [{ id, providerId: id, name, description: summaries[id] ?? description, category, kind: category }]
})
if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw new Error('Duplicate integration directory entry')
export const INTEGRATION_DIRECTORY: readonly IntegrationDirectoryEntry[] =
  INTEGRATION_DIRECTORY_GROUPS.flatMap(group => entries.filter(entry => entry.category === group.id))

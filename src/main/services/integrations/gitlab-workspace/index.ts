import { gitlabWriteAuthorization } from '@main/services/integrations/providers/gitlab-authorization'
import { type ResolvedConnection, IntegrationError } from '@main/services/integrations/types'
import type { IntegrationAccountPort, IntegrationAdmissionPort, IntegrationSyncPort, IntegrationWorkspace } from '@main/services/integrations/work-ports'
import { GitlabIssueAdapter } from './adapter'
import { createGitlabPollingAdmission, createGitlabWebhookReceiver } from './events'
import type { GitlabWorkspacePorts } from './ports'
import { createGitlabWorkspaceActions } from './procedures/workspace'
import { assertBindingOwner, createGitlabWorkPort, sameSource } from './work'

export { GitlabWorkspaceRepository } from './repository'
export { createGitlabTaskAdapter } from './tasks'
export type { GitlabWorkspacePorts } from './ports'
export type { GitlabWorkspaceActions } from './procedures/workspace'
export type { GitlabCredentialPort } from './adapter'

type GitlabWorkspace = Omit<IntegrationWorkspace, 'poll'> & {
  actions: ReturnType<typeof createGitlabWorkspaceActions>
  poll: ReturnType<typeof createGitlabPollingAdmission>
  receiveWebhook: ReturnType<typeof createGitlabWebhookReceiver>
}

export function createGitlabWorkspace(ports: GitlabWorkspacePorts): GitlabWorkspace {
  const adapter = new GitlabIssueAdapter(ports.credentials), work = createGitlabWorkPort(ports, adapter)
  const admission: IntegrationAdmissionPort = { async resolve(workspace, source) {
    ports.assertWorkspace(workspace)
    const connection = await ports.connection({ connectionId: source.connectionId, connectionRevision: source.connectionRevision })
    await ports.credentials.assertCurrent(connection)
    ports.assertWorkspace(workspace)
    const binding = ports.repository.read().bindings.find((b) => b.plan.id === source.bindingId)
    if (!binding || !sameSource(binding.plan.source, source) || binding.plan.target.profileId !== ports.profileId) throw new IntegrationError('GitLab 原作业来源或本机配置已变更', 'conflict')
    assertBindingOwner(binding, workspace, connection, ports.profileId)
    return connection
  } }
  const accounts: IntegrationAccountPort = {
    async list(connection) {
      await ports.credentials.assertCurrent(connection)
      return ports.repository.read().accounts
        .filter(entry => entry.instanceId === connection.instanceId && entry.account.connectionId === connection.public.id)
        .map(entry => entry.verifiedRevision === connection.public.revision || entry.account.state !== 'linked' ? entry.account : { ...entry.account, state: 'unverified' as const })
    }
  }
  const sync: IntegrationSyncPort = {
    async validate(plan, connection) {
      const binding = ports.repository.read().bindings.find(entry => entry.plan.id === plan.id)
      if (!binding || binding.plan.revision !== plan.revision || binding.plan.source.instanceId !== connection.instanceId || binding.plan.source.connectionId !== connection.public.id || binding.plan.source.connectionRevision !== connection.public.revision) return { supported: false, reason: '绑定或连接修订不一致' }
      const permission = await adapter.inspect(connection, binding.project.id)
      return { supported: plan.direction === 'inbound' || permission.write === 'granted', reason: permission.evidence }
    }
  }
  return { actions: createGitlabWorkspaceActions(ports, adapter, work), admission, work, accounts, sync, poll: createGitlabPollingAdmission(ports), receiveWebhook: createGitlabWebhookReceiver(ports) }
}

/** GUI-native authorization adapter. Main injects a protected credential-owner CAS
 * commit; never call legacy updateIntegrationState after daemon cutover. */
export async function authorizeGitlabWritesThroughOwner(connection: ResolvedConnection, signal: AbortSignal, owner: { assertCurrent(connection: ResolvedConnection): Promise<void>; commit(connection: ResolvedConnection, secrets: Record<string, string>, detail: string): Promise<number> }): Promise<{ connectionRevision: number; detail: string }> {
  await owner.assertCurrent(connection)
  const result = await gitlabWriteAuthorization.authorize(connection, signal)
  if (signal.aborted) throw new IntegrationError('授权会话已取消', 'denied')
  await owner.assertCurrent(connection)
  const revision = await owner.commit(connection, result.secrets, result.detail)
  return { connectionRevision: revision, detail: '已明确授权 api 范围；请重新验证项目并更新绑定修订。' }
}

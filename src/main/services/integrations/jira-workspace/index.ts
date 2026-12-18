import type { NativeTeamBusinessSender } from '@main/services/crux/task-progress-sender'
import type { IntegrationAccountPort, IntegrationJobLedger, IntegrationJobScheduler, IntegrationSyncPort, IntegrationWorkPort } from '@main/services/integrations/work-ports'
import { jiraWorkspaceDirectory } from '@main/services/integrations/workspace-state'
import type { WorkspaceGrant } from '@shared/daemon'
import { createJiraIntegrationBridge } from './bridge'
import type { JiraBusinessHookPort } from './business-hooks'
import { JiraBusinessWorker } from './business-worker'
import { createJiraTaskPort } from './lib/local-tasks'
import { JiraRemote } from './lib/remote'
import { JiraWorkspaceService } from './procedures/workspace'
import { JiraWorkspaceRepository } from './repository'
import { sameGrant, type JiraCallbackPort, type JiraLocalSnapshot, type JiraWorkspaceAuthority } from './types'
import { JiraWorkspaceWorker } from './work'

export interface JiraWorkspaceComposition {
  stateDirectory: string
  profileId: string
  assertOwner(): void
  assertInstalled(): void
  authority: JiraWorkspaceAuthority
  ledger: IntegrationJobLedger
  scheduler: IntegrationJobScheduler
  callbacks?: JiraCallbackPort
  /** Must reject any later source links, workflow/session ownership or task activation. */
  assertTaskRemovable?: (grant: WorkspaceGrant, task: JiraLocalSnapshot) => void
  businessHooks?: JiraBusinessHookPort
  businessSender?: () => NativeTeamBusinessSender
}
export function createJiraWorkspace(input: JiraWorkspaceComposition) {
  const repository = new JiraWorkspaceRepository(jiraWorkspaceDirectory(input.stateDirectory), input.assertOwner)
  const worker = new JiraWorkspaceWorker(repository, input.authority, createJiraTaskPort(input.authority, input.assertTaskRemovable), input.businessHooks)
  const businessWorker = input.businessSender ? new JiraBusinessWorker(repository, input.authority, input.ledger, input.scheduler, input.businessSender, input.profileId) : null
  const service = new JiraWorkspaceService(repository, worker, input.authority, input.ledger, input.scheduler, input.profileId, input.assertInstalled, input.callbacks)
  const work: IntegrationWorkPort = {
    supports: (kind) => worker.supports(kind) || businessWorker?.supports(kind) === true,
    dispatch: async (dispatch) => {
      // The common scheduler admitted/dispatched the job. Enter running in that same ledger.
      const job = input.ledger.transition(dispatch.job.id, dispatch.job.revision, dispatch.job.ownerEpoch, 'running', null)
      return job.input.kind === 'notification' && businessWorker ? businessWorker.dispatch({ ...dispatch, job }) : worker.dispatch({ ...dispatch, job })
    },
    reconcile: (request) => request.job.input.kind === 'notification' && businessWorker ? businessWorker.reconcile(request) : worker.reconcile(request)
  }
  const accounts: IntegrationAccountPort = {
    async list(connection) {
      const entries = repository.read().accounts.filter((entry) => entry.account.connectionId === connection.public.id)
      return entries.map((entry) => ({ ...entry.account, state: entry.instanceId === connection.instanceId && entry.connectionRevision === connection.public.revision ? entry.account.state : 'unverified' as const }))
    }
  }
  const sync: IntegrationSyncPort = {
    async validate(plan, connection) {
      const retained = repository.read().plans.find((entry) => entry.value.plan.id === plan.id && entry.value.plan.revision === plan.revision)
      if (!retained || plan.target.profileId !== input.profileId || !sameGrant(retained.workspace, input.ledger.grant(plan.target.workspaceId) ?? { ...retained.workspace, grantId: '' }) || connection.public.id !== plan.source.connectionId || connection.instanceId !== plan.source.instanceId || connection.public.revision !== plan.source.connectionRevision) return { supported: false, reason: 'Native source/workspace or retained mapping revision is unavailable.' }
      const permissions = await new JiraRemote(connection).permissions(plan.source.remoteProjectId)
      return { supported: permissions.BROWSE_PROJECTS === true, reason: permissions.BROWSE_PROJECTS ? 'Jira REST v2 project access verified; individual write screens remain issue-scoped.' : 'Jira project browsing permission is denied.' }
    }
  }
  return { api: createJiraIntegrationBridge(service), createClientApi: (clientSignal: AbortSignal) => createJiraIntegrationBridge(service, clientSignal), service, work, accounts, sync, pollDue: async (run: Parameters<JiraWorkspaceService['pollDue']>[0]) => { await businessWorker?.pollDue(run); await service.pollDue(run) }, admitCallback: (event: Parameters<JiraWorkspaceService['admitCallback']>[0]) => service.admitCallback(event) }
}
export type JiraWorkspaceRuntime = ReturnType<typeof createJiraWorkspace>
export type { JiraWorkspaceAuthority, JiraCallbackPort, JiraLocalSnapshot } from './types'
export { JiraWorkspaceError } from './types'

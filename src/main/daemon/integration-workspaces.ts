import { DaemonError } from '@main/platform/errors'
import type { IntegrationWorkspace } from '@main/services/integrations/work-ports'
import type { DaemonCapabilityKernelPorts } from './capabilities/ports'
import { workspaceContributions } from './provider-contributions'
import type { ProviderRegistration } from './provider-domain'
import { ProviderExtensions, type ProviderInstaller } from './provider-extensions'

export interface WorkspaceInstallation extends Pick<DaemonCapabilityKernelPorts, 'context' | 'repository' | 'scheduler' | 'scope' | 'assertOwner' | 'assertTaskRemovable'> {
  domain: ProviderRegistration
  assertInstalled(): void
}

type Installer = (input: WorkspaceInstallation) => IntegrationWorkspace
export function createIntegrationWorkspaces(ports: DaemonCapabilityKernelPorts): ProviderExtensions<IntegrationWorkspace> {
  function bind(install: Installer): ProviderInstaller<IntegrationWorkspace> {
    return (domain, lifetime, id) => {
      const assertOwner = () => {
        ports.assertOwner()
        if (lifetime.signal.aborted) throw new DaemonError('E_UNAVAILABLE', '集成工作区已释放。')
      }
      assertOwner()
      const instance: IntegrationWorkspace = install({
        context: ports.context,
        repository: ports.repository,
        scheduler: ports.scheduler,
        scope: ports.scope,
        domain,
        assertOwner,
        assertTaskRemovable: (grant, task) => ports.assertTaskRemovable(grant, task),
        assertInstalled() {
          assertOwner()
          if (workspaces.get(id) !== instance) throw new DaemonError('E_UNAVAILABLE', '当前工作区未完成注册。')
        }
      })
      return instance
    }
  }
  const installers = {
    jira: async () => bind((await import('./jira')).installJiraDomain),
    gitlab: async () => bind((await import('./gitlab')).installGitlabDomain)
  } satisfies Record<typeof workspaceContributions[number]['id'], () => Promise<ProviderInstaller<IntegrationWorkspace>>>
  const workspaces = new ProviderExtensions(workspaceContributions, ports.providers, installers)
  return workspaces
}

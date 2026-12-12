import { existsSync } from 'node:fs'
import type { ProviderDaemonMethod } from '../../shared/daemon-domains'
import type { ProviderId } from '../../shared/integrations'
import {
  DINGTALK_WORKSPACE_METHODS, FEISHU_WORKSPACE_METHODS, GITLAB_WORKSPACE_METHODS, JIRA_WORKSPACE_METHODS
} from '../../shared/daemon/method-manifest'
import {
  dingtalkWorkspaceFile, feishuWorkspaceFile, gitlabWorkspaceFile, jiraPolicyFile, jiraWorkspaceDirectory
} from '../services/integrations/workspace-state'

export interface ProviderContribution {
  readonly id: ProviderId
  readonly methods: readonly ProviderDaemonMethod[]
  stateFile(directory: string): string
}

export const workspaceContributions = [
  { id: 'jira', methods: JIRA_WORKSPACE_METHODS, stateFile: directory => jiraPolicyFile(jiraWorkspaceDirectory(directory)) },
  { id: 'gitlab', methods: GITLAB_WORKSPACE_METHODS, stateFile: gitlabWorkspaceFile }
] as const satisfies readonly ProviderContribution[]

export const channelContributions = [
  { id: 'dingtalk', methods: DINGTALK_WORKSPACE_METHODS, stateFile: dingtalkWorkspaceFile },
  { id: 'feishu', methods: FEISHU_WORKSPACE_METHODS, stateFile: feishuWorkspaceFile }
] as const satisfies readonly ProviderContribution[]

export function persistedProviders(directory: string, contributions: readonly ProviderContribution[]): ProviderId[] {
  return contributions.filter(entry => existsSync(entry.stateFile(directory))).map(entry => entry.id)
}

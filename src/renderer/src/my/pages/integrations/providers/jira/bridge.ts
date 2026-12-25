import { hasJiraIntegrationApi, type JiraIntegrationApi } from '@shared/jira-integration'

/** Feature guard stays isolated from the existing integrations bridge during native version skew. */
export function jiraIntegrationBridge(): JiraIntegrationApi | null {
  const native = window.crux?.jiraIntegration
  return hasJiraIntegrationApi(native) ? native : null
}

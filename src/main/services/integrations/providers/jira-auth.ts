import { integrationFetch } from '@main/services/integrations/transport'
import type { ResolvedConnection } from '@main/services/integrations/types'
import type { JiraFetchOptions } from '@main/services/jira'
import { jiraAuthorizationHeader } from './jira-authorization'

/** Keep the captured connection revision, but resolve its protected grant per HTTP request. */
export function jiraOptions(connection: ResolvedConnection, signal?: AbortSignal): JiraFetchOptions {
  return { transport: integrationFetch, signal, authorization: () => jiraAuthorizationHeader(connection, signal) }
}

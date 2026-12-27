import { integrationFetch } from '@main/services/integrations/transport'
import type { ResolvedConnection } from '@main/services/integrations/types'
import type { JiraFetchOptions } from '@main/services/jira'
import { jiraAuthorizationHeader, rewriteJiraOAuthRequestUrl } from './jira-authorization'

/** Keep the captured connection revision, resolving protected auth and Cloud 3LO gateway routes per HTTP request. */
export function jiraOptions(connection: ResolvedConnection, signal?: AbortSignal): JiraFetchOptions {
  return {
    transport: (url, init) => integrationFetch(rewriteJiraOAuthRequestUrl(connection, url), init),
    signal,
    authorization: () => jiraAuthorizationHeader(connection, signal)
  }
}

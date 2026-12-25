import { IntegrationRegistry } from '@main/services/integrations/registry'
import { ownConnectors } from '@main/services/integrations/workspace-host'
import { INTEGRATION_CATALOG } from '@shared/integrations'
import { inspectJenkinsConnection, validateJenkinsConnection } from './jenkins'
import { validateJiraConnection } from './jira-config'
import { dingtalkNotification, feishuNotification } from './notifications'

export const integrationRegistry = ownConnectors(new IntegrationRegistry(INTEGRATION_CATALOG, {
  jenkins: {
    apiVersion: 1,
    validate: validateJenkinsConnection,
    activate: async () => ({ inspect: inspectJenkinsConnection })
  },
  github: {
    apiVersion: 1,
    activate: async () => ({ repository: (await import('./repositories')).githubPort })
  },
  gitlab: {
    apiVersion: 1,
    activate: async () => ({
      repository: (await import('./repositories')).gitlabPort,
      authorization: (await import('./gitlab-authorization')).gitlabAuthorization
    })
  },
  gitee: {
    apiVersion: 1,
    activate: async () => ({ repository: (await import('./repositories')).giteePort })
  },
  jira: {
    apiVersion: 1,
    validate: validateJiraConnection,
    async activate() {
      const [source, auth, tracker] = await Promise.all([
        import('./jira'), import('./jira-authorization'), import('@main/services/integrations/external-work/providers/jira/plugin')
      ])
      return {
        tasks: source.jiraSourcePort,
        tracker: tracker.jiraTaskTrackerPlugin,
        authorization: auth.jiraAuthorization,
        inspect: auth.inspectJiraConnection,
        quiesce(tier) {
          tracker.pruneJiraFieldNameCache(tier)
          auth.pruneJiraVerifiedAccounts(tier)
        }
      }
    }
  },
  weknora: {
    apiVersion: 1,
    async activate() {
      const { weknoraKnowledgePort } = await import('./weknora')
      return {
        knowledge: weknoraKnowledgePort,
        async inspect(connection) {
          const result = await weknoraKnowledgePort.collections(connection)
          return `知识库读取通过（本页 ${result.items.length} 个${result.hasMore ? '，还有更多' : ''}）；发布权限与索引状态尚未验证`
        }
      }
    }
  },
  dingtalk: dingtalkNotification,
  feishu: feishuNotification
}))

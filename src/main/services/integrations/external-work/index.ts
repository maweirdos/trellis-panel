import { TaskTrackerRegistry } from './registry'
import { jiraTaskTrackerPlugin } from './providers/jira/plugin'

export { ExternalWorkError, type TaskTrackerPort } from './types'
export { TaskTrackerRegistry } from './registry'

/** 全局外部任务源插件注册表（当前默认注册 Jira 1 号插件，后续可按需接入禅道/GitLab Issues）。 */
export const externalWorkRegistry = new TaskTrackerRegistry()
externalWorkRegistry.register(jiraTaskTrackerPlugin)

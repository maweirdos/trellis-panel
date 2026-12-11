import { registerExternalWorkPlugin } from './registry'
import { jiraFrontendPlugin } from './providers/jira'

// 显式静态注册内置外部任务源插件（与 PROVIDER_WORKSPACE_EXTENSIONS 同架构约定）
registerExternalWorkPlugin(jiraFrontendPlugin)

export { ExternalWorkWorkspace } from './ExternalWorkWorkspace'
export { useExternalWorkSources } from './useExternalWorkSources'
export { openExternalSourceInMyTasks, openExternalWorkItemInMyTasks, useExternalWorkNav } from './store'
export { getExternalWorkPlugin, hasExternalWorkPlugin, listExternalWorkPlugins } from './registry'
export type { ExternalWorkFrontendPlugin, ExternalWorkSourceDescriptor } from './types'

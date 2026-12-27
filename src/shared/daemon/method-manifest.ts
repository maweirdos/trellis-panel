/**
 * Daemon 轻量方法清单（纯常量与路由表，零 zod、零 effect、零业务域实现）。
 * 供 Daemon 常驻内核完成白名单准入、mutating/control 分类与按域懒加载路由；
 * 完整业务 payload / result schema 校验保留在各能力域（daemon-cap-*.js）内部执行。
 */

export const KERNEL_CONTROL_PLANE_METHODS = [
  'daemon.status',
  'daemon.preferences.get',
  'daemon.preferences.set',
  'daemon.startup.reconcile',
  'daemon.stop',
  'daemon.lifecycle.admit',
  'daemon.lifecycle.resolve',
  'daemon.workcopyRecovery',
  'daemon.logs',
  'daemon.resourceTier',
  'daemon.prewarm',
  'workspace.grant',
  'workspace.revoke',
  'workspace.get',
  'events.snapshot',
  'events.subscribe',
  'events.unsubscribe',
  'events.replay',
  'jobs.enqueue',
  'jobs.get',
  'jobs.list',
  'jobs.cancel',
  'commands.get'
] as const

export const NATIVE_STATE_METHOD_NAMES = [
  'native.provider.command',
  'native.prepare',
  'native.state',
  'native.ready',
  'native.settings.write'
] as const

export const RUNTIME_CONTROL_METHOD_NAMES = [
  'runtime.status',
  'runtime.command',
  'runtime.blob.open',
  'runtime.blob.append',
  'runtime.blob.seal',
  'runtime.blob.read',
  'runtime.blob.release'
] as const

const KERNEL_BODY_METHODS = [
  'runtime.workcopyUse',
  'runtime.workcopyCleanup',
  'runtime.events'
] as const

export const RUNTIME_KERNEL_METHODS = [...RUNTIME_CONTROL_METHOD_NAMES, ...KERNEL_BODY_METHODS] as const

export const CONVERSATION_CAP_METHODS = [
  'runtime.collaborationStart',
  'runtime.collaborationList',
  'runtime.collaborationControl',
  'runtime.conversationTaskScope',
  'runtime.conversationModels',
  'runtime.conversationDrivers',
  'runtime.conversationDescribeDriver',
  'runtime.conversationCreate',
  'runtime.conversationList',
  'runtime.conversationListAll',
  'runtime.conversationWorkTaskDraftStart',
  'runtime.conversationWorkTaskDraftRead',
  'runtime.conversationSearch',
  'runtime.conversationSearchAll',
  'runtime.conversationCheckpointDiff',
  'runtime.conversationTranslateReasoning',
  'runtime.conversationDraftCommitMessage',
  'runtime.conversationRead',
  'runtime.conversationCommand',
  'runtime.conversationEvents',
  'runtime.conversationApply',
  'runtime.conversationThreadCommand',
  'runtime.conversationEventDelta',
  'runtime.conversationHistory',
  'runtime.conversationAttachmentStage',
  'runtime.conversationAttachmentList',
  'runtime.conversationAttachmentRelease',
  'runtime.conversationAttachmentRead',
  'runtime.taskPlanningCatalog',
  'runtime.taskPlanningLaunch',
  'runtime.taskPlanningObserve',
  'runtime.taskPlanningStop'
] as const

export const ACP_CAP_METHODS = [
  'runtime.privateRead',
  'runtime.privateSend',
  'runtime.privateCancel',
  'runtime.privateEnd',
  'runtime.privateRespond',
  'runtime.privateConfigure',
  'runtime.privateRecoverModel',
  'runtime.sessions',
  'runtime.agents',
  'runtime.setup',
  'runtime.setupStatus',
  'runtime.probe',
  'runtime.profiles',
  'runtime.profileSave',
  'runtime.profileDelete',
  'runtime.historySession',
  'runtime.historyEvents',
  'runtime.historyUpdate',
  'runtime.historyDeletePreview',
  'runtime.historyDelete',
  'runtime.historyRegenerateTitle',
  'runtime.historyRetry',
  'runtime.new',
  'runtime.handoffPreview',
  'runtime.handoffCreate',
  'runtime.handoffStatus',
  'runtime.handoffCancel',
  'runtime.prompt',
  'runtime.cancel',
  'runtime.end',
  'runtime.resume',
  'runtime.configure',
  'runtime.recover',
  'runtime.bind',
  'runtime.permission',
  'runtime.watcher',
  'runtime.notify',
  'runtime.materialChange',
  'runtime.timeline'
] as const

export const PI_CAP_METHODS = [
  'runtime.piImage'
] as const

export const TASK_EXECUTION_CAP_METHODS = [
  'runtime.workflowCutover',
  'runtime.taskPreparation',
  'runtime.taskExecution',
  'runtime.taskExecutionPlan',
  'runtime.workflow.templates',
  'runtime.workflow.preview',
  'runtime.workflow.start',
  'runtime.workflow.snapshot',
  'runtime.workflow.requirementPredecessor',
  'runtime.workflow.events',
  'runtime.workflow.stop',
  'runtime.workflow.previewRevision',
  'runtime.workflow.acceptRevision',
  'runtime.workflow.cancelRevision',
  'runtime.workflow.revisionStatus',
  'runtime.workflow.inspectWorkspaceRecovery',
  'runtime.workflow.readArtifact',
  'runtime.workflow.readRecoveryArtifact',
  'runtime.workflow.resolveMaterialOwner',
  'runtime.workflow.isManagedOrigin'
] as const

export const TEAM_CAP_METHODS = [
  'runtime.cruxProgress'
] as const

export const KNOWLEDGE_CAP_METHODS = [
  'runtime.knowledge'
] as const

export const JIRA_WORKSPACE_METHODS = [
  'jira.workspace.browseProjects',
  'jira.workspace.browseIssues',
  'jira.workspace.browseIssue',
  'jira.workspace.browseCapabilities',
  'jira.workspace.context',
  'jira.workspace.projects',
  'jira.workspace.selectProject',
  'jira.workspace.snapshot',
  'jira.workspace.discover',
  'jira.workspace.bindAccount',
  'jira.workspace.savePlan',
  'jira.workspace.planState',
  'jira.workspace.catchUp',
  'jira.workspace.previewApi',
  'jira.workspace.previewCsv',
  'jira.workspace.startImport',
  'jira.workspace.history',
  'jira.workspace.jobDetail',
  'jira.workspace.cancel',
  'jira.workspace.resume',
  'jira.workspace.rollback',
  'jira.workspace.resolveConflict',
  'jira.workspace.reconcile',
  'jira.workspace.localTasks',
  'jira.workspace.receiver',
  'jira.workspace.cancelRead'
] as const

export const EXTERNAL_WORK_METHODS = [
  'external.work.capabilities',
  'external.work.projects',
  'external.work.metadata',
  'external.work.listItems',
  'external.work.getItem',
  'external.work.listActions',
  'external.work.readAttachment',
  'external.work.resolveLink',
  'external.work.executeAction',
  'external.work.addComment'
] as const

export const JENKINS_WORKSPACE_METHODS = [
  'jenkins.workspace.deliveryRead',
  'jenkins.workspace.deliveryTrigger',
] as const

export const GITLAB_WORKSPACE_METHODS = [
  'gitlab.workspace.deliveryRead',
  'gitlab.workspace.deliveryWrite',
  'gitlab.workspace.authorizeWrites',
  'gitlab.workspace.snapshot',
  'gitlab.workspace.projects',
  'gitlab.workspace.members',
  'gitlab.workspace.inspect',
  'gitlab.workspace.linkAccount',
  'gitlab.workspace.unlinkAccount',
  'gitlab.workspace.savePlan',
  'gitlab.workspace.setPlanState',
  'gitlab.workspace.previewImport',
  'gitlab.workspace.startImport',
  'gitlab.workspace.catchUp',
  'gitlab.workspace.jobs',
  'gitlab.workspace.cancelJob',
  'gitlab.workspace.reconcileJob',
  'gitlab.workspace.resolveConflict',
  'gitlab.workspace.recoverHook',
  'gitlab.workspace.createIssue',
  'gitlab.workspace.addComment',
  'gitlab.workspace.issueDetail',
  'gitlab.workspace.localTasks'
] as const

export const INTEGRATIONS_CAP_METHODS = [
  'integration.execute',
  ...JIRA_WORKSPACE_METHODS,
  ...EXTERNAL_WORK_METHODS,
  ...GITLAB_WORKSPACE_METHODS,
  ...JENKINS_WORKSPACE_METHODS
] as const

export const DINGTALK_WORKSPACE_METHODS = [
  'dingtalk.workspace.snapshot',
  'dingtalk.workspace.saveApp',
  'dingtalk.workspace.verifyApp',
  'dingtalk.workspace.revokeApp',
  'dingtalk.workspace.authorizeAccount',
  'dingtalk.workspace.claimAccount',
  'dingtalk.workspace.unlinkAccount',
  'dingtalk.workspace.saveAssistant',
  'dingtalk.workspace.setAssistant',
  'dingtalk.workspace.retryAssistant',
  'dingtalk.workspace.setNotifications',
  'dingtalk.workspace.previewNotification',
  'dingtalk.workspace.sendNotification',
  'dingtalk.workspace.deliveries',
  'dingtalk.workspace.reconcileDelivery',
  'dingtalk.workspace.inbox',
  'dingtalk.workspace.execute',
  'dingtalk.workspace.queryExecution',
  'dingtalk.workspace.cancelExecution'
] as const

export const FEISHU_WORKSPACE_METHODS = [
  'feishu.workspace.snapshot',
  'feishu.workspace.connectOrganization',
  'feishu.workspace.beginRegistration',
  'feishu.workspace.registrationStatus',
  'feishu.workspace.cancelRegistration',
  'feishu.workspace.configure',
  'feishu.workspace.retry',
  'feishu.workspace.disconnect',
  'feishu.workspace.chats',
  'feishu.workspace.reconcile',
  'feishu.workspace.beginAccount',
  'feishu.workspace.accountStatus',
  'feishu.workspace.cancelAccount',
  'feishu.workspace.unlinkAccount'
] as const

export const IM_PROVIDER_CAP_METHODS = [...DINGTALK_WORKSPACE_METHODS, ...FEISHU_WORKSPACE_METHODS] as const

export const BOT_CAP_METHODS = [
  'bot.profile.list',
  'bot.profile.get',
  'bot.profile.upsert',
  'bot.profile.toggle',
  'bot.route.list',
  'bot.route.upsert',
  'bot.route.adopt',
  'bot.route.release',
  'bot.schedule.list',
  'bot.schedule.upsert',
  'bot.schedule.delete',
  'bot.schedule.trigger',
  'bot.needsYou.list',
  'bot.needsYou.create',
  'bot.approval.respond',
  'bot.audit.list',
  'bot.run.cancel',
  'bot.relay.status',
  'bot.relay.issueToken',
  'bot.relay.revoke',
  'bot.assistant.snapshot',
  'bot.assistant.adoptThread',
  'bot.assistant.takeOverThread',
  'bot.assistant.toggleDailyBrief',
  'bot.assistant.dismissBriefItem',
  'bot.assistant.createWatch',
  'bot.assistant.cancelWatch',
  'bot.assistant.recordDesktopActivity',
  'bot.assistant.setImMirror',
  'bot.preflight.list',
  'bot.preflight.start',
  'bot.preflight.refresh',
  'bot.preflight.adopt',
  'bot.preflight.discard',
  'bot.preflight.cancel'
] as const

export const IM_CHANNELS_CAP_METHODS = [
  ...IM_PROVIDER_CAP_METHODS,
  ...BOT_CAP_METHODS
] as const

export const MOBILE_GATEWAY_CAP_METHODS = [
  'mobile.gateway.status',
  'mobile.gateway.configure',
  'mobile.gateway.pair.create',
  'mobile.gateway.pair.cancel',
  'mobile.gateway.pair.approve',
  'mobile.gateway.pair.reject',
  'mobile.gateway.devices.list',
  'mobile.gateway.devices.revoke',
  'mobile.gateway.devices.revokeAll'
] as const

export const MOBILE_GATEWAY_MUTATING_METHOD_NAMES = [
  'mobile.gateway.configure',
  'mobile.gateway.pair.create',
  'mobile.gateway.pair.cancel',
  'mobile.gateway.pair.approve',
  'mobile.gateway.pair.reject',
  'mobile.gateway.devices.revoke',
  'mobile.gateway.devices.revokeAll'
] as const

export const PROVIDER_READ_METHOD_NAMES = [
  'jenkins.workspace.deliveryRead',
  'external.work.capabilities',
  'external.work.projects',
  'external.work.metadata',
  'external.work.listItems',
  'external.work.getItem',
  'external.work.listActions',
  'external.work.readAttachment',
  'external.work.resolveLink',
  'gitlab.workspace.deliveryRead',
  'gitlab.workspace.snapshot',
  'gitlab.workspace.projects',
  'gitlab.workspace.members',
  'gitlab.workspace.inspect',
  'gitlab.workspace.previewImport',
  'gitlab.workspace.jobs',
  'gitlab.workspace.issueDetail',
  'gitlab.workspace.localTasks',
  'gitlab.workspace.authorizeWrites',
  'dingtalk.workspace.snapshot',
  'dingtalk.workspace.deliveries',
  'dingtalk.workspace.inbox',
  'dingtalk.workspace.queryExecution',
  'dingtalk.workspace.authorizeAccount'
] as const

export const PROVIDER_MUTATING_METHOD_NAMES = [
  'jenkins.workspace.deliveryTrigger',
  'jira.workspace.selectProject',
  'jira.workspace.bindAccount',
  'jira.workspace.savePlan',
  'jira.workspace.planState',
  'jira.workspace.catchUp',
  'jira.workspace.startImport',
  'jira.workspace.cancel',
  'jira.workspace.resume',
  'jira.workspace.rollback',
  'jira.workspace.resolveConflict',
  'jira.workspace.reconcile',
  'jira.workspace.receiver',
  'external.work.executeAction',
  'external.work.addComment',
  'gitlab.workspace.authorizeWrites',
  'gitlab.workspace.linkAccount',
  'gitlab.workspace.unlinkAccount',
  'gitlab.workspace.savePlan',
  'gitlab.workspace.setPlanState',
  'gitlab.workspace.startImport',
  'gitlab.workspace.catchUp',
  'gitlab.workspace.cancelJob',
  'gitlab.workspace.reconcileJob',
  'gitlab.workspace.resolveConflict',
  'gitlab.workspace.recoverHook',
  'gitlab.workspace.createIssue',
  'gitlab.workspace.addComment',
  'gitlab.workspace.deliveryWrite',
  'dingtalk.workspace.saveApp',
  'dingtalk.workspace.verifyApp',
  'dingtalk.workspace.revokeApp',
  'dingtalk.workspace.authorizeAccount',
  'dingtalk.workspace.claimAccount',
  'dingtalk.workspace.unlinkAccount',
  'dingtalk.workspace.saveAssistant',
  'dingtalk.workspace.setAssistant',
  'dingtalk.workspace.retryAssistant',
  'dingtalk.workspace.setNotifications',
  'dingtalk.workspace.previewNotification',
  'dingtalk.workspace.sendNotification',
  'dingtalk.workspace.reconcileDelivery',
  'dingtalk.workspace.execute',
  'dingtalk.workspace.cancelExecution',
  'feishu.workspace.connectOrganization',
  'feishu.workspace.configure',
  'feishu.workspace.retry',
  'feishu.workspace.disconnect',
  'feishu.workspace.unlinkAccount',
  'feishu.workspace.reconcile'
] as const

export const BOT_MUTATING_METHOD_NAMES = [
  'bot.profile.upsert',
  'bot.profile.toggle',
  'bot.route.upsert',
  'bot.route.adopt',
  'bot.route.release',
  'bot.schedule.upsert',
  'bot.schedule.delete',
  'bot.schedule.trigger',
  'bot.needsYou.create',
  'bot.approval.respond',
  'bot.run.cancel',
  'bot.relay.issueToken',
  'bot.relay.revoke',
  'bot.assistant.adoptThread',
  'bot.assistant.takeOverThread',
  'bot.assistant.toggleDailyBrief',
  'bot.assistant.dismissBriefItem',
  'bot.assistant.createWatch',
  'bot.assistant.cancelWatch',
  'bot.assistant.setImMirror',
  'bot.preflight.start',
  'bot.preflight.adopt',
  'bot.preflight.discard',
  'bot.preflight.cancel'
] as const

export const RUNTIME_MUTATING_METHOD_NAMES = [
  'runtime.collaborationStart',
  'runtime.collaborationControl',
  'runtime.taskPlanningLaunch',
  'runtime.taskPlanningStop',
  'runtime.workflowCutover',
  'runtime.taskPreparation',
  'runtime.taskExecution',
  'runtime.privateSend',
  'runtime.privateCancel',
  'runtime.privateEnd',
  'runtime.privateRespond',
  'runtime.privateConfigure',
  'runtime.privateRecoverModel',
  'runtime.workcopyUse',
  'runtime.workcopyCleanup',
  'runtime.knowledge',
  'runtime.conversationAttachmentStage',
  'runtime.conversationAttachmentRelease',
  'runtime.conversationCreate',
  'runtime.conversationApply',
  'runtime.conversationWorkTaskDraftStart',
  'runtime.new',
  'runtime.handoffCreate',
  'runtime.handoffCancel',
  'runtime.prompt',
  'runtime.cancel',
  'runtime.end',
  'runtime.resume',
  'runtime.configure',
  'runtime.recover',
  'runtime.bind',
  'runtime.permission',
  'runtime.profileSave',
  'runtime.profileDelete',
  'runtime.historyUpdate',
  'runtime.historyRetry',
  'runtime.historyDelete',
  'runtime.historyRegenerateTitle',
  'runtime.setup',
  'runtime.probe',
  'runtime.workflow.preview',
  'runtime.workflow.start',
  'runtime.workflow.stop',
  'runtime.workflow.previewRevision',
  'runtime.workflow.acceptRevision',
  'runtime.workflow.cancelRevision'
] as const

export const KERNEL_MUTATING_METHOD_NAMES = [
  'native.prepare',
  'native.settings.write',
  'integration.execute',
  'daemon.preferences.set',
  'daemon.startup.reconcile',
  'daemon.stop',
  'daemon.lifecycle.admit',
  'daemon.workcopyRecovery',
  'workspace.grant',
  'workspace.revoke',
  'jobs.enqueue',
  'jobs.cancel'
] as const

export const ALL_DAEMON_METHODS = [
  ...NATIVE_STATE_METHOD_NAMES,
  ...RUNTIME_KERNEL_METHODS,
  ...CONVERSATION_CAP_METHODS,
  ...ACP_CAP_METHODS,
  ...PI_CAP_METHODS,
  ...TASK_EXECUTION_CAP_METHODS,
  ...TEAM_CAP_METHODS,
  ...KNOWLEDGE_CAP_METHODS,
  ...INTEGRATIONS_CAP_METHODS,
  ...IM_CHANNELS_CAP_METHODS,
  ...MOBILE_GATEWAY_CAP_METHODS,
  'provider.read.cancel',
  ...KERNEL_CONTROL_PLANE_METHODS
] as const

export const ALL_MUTATING_DAEMON_METHODS: ReadonlySet<string> = new Set([
  ...KERNEL_MUTATING_METHOD_NAMES,
  ...RUNTIME_MUTATING_METHOD_NAMES,
  ...PROVIDER_MUTATING_METHOD_NAMES,
  ...BOT_MUTATING_METHOD_NAMES,
  ...MOBILE_GATEWAY_MUTATING_METHOD_NAMES
])

export const CONTROL_DAEMON_METHODS: ReadonlySet<string> = new Set([
  'runtime.privateCancel',
  'runtime.privateEnd',
  'runtime.privateRespond',
  'runtime.workcopyCleanup',
  'daemon.status',
  'daemon.stop',
  'daemon.lifecycle.admit',
  'daemon.lifecycle.resolve',
  'daemon.workcopyRecovery',
  'daemon.resourceTier',
  'workspace.get',
  'provider.read.cancel',
  'jobs.cancel',
  'runtime.cancel',
  'runtime.end',
  'runtime.handoffCancel',
  'runtime.permission',
  'runtime.workflow.stop',
  'runtime.workflow.cancelRevision',
  'jira.workspace.cancelRead',
  'jira.workspace.cancel',
  'gitlab.workspace.cancelJob',
  'dingtalk.workspace.cancelExecution',
  'bot.run.cancel',
  'bot.relay.revoke',
  'bot.approval.respond',
  'bot.assistant.takeOverThread',
  'bot.assistant.cancelWatch',
  'bot.preflight.cancel',
  'mobile.gateway.devices.revoke',
  'mobile.gateway.devices.revokeAll'
])

export const RUNTIME_WIRE_METHODS: ReadonlySet<string> = new Set([
  'runtime.workcopyUse',
  'runtime.workcopyCleanup',
  'runtime.events',
  ...CONVERSATION_CAP_METHODS,
  ...ACP_CAP_METHODS,
  ...PI_CAP_METHODS,
  ...TASK_EXECUTION_CAP_METHODS,
  ...TEAM_CAP_METHODS,
  ...KNOWLEDGE_CAP_METHODS,
  ...INTEGRATIONS_CAP_METHODS,
  ...IM_PROVIDER_CAP_METHODS
])

export const RUNTIME_BODY_METHOD_NAMES = [
  ...KERNEL_BODY_METHODS,
  ...CONVERSATION_CAP_METHODS,
  ...ACP_CAP_METHODS,
  ...PI_CAP_METHODS,
  ...TASK_EXECUTION_CAP_METHODS,
  ...TEAM_CAP_METHODS,
  ...KNOWLEDGE_CAP_METHODS
] as const

export const RUNTIME_METHOD_SET: ReadonlySet<string> = new Set([...RUNTIME_CONTROL_METHOD_NAMES, ...RUNTIME_BODY_METHOD_NAMES])

export const PROVIDER_METHOD_SET: ReadonlySet<string> = new Set([
  ...INTEGRATIONS_CAP_METHODS.filter((m) => m !== 'integration.execute'),
  ...IM_PROVIDER_CAP_METHODS
])

export const BOT_METHOD_SET: ReadonlySet<string> = new Set(BOT_CAP_METHODS)
export const BOT_MUTATING_SET: ReadonlySet<string> = new Set(BOT_MUTATING_METHOD_NAMES)
export const MOBILE_GATEWAY_METHOD_SET: ReadonlySet<string> = new Set(MOBILE_GATEWAY_CAP_METHODS)
export const MOBILE_GATEWAY_MUTATING_SET: ReadonlySet<string> = new Set(MOBILE_GATEWAY_MUTATING_METHOD_NAMES)
export const CONVERSATION_METHOD_SET: ReadonlySet<string> = new Set(CONVERSATION_CAP_METHODS)
export const NATIVE_STATE_METHOD_SET: ReadonlySet<string> = new Set(NATIVE_STATE_METHOD_NAMES)
export const DOMAIN_HANDLED_METHOD_SET: ReadonlySet<string> = new Set([
  ...NATIVE_STATE_METHOD_NAMES,
  ...RUNTIME_METHOD_SET,
  ...PROVIDER_METHOD_SET,
  ...BOT_METHOD_SET,
  ...MOBILE_GATEWAY_METHOD_SET,
  'integration.execute',
  'provider.read.cancel'
])

const capabilityMethods = {
  conversation: CONVERSATION_CAP_METHODS,
  acp: ACP_CAP_METHODS,
  'task-execution': TASK_EXECUTION_CAP_METHODS,
  integrations: INTEGRATIONS_CAP_METHODS,
  'im-channels': IM_CHANNELS_CAP_METHODS,
  'mobile-gateway': MOBILE_GATEWAY_CAP_METHODS,
  team: TEAM_CAP_METHODS,
  knowledge: KNOWLEDGE_CAP_METHODS,
  pi: PI_CAP_METHODS
} as const
export type DaemonCapabilityId = keyof typeof capabilityMethods
export const DAEMON_CAPABILITY_IDS = Object.freeze(Object.keys(capabilityMethods) as DaemonCapabilityId[])

const METHOD_TO_CAPABILITY = new Map<string, DaemonCapabilityId>()
for (const id of DAEMON_CAPABILITY_IDS) {
  for (const method of capabilityMethods[id]) {
    if (METHOD_TO_CAPABILITY.has(method)) throw new Error(`Duplicate capability method: ${method}`)
    METHOD_TO_CAPABILITY.set(method, id)
  }
}

export function capabilityForDaemonMethod(method: string): DaemonCapabilityId | null {
  return METHOD_TO_CAPABILITY.get(method) ?? null
}

export const JIRA_ROLLBACK_METHOD = 'jira.workspace.rollback' as const

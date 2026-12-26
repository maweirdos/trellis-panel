/**
 * IPC 注册总装：主进程唯一的 ipcMain 入口（决策 TPD-004）。
 * index.ts 在 app.whenReady 后调用 registerIpc(deps)，其余任何模块不得直接触碰 ipcMain。
 *
 * 架构分层：
 * - 核心高耦合 / 含 ipcMain.on / 启动即需事件订阅或返回值互引的域保持同步注册；
 * - 其余低频、重型、纯 handle 业务域统一经 lazy-ipc 按需动态 import() 注册，
 *   由 Rollup 自动拆出独立动态 chunk，压降首屏加载体积与 V8 初始堆。
 */
import { app, session } from 'electron'
import { profileRoot } from '@main/platform/storage-paths'
import { appRuntime, createTaskApplicationService } from '@main/services/app-runtime'
import type { CruxCodeResourceService } from '@main/services/crux/code-resources'
import type { CruxTaskProgressService } from '@main/services/crux/task-progress'
import type { CruxTaskWorkspaceService } from '@main/services/crux/task-workspace'
import { prewarmDaemonIntent } from '@main/services/daemon-client/manager'
import { ownedDirectory } from '@main/services/private-conversations/files'
import type { PrivateConversations } from '@main/services/private-conversations/service'
import { getGuiResourceTier } from '@main/services/resource-governor'
import { getProjectGeneration, getProjectRoot } from '@main/state'
import type { TaskOutputReply, TaskOutputNativeInput } from '@shared/crux-task-outputs'
import { ipcInvoke } from '@shared/ipc-channels'
import { ipcFail, IpcErrorCode } from '@shared/ipc-errors'
import { registerAppRuntimeIpc } from './app-runtime'
import { registerDaemonIpc } from './daemon'
import { registerDaemonQuitIpc } from './daemon-quit'
import type { WindowDeps } from './deps'
import {
  collectChannels,
  ensureLazyDomainLoaded,
  registerLazyAsyncCleanup,
  registerLazyIpc,
  registerLazySyncCleanup,
  trackLazyCleanupLoad
} from './lazy-ipc'
import { registerProjectIpc } from './project'
import { handle } from './registry'
import { registerTrayIpc } from './tray'
import { registerWindowIpc } from './window'

function excludeChannels(all: readonly string[], excluded: readonly string[]): string[] {
  const skip = new Set(excluded)
  return all.filter((channel) => !skip.has(channel))
}

export function registerIpc(deps: WindowDeps): void {
  /* ---------------- 核心同步注册域（高耦合 / ipcMain.on / 启动即需订阅或互引） ---------------- */

  registerDaemonIpc(deps)
  registerDaemonQuitIpc()
  registerWindowIpc(deps)
  registerTrayIpc(deps)
  registerProjectIpc(deps)

  const loadCreationsService = () => {
    const pending = import('@main/services/creations').then((mod) => {
      registerLazyAsyncCleanup('creations', mod.closeCreationService)
      return mod
    })
    trackLazyCleanupLoad('creations', pending)
    return pending
  }

  let codeResources: CruxCodeResourceService | null = null
  const cruxCodeResourcesLazy = registerLazyIpc(
    'crux-code-resources',
    collectChannels(ipcInvoke.cruxResources),
    () => import('./crux-code-resources'),
    (mod) => { codeResources = mod.registerCruxCodeResourcesIpc() }
  )
  const ensureCodeResources = async (): Promise<CruxCodeResourceService> => {
    await cruxCodeResourcesLazy.ensureLoaded()
    if (!codeResources) throw new Error('crux code resources service failed to initialize')
    return codeResources
  }

  let taskWorkspace: CruxTaskWorkspaceService | null = null
  const cruxWorkLazy = registerLazyIpc(
    'crux-work',
    collectChannels(ipcInvoke.cruxWork),
    () => import('./crux-work'),
    (mod) => {
      taskWorkspace = mod.registerCruxWorkIpc({
        getProjectRoot,
        getProjectGeneration,
        getMain: deps.getMain,
        creationReferences: async (query) => (await loadCreationsService()).taskCreationReferences(query),
        creationFiles: async (query, references) => (await loadCreationsService()).taskCreationFiles(query, references),
        taskCodeResource: async (query) => (await ensureCodeResources()).taskForPreparation(query.workspaceKey, query.taskId)
      })
    }
  )
  const ensureTaskWorkspace = async (): Promise<CruxTaskWorkspaceService> => {
    await cruxWorkLazy.ensureLoaded()
    if (!taskWorkspace) throw new Error('crux task workspace service failed to initialize')
    return taskWorkspace
  }

  let taskProgress: CruxTaskProgressService | null = null
  const cruxProgressLazy = registerLazyIpc(
    'crux-progress',
    collectChannels(ipcInvoke.cruxProgress),
    () => import('./crux-progress'),
    (mod) => { taskProgress = mod.registerCruxProgressIpc(deps.getMain) }
  )
  const ensureTaskProgress = async (): Promise<CruxTaskProgressService> => {
    await cruxProgressLazy.ensureLoaded()
    if (!taskProgress) throw new Error('crux task progress service failed to initialize')
    return taskProgress
  }

  registerAppRuntimeIpc(
    deps,
    createTaskApplicationService({
      runtime: appRuntime,
      resolveTaskContext: async (query, expected) => (await ensureTaskWorkspace()).resolveContext(query, expected)
    })
  )
  registerLazyIpc(
    'task-remote-runtime',
    [ipcInvoke.appRuntime.taskRemote],
    () => import('./task-remote-runtime'),
    mod => mod.registerTaskRemoteRuntime(deps, async (query, expected) =>
      (await ensureTaskWorkspace()).resolveContext(query, expected))
  )

  let privateConversations: PrivateConversations | null = null
  let privateConversationErrorCtor: (new (...args: never[]) => Error & { code: IpcErrorCode }) | null = null
  const privateConversationsLazy = registerLazyIpc(
    'private-conversations',
    [
      ...collectChannels(ipcInvoke.privateConversations),
      ...collectChannels(ipcInvoke.taskPlanning),
      ...collectChannels(ipcInvoke.designWorkspace),
      ipcInvoke.conversation.workTaskAction,
      ipcInvoke.conversation.personalPreferences
    ],
    async () => {
      const pending = Promise.all([
        import('./private-conversations'),
        import('@main/services/private-conversations/service')
      ])
      trackLazyCleanupLoad('private-conversations', pending)
      const [ipcMod, serviceMod] = await pending
      privateConversationErrorCtor = serviceMod.ConversationError
      return ipcMod
    },
    (mod) => {
      privateConversations = mod.registerPrivateConversationsIpc(deps)
      registerLazySyncCleanup('private-conversations', () => privateConversations?.dispose())
    }
  )
  const ensurePrivateConversations = async (): Promise<PrivateConversations> => {
    await privateConversationsLazy.ensureLoaded()
    if (!privateConversations) throw new Error('Private conversations service failed to initialize')
    return privateConversations
  }

  registerLazyIpc(
    'pi-web-preview',
    [
      ipcInvoke.acp.piWebPreviewOpen,
      ipcInvoke.acp.piWebPreviewStatus,
      ipcInvoke.acp.piWebPreviewClose,
      ipcInvoke.acp.piWebPreviewOpenExternal
    ],
    async () => {
      const [ipcMod, acpClientMod] = await Promise.all([
        import('./pi-web-preview'),
        import('@main/services/daemon-client/acp')
      ])
      return { ipcMod, getAcpHistorySession: acpClientMod.getAcpHistorySession }
    },
    ({ ipcMod, getAcpHistorySession }) => {
      ipcMod.registerPiWebPreviewIpc({
        getProject: (sessionId) => sessionId?.startsWith('acp-private-') && privateConversations
          ? privateConversations.previewProject(sessionId)
          : { root: getProjectRoot(), generation: getProjectGeneration() },
        readSession: async (root, sessionId) => {
          try {
            return sessionId.startsWith('acp-private-')
              ? await (await ensurePrivateConversations()).previewSession(root, sessionId)
              : await getAcpHistorySession(root, sessionId)
          } catch (error) {
            const code = privateConversationErrorCtor && error instanceof privateConversationErrorCtor
              ? error.code
              : IpcErrorCode.Io
            return ipcFail(code, error instanceof Error ? error.message : '无法核对预览来源')
          }
        }
      })
    }
  )

  handle(ipcInvoke.resource.prewarmIntent, async (_event, rawIntent: unknown) => {
    if (typeof rawIntent !== 'string' || rawIntent.length === 0 || rawIntent.length > 64) {
      return { ok: false, skipped: true }
    }
    const tier = getGuiResourceTier()
    if (tier === 'background' || tier === 'pressure') {
      return { ok: true, skipped: true }
    }
    try {
      if (rawIntent === 'conversation.compose') {
        const { prewarmConversationWorkspace } = await import('@main/services/daemon-client/runtime')
        const targetRoot = getProjectRoot() || ownedDirectory(profileRoot(app), 'conversation-v2-workspace')
        void prewarmConversationWorkspace(targetRoot)
        void prewarmDaemonIntent('conversation.compose')
        return { ok: true }
      }
      if (rawIntent === 'diff.open') {
        void ensureLazyDomainLoaded('documents')
        return { ok: true }
      }
      if (rawIntent === 'whiteboard.open') {
        void ensureLazyDomainLoaded('whiteboard-v2')
        return { ok: true }
      }
      if (rawIntent === 'settings.integrations') {
        void ensureLazyDomainLoaded('integrations')
        void prewarmDaemonIntent('settings.integrations')
        return { ok: true }
      }
      if (rawIntent === 'knowledge.open') {
        void ensureLazyDomainLoaded('knowledge-access')
        void prewarmDaemonIntent('knowledge.open')
        return { ok: true }
      }
      return { ok: true, skipped: true }
    } catch {
      return { ok: false, skipped: true }
    }
  })

  /* ---------------- 按需动态懒加载业务域（全部使用字面量 import() 路径） ---------------- */

  const docsLazy = registerLazyIpc(
    'docs',
    collectChannels(ipcInvoke.doc),
    async () => {
      const pending = Promise.all([import('./docs'), import('@main/services/documents/diff-service')])
      trackLazyCleanupLoad('diff-worker', pending)
      const [ipcMod, diffMod] = await pending
      registerLazySyncCleanup('diff-worker', diffMod.stopDiffWorker)
      return ipcMod
    },
    (mod) => mod.registerDocsIpc(deps)
  )

  registerLazyIpc(
    'documents',
    collectChannels(ipcInvoke.document),
    async () => {
      const pending = Promise.all([
        docsLazy.ensureLoaded(),
        import('./documents'),
        import('@main/services/documents/diff-service')
      ])
      trackLazyCleanupLoad('diff-worker', pending)
      const [, ipcMod, diffMod] = await pending
      registerLazySyncCleanup('diff-worker', diffMod.stopDiffWorker)
      return ipcMod
    },
    (mod) => mod.registerDocumentsIpc()
  )

  registerLazyIpc(
    'observability',
    collectChannels(ipcInvoke.observation),
    async () => {
      const pending = Promise.all([import('./observability'), import('@main/services/observability')])
      trackLazyCleanupLoad('observation', pending)
      const [ipcMod, obsMod] = await pending
      registerLazySyncCleanup('observation', obsMod.stopObservationWorker)
      return ipcMod
    },
    (mod) => mod.registerObservationIpc()
  )

  registerLazyIpc(
    'tasks',
    excludeChannels(collectChannels(ipcInvoke.task), [ipcInvoke.task.createFromPlan]),
    () => import('./tasks'),
    (mod) => mod.registerTasksIpc()
  )

  registerLazyIpc(
    'task-conversations',
    collectChannels(ipcInvoke.taskConversations),
    async () => {
      const pending = import('./task-conversations')
      trackLazyCleanupLoad('task-conversations', pending)
      const mod = await pending
      registerLazySyncCleanup('task-conversations', mod.closeTaskConversations)
      return mod
    },
    (mod) => mod.registerTaskConversationsIpc(deps)
  )

  registerLazyIpc(
    'todo',
    collectChannels(ipcInvoke.todo),
    () => import('./todo'),
    (mod) => mod.registerTodoIpc()
  )

  registerLazyIpc(
    'crux',
    collectChannels(ipcInvoke.crux),
    () => import('./crux'),
    (mod) => mod.registerCruxIpc()
  )

  registerLazyIpc(
    'team-content',
    collectChannels(ipcInvoke.teamContent),
    () => import('./team-content'),
    (mod) => mod.registerTeamContentIpc()
  )

  registerLazyIpc(
    'crux-task-materials',
    collectChannels(ipcInvoke.cruxMaterials),
    () => import('./crux-task-materials'),
    (mod) => mod.registerCruxTaskMaterialsIpc()
  )

  registerLazyIpc(
    'crux-governance',
    collectChannels(ipcInvoke.cruxGovernance),
    () => import('./crux-governance'),
    (mod) => mod.registerCruxGovernanceIpc(ipcInvoke.cruxGovernance, deps.getMain)
  )

  registerLazyIpc(
    'trellis-migration',
    collectChannels(ipcInvoke.trellisMigration),
    () => import('./trellis-migration'),
    (mod) => mod.registerTrellisMigrationIpc(deps.getMain)
  )

  registerLazyIpc(
    'product-task-entry',
    collectChannels(ipcInvoke.productTask),
    async () => {
      const [workspace, mod] = await Promise.all([ensureTaskWorkspace(), import('./product-task-entry')])
      return { workspace, mod }
    },
    ({ workspace, mod }) => { mod.registerProductTaskEntryIpc(workspace, deps.getMain) }
  )

  registerLazyIpc(
    'crux-task-outputs',
    collectChannels(ipcInvoke.taskOutputs),
    async () => {
      const [workspace, progress, progressMod, mod] = await Promise.all([
        ensureTaskWorkspace(),
        ensureTaskProgress(),
        import('@main/services/crux/task-progress'),
        import('./crux-task-outputs')
      ])
      return { workspace, progress, taskProgressNativeCall: progressMod.taskProgressNativeCall, mod }
    },
    ({ workspace, progress, taskProgressNativeCall, mod }) => {
      mod.registerCruxTaskOutputsIpc({
        getMain: deps.getMain,
        channels: ipcInvoke.taskOutputs,
        resolveContext: (query, expected) => workspace.resolveOutputContext(query, expected),
        captureOriginalPin: (query) => progress.captureOriginalPin(query),
        call: <T>(input: TaskOutputNativeInput) => taskProgressNativeCall<TaskOutputReply<T>>(input)
      })
    }
  )

  registerLazyIpc(
    'creations',
    collectChannels(ipcInvoke.creations),
    async () => {
      const [ipcMod] = await Promise.all([import('./creations'), loadCreationsService()])
      return ipcMod
    },
    (mod) => mod.registerCreationsIpc()
  )

  registerLazyIpc(
    'whiteboard-v2',
    collectChannels(ipcInvoke.whiteboardV2),
    async () => {
      const [ipcMod] = await Promise.all([import('./whiteboard-v2'), loadCreationsService()])
      return ipcMod
    },
    (mod) => mod.registerWhiteboardV2Ipc()
  )

  const openArtifactLazy = registerLazyIpc(
    'open-artifact',
    collectChannels(ipcInvoke.openArtifact),
    async () => {
      const pending = Promise.all([
        import('./open-artifact'),
        import('@main/services/open-artifact/service')
      ])
      trackLazyCleanupLoad('open-artifact', pending)
      const [ipcMod, serviceMod] = await pending
      registerLazyAsyncCleanup('open-artifact', serviceMod.disposeOpenArtifactService)
      return ipcMod
    },
    (mod) => mod.registerOpenArtifactIpc()
  )

  registerLazyIpc(
    'files',
    [
      ...collectChannels(ipcInvoke.fs),
      ipcInvoke.spec.backlinks,
      ...collectChannels(ipcInvoke.docs),
      ...collectChannels(ipcInvoke.shell),
      ipcInvoke.util.clipboard
    ],
    () => import('./files'),
    (mod) => mod.registerFilesIpc()
  )

  registerLazyIpc(
    'git',
    collectChannels(ipcInvoke.git),
    () => import('./git'),
    (mod) => mod.registerGitIpc()
  )

  registerLazyIpc(
    'devtools',
    collectChannels(ipcInvoke.devtools),
    () => import('./devtools'),
    (mod) => mod.registerDevtoolsIpc(deps)
  )

  registerLazyIpc(
    'git-workspace',
    collectChannels(ipcInvoke.gitWorkspace),
    () => import('./git-workspace'),
    (mod) => mod.registerGitWorkspaceIpc({
      ...deps,
      resolveTaskContext: async (query, expected) => (await ensureTaskWorkspace()).resolveContext(query, expected)
    })
  )

  registerLazyIpc(
    'report',
    [ipcInvoke.analytics.get, ...collectChannels(ipcInvoke.report)],
    () => import('./report'),
    (mod) => mod.registerReportIpc()
  )

  registerLazyIpc(
    'channels',
    collectChannels(ipcInvoke.channel),
    () => import('./channels'),
    (mod) => mod.registerChannelsIpc()
  )

  registerLazyIpc(
    'studio',
    collectChannels(ipcInvoke.studio),
    () => import('./studio'),
    (mod) => mod.registerStudioIpc()
  )

  registerLazyIpc(
    'knowledge',
    [...collectChannels(ipcInvoke.kb), ...collectChannels(ipcInvoke.kbmcp)],
    async () => {
      const pending = Promise.all([import('./knowledge'), import('@main/services/knowledge-browse-service')])
      trackLazyCleanupLoad('knowledge-browse', pending)
      const [ipcMod, browseMod] = await pending
      registerLazySyncCleanup('knowledge-browse', browseMod.stopKnowledgeBrowseWorker)
      return ipcMod
    },
    (mod) => mod.registerKnowledgeIpc()
  )

  registerLazyIpc(
    'kb-v2',
    collectChannels(ipcInvoke.kbV2),
    async () => {
      const pending = import('./kb-v2')
      trackLazyCleanupLoad('kb-v2', pending)
      const mod = await pending
      registerLazySyncCleanup('kb-v2', mod.closeKbV2Ipc)
      return mod
    },
    (mod) => mod.registerKbV2Ipc()
  )

  const knowledgeAccessLazy = registerLazyIpc(
    'knowledge-access',
    collectChannels(ipcInvoke.knowledgeAccess),
    () => import('./knowledge-access'),
    (mod) => mod.registerKnowledgeAccessIpc()
  )

  registerLazyIpc(
    'weknora',
    collectChannels(ipcInvoke.weknora),
    async () => {
      await knowledgeAccessLazy.ensureLoaded()
      return import('./weknora')
    },
    (mod) => mod.registerWeknoraIpc()
  )

  registerLazyIpc(
    'gateway',
    collectChannels(ipcInvoke.gateway),
    async () => {
      await knowledgeAccessLazy.ensureLoaded()
      return import('./gateway')
    },
    (mod) => mod.registerGatewayIpc()
  )

  registerLazyIpc(
    'ai',
    excludeChannels(collectChannels(ipcInvoke.ai), [ipcInvoke.ai.plan, ipcInvoke.ai.splitEpic]),
    async () => {
      await knowledgeAccessLazy.ensureLoaded()
      return import('./ai')
    },
    (mod) => mod.registerAiIpc()
  )

  registerLazyIpc(
    'planning',
    [ipcInvoke.ai.plan, ipcInvoke.ai.splitEpic, ipcInvoke.task.createFromPlan],
    async () => {
      await knowledgeAccessLazy.ensureLoaded()
      return import('./planning')
    },
    (mod) => mod.registerPlanningIpc()
  )

  registerLazyIpc(
    'settings',
    [
      ...collectChannels(ipcInvoke.storage),
      ...collectChannels(ipcInvoke.settings),
      ipcInvoke.desktop.setExplorerMenu
    ],
    async () => {
      const pending = Promise.all([import('./settings'), import('@main/services/access/server')])
      trackLazyCleanupLoad('access-server', pending)
      const [ipcMod, accessMod] = await pending
      registerLazySyncCleanup('access-server', () => accessMod.accessServer.stop())
      return ipcMod
    },
    (mod) => mod.registerSettingsIpc()
  )

  registerLazyIpc(
    'cli',
    collectChannels(ipcInvoke.cli),
    async () => {
      const pending = Promise.all([import('./cli'), import('@main/services/cli')])
      trackLazyCleanupLoad('cli', pending)
      const [ipcMod, cliMod] = await pending
      registerLazySyncCleanup('cli', cliMod.abortAll)
      return ipcMod
    },
    (mod) => mod.registerCliIpc(deps)
  )

  registerLazyIpc(
    'bridge',
    collectChannels(ipcInvoke.bridge),
    () => import('./bridge'),
    (mod) => mod.registerBridgeIpc()
  )

  registerLazyIpc(
    'jira',
    collectChannels(ipcInvoke.jira),
    () => import('./jira'),
    (mod) => mod.registerJiraIpc()
  )

  registerLazyIpc(
    'gitlab',
    collectChannels(ipcInvoke.gitlab),
    () => import('./gitlab'),
    (mod) => mod.registerGitlabIpc()
  )

  registerLazyIpc(
    'integrations',
    collectChannels(ipcInvoke.integration),
    () => import('./integrations'),
    (mod) => mod.registerIntegrationsIpc()
  )

  registerLazyIpc(
    'provider-workspaces',
    [
      ...collectChannels(ipcInvoke.jiraIntegration),
      ...collectChannels(ipcInvoke.externalWork),
      ...collectChannels(ipcInvoke.gitlabWorkspace),
      ...collectChannels(ipcInvoke.dingtalkWorkspace),
      ...collectChannels(ipcInvoke.feishuWorkspace)
    ],
    () => import('./provider-workspaces'),
    (mod) => mod.registerProviderWorkspacesIpc(deps)
  )

  registerLazyIpc(
    'httpapi',
    [...collectChannels(ipcInvoke.mcp), ...collectChannels(ipcInvoke.access)],
    async () => {
      const pending = Promise.all([import('./httpapi'), import('@main/services/access/server')])
      trackLazyCleanupLoad('access-server', pending)
      const [ipcMod, accessMod] = await pending
      registerLazySyncCleanup('access-server', () => accessMod.accessServer.stop())
      return ipcMod
    },
    (mod) => mod.registerHttpApiIpc()
  )

  registerLazyIpc(
    'chat',
    collectChannels(ipcInvoke.chat),
    () => import('./chat'),
    (mod) => mod.registerChatArchiveIpc()
  )

  registerLazyIpc(
    'flow',
    collectChannels(ipcInvoke.flow),
    () => import('./flow'),
    (mod) => mod.registerFlowIpc()
  )

  registerLazyIpc(
    'workflow',
    collectChannels(ipcInvoke.workflow),
    async () => {
      const pending = Promise.all([docsLazy.ensureLoaded(), import('./workflow')])
      trackLazyCleanupLoad('workflow', pending)
      const [, mod] = await pending
      registerLazySyncCleanup('workflow', mod.stopWorkflowSubscriptions)
      return mod
    },
    (mod) => mod.registerWorkflowIpc()
  )

  registerLazyIpc(
    'team-desktop',
    collectChannels(ipcInvoke.teamDesktop),
    () => import('./team-desktop'),
    (mod) => mod.registerTeamDesktopIpc(deps.getMain)
  )

  registerLazyIpc(
    'bot',
    collectChannels(ipcInvoke.bot),
    () => import('./bot'),
    (mod) => mod.registerBotIpc(deps)
  )

  registerLazyIpc(
    'mobile-gateway',
    collectChannels(ipcInvoke.mobileGateway),
    async () => {
      const pending = import('./mobile-gateway')
      trackLazyCleanupLoad('mobile-gateway', pending)
      const mod = await pending
      registerLazySyncCleanup('mobile-gateway', mod.stopMobileGatewayPolling)
      return mod
    },
    (mod) => mod.registerMobileGatewayIpc(deps)
  )

  registerLazyIpc(
    'resource-monitor',
    collectChannels(ipcInvoke.resourceMonitor),
    async () => {
      const pending = Promise.all([
        import('./resource-monitor'),
        import('@main/services/resource-monitor/collector')
      ])
      trackLazyCleanupLoad('resource-monitor', pending)
      const [ipcMod, collectorMod] = await pending
      registerLazySyncCleanup('resource-monitor', collectorMod.stopResourceMonitorCollector)
      return ipcMod
    },
    (mod) => mod.registerResourceMonitorIpc(deps)
  )

  registerLazyIpc(
    'acp',
    excludeChannels(collectChannels(ipcInvoke.acp), [
      ipcInvoke.acp.piWebPreviewOpen,
      ipcInvoke.acp.piWebPreviewStatus,
      ipcInvoke.acp.piWebPreviewClose,
      ipcInvoke.acp.piWebPreviewOpenExternal
    ]),
    () => import('./acp'),
    (mod) => mod.registerAcpIpc()
  )

  registerLazyIpc(
    'conversation',
    excludeChannels(collectChannels(ipcInvoke.conversation), [
      ipcInvoke.conversation.workTaskAction,
      ipcInvoke.conversation.personalPreferences,
      ipcInvoke.conversation.codeTaskAction
    ]),
    async () => {
      const [, ipcMod] = await Promise.all([openArtifactLazy.ensureLoaded(), import('./conversation')])
      return ipcMod
    },
    (mod) => mod.registerConversationIpc(deps.getMain)
  )

  registerLazyIpc(
    'code-task-action',
    [ipcInvoke.conversation.codeTaskAction],
    () => import('./code-task-action'),
    (mod) => mod.registerCodeTaskActionIpc(deps.getMain)
  )

  registerLazyIpc(
    'task-execution',
    collectChannels(ipcInvoke.taskExecution),
    () => import('./task-execution'),
    (mod) => mod.registerTaskExecutionIpc(deps)
  )

  registerLazyIpc(
    'crux-automation',
    collectChannels(ipcInvoke.cruxAutomation),
    () => import('./crux-automation'),
    (mod) => mod.registerCruxAutomationIpc(deps)
  )

  registerLazyIpc(
    'crux-space-context',
    collectChannels(ipcInvoke.cruxSpaceContext),
    () => import('./crux-space-context'),
    (mod) => mod.registerCruxSpaceContextIpc(deps)
  )

  registerLazyIpc(
    'model-usage',
    collectChannels(ipcInvoke.modelUsage),
    async () => {
      const pending = Promise.all([
        import('./model-usage'),
        import('@main/services/model-usage/service')
      ])
      trackLazyCleanupLoad('model-usage', pending)
      const [ipcMod, serviceMod] = await pending
      registerLazySyncCleanup('model-usage', serviceMod.closeModelUsageService)
      return ipcMod
    },
    (mod) => mod.registerModelUsageIpc(deps.getMain)
  )

  registerLazyIpc(
    'terminal',
    collectChannels(ipcInvoke.terminal),
    async () => {
      const pending = Promise.all([
        import('./terminal'),
        import('@main/services/terminal/session-manager')
      ])
      trackLazyCleanupLoad('terminal', pending)
      const [ipcMod, serviceMod] = await pending
      registerLazyAsyncCleanup('terminal', serviceMod.disposeTerminalSessions)
      return ipcMod
    },
    (mod) => mod.registerTerminalIpc(deps)
  )

  if (process.platform === 'win32' && process.arch === 'x64') {
    // 语音模块加载前保留等价安全基线（默认拒绝未授权 media 与 display-capture）；
    // 首次触发任意 speech:* 通道时由 registerSpeechIpc 覆盖为完整录音权限控制器。
    session.defaultSession.setPermissionCheckHandler((_sender, permission) =>
      permission !== 'media' && permission !== 'display-capture'
    )
    session.defaultSession.setPermissionRequestHandler((_sender, permission, done) => {
      done(permission !== 'media' && permission !== 'display-capture')
    })
    registerLazyIpc(
      'speech',
      collectChannels(ipcInvoke.speech),
      () => import('./speech'),
      (mod) => mod.registerSpeechIpc(deps.getMain)
    )
  }
}

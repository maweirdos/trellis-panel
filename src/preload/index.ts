import '@shared/csp-validation'
import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron'
import type { ApplicationRuntimeApi, ApplicationInstanceApi, ApplicationRuntimeEvent } from '@shared/app-runtime'
import type { ApplicationTaskRuntimeApi } from '@shared/app-task-runtime'
import type { BootstrapApi } from '@shared/bootstrap'
import type { CruxApi } from '@shared/crux'
import type { CruxWorkApi } from '@shared/crux-work'
import type { DaemonApi } from '@shared/daemon'
import type { DesignWorkspaceApi, DesignWorkspacePushEvent } from '@shared/design-workspace'
import { createDingTalkBridge } from '@shared/dingtalk-integration'
import type { DocumentWindowApi, DocumentOriginReturn } from '@shared/document-windows'
import type {
  DocumentChangedEvent,
  DocumentDiffOutcome,
  DocumentDiffRequest,
  DocumentReadOutcome,
  DocumentReadRequest,
  DocumentReadScope,
  DocumentWatchOutcome
} from '@shared/documents'
import { createExternalWorkBridge } from '@shared/external-work'
import { createFeishuBridge } from '@shared/feishu-integration'
import type { GitHistoryRequest, GitCommitRequest, GitCommitDiffRequest } from '@shared/git-readonly'
import type { GitWorkspaceApi } from '@shared/git-workspace'
import { createGitlabWorkspaceBridge } from '@shared/gitlab-integration'
import type { IntegrationApi } from '@shared/integrations'
import { ipcEvent, ipcInvoke } from '@shared/ipc-channels'
import type { IpcFail } from '@shared/ipc-errors'
import { createJiraWorkspaceBridge } from '@shared/jira-integration'
import { KB_V2_EVENTS, KB_V2_IPC, type KbIndexProgressEvent, type KbV2Api } from '@shared/kb-v2'
import type { KnowledgeApi } from '@shared/knowledge-access'
import type {
  ObservationCursor,
  ObservationQueryRequest,
  ObservationQuerySuccess,
  ObservationScope,
  ObservationStatusResult,
  ObservationSubscribeResult,
  ObservationSubscriptionEvent
} from '@shared/observability/store'
import type { OpenArtifactApi, OpenArtifactPushEvent } from '@shared/open-artifact'
import type { ConversationApi } from '@shared/private-conversations'
import type { ProjectSnapshotDelta, ProjectSnapshotSync } from '@shared/project-snapshot'
import type { PrewarmIntent, ResourceTierEvent } from '@shared/resource-tier'
import type { TaskConversationsApi } from '@shared/task-conversations'
import type { TaskExecutionApi, TaskExecutionEvent } from '@shared/task-execution-session'
import type { TaskRemoteRuntimeApi } from '@shared/task-remote-runtime'
import type { TaskRuntimeGroupApi } from '@shared/task-runtime-group'
import type {
  TerminalApi,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalStateEvent,
  TerminalTitleEvent
} from '@shared/terminal'
import type {
  DesktopApi,
  AiConfig,
  ChatMessage,
  ExtKind,
  GatewaySecurityConfig,
  GitLabConfig,
  InboxNewEvent,
  JiraConfig,
  KbLibrary,
  ModelProvider,
  ProjectSnapshot,
  RunDoneEvent,
  RunEvent,
  Settings,
  TaskPatch,
  ToastEvent,
  WeknoraConfig,
  MaterialUpdatedEvent,
  ContextExpectEntry,
} from '@shared/types'
import { speech } from './speech'
import { subscribe } from './subscribe'

/** 订阅推送信封（subscriptionId 关联；backend/ipc/observability.ts 广播口径） */
type ObservationSubscriptionPush = { subscriptionId: string; event: ObservationSubscriptionEvent }

const applicationApi: ApplicationRuntimeApi & ApplicationInstanceApi & ApplicationTaskRuntimeApi & TaskRuntimeGroupApi & TaskRemoteRuntimeApi = {
  appRuntimeTaskRemote: input => ipcRenderer.invoke(ipcInvoke.appRuntime.taskRemote, input),
  appRuntimeTaskGroup: input => ipcRenderer.invoke(ipcInvoke.appRuntime.taskGroup, input),
  appRuntimeTaskPlan: input => ipcRenderer.invoke(ipcInvoke.appRuntime.taskPlan, input),
  appRuntimeTaskVerify: input => ipcRenderer.invoke(ipcInvoke.appRuntime.taskVerify, input),
  appRuntimeTaskStart: input => ipcRenderer.invoke(ipcInvoke.appRuntime.taskStart, input),
  appRuntimeTaskReuse: input => ipcRenderer.invoke(ipcInvoke.appRuntime.taskReuse, input),
  appRuntimeTaskDetach: input => ipcRenderer.invoke(ipcInvoke.appRuntime.taskDetach, input),
  appRuntimeTaskSleep: input => ipcRenderer.invoke(ipcInvoke.appRuntime.taskSleep, input),
  appRuntimeList: (root) => ipcRenderer.invoke(ipcInvoke.appRuntime.list, root),
  appRuntimeSave: (root, input) => ipcRenderer.invoke(ipcInvoke.appRuntime.save, root, input),
  appRuntimeRemove: (root, id, revision) => ipcRenderer.invoke(ipcInvoke.appRuntime.remove, root, id, revision),
  appRuntimeImportNpm: (root, dir, script, name) => ipcRenderer.invoke(ipcInvoke.appRuntime.importNpm, root, dir, script, name),
  appRuntimeStart: (root, id, revision) => ipcRenderer.invoke(ipcInvoke.appRuntime.start, root, id, revision),
  appRuntimeStop: (root, id, expectedRunId) => ipcRenderer.invoke(ipcInvoke.appRuntime.stop, root, id, expectedRunId),
  appRuntimeRestart: (root, id, revision, expectedRunId) => ipcRenderer.invoke(ipcInvoke.appRuntime.restart, root, id, revision, expectedRunId),
  appRuntimeLogs: (root, id, after, expectedRunId) => ipcRenderer.invoke(ipcInvoke.appRuntime.logs, root, id, after, expectedRunId),
  appRuntimeInventory: (input) => ipcRenderer.invoke(ipcInvoke.appRuntime.inventory, input),
  appRuntimeStopInstance: (target) => ipcRenderer.invoke(ipcInvoke.appRuntime.stopInstance, target),
  appRuntimeRestartInstance: (target, expectedRevision) => ipcRenderer.invoke(ipcInvoke.appRuntime.restartInstance, target, expectedRevision),
  appRuntimeLogsInstance: (target, after) => ipcRenderer.invoke(ipcInvoke.appRuntime.logsInstance, target, after),
  appRuntimeDetachInstanceReference: (target, referenceId) => ipcRenderer.invoke(ipcInvoke.appRuntime.detachInstanceReference, target, referenceId),
  onAppRuntimeEvent: (listener) => {
    const release = [ipcEvent.appRuntimeChanged, ipcEvent.appRuntimeOutput, ipcEvent.appRuntimeDone]
      .map((channel) => subscribe<ApplicationRuntimeEvent>(channel, listener))
    return () => release.forEach((unsubscribe) => unsubscribe())
  }
}

const taskConversationsApi: TaskConversationsApi = {
  taskConversationsList: (input) => ipcRenderer.invoke(ipcInvoke.taskConversations.list, input),
  taskConversationsDiscover: (input) => ipcRenderer.invoke(ipcInvoke.taskConversations.discover, input),
  taskConversationsBind: (input) => ipcRenderer.invoke(ipcInvoke.taskConversations.bind, input),
  taskConversationsSetPrimary: (input) => ipcRenderer.invoke(ipcInvoke.taskConversations.setPrimary, input),
  taskConversationsUnbind: (input) => ipcRenderer.invoke(ipcInvoke.taskConversations.unbind, input),
  taskConversationsOpen: (input) => ipcRenderer.invoke(ipcInvoke.taskConversations.open, input),
  taskConversationsPrepare: (input) => ipcRenderer.invoke(ipcInvoke.taskConversations.prepare, input),
  taskConversationsContinue: (input) => ipcRenderer.invoke(ipcInvoke.taskConversations.continue, input),
  taskConversationsPreview: (input) => ipcRenderer.invoke(ipcInvoke.taskConversations.preview, input),
  taskConversationsInspect: (input) => ipcRenderer.invoke(ipcInvoke.taskConversations.inspect, input)
}

let cruxScopeKey = 'local'
let cruxScopeGeneration = 0
function observeCruxContext(context: unknown): void {
  if (context && typeof context === 'object' && 'key' in context && typeof context.key === 'string' && context.key !== cruxScopeKey) {
    cruxScopeKey = context.key
    cruxScopeGeneration++
  }
}
subscribe(ipcEvent.cruxWorkspaceChanged, observeCruxContext)
type CruxInvokeMethod = Exclude<keyof CruxApi, 'onWorkspaceChanged'>
async function invokeCrux<K extends CruxInvokeMethod>(method: K, input?: unknown): Promise<Awaited<ReturnType<CruxApi[K]>>> {
  const generation = method === 'selectWorkspace' ? ++cruxScopeGeneration : cruxScopeGeneration
  const scopeKey = cruxScopeKey
  const response: unknown = await ipcRenderer.invoke(ipcInvoke.crux[method], input, scopeKey)
  if (generation === cruxScopeGeneration && response && typeof response === 'object' && 'context' in response) {
    observeCruxContext(response.context)
  }
  return response as Awaited<ReturnType<CruxApi[K]>>
}

const api = {
  speech,
  modelUsage: {
    overview: (input) => ipcRenderer.invoke(ipcInvoke.modelUsage.overview, input),
    quotas: (input) => ipcRenderer.invoke(ipcInvoke.modelUsage.quotas, input),
    configGet: () => ipcRenderer.invoke(ipcInvoke.modelUsage.configGet),
    configSave: (patch) => ipcRenderer.invoke(ipcInvoke.modelUsage.configSave, patch),
    customSourceDelete: (id) => ipcRenderer.invoke(ipcInvoke.modelUsage.customSourceDelete, id),
    customSourceTest: (input) => ipcRenderer.invoke(ipcInvoke.modelUsage.customSourceTest, input),
    rebuildCache: () => ipcRenderer.invoke(ipcInvoke.modelUsage.rebuildCache),
    pricingSync: () => ipcRenderer.invoke(ipcInvoke.modelUsage.pricingSync),
    estimateRequests: (requests) => ipcRenderer.invoke(ipcInvoke.modelUsage.estimateRequests, requests),
  } satisfies import('@shared/model-usage').ModelUsageApi,
  modelCollaboration: {
    start: input => ipcRenderer.invoke(ipcInvoke.conversation.collaborationStart, input),
    list: input => ipcRenderer.invoke(ipcInvoke.conversation.collaborationList, input),
    control: input => ipcRenderer.invoke(ipcInvoke.conversation.collaborationControl, input),
    onChanged: listener => subscribe<void>(ipcEvent.collaborationChanged, listener),
  } satisfies import('@shared/model-collaboration').ModelCollaborationApi,
  taskExecution: {
    list: (filter) => ipcRenderer.invoke(ipcInvoke.taskExecution.list, filter),
    get: (sessionId) => ipcRenderer.invoke(ipcInvoke.taskExecution.get, sessionId),
    inspectRepo: (repoRoot) => ipcRenderer.invoke(ipcInvoke.taskExecution.inspectRepo, repoRoot),
    listEngines: (repoRoot) => ipcRenderer.invoke(ipcInvoke.taskExecution.listEngines, repoRoot),
    pickRepo: () => ipcRenderer.invoke(ipcInvoke.taskExecution.pickRepo),
    launch: (req) => ipcRenderer.invoke(ipcInvoke.taskExecution.launch, req),
    steer: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.steer, input),
    respondApproval: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.respondApproval, input),
    stop: (sessionId) => ipcRenderer.invoke(ipcInvoke.taskExecution.stop, sessionId),
    handToBot: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.handToBot, input),
    reclaimFromBot: (sessionId) => ipcRenderer.invoke(ipcInvoke.taskExecution.reclaimFromBot, sessionId),
    runChecks: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.runChecks, input),
    readChanges: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.readChanges, input),
    revertTurn: (sessionId) => ipcRenderer.invoke(ipcInvoke.taskExecution.revertTurn, sessionId),
    editor: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.editor, input),
    inspectVerification: (sessionId) => ipcRenderer.invoke(ipcInvoke.taskExecution.inspectVerification, sessionId),
    previewCodeDelivery: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.previewCodeDelivery, input),
    executeCodeDelivery: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.executeCodeDelivery, input),
    release: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.release, input),
    recordVerification: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.recordVerification, input),
    previewAdoption: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.previewAdoption, input),
    adoptChanges: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.adoptChanges, input),
    readArtifact: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.readArtifact, input),
    syncOutputs: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.syncOutputs, input),
    startReview: (sessionId) => ipcRenderer.invoke(ipcInvoke.taskExecution.startReview, sessionId),
    preflightRemove: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.preflightRemove, input),
    worktreeResources: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.worktreeResources, input),
    remove: (input) => ipcRenderer.invoke(ipcInvoke.taskExecution.remove, input),
    onEvent: (listener) => subscribe<TaskExecutionEvent>(ipcEvent.taskExecutionEvent, listener)
  } satisfies TaskExecutionApi,
  terminal: {
    getProfiles: (input) => ipcRenderer.invoke(ipcInvoke.terminal.getProfiles, input),
    create: (input) => ipcRenderer.invoke(ipcInvoke.terminal.create, input ?? {}),
    list: () => ipcRenderer.invoke(ipcInvoke.terminal.list),
    attach: (input) => ipcRenderer.invoke(ipcInvoke.terminal.attach, input),
    detach: (input) => ipcRenderer.invoke(ipcInvoke.terminal.detach, input),
    write: (input) => ipcRenderer.invoke(ipcInvoke.terminal.write, input),
    ack: (input) => ipcRenderer.invoke(ipcInvoke.terminal.ack, input),
    resize: (input) => ipcRenderer.invoke(ipcInvoke.terminal.resize, input),
    clearScrollback: (sessionId) => ipcRenderer.invoke(ipcInvoke.terminal.clearScrollback, sessionId),
    kill: (sessionId) => ipcRenderer.invoke(ipcInvoke.terminal.kill, sessionId),
    restart: (input) => ipcRenderer.invoke(ipcInvoke.terminal.restart, input),
    openExternal: (input) => ipcRenderer.invoke(ipcInvoke.terminal.openExternal, input),
    onData: (listener) => subscribe<TerminalDataEvent>(ipcEvent.terminalData, listener),
    onExit: (listener) => subscribe<TerminalExitEvent>(ipcEvent.terminalExit, listener),
    onState: (listener) => subscribe<TerminalStateEvent>(ipcEvent.terminalState, listener),
    onTitle: (listener) => subscribe<TerminalTitleEvent>(ipcEvent.terminalTitle, listener)
  } satisfies TerminalApi,
  designWorkspace: {
    list: () => ipcRenderer.invoke(ipcInvoke.designWorkspace.list),
    get: input => ipcRenderer.invoke(ipcInvoke.designWorkspace.get, input),
    thumbnail: input => ipcRenderer.invoke(ipcInvoke.designWorkspace.thumbnail, input),
    thumbnails: input => ipcRenderer.invoke(ipcInvoke.designWorkspace.thumbnails, input),
    listConversation: input => ipcRenderer.invoke(ipcInvoke.designWorkspace.listConversation, input),
    sync: input => ipcRenderer.invoke(ipcInvoke.designWorkspace.sync, input),
    createConversation: input => ipcRenderer.invoke(ipcInvoke.designWorkspace.createConversation, input),
    save: input => ipcRenderer.invoke(ipcInvoke.designWorkspace.save, input),
    send: input => ipcRenderer.invoke(ipcInvoke.designWorkspace.send, input),
    status: input => ipcRenderer.invoke(ipcInvoke.designWorkspace.status, input),
    respond: input => ipcRenderer.invoke(ipcInvoke.designWorkspace.respond, input),
    adopt: input => ipcRenderer.invoke(ipcInvoke.designWorkspace.adopt, input),
    discard: input => ipcRenderer.invoke(ipcInvoke.designWorkspace.discard, input),
    export: input => ipcRenderer.invoke(ipcInvoke.designWorkspace.export, input),
    onEvent: (listener) => subscribe<DesignWorkspacePushEvent>(ipcEvent.designWorkspaceEvent, listener)
  } satisfies DesignWorkspaceApi,
  openArtifact: {
    status: () => ipcRenderer.invoke(ipcInvoke.openArtifact.status),
    ensureRunning: () => ipcRenderer.invoke(ipcInvoke.openArtifact.ensureRunning),
    stop: () => ipcRenderer.invoke(ipcInvoke.openArtifact.stop),
    list: (input) => ipcRenderer.invoke(ipcInvoke.openArtifact.list, input),
    types: () => ipcRenderer.invoke(ipcInvoke.openArtifact.types),
    create: (input) => ipcRenderer.invoke(ipcInvoke.openArtifact.create, input),
    open: (input) => ipcRenderer.invoke(ipcInvoke.openArtifact.open, input),
    rename: (input) => ipcRenderer.invoke(ipcInvoke.openArtifact.rename, input),
    remove: (input) => ipcRenderer.invoke(ipcInvoke.openArtifact.remove, input),
    thumbnail: (input) => ipcRenderer.invoke(ipcInvoke.openArtifact.thumbnail, input),
    thumbnails: (input) => ipcRenderer.invoke(ipcInvoke.openArtifact.thumbnails, input),
    detectIntent: (input) => ipcRenderer.invoke(ipcInvoke.openArtifact.detectIntent, input),
    enableThread: (input) => ipcRenderer.invoke(ipcInvoke.openArtifact.enableThread, input),
    threadState: (input) => ipcRenderer.invoke(ipcInvoke.openArtifact.threadState, input),
    onEvent: (listener) => subscribe<OpenArtifactPushEvent>(ipcEvent.openArtifactEvent, listener)
  } satisfies OpenArtifactApi,
  conversations: {
    list: (input) => ipcRenderer.invoke(ipcInvoke.privateConversations.list, input),
    createDraft: (input) => ipcRenderer.invoke(ipcInvoke.privateConversations.createDraft, input),
    updateDraft: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.updateDraft, id, input),
    read: (id) => ipcRenderer.invoke(ipcInvoke.privateConversations.read, id),
    events: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.events, id, input),
    taskSuggestion: {
      start: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.taskSuggestion.start, id, input),
      check: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.taskSuggestion.check, id, input),
      adopt: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.taskSuggestion.adopt, id, input),
      close: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.taskSuggestion.close, id, input)
    },
    pickDirectory: input => ipcRenderer.invoke(ipcInvoke.privateConversations.pickDirectory, input),
    git: id => ipcRenderer.invoke(ipcInvoke.privateConversations.git, id),
    requirements: {
      polish: {
        run: (id, draftId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.polish.run, id, draftId, input),
        observe: (id, draftId, operationId) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.polish.observe, id, draftId, operationId),
        cancel: (id, draftId, operationId) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.polish.cancel, id, draftId, operationId),
        apply: (id, draftId, operationId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.polish.apply, id, draftId, operationId, input)
      },
      knowledge: {
        connections: id => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.knowledge.connections, id),
        collections: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.knowledge.collections, id, input),
        search: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.knowledge.search, id, input)
      },
      list: id => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.list, id),
      create: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.create, id, input),
      createSuccessor: (id, originalDraftId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.createSuccessor, id, originalDraftId, input),
      read: (id, draftId) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.read, id, draftId),
      save: (id, draftId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.save, id, draftId, input),
      sync: (id, draftId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.sync, id, draftId, input),
      resolveConflict: (id, draftId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.resolveConflict, id, draftId, input),
      target: (id, draftId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.target, id, draftId, input),
      run: (id, draftId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.run, id, draftId, input),
      observe: (id, draftId, operationId) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.observe, id, draftId, operationId),
      evidence: (id, draftId, operationId) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.evidence, id, draftId, operationId),
      adopt: (id, draftId, operationId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.adopt, id, draftId, operationId, input),
      applySelection: (id, draftId, operationId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.applySelection, id, draftId, operationId, input),
      confirmRequirement: (id, draftId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.confirmRequirement, id, draftId, input),
      savePlan: (id, draftId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.savePlan, id, draftId, input),
      prepareExecution: (id, draftId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.prepareExecution, id, draftId, input),
      commit: (id, draftId, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.commit, id, draftId, input),
      open: (id, draftId) => ipcRenderer.invoke(ipcInvoke.privateConversations.requirements.open, id, draftId)
    },
    pickFiles: (id) => ipcRenderer.invoke(ipcInvoke.privateConversations.pickFiles, id),
    files: (id) => ipcRenderer.invoke(ipcInvoke.privateConversations.files, id),
    openFile: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.openFile, id, input),
    readAttachment: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.readAttachment, id, input),
    readFile: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.readFile, id, input),
    previewImage: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.previewImage, id, input),
    previewPdf: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.previewPdf, id, input),
    previewDocx: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.previewDocx, id, input),
    cancelDocx: operationId => ipcRenderer.invoke(ipcInvoke.privateConversations.cancelDocx, operationId),
    validatePdfLocator: locator => ipcRenderer.invoke(ipcInvoke.privateConversations.validatePdfLocator, locator),
    releasePdfLocator: locator => ipcRenderer.invoke(ipcInvoke.privateConversations.releasePdfLocator, locator),
    image: (id, imageId) => ipcRenderer.invoke(ipcInvoke.privateConversations.image, id, imageId),
    saveImage: (id, imageId) => ipcRenderer.invoke(ipcInvoke.privateConversations.saveImage, id, imageId),
    projects: () => ipcRenderer.invoke(ipcInvoke.privateConversations.projects),
    createProject: (input) => ipcRenderer.invoke(ipcInvoke.privateConversations.createProject, input),
    reclassify: (id, input) => ipcRenderer.invoke(ipcInvoke.privateConversations.reclassify, id, input)
  } satisfies ConversationApi,
  cruxMaterials: {
    list: input => ipcRenderer.invoke(ipcInvoke.cruxMaterials.list, input),
    sourcePart: input => ipcRenderer.invoke(ipcInvoke.cruxMaterials.sourcePart, input),
    read: input => ipcRenderer.invoke(ipcInvoke.cruxMaterials.read, input),
    versions: input => ipcRenderer.invoke(ipcInvoke.cruxMaterials.versions, input),
    submissions: input => ipcRenderer.invoke(ipcInvoke.cruxMaterials.submissions, input),
    command: input => ipcRenderer.invoke(ipcInvoke.cruxMaterials.command, input),
    pending: input => ipcRenderer.invoke(ipcInvoke.cruxMaterials.pending, input),
    reconcile: input => ipcRenderer.invoke(ipcInvoke.cruxMaterials.reconcile, input),
    retry: input => ipcRenderer.invoke(ipcInvoke.cruxMaterials.retry, input)
  } satisfies import('@shared/crux-task-materials').CruxTaskMaterialsApi,
  cruxResources: {
    list: (input) => ipcRenderer.invoke(ipcInvoke.cruxResources.list, input),
    task: (input) => ipcRenderer.invoke(ipcInvoke.cruxResources.task, input),
    command: (input) => ipcRenderer.invoke(ipcInvoke.cruxResources.command, input),
    pending: (input) => ipcRenderer.invoke(ipcInvoke.cruxResources.pending, input),
    reconcile: (input) => ipcRenderer.invoke(ipcInvoke.cruxResources.reconcile, input),
    retry: (input) => ipcRenderer.invoke(ipcInvoke.cruxResources.retry, input)
  } satisfies import('@shared/crux-code-resources').CruxCodeResourceApi,
  storage: {
    scan: () => ipcRenderer.invoke(ipcInvoke.storage.scan),
    clean: (input: import('@shared/storage').StorageCleanInput) => ipcRenderer.invoke(ipcInvoke.storage.clean, input),
    openDataDirectory: () => ipcRenderer.invoke(ipcInvoke.storage.openDataDirectory)
  },
  onboarding: {
    status: () => ipcRenderer.invoke(ipcInvoke.onboarding.status),
    complete: (outcome: import('@shared/onboarding').OnboardingOutcome) => ipcRenderer.invoke(ipcInvoke.onboarding.complete, outcome)
  },
  tray: {
    onRequest: listener => subscribe(ipcEvent.trayRequest, listener),
    publish: (requestId, workspace) => ipcRenderer.send(ipcInvoke.tray.publish, requestId, workspace),
    onAction: listener => subscribe(ipcEvent.trayWorkspaceAction, listener)
  } satisfies NonNullable<DesktopApi['tray']>,
  bootstrap: {
    status: () => ipcRenderer.invoke(ipcInvoke.bootstrap.status),
    appearance: (input) => ipcRenderer.invoke(ipcInvoke.bootstrap.appearance, input),
    takeoverStatus: () => ipcRenderer.invoke(ipcInvoke.bootstrap.takeoverStatus),
    retry: () => ipcRenderer.invoke(ipcInvoke.bootstrap.retry),
    legacyInspect: () => ipcRenderer.invoke(ipcInvoke.bootstrap.legacyInspect),
    legacyStop: (input) => ipcRenderer.invoke(ipcInvoke.bootstrap.legacyStop, input),
    legacyReconcile: (input) => ipcRenderer.invoke(ipcInvoke.bootstrap.legacyReconcile, input),
    workcopyRecovery: (input) => ipcRenderer.invoke(ipcInvoke.bootstrap.workcopyRecovery, input),
    exit: () => ipcRenderer.invoke(ipcInvoke.bootstrap.exit),
    minimize: () => ipcRenderer.invoke(ipcInvoke.bootstrap.minimize),
    maximize: () => ipcRenderer.invoke(ipcInvoke.bootstrap.maximize),
    rendered: () => ipcRenderer.invoke(ipcInvoke.bootstrap.rendered),
    attached: () => ipcRenderer.invoke(ipcInvoke.bootstrap.attached),
    detached: () => ipcRenderer.invoke(ipcInvoke.bootstrap.detached),
    paint: (input) => ipcRenderer.invoke(ipcInvoke.bootstrap.paint, input),
    onChanged: (listener) => subscribe(ipcEvent.bootstrapChanged, listener)
  } satisfies BootstrapApi,
  jiraIntegration: createJiraWorkspaceBridge((channel, input) => ipcRenderer.invoke(channel, input)),
  externalWork: createExternalWorkBridge((channel, input) => ipcRenderer.invoke(channel, input)),
  gitlabWorkspace: createGitlabWorkspaceBridge((channel, input) => ipcRenderer.invoke(channel, input)),
  dingtalkWorkspace: createDingTalkBridge((channel, input) => ipcRenderer.invoke(channel, input)),
  feishuWorkspace: createFeishuBridge((channel, input) => ipcRenderer.invoke(channel, input)),
  bot: {
    snapshot: () => ipcRenderer.invoke(ipcInvoke.bot.snapshot),
    adoptThread: (input) => ipcRenderer.invoke(ipcInvoke.bot.adoptThread, input),
    takeOverThread: (input) => ipcRenderer.invoke(ipcInvoke.bot.takeOverThread, input),
    toggleDailyBrief: (input) => ipcRenderer.invoke(ipcInvoke.bot.toggleDailyBrief, input),
    dismissBriefItem: (input) => ipcRenderer.invoke(ipcInvoke.bot.dismissBriefItem, input),
    createWatch: (input) => ipcRenderer.invoke(ipcInvoke.bot.createWatch, input),
    cancelWatch: (input) => ipcRenderer.invoke(ipcInvoke.bot.cancelWatch, input),
    triggerSchedule: (input) => ipcRenderer.invoke(ipcInvoke.bot.triggerSchedule, input),
    respondNeedsYou: (input) => ipcRenderer.invoke(ipcInvoke.bot.respondNeedsYou, input),
    cancelRun: (input) => ipcRenderer.invoke(ipcInvoke.bot.cancelRun, input),
    recordDesktopActivity: (input) => ipcRenderer.invoke(ipcInvoke.bot.recordDesktopActivity, input),
    setImMirror: (input) => ipcRenderer.invoke(ipcInvoke.bot.setImMirror, input),
    listPreflights: (input) => ipcRenderer.invoke(ipcInvoke.bot.listPreflights, input),
    refreshPreflight: (input) => ipcRenderer.invoke(ipcInvoke.bot.refreshPreflight, input),
    adoptPreflight: (input) => ipcRenderer.invoke(ipcInvoke.bot.adoptPreflight, input),
    discardPreflight: (input) => ipcRenderer.invoke(ipcInvoke.bot.discardPreflight, input),
    cancelPreflight: (input) => ipcRenderer.invoke(ipcInvoke.bot.cancelPreflight, input),
  } satisfies NonNullable<DesktopApi['bot']>,
  mobileGateway: {
    getStatus: () => ipcRenderer.invoke(ipcInvoke.mobileGateway.getStatus),
    configure: (patch) => ipcRenderer.invoke(ipcInvoke.mobileGateway.configure, patch),
    createPairingSession: () => ipcRenderer.invoke(ipcInvoke.mobileGateway.createPairingSession),
    cancelPairingSession: () => ipcRenderer.invoke(ipcInvoke.mobileGateway.cancelPairingSession),
    approvePairing: (requestId) => ipcRenderer.invoke(ipcInvoke.mobileGateway.approvePairing, requestId),
    rejectPairing: (requestId) => ipcRenderer.invoke(ipcInvoke.mobileGateway.rejectPairing, requestId),
    listDevices: () => ipcRenderer.invoke(ipcInvoke.mobileGateway.listDevices),
    revokeDevice: (deviceId) => ipcRenderer.invoke(ipcInvoke.mobileGateway.revokeDevice, deviceId),
    revokeAllDevices: () => ipcRenderer.invoke(ipcInvoke.mobileGateway.revokeAllDevices),
    subscribe: (listener) => subscribe<import('@shared/mobile-gateway').MobileGatewayStatusEvent>(ipcEvent.mobileGatewayChanged, listener),
  } satisfies NonNullable<DesktopApi['mobileGateway']>,
  resourceMonitor: {
    getSettings: () => ipcRenderer.invoke(ipcInvoke.resourceMonitor.getSettings),
    updateSettings: (patch) => ipcRenderer.invoke(ipcInvoke.resourceMonitor.updateSettings, patch),
    resetSettings: () => ipcRenderer.invoke(ipcInvoke.resourceMonitor.resetSettings),
    getSnapshot: (windowMinutes) => ipcRenderer.invoke(ipcInvoke.resourceMonitor.getSnapshot, windowMinutes),
    subscribe: (options) => ipcRenderer.invoke(ipcInvoke.resourceMonitor.subscribe, options),
    unsubscribe: () => ipcRenderer.invoke(ipcInvoke.resourceMonitor.unsubscribe),
    setPaused: (paused) => ipcRenderer.invoke(ipcInvoke.resourceMonitor.setPaused, paused),
    reclaimMemory: () => ipcRenderer.invoke(ipcInvoke.resourceMonitor.reclaimMemory),
    terminateProcess: (input) => ipcRenderer.invoke(ipcInvoke.resourceMonitor.terminateProcess, input),
    onSample: (cb) => subscribe<import('@shared/resource-monitor').ResourceMonitorSnapshot>(ipcEvent.resourceMonitorSample, cb),
    onSettingsChanged: (cb) => subscribe<import('@shared/resource-monitor').ResourceMonitorSettingsState>(ipcEvent.resourceMonitorSettingsChanged, cb),
  } satisfies NonNullable<DesktopApi['resourceMonitor']>,
  crux: {
    workspaceStatus: () => invokeCrux('workspaceStatus'),
    workspacePending: () => invokeCrux('workspacePending'),
    discardWorkspaceCommand: (input) => invokeCrux('discardWorkspaceCommand', input),
    selectWorkspace: (input) => invokeCrux('selectWorkspace', input),
    retryWorkspaceCommand: (input) => invokeCrux('retryWorkspaceCommand', input),
    onWorkspaceChanged: (callback) => subscribe<import('@shared/crux-remote').CruxWorkspaceContext>(ipcEvent.cruxWorkspaceChanged, callback),
    snapshot: () => invokeCrux('snapshot'),
    resetDemo: () => invokeCrux('resetDemo'),
    triageQueue: (spaceId) => invokeCrux('triageQueue', spaceId),
    createSpace: (input) => invokeCrux('createSpace', input),
    updateSpace: (input) => invokeCrux('updateSpace', input),
    joinSpace: (input) => invokeCrux('joinSpace', input),
    inviteMember: (input) => invokeCrux('inviteMember', input),
    updateMember: (input) => invokeCrux('updateMember', input),
    removeMember: (input) => invokeCrux('removeMember', input),
    setSpaceMembers: (input) => invokeCrux('setSpaceMembers', input),
    createTaskType: (input) => invokeCrux('createTaskType', input),
    updateTaskType: (input) => invokeCrux('updateTaskType', input),
    removeTaskType: (input) => invokeCrux('removeTaskType', input),
    createTaskStatus: (input) => invokeCrux('createTaskStatus', input),
    removeTaskStatus: (input) => invokeCrux('removeTaskStatus', input),
    createLabel: (input) => invokeCrux('createLabel', input),
    archiveLabel: (input) => invokeCrux('archiveLabel', input),
    createTask: (input) => invokeCrux('createTask', input),
    transitionTask: (input) => invokeCrux('transitionTask', input),
    recordVersionDelivery: (input) => invokeCrux('recordVersionDelivery', input),
    saveMilestone: (input) => invokeCrux('saveMilestone', input),
    completeMilestone: (input) => invokeCrux('completeMilestone', input),
    removeMilestone: (input) => invokeCrux('removeMilestone', input),
    updateTask: (input) => invokeCrux('updateTask', input),
    restoreLightweightTask: (input) => invokeCrux('restoreLightweightTask', input),
    removeTask: (input) => invokeCrux('removeTask', input),
    addRelation: (input) => invokeCrux('addRelation', input),
    removeRelation: (input) => invokeCrux('removeRelation', input),
    addComment: (input) => invokeCrux('addComment', input),
    resolveComment: (input) => invokeCrux('resolveComment', input),
    createProject: (input) => invokeCrux('createProject', input),
    updateProject: (input) => invokeCrux('updateProject', input),
    createIteration: (input) => invokeCrux('createIteration', input),
    updateIteration: (input) => invokeCrux('updateIteration', input),
    completeIteration: (input) => invokeCrux('completeIteration', input),
    saveView: (input) => invokeCrux('saveView', input),
    removeView: (input) => invokeCrux('removeView', input),
    triage: (input) => invokeCrux('triage', input),
    recordTaskDelivery: (input) => invokeCrux('recordTaskDelivery', input),
    saveAutomation: (input) => invokeCrux('saveAutomation', input),
    toggleAutomation: (input) => invokeCrux('toggleAutomation', input),
    removeAutomation: (input) => invokeCrux('removeAutomation', input),
    runAutomation: (input) => invokeCrux('runAutomation', input),
    markAutomationSeen: (input) => invokeCrux('markAutomationSeen', input),
    markInboxRead: (input) => invokeCrux('markInboxRead', input),
    snoozeInbox: (input) => invokeCrux('snoozeInbox', input),
    clearInbox: (input) => invokeCrux('clearInbox', input),
    restoreInbox: (input) => invokeCrux('restoreInbox', input),
    saveAgent: (input) => invokeCrux('saveAgent', input),
    removeAgent: (input) => invokeCrux('removeAgent', input),
    saveSkill: (input) => invokeCrux('saveSkill', input),
    removeSkill: (input) => invokeCrux('removeSkill', input),
    saveCrew: (input) => invokeCrux('saveCrew', input),
    removeCrew: (input) => invokeCrux('removeCrew', input)
  } satisfies CruxApi,
  cruxAutomation: {
    getRuntimeState: () => ipcRenderer.invoke(ipcInvoke.cruxAutomation.getRuntimeState),
    listEngines: (input) => ipcRenderer.invoke(ipcInvoke.cruxAutomation.listEngines, input),
    pickDirectory: () => ipcRenderer.invoke(ipcInvoke.cruxAutomation.pickDirectory),
    runNow: (input) => ipcRenderer.invoke(ipcInvoke.cruxAutomation.runNow, input),
    stopRun: (input) => ipcRenderer.invoke(ipcInvoke.cruxAutomation.stopRun, input),
    markSeen: (input) => ipcRenderer.invoke(ipcInvoke.cruxAutomation.markSeen, input),
    onEvent: (listener) => subscribe(ipcEvent.cruxAutomationChanged, listener)
  } satisfies import('@shared/crux-automation-runtime').CruxAutomationDesktopApi,
  cruxSpaceContext: {
    getRepos: (input) => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.getRepos, input),
    listAllRepos: (input) => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.listAllRepos, input),
    bindRepo: (input) => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.bindRepo, input),
    unbindRepo: (input) => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.unbindRepo, input),
    setDefaultRepo: (input) => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.setDefaultRepo, input),
    setSelectedRepo: (input) => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.setSelectedRepo, input),
    mapCodeResource: (input) => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.mapCodeResource, input),
    pickAndBindRepo: (input) => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.pickAndBindRepo, input),
    getAgentSlot: (input) => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.getAgentSlot, input),
    listAgentSlots: () => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.listAgentSlots),
    saveAgentSlot: (input) => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.saveAgentSlot, input),
    removeAgentSlot: (input) => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.removeAgentSlot, input),
    getActiveSpace: () => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.getActiveSpace),
    setActiveSpace: (input) => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.setActiveSpace, input),
    discoverLocalSkills: (input) => ipcRenderer.invoke(ipcInvoke.cruxSpaceContext.discoverLocalSkills, input)
  } satisfies import('@shared/space-context').CruxSpaceContextApi,
  taskPlanning: {
    catalog: input => ipcRenderer.invoke(ipcInvoke.taskPlanning.catalog, input),
    read: input => ipcRenderer.invoke(ipcInvoke.taskPlanning.read, input),
    prepare: input => ipcRenderer.invoke(ipcInvoke.taskPlanning.prepare, input),
    selectSources: input => ipcRenderer.invoke(ipcInvoke.taskPlanning.selectSources, input),
    generate: input => ipcRenderer.invoke(ipcInvoke.taskPlanning.generate, input),
    respond: input => ipcRenderer.invoke(ipcInvoke.taskPlanning.respond, input),
    reconcile: input => ipcRenderer.invoke(ipcInvoke.taskPlanning.reconcile, input),
    stop: input => ipcRenderer.invoke(ipcInvoke.taskPlanning.stop, input),
    saveDraft: input => ipcRenderer.invoke(ipcInvoke.taskPlanning.saveDraft, input),
    recoverSave: input => ipcRenderer.invoke(ipcInvoke.taskPlanning.recoverSave, input)
  } satisfies import('@shared/task-planning').TaskPlanningApi,
  productTask: {
    read: input => ipcRenderer.invoke(ipcInvoke.productTask.read, input),
    prepare: input => ipcRenderer.invoke(ipcInvoke.productTask.prepare, input),
    retryPrepare: input => ipcRenderer.invoke(ipcInvoke.productTask.retryPrepare, input),
    start: input => ipcRenderer.invoke(ipcInvoke.productTask.start, input),
    stop: input => ipcRenderer.invoke(ipcInvoke.productTask.stop, input),
    permission: input => ipcRenderer.invoke(ipcInvoke.productTask.permission, input),
    correct: input => ipcRenderer.invoke(ipcInvoke.productTask.correct, input),
    shareOutputs: input => ipcRenderer.invoke(ipcInvoke.productTask.shareOutputs, input),
    reconcile: input => ipcRenderer.invoke(ipcInvoke.productTask.reconcile, input),
    results: input => ipcRenderer.invoke(ipcInvoke.productTask.results, input),
    artifact: input => ipcRenderer.invoke(ipcInvoke.productTask.artifact, input),
    finish: input => ipcRenderer.invoke(ipcInvoke.productTask.finish, input)
  } satisfies import('@shared/product-task-entry').ProductTaskApi,
  cruxWork: {
    status: (input) => ipcRenderer.invoke(ipcInvoke.cruxWork.status, input),
    prepare: (input) => ipcRenderer.invoke(ipcInvoke.cruxWork.prepare, input),
    development: input => ipcRenderer.invoke(ipcInvoke.cruxWork.development, input),
    change: input => ipcRenderer.invoke(ipcInvoke.cruxWork.change, input)
  } satisfies CruxWorkApi,
  teamContent: {
    readiness: input => ipcRenderer.invoke(ipcInvoke.teamContent.readiness, input),
    generate: input => ipcRenderer.invoke(ipcInvoke.teamContent.generate, input),
    job: input => ipcRenderer.invoke(ipcInvoke.teamContent.job, input),
    receipt: input => ipcRenderer.invoke(ipcInvoke.teamContent.receipt, input),
    cancel: input => ipcRenderer.invoke(ipcInvoke.teamContent.cancel, input),
    listReferences: input => ipcRenderer.invoke(ipcInvoke.teamContent.listReferences, input),
    config: input => ipcRenderer.invoke(ipcInvoke.teamContent.config, input),
    configure: input => ipcRenderer.invoke(ipcInvoke.teamContent.configure, input),
    probe: input => ipcRenderer.invoke(ipcInvoke.teamContent.probe, input)
  } satisfies import('@shared/team-content-api').TeamContentApi,
  cruxGovernance: {
    readDocument: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.readDocument, input),
    list: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.list, input),
    read: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.read, input),
    command: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.command, input),
    inputs: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.inputs, input),
    candidates: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.candidates, input),
    adopt: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.adopt, input),
    inputRevision: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.inputRevision, input),
    pending: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.pending, input),
    reconcile: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.reconcile, input),
    retry: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.retry, input),
    lessons: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.lessons, input),
    lessonRead: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.lessonRead, input),
    lessonCommand: input => ipcRenderer.invoke(ipcInvoke.cruxGovernance.lessonCommand, input)
  } satisfies import('@shared/team-governance').DesktopTeamGovernanceApi,
  taskOutputs: {
    read: input => ipcRenderer.invoke(ipcInvoke.taskOutputs.read, input),
    preview: input => ipcRenderer.invoke(ipcInvoke.taskOutputs.preview, input),
    confirm: input => ipcRenderer.invoke(ipcInvoke.taskOutputs.confirm, input),
    compare: input => ipcRenderer.invoke(ipcInvoke.taskOutputs.compare, input),
    recover: input => ipcRenderer.invoke(ipcInvoke.taskOutputs.recover, input)
  } satisfies import('@shared/crux-task-outputs').TaskOutputsApi,
  cruxProgress: {
    cards: input => ipcRenderer.invoke(ipcInvoke.cruxProgress.cards, input),
    status: input => ipcRenderer.invoke(ipcInvoke.cruxProgress.status, input),
    report: input => ipcRenderer.invoke(ipcInvoke.cruxProgress.report, input),
    retry: input => ipcRenderer.invoke(ipcInvoke.cruxProgress.retry, input),
    detach: input => ipcRenderer.invoke(ipcInvoke.cruxProgress.detach, input)
  } satisfies import('@shared/crux-task-progress').CruxProgressApi,
  trellisMigration: {
    run: input => ipcRenderer.invoke(ipcInvoke.trellisMigration.run, input)
  } satisfies import('@shared/trellis-migration').TrellisMigrationApi,
  trellisTaskHistory: ((input) => ipcRenderer.invoke(ipcInvoke.trellisMigration.history, input)) satisfies import('@shared/trellis-task-history').TaskHistoryReader,
  creations: {
    list: (input) => ipcRenderer.invoke(ipcInvoke.creations.list, input),
    get: (input) => ipcRenderer.invoke(ipcInvoke.creations.get, input),
    command: (input) => ipcRenderer.invoke(ipcInvoke.creations.command, input),
    recover: (input) => ipcRenderer.invoke(ipcInvoke.creations.recover, input),
    planCandidate: (input) => ipcRenderer.invoke(ipcInvoke.creations.planCandidate, input),
    generateCandidate: (input) => ipcRenderer.invoke(ipcInvoke.creations.generateCandidate, input),
    cancelCandidate: (input) => ipcRenderer.invoke(ipcInvoke.creations.cancelCandidate, input),
    onChanged: (callback) => subscribe(ipcEvent.creationsChanged, callback)
  } satisfies import('@shared/creation-api').CreationApi,
  whiteboardV2: {
    capabilities: (input) => ipcRenderer.invoke(ipcInvoke.whiteboardV2.capabilities, input),
    list: (input) => ipcRenderer.invoke(ipcInvoke.whiteboardV2.list, input),
    get: (input) => ipcRenderer.invoke(ipcInvoke.whiteboardV2.get, input),
    command: (input) => ipcRenderer.invoke(ipcInvoke.whiteboardV2.command, input),
    recover: (input) => ipcRenderer.invoke(ipcInvoke.whiteboardV2.recover, input)
  } satisfies import('@shared/whiteboard-v2-api').WhiteboardV2Api,
  gitWorkspace: {
    status: (input) => ipcRenderer.invoke(ipcInvoke.gitWorkspace.status, input),
    diff: (input) => ipcRenderer.invoke(ipcInvoke.gitWorkspace.diff, input),
    stage: (input) => ipcRenderer.invoke(ipcInvoke.gitWorkspace.stage, input),
    unstage: (input) => ipcRenderer.invoke(ipcInvoke.gitWorkspace.unstage, input),
    commit: (input) => ipcRenderer.invoke(ipcInvoke.gitWorkspace.commit, input),
    createBranch: (input) => ipcRenderer.invoke(ipcInvoke.gitWorkspace.createBranch, input),
    switchBranch: (input) => ipcRenderer.invoke(ipcInvoke.gitWorkspace.switchBranch, input),
    push: (input) => ipcRenderer.invoke(ipcInvoke.gitWorkspace.push, input),
    fetch: (input) => ipcRenderer.invoke(ipcInvoke.gitWorkspace.fetch, input),
    pull: (input) => ipcRenderer.invoke(ipcInvoke.gitWorkspace.pull, input)
  } satisfies GitWorkspaceApi,
  ...applicationApi,
  ...taskConversationsApi,
  acpKnowledgeReferenceCapability: () => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.referenceCapability),
  knowledgeAccess: {
    rebindSource: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.rebindSource, input),
    artifactImage: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.artifactImage, input),
    artifactOpenLocal: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.artifactOpenLocal, input),
    context: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.context, input),
    collections: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.collections, input),
    updateScope: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.updateScope, input),
    search: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.search, input),
    documents: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.documents, input),
    folders: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.folders, input),
    read: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.read, input),
    source: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.source, input),
    sources: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.sources, input),
    cancel: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.cancel, input),
    importLegacy: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.importLegacy, input),
    saveArtifact: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.saveArtifact, input),
    artifacts: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.artifacts, input),
    artifact: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.artifact, input),
    taskPrd: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.taskPrd, input),
    handoff: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.handoff, input),
    previewPublication: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.previewPublication, input),
    confirmPublication: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.confirmPublication, input),
    publications: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.publications, input),
    publicationPage: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.publicationPage, input),
    resolvePublication: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.resolvePublication, input),
    clearHistory: (input) => ipcRenderer.invoke(ipcInvoke.knowledgeAccess.clearHistory, input)
  } satisfies KnowledgeApi,
  kbV2: {
    getStats: (input) => ipcRenderer.invoke(KB_V2_IPC.getStats, input),
    listCollections: (input) => ipcRenderer.invoke(KB_V2_IPC.listCollections, input),
    createCollection: (input) => ipcRenderer.invoke(KB_V2_IPC.createCollection, input),
    updateCollection: (input) => ipcRenderer.invoke(KB_V2_IPC.updateCollection, input),
    deleteCollection: (input) => ipcRenderer.invoke(KB_V2_IPC.deleteCollection, input),
    listDocuments: (input) => ipcRenderer.invoke(KB_V2_IPC.listDocuments, input),
    getDocument: (input) => ipcRenderer.invoke(KB_V2_IPC.getDocument, input),
    listChunks: (input) => ipcRenderer.invoke(KB_V2_IPC.listChunks, input),
    ingestFiles: (input) => ipcRenderer.invoke(KB_V2_IPC.ingestFiles, input),
    pickAndIngestFiles: (input) => ipcRenderer.invoke(KB_V2_IPC.pickAndIngestFiles, input),
    ingestNote: (input) => ipcRenderer.invoke(KB_V2_IPC.ingestNote, input),
    ingestUrl: (input) => ipcRenderer.invoke(KB_V2_IPC.ingestUrl, input),
    saveDocument: (input) => ipcRenderer.invoke(KB_V2_IPC.saveDocument, input),
    setDocumentEnabled: (input) => ipcRenderer.invoke(KB_V2_IPC.setDocumentEnabled, input),
    deleteDocument: (input) => ipcRenderer.invoke(KB_V2_IPC.deleteDocument, input),
    batchDocuments: (input) => ipcRenderer.invoke(KB_V2_IPC.batchDocuments, input),
    reindexDocument: (input) => ipcRenderer.invoke(KB_V2_IPC.reindexDocument, input),
    reindexCollection: (input) => ipcRenderer.invoke(KB_V2_IPC.reindexCollection, input),
    syncProject: (input) => ipcRenderer.invoke(KB_V2_IPC.syncProject, input),
    syncTeamSpace: (input) => ipcRenderer.invoke(KB_V2_IPC.syncTeamSpace, input),
    search: (input) => ipcRenderer.invoke(KB_V2_IPC.search, input),
    buildRagContext: (input) => ipcRenderer.invoke(KB_V2_IPC.buildRagContext, input),
    shareToTeam: (input) => ipcRenderer.invoke(KB_V2_IPC.shareToTeam, input),
    adoptToTask: (input) => ipcRenderer.invoke(KB_V2_IPC.adoptToTask, input),
    listAvailableTasks: (input) => ipcRenderer.invoke(KB_V2_IPC.listAvailableTasks, input),
    getEmbeddingSettings: () => ipcRenderer.invoke(KB_V2_IPC.getEmbeddingSettings),
    updateEmbeddingSettings: (input) => ipcRenderer.invoke(KB_V2_IPC.updateEmbeddingSettings, input),
    onIndexProgress: (listener) => subscribe<KbIndexProgressEvent>(KB_V2_EVENTS.indexProgress, listener),
    getPathForFile: (file) => {
      try {
        return webUtils.getPathForFile(file)
      } catch {
        return ''
      }
    }
  } satisfies KbV2Api,
  onDaemonRuntimeUnavailable: (callback: (event: { projectRoot: string; error: string }) => void) => subscribe(ipcEvent.daemonRuntimeUnavailable, callback),
  onDaemonRuntimeReset: (callback: (event: { projectRoot: string }) => void) => subscribe(ipcEvent.daemonRuntimeReset, callback),
  daemon: {
    protocolVersion: 1,
    status: () => ipcRenderer.invoke(ipcInvoke.daemon.status),
    start: () => ipcRenderer.invoke(ipcInvoke.daemon.start),
    stop: () => ipcRenderer.invoke(ipcInvoke.daemon.stop),
    restart: () => ipcRenderer.invoke(ipcInvoke.daemon.restart),
    inspectRecovery: () => ipcRenderer.invoke(ipcInvoke.daemon.inspectRecovery),
    health: () => ipcRenderer.invoke(ipcInvoke.daemon.health),
    refreshHealth: () => ipcRenderer.invoke(ipcInvoke.daemon.refreshHealth),
    setAutoSwitchOnIdle: (enabled) => ipcRenderer.invoke(ipcInvoke.daemon.setAutoSwitchOnIdle, { enabled }),
    switchNow: (input) => ipcRenderer.invoke(ipcInvoke.daemon.switchNow, input),
    onHealthChanged: (listener) => subscribe(ipcEvent.daemonHealthChanged, listener),
    onOpenSettings: (listener) => subscribe(ipcEvent.daemonOpenSettings, listener),
    preferences: () => ipcRenderer.invoke(ipcInvoke.daemon.preferences),
    setPreferences: (input) => ipcRenderer.invoke(ipcInvoke.daemon.setPreferences, input),
    reconcileStartup: (originalCommandId) => ipcRenderer.invoke(ipcInvoke.daemon.reconcileStartup, { originalCommandId }),
    logs: (input) => ipcRenderer.invoke(ipcInvoke.daemon.logs, input)
  } satisfies DaemonApi,
  integrations: {
    authorize: (input) => ipcRenderer.invoke(ipcInvoke.integration.authorize, input),
    cancelAuthorization: (requestId) => ipcRenderer.invoke(ipcInvoke.integration.cancelAuthorization, { requestId }),
    onChanged: (callback) => subscribe(ipcEvent.integrationsChanged, () => callback()),
    cancelRead: (requestId) => ipcRenderer.invoke(ipcInvoke.integration.cancelRead, { requestId }),
    list: () => ipcRenderer.invoke(ipcInvoke.integration.list),
    saveConnection: (input) => ipcRenderer.invoke(ipcInvoke.integration.saveConnection, input),
    removeConnection: (input) => ipcRenderer.invoke(ipcInvoke.integration.removeConnection, input),
    inspect: (input) => ipcRenderer.invoke(ipcInvoke.integration.inspect, input),
    saveBinding: (input) => ipcRenderer.invoke(ipcInvoke.integration.saveBinding, input),
    removeBinding: (input) => ipcRenderer.invoke(ipcInvoke.integration.removeBinding, input),
    repositories: (input) => ipcRenderer.invoke(ipcInvoke.integration.repositories, input),
    pullRequests: (input) => ipcRenderer.invoke(ipcInvoke.integration.pullRequests, input),
    links: (input) => ipcRenderer.invoke(ipcInvoke.integration.links, input),
    attach: (input) => ipcRenderer.invoke(ipcInvoke.integration.attach, input),
    unlink: (input) => ipcRenderer.invoke(ipcInvoke.integration.unlink, input),
    previewNotification: (input) => ipcRenderer.invoke(ipcInvoke.integration.previewNotification, input),
    sendNotification: (input) => ipcRenderer.invoke(ipcInvoke.integration.sendNotification, input),
    jiraContext: (input) => ipcRenderer.invoke(ipcInvoke.integration.jiraContext, input),
    jiraSearch: (input) => ipcRenderer.invoke(ipcInvoke.integration.jiraSearch, input),
    jiraTransitions: (input) => ipcRenderer.invoke(ipcInvoke.integration.jiraTransitions, input),
    jiraTransition: (input) => ipcRenderer.invoke(ipcInvoke.integration.jiraTransition, input),
    jiraComment: (input) => ipcRenderer.invoke(ipcInvoke.integration.jiraComment, input)
  } satisfies IntegrationApi,
  pickProject: () => ipcRenderer.invoke(ipcInvoke.project.pick),
  openProject: (root: string) => ipcRenderer.invoke(ipcInvoke.project.open, root),
  getSnapshot: () => ipcRenderer.invoke(ipcInvoke.project.snapshot),
  closeProject: () => ipcRenderer.invoke(ipcInvoke.project.close),
  onSnapshotUpdated: (cb: (s: ProjectSnapshot) => void) => subscribe(ipcEvent.snapshotUpdated, cb),
  syncProjectSnapshot: (request: ProjectSnapshotSync) => ipcRenderer.invoke(ipcInvoke.project.syncSnapshot, request),
  onSnapshotDelta: (callback: (delta: ProjectSnapshotDelta) => void) => subscribe(ipcEvent.snapshotDelta, callback),

  updateTask: (taskDir: string, patch: TaskPatch, expectedMtime?: number) =>
    ipcRenderer.invoke(ipcInvoke.task.update, taskDir, patch, expectedMtime),
  /* C1–C3：本机开发工具（只读 Git + 有归属的工程运行） */
  devtoolsGitStatus: (root?: string) => ipcRenderer.invoke(ipcInvoke.devtools.gitStatus, root),
  devtoolsGitFileDiff: (relPath: string, staged: boolean, root?: string, untracked?: boolean) =>
    ipcRenderer.invoke(ipcInvoke.devtools.gitFileDiff, relPath, staged, root, untracked),
  devtoolsGitHistory: (request: GitHistoryRequest) => ipcRenderer.invoke(ipcInvoke.devtools.gitHistory, request),
  devtoolsGitCommit: (request: GitCommitRequest) => ipcRenderer.invoke(ipcInvoke.devtools.gitCommit, request),
  devtoolsGitCommitDiff: (request: GitCommitDiffRequest) => ipcRenderer.invoke(ipcInvoke.devtools.gitCommitDiff, request),
  devtoolsListScripts: (dir: string) => ipcRenderer.invoke(ipcInvoke.devtools.listScripts, dir),
  devRunStart: (dir: string, script: string) => ipcRenderer.invoke(ipcInvoke.devtools.devRunStart, dir, script),
  devRunStop: (id: string) => ipcRenderer.invoke(ipcInvoke.devtools.devRunStop, id),
  devRunStopAll: () => ipcRenderer.invoke(ipcInvoke.devtools.devRunStopAll),
  devRunList: () => ipcRenderer.invoke(ipcInvoke.devtools.devRunList),
  deleteTask: (taskDir: string, expectedMtime?: number) =>
    ipcRenderer.invoke(ipcInvoke.task.delete, taskDir, expectedMtime),
  createTaskFromJira: (input: Record<string, unknown>) => ipcRenderer.invoke(ipcInvoke.task.createFromJira, input),
  readTextFile: (absPath: string) => ipcRenderer.invoke(ipcInvoke.fs.readText, absPath),
  /* S0 G2：文档限界读取（revision 随内容变化；缺失/坏行/超限走诊断而非错误伪装） */
  documentRead: (scope: DocumentReadScope, input: DocumentReadRequest) =>
    ipcRenderer.invoke(ipcInvoke.document.read, scope, input) as Promise<DocumentReadOutcome>,
  /* S0 G2：行级版本比较（jsdiff worker；2MiB/侧 + 1s 超时；Git 基线不可用为中性降级） */
  documentDiff: (scope: DocumentReadScope, input: DocumentDiffRequest) =>
    ipcRenderer.invoke(ipcInvoke.document.diff, scope, input) as Promise<DocumentDiffOutcome>,
  /* S0 G2 第三片：注册/解除阅读会话的定向变更监听（design §5.2） */
  documentWatch: (scope: DocumentReadScope, input: { relativePath: string; knownRevision: string | null }) =>
    ipcRenderer.invoke(ipcInvoke.document.watch, scope, input) as Promise<DocumentWatchOutcome>,
  documentUnwatch: (canonicalPath: string, watchId?: string) => ipcRenderer.invoke(ipcInvoke.document.unwatch, canonicalPath, watchId),
  onDocumentChanged: (cb: (e: DocumentChangedEvent) => void) => subscribe(ipcEvent.documentChanged, cb),
  /* S0 G3：观测事件查询（limit≤100；cursor epoch 不符 → resetRequired 全量重拉） */
  observationQuery: (scope: ObservationScope, request: ObservationQueryRequest) =>
    ipcRenderer.invoke(ipcInvoke.observation.query, scope, request) as Promise<ObservationQuerySuccess | IpcFail>,
  /* S0 G3：订阅增量（返回快照基准 cursor；增量经 onObservationEvents 推送，按 eventId 去重）。pollMs=轮询请求（可见 1s/后台 5s，主进程夹取 [1000,5000]） */
  observationSubscribe: (scope: ObservationScope, options?: { afterCursor?: ObservationCursor; pollMs?: number }) =>
    ipcRenderer.invoke(ipcInvoke.observation.subscribe, scope, options) as Promise<ObservationSubscribeResult | IpcFail>,
  observationUnsubscribe: (subscriptionId: string) => ipcRenderer.invoke(ipcInvoke.observation.unsubscribe, subscriptionId),
  onObservationEvents: (cb: (e: ObservationSubscriptionPush) => void) =>
    subscribe(ipcEvent.observationEvents, cb),
  /* S0 G3 第二片：绑定/健康综合状态（含绑定 workspaceId） */
  observationHealth: () =>
    ipcRenderer.invoke(ipcInvoke.observation.health) as Promise<ObservationStatusResult | IpcFail>,
  /* G3 走查补全：首次显式绑定当前项目（未绑定分支的唯一入口，design §3.1） */
  observationBind: () =>
    ipcRenderer.invoke(ipcInvoke.observation.bind) as Promise<
      { ok: true; bound: boolean; bindingStatus: string; status: ObservationStatusResult } | IpcFail
    >,
  /* S0 G3 第二片：启用/停用采集（需已有绑定） */
  observationSetEnabled: (enabled: boolean) =>
    ipcRenderer.invoke(ipcInvoke.observation.setEnabled, enabled) as Promise<
      { ok: true; health: import('@shared/observability/store').ObservationHealth } | IpcFail
    >,
  /* S0 G3 第二片：清理观测（retention=保留策略；all=清空观测记录，epoch 更换） */
  observationCleanup: (mode: 'retention' | 'all') =>
    ipcRenderer.invoke(ipcInvoke.observation.cleanup, mode) as Promise<
      { ok: true; removed: number; resumed: boolean } | { ok: true; storeEpoch: string } | IpcFail
    >,
  writeSpecFile: (absPath: string, content: string, expectedMtime?: number) =>
    ipcRenderer.invoke(ipcInvoke.fs.writeSpec, absPath, content, expectedMtime),
  specBacklinks: () => ipcRenderer.invoke(ipcInvoke.spec.backlinks),
  revealInExplorer: (p: string) => ipcRenderer.invoke(ipcInvoke.shell.reveal, p),
  openInEditor: (p: string) => ipcRenderer.invoke(ipcInvoke.shell.openInEditor, p),
  openExternal: (url: string) => ipcRenderer.invoke(ipcInvoke.shell.openExternal, url),
  openLocalDocument: (href: string) => ipcRenderer.invoke(ipcInvoke.shell.openLocalDocument, href),

  getSettings: () => ipcRenderer.invoke(ipcInvoke.settings.get),
  setDefaultConversationModel: (input: { modelId: string; expectedDefaultId?: string }) => ipcRenderer.invoke(ipcInvoke.settings.setDefaultConversationModel, input),
  onConversationDefaultsChanged: (cb: () => void) => { const listener = (): void => cb(); ipcRenderer.on(ipcEvent.conversationDefaultsChanged, listener); return () => ipcRenderer.removeListener(ipcEvent.conversationDefaultsChanged, listener) },
  onThemeChanged: (cb: (theme: Settings['theme']) => void) => subscribe(ipcEvent.themeChanged, cb),
  setSettings: (patch: Partial<Settings>) => ipcRenderer.invoke(ipcInvoke.settings.set, patch),

  runCli: (args: string[]) => ipcRenderer.invoke(ipcInvoke.cli.run, args),
  abortCli: (runId: number) => ipcRenderer.invoke(ipcInvoke.cli.abort, runId),
  onCliOutput: (cb: (e: RunEvent) => void) => subscribe(ipcEvent.cliOutput, cb),
  onCliDone: (cb: (e: RunDoneEvent) => void) => subscribe(ipcEvent.cliDone, cb),

  conversationWorkRoot: () => ipcRenderer.invoke(ipcInvoke.conversation.workRoot),
  conversationProjectWorkbench: (input: Parameters<DesktopApi['conversationProjectWorkbench']>[0]) =>
    ipcRenderer.invoke(ipcInvoke.conversation.projectWorkbench, input),
  conversationWorkTaskAction: (input: Parameters<DesktopApi['conversationWorkTaskAction']>[0]) =>
    ipcRenderer.invoke(ipcInvoke.conversation.workTaskAction, input),
  conversationPersonalPreferences: (input: Parameters<DesktopApi['conversationPersonalPreferences']>[0]) =>
    ipcRenderer.invoke(ipcInvoke.conversation.personalPreferences, input),
  conversationCodeTaskAction: (input: Parameters<NonNullable<DesktopApi['conversationCodeTaskAction']>>[0]) =>
    ipcRenderer.invoke(ipcInvoke.conversation.codeTaskAction, input),
  conversationTaskScope: (task: Parameters<DesktopApi['conversationTaskScope']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.taskScope, task),
  conversationModels: (cwd: string, task?: Parameters<DesktopApi['conversationTaskScope']>[0]) =>
    ipcRenderer.invoke(ipcInvoke.conversation.models, cwd, ...(task === undefined ? [] : [task])),
  conversationCreate: (input: Parameters<DesktopApi['conversationCreate']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.create, input),
  conversationList: (root: string, filter?: Parameters<DesktopApi['conversationList']>[1]) => ipcRenderer.invoke(ipcInvoke.conversation.list, root, filter),
  conversationListAll: (filter?: Parameters<DesktopApi['conversationListAll']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.listAll, filter),
  conversationSearch: (root: string, input: Parameters<DesktopApi['conversationSearch']>[1]) => ipcRenderer.invoke(ipcInvoke.conversation.search, root, input),
  conversationSearchAll: (input: Parameters<DesktopApi['conversationSearchAll']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.searchAll, input),
  conversationCheckpointDiff: (input: Parameters<DesktopApi['conversationCheckpointDiff']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.checkpointDiff, input),
  conversationTranslateReasoning: (input: Parameters<DesktopApi['conversationTranslateReasoning']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.translateReasoning, input),
  conversationUsageLimits: (options?: Parameters<DesktopApi['conversationUsageLimits']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.usageLimits, options),
  conversationRead: (threadId: string, root: string, task?: Parameters<DesktopApi['conversationTaskScope']>[0], observationId?: string) =>
    ipcRenderer.invoke(ipcInvoke.conversation.read, threadId, root, ...(observationId !== undefined ? [task, observationId] : task === undefined ? [] : [task])),
  conversationEvents: (input: Parameters<DesktopApi['conversationEvents']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.events, input),
  conversationCommand: (commandId: string, root: string, task?: Parameters<DesktopApi['conversationTaskScope']>[0]) =>
    ipcRenderer.invoke(ipcInvoke.conversation.command, commandId, root, ...(task === undefined ? [] : [task])),
  conversationApply: (input: Parameters<DesktopApi['conversationApply']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.apply, input),
  conversationThreadCommand: (input: Parameters<DesktopApi['conversationThreadCommand']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.threadCommand, input),
  conversationEventDelta: (input: Parameters<DesktopApi['conversationEventDelta']>[0], observationId?: string) =>
    ipcRenderer.invoke(ipcInvoke.conversation.eventDelta, input, ...(observationId === undefined ? [] : [observationId])),
  conversationObservedDelta: (observationId: string, cursor: Parameters<DesktopApi['conversationObservedDelta']>[1]) =>
    ipcRenderer.invoke(ipcInvoke.conversation.observedDelta, observationId, cursor),
  conversationReleaseObservation: (observationId: string) => ipcRenderer.invoke(ipcInvoke.conversation.releaseObservation, observationId),
  onConversationActivity: (callback: (observationId: string) => void) => subscribe<string>(ipcEvent.conversationActivity, callback),
  conversationHistory: (input: Parameters<DesktopApi['conversationHistory']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.history, input),
  conversationDrivers: (cwd: string, task?: Parameters<DesktopApi['conversationTaskScope']>[0]) =>
    ipcRenderer.invoke(ipcInvoke.conversation.drivers, cwd, ...(task === undefined ? [] : [task])),
  conversationDescribeDriver: (input: Parameters<DesktopApi['conversationDescribeDriver']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.describeDriver, input),
  conversationAttachmentStage: (input: Parameters<DesktopApi['conversationAttachmentStage']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.attachmentStage, input),
  conversationAttachmentPick: (input: Parameters<DesktopApi['conversationAttachmentPick']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.attachmentPick, input),
  conversationAttachmentList: (input: Parameters<DesktopApi['conversationAttachmentList']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.attachmentList, input),
  conversationAttachmentRelease: (input: Parameters<DesktopApi['conversationAttachmentRelease']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.attachmentRelease, input),
  conversationAttachmentRead: (input: Parameters<DesktopApi['conversationAttachmentRead']>[0]) => ipcRenderer.invoke(ipcInvoke.conversation.attachmentRead, input),
  acpAgents: () => ipcRenderer.invoke(ipcInvoke.acp.agents),
  acpPiWebPreviewOpen: (input: import('@shared/pi-web-preview').PiWebPreviewOpenInput) => ipcRenderer.invoke(ipcInvoke.acp.piWebPreviewOpen, input),
  acpPiWebPreviewStatus: (id: string) => ipcRenderer.invoke(ipcInvoke.acp.piWebPreviewStatus, id),
  acpPiWebPreviewClose: (id: string) => ipcRenderer.invoke(ipcInvoke.acp.piWebPreviewClose, id),
  acpPiWebPreviewOpenExternal: (id: string) => ipcRenderer.invoke(ipcInvoke.acp.piWebPreviewOpenExternal, id),
  acpProfiles: () => ipcRenderer.invoke(ipcInvoke.acp.profiles),
  acpProfileSave: (profile: import('@shared/types').AcpAgentProfile) => ipcRenderer.invoke(ipcInvoke.acp.profileSave, profile),
  acpProfileDelete: (id: string) => ipcRenderer.invoke(ipcInvoke.acp.profileDelete, id),
  acpRuntimeRefresh: () => ipcRenderer.invoke(ipcInvoke.acp.runtimeRefresh),
  acpRuntimeSetup: (runtimeId: string) => ipcRenderer.invoke(ipcInvoke.acp.runtimeSetup, runtimeId),
  acpRuntimeSetupStatus: (runtimeId?: string) => ipcRenderer.invoke(ipcInvoke.acp.runtimeSetupStatus, runtimeId),
  acpRuntimeNodePick: () => ipcRenderer.invoke(ipcInvoke.acp.runtimeNodePick),
  acpRuntimeTestConnection: (runtimeId: string) => ipcRenderer.invoke(ipcInvoke.acp.runtimeTest, runtimeId),
  acpRuntimePathPick: (runtimeId: string) => ipcRenderer.invoke(ipcInvoke.acp.runtimePathPick, runtimeId),
  acpRegistryList: (refresh?: boolean) => ipcRenderer.invoke(ipcInvoke.acp.registryList, refresh),
  acpRegistrySearch: (input?: Parameters<DesktopApi['acpRegistrySearch']>[0]) => ipcRenderer.invoke(ipcInvoke.acp.registrySearch, input),
  acpLocalProviderList: () => ipcRenderer.invoke(ipcInvoke.acp.localProviderList),
  acpLocalProviderSave: (input: Parameters<DesktopApi['acpLocalProviderSave']>[0]) => ipcRenderer.invoke(ipcInvoke.acp.localProviderSave, input),
  acpLocalProviderDelete: (id: string) => ipcRenderer.invoke(ipcInvoke.acp.localProviderDelete, id),
  acpProviderCapabilities: (runtimeId: string) => ipcRenderer.invoke(ipcInvoke.acp.providerCapabilities, runtimeId),
  onAcpState: (cb: (e: import('@shared/types').AcpStateEvent) => void) => subscribe(ipcEvent.acpState, cb),
  onAcpOutput: (cb: (e: import('@shared/types').TimelineEvent) => void) => subscribe(ipcEvent.acpOutput, cb),
  onAcpDone: (cb: (e: import('@shared/types').AcpDoneEvent) => void) =>
    subscribe(ipcEvent.acpDone, cb),

  gitTaskInfo: (dirName: string) => ipcRenderer.invoke(ipcInvoke.git.taskInfo, dirName),
  gitCreateBranch: (name: string, fromBase: string) => ipcRenderer.invoke(ipcInvoke.git.createBranch, name, fromBase),

  getAnalytics: () => ipcRenderer.invoke(ipcInvoke.analytics.get),
  generateReport: (scope: 'personal' | 'team') => ipcRenderer.invoke(ipcInvoke.report.generate, scope),
  saveReport: (fileName: string, markdown: string) => ipcRenderer.invoke(ipcInvoke.report.save, fileName, markdown),

  channelList: () => ipcRenderer.invoke(ipcInvoke.channel.list),
  channelSend: (name: string, text: string) => ipcRenderer.invoke(ipcInvoke.channel.send, name, text),
  channelAction: (args: string[]) => ipcRenderer.invoke(ipcInvoke.channel.action, args),
  channelDispatch: (input: { taskDir?: string; text?: string; channel?: string }) =>
    ipcRenderer.invoke(ipcInvoke.channel.dispatch, input),

  studioScan: () => ipcRenderer.invoke(ipcInvoke.studio.scan),
  studioRead: (absPath: string) => ipcRenderer.invoke(ipcInvoke.studio.read, absPath),
  studioWrite: (absPath: string, content: string, expectedMtime?: number) =>
    ipcRenderer.invoke(ipcInvoke.studio.write, absPath, content, expectedMtime),
  studioSetConfig: (patch: Record<string, unknown>) => ipcRenderer.invoke(ipcInvoke.studio.setConfig, patch),
  studioSetDeveloper: (content: string) => ipcRenderer.invoke(ipcInvoke.studio.setDeveloper, content),
  studioCreateWorkflow: (id: string) => ipcRenderer.invoke(ipcInvoke.studio.createWorkflow, id),
  studioCreateExtension: (kind: ExtKind, platform: string, name: string) =>
    ipcRenderer.invoke(ipcInvoke.studio.createExtension, kind, platform, name),
  studioDeleteFile: (absPath: string) => ipcRenderer.invoke(ipcInvoke.studio.delete, absPath),

  kbSearch: (library: KbLibrary | 'all', query: string, scope?: import('@shared/types').KbSearchScope) => ipcRenderer.invoke(ipcInvoke.kb.search, library, query, scope),
  kbBrowse: (input: import('@shared/types').KbBrowseInput) => ipcRenderer.invoke(ipcInvoke.kb.browse, input),
  kbSaveNote: (fileName: string, content: string) => ipcRenderer.invoke(ipcInvoke.kb.saveNote, fileName, content),
  kbDeleteNote: (fileName: string) => ipcRenderer.invoke(ipcInvoke.kb.deleteNote, fileName),
  kbQaHistory: () => ipcRenderer.invoke(ipcInvoke.kb.qaHistory),
  kbQaSave: (entry: { question: string; answer: string; sources?: Array<{ title: string; path: string; library?: string }> }) =>
    ipcRenderer.invoke(ipcInvoke.kb.qaSave, entry),
  kbQaClear: () => ipcRenderer.invoke(ipcInvoke.kb.qaClear),

  teamDesktop: {
    executionRead: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.executionRead, input),
    executionHistory: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.executionHistory, input),
    executionCommand: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.executionCommand, input),
    executionReconcile: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.executionReconcile, input),
    executionPending: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.executionPending, input),
    ruleDeliveryHistory: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.ruleDeliveryHistory, input),
    ruleDeliveryReview: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.ruleDeliveryReview, input),
    authOptions: (origin) => ipcRenderer.invoke(ipcInvoke.teamDesktop.authOptions, origin),
    accounts: () => ipcRenderer.invoke(ipcInvoke.teamDesktop.accounts),
    login: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.login, input),
    register: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.register, input),
    logout: (id) => ipcRenderer.invoke(ipcInvoke.teamDesktop.logout, id),
    organizations: (id, options) => ipcRenderer.invoke(ipcInvoke.teamDesktop.organizations, id, options),
    createOrganization: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.createOrganization, input),
    workspaces: (id, options) => ipcRenderer.invoke(ipcInvoke.teamDesktop.workspaces, id, options),
    createWorkspace: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.createWorkspace, input),
    createInvitation: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.createInvitation, input),
    invitations: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.invitations, input),
    revokeInvitation: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.revokeInvitation, input),
    inspectInvitation: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.inspectInvitation, input),
    acceptInvitation: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.acceptInvitation, input),
    connectWorkspace: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.connectWorkspace, input),
    connections: () => ipcRenderer.invoke(ipcInvoke.teamDesktop.connections),
    connectionContext: (id) => ipcRenderer.invoke(ipcInvoke.teamDesktop.connectionContext, id),
    beginPairing: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.beginPairing, input),
    openPairing: (id) => ipcRenderer.invoke(ipcInvoke.teamDesktop.openPairing, id),
    pollPairing: (id) => ipcRenderer.invoke(ipcInvoke.teamDesktop.pollPairing, id),
    disconnect: (id) => ipcRenderer.invoke(ipcInvoke.teamDesktop.disconnect, id),
    heartbeat: (id) => ipcRenderer.invoke(ipcInvoke.teamDesktop.heartbeat, id),
    queueAuthoredPublication: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.queueAuthoredPublication, input),
    queueFeedback: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.queueFeedback, input),
    outbox: (id, options) => ipcRenderer.invoke(ipcInvoke.teamDesktop.outbox, id, options),
    cancelQueued: (id) => ipcRenderer.invoke(ipcInvoke.teamDesktop.cancelQueued, id),
    dispatch: (id, options) => ipcRenderer.invoke(ipcInvoke.teamDesktop.dispatch, id, options),
    reconcile: (id) => ipcRenderer.invoke(ipcInvoke.teamDesktop.reconcile, id),
    readDocument: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.readDocument, input),
    listMaterials: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.listMaterials, input),
    listVersions: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.listVersions, input),
    listFeedback: (input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.listFeedback, input),
    syncEvents: (id) => ipcRenderer.invoke(ipcInvoke.teamDesktop.syncEvents, id),
    refreshSharedSnapshot: (id) => ipcRenderer.invoke(ipcInvoke.teamDesktop.refreshSharedSnapshot, id),
    cachedSnapshot: (id) => ipcRenderer.invoke(ipcInvoke.teamDesktop.cachedSnapshot, id),
    queueWorkflowMaterial: (root, input) => ipcRenderer.invoke(ipcInvoke.teamDesktop.queueWorkflowMaterial, root, input),
    onChanged: (callback) => subscribe(ipcEvent.teamDesktopChanged, callback)
  } satisfies import('@shared/team-desktop-bridge').TeamDesktopBridgeApi,
  managedWorkflow: {
    templates: (root) => ipcRenderer.invoke(ipcInvoke.workflow.templates, root),
    preview: (root, input) => ipcRenderer.invoke(ipcInvoke.workflow.preview, root, input),
    start: (root, input) => ipcRenderer.invoke(ipcInvoke.workflow.start, root, input),
    snapshot: (root, input) => ipcRenderer.invoke(ipcInvoke.workflow.snapshot, root, input),
    events: (root, input) => ipcRenderer.invoke(ipcInvoke.workflow.events, root, input),
    stop: (root, input) => ipcRenderer.invoke(ipcInvoke.workflow.stop, root, input),
    artifact: (root, input) => ipcRenderer.invoke(ipcInvoke.workflow.artifact, root, input),
    previewRevision: (root, input) => ipcRenderer.invoke(ipcInvoke.workflow.previewRevision, root, input),
    acceptRevision: (root, input) => ipcRenderer.invoke(ipcInvoke.workflow.acceptRevision, root, input),
    cancelRevision: (root, input) => ipcRenderer.invoke(ipcInvoke.workflow.cancelRevision, root, input),
    revisionStatus: (root, input) => ipcRenderer.invoke(ipcInvoke.workflow.revisionStatus, root, input),
    inspectRecovery: (root, input) => ipcRenderer.invoke(ipcInvoke.workflow.inspectRecovery, root, input),
    recoveryArtifact: (root, input) => ipcRenderer.invoke(ipcInvoke.workflow.recoveryArtifact, root, input),
    subscribe: (root, input) => ipcRenderer.invoke(ipcInvoke.workflow.subscribe, root, input),
    unsubscribe: (leaseId) => ipcRenderer.invoke(ipcInvoke.workflow.unsubscribe, leaseId),
    onOutput: (callback) => subscribe(ipcEvent.workflowOutput, callback),
    onDone: (callback) => subscribe(ipcEvent.workflowDone, callback)
  } satisfies import('@shared/workflow-desktop').WorkflowDesktopApi,
  flowList: () => ipcRenderer.invoke(ipcInvoke.flow.list),
  flowRead: (id: string) => ipcRenderer.invoke(ipcInvoke.flow.read, id),
  flowSave: (def: import('@shared/types').FlowDef) => ipcRenderer.invoke(ipcInvoke.flow.save, def),
  flowDelete: (id: string) => ipcRenderer.invoke(ipcInvoke.flow.delete, id),
  flowGenerate: (description: string) => ipcRenderer.invoke(ipcInvoke.flow.generate, description),
  flowTemplates: () => ipcRenderer.invoke(ipcInvoke.flow.templates),
  flowInstallTemplate: (def: import('@shared/types').FlowDef) => ipcRenderer.invoke(ipcInvoke.flow.installTemplate, def),
  flowRun: (id: string, input: Record<string, string>) => ipcRenderer.invoke(ipcInvoke.flow.run, id, input),
  flowAbort: (runId: string) => ipcRenderer.invoke(ipcInvoke.flow.abort, runId),
  flowRuns: (limit?: number) => ipcRenderer.invoke(ipcInvoke.flow.runs, limit),
  onFlowOutput: (cb: (e: import('@shared/types').FlowRunEvent) => void) => subscribe(ipcEvent.flowOutput, cb),
  onFlowDone: (cb: (e: { runId: string; flowId: string; status: string; error?: string; flowName?: string }) => void) =>
    subscribe(ipcEvent.flowDone, cb),

  /* WeKnora 桥接统一兜底：旧主进程（无对应通道）时降级为 ok:false，不产生未处理 rejection */
  weknoraTest: (cfg: WeknoraConfig) =>
    ipcRenderer.invoke(ipcInvoke.weknora.test, cfg).catch((e: Error) => ({ ok: false, error: e?.message ?? String(e) })),
  weknoraSearch: (query: string, limit?: number) =>
    ipcRenderer
      .invoke(ipcInvoke.weknora.search, query, limit)
      .catch((e: Error) => ({ ok: false, error: e?.message ?? String(e), hits: [], elapsedMs: 0 })),
  weknoraListDocs: (kbId: string) =>
    ipcRenderer.invoke(ipcInvoke.weknora.listDocs, kbId).catch((e: Error) => ({ ok: false, error: e?.message ?? String(e) })),
  weknoraRead: (knowledgeId: string) =>
    ipcRenderer.invoke(ipcInvoke.weknora.read, knowledgeId).catch((e: Error) => ({ ok: false, error: e?.message ?? String(e) })),
  weknoraTestMcp: (url: string, token: string) =>
    ipcRenderer.invoke(ipcInvoke.weknora.testMcp, url, token).catch((e: Error) => ({ ok: false, error: e?.message ?? String(e) })),

  aiChat: (messages: ChatMessage[]) => ipcRenderer.invoke(ipcInvoke.ai.chat, messages),
  aiTest: (cfg: AiConfig) => ipcRenderer.invoke(ipcInvoke.ai.test, cfg),
  aiTestConnection: (baseUrl: string) => ipcRenderer.invoke(ipcInvoke.ai['test-connection'], baseUrl),
  aiFetchModels: (provider: ModelProvider) => ipcRenderer.invoke(ipcInvoke.ai['fetch-models'], provider),
  aiTestModel: (provider: ModelProvider, modelId: string) => ipcRenderer.invoke(ipcInvoke.ai['test-model'], provider, modelId),
  aiPrdDraft: (dirName: string) => ipcRenderer.invoke(ipcInvoke.ai.prdDraft, dirName),
  aiSummary: (dirName: string) => ipcRenderer.invoke(ipcInvoke.ai.summary, dirName),
  aiPlan: (input: { title: string; description: string; jiraKey?: string; jiraUrl?: string }) =>
    ipcRenderer.invoke(ipcInvoke.ai.plan, input),
  taskCreateFromPlan: (input: Record<string, unknown>) => ipcRenderer.invoke(ipcInvoke.task.createFromPlan, input),
  taskLinkSubtask: (parentDir: string, childDir: string, remove?: boolean) =>
    ipcRenderer.invoke(ipcInvoke.task.linkSubtask, parentDir, childDir, remove) as Promise<{ ok: boolean; error?: string }>,
  aiSplitEpic: (dirName: string) => ipcRenderer.invoke(ipcInvoke.ai.splitEpic, dirName),
  aiCommitMsg: (dirName: string) => ipcRenderer.invoke(ipcInvoke.ai.commitMsg, dirName),
  aiPrDesc: (dirName: string) => ipcRenderer.invoke(ipcInvoke.ai.prDesc, dirName),
  taskWriteArtifact: (dirName: string, fileName: string, content: string) =>
    ipcRenderer.invoke(ipcInvoke.task.writeArtifact, dirName, fileName, content),
  taskBuildTaskLink: (dirName: string) =>
    ipcRenderer.invoke(ipcInvoke.task.buildTaskLink, dirName) as Promise<
      { ok: true; url: string } | { ok: false; error: string }
    >,
  taskDispatchReview: (dirName: string) =>
    ipcRenderer.invoke(ipcInvoke.task.dispatchReview, dirName) as Promise<{
      ok: boolean
      phase?: string
      error?: string
      report?: string
      channel?: string
    }>,
  taskDispatchPlan: (input: { title: string; requirement: string }) =>
    ipcRenderer.invoke(ipcInvoke.task.dispatchPlan, input) as Promise<{
      ok: boolean
      phase?: string
      error?: string
      report?: string
      channel?: string
    }>,
  taskDispatchAbort: () => ipcRenderer.invoke(ipcInvoke.task.dispatchAbort) as Promise<{ ok: boolean }>,
  onDispatchPhase: (cb: (p: { key: string; label: string; detail?: string }) => void) =>
    subscribe(ipcEvent.dispatchPhase, cb),
  taskContextExpect: (dirName: string) =>
    ipcRenderer.invoke(ipcInvoke.task.contextExpect, dirName) as Promise<
      | { ok: false; error: string }
      | {
          ok: true
          implement: { present: boolean; totalBytes: number; entries: ContextExpectEntry[] }
          check: { present: boolean; totalBytes: number; entries: ContextExpectEntry[] }
          caps: { perFile: number; total: number }
        }
    >,
  taskHandoffBuild: (dirName: string, intent: string, includePrd: boolean) =>
    ipcRenderer.invoke(ipcInvoke.task.handoffBuild, dirName, intent, includePrd) as Promise<{
      ok: boolean
      error?: string
      text: string
      issues: string[]
      files: string[]
      gitLines: string[]
      checkFiles: string[]
      uncheckedSubtasks: string[]
      openQuestions: string[]
    }>,
  desktopSetExplorerMenu: (on: boolean) =>
    ipcRenderer.invoke(ipcInvoke.desktop.setExplorerMenu, on) as Promise<
      { ok: boolean; supported: boolean; reason?: string }
    >,
  taskResolveClipboardTask: () =>
    ipcRenderer.invoke(ipcInvoke.task.resolveClipboardTask) as Promise<
      { ok: true; dirName: string; archived: boolean } | { ok: false; error: string }
    >,

  kbMcpInstall: () => ipcRenderer.invoke(ipcInvoke.kbmcp.install),
  kbMcpStatus: () => ipcRenderer.invoke(ipcInvoke.kbmcp.status),

  gatewayStatus: () => ipcRenderer.invoke(ipcInvoke.gateway.status),
  gatewaySearch: (query: string, limit?: number) => ipcRenderer.invoke(ipcInvoke.gateway.search, query, limit),
  gatewayRecentLogs: () => ipcRenderer.invoke(ipcInvoke.gateway.recentLogs),
  gatewaySyncSpec: (remoteDocId: string, targetFileName: string) =>
    ipcRenderer.invoke(ipcInvoke.gateway.syncSpec, remoteDocId, targetFileName),
  gatewayTestProvider: (providerId: string) => ipcRenderer.invoke(ipcInvoke.gateway.testProvider, providerId),
  gatewayTestTool: (toolName: string, args: Record<string, unknown>) =>
    ipcRenderer.invoke(ipcInvoke.gateway.testTool, toolName, args),
  gatewayUpdateSecurity: (security: GatewaySecurityConfig) =>
    ipcRenderer.invoke(ipcInvoke.gateway.updateSecurity, security),

  editorBridge: (input: import('@shared/editor-bridge').EditorBridgeRequest) => ipcRenderer.invoke(ipcInvoke.access.editorBridge, input),
  accessStatus: () => ipcRenderer.invoke(ipcInvoke.access.status),
  accessRotateToken: () => ipcRenderer.invoke(ipcInvoke.access.rotateToken),

  chatList: () => ipcRenderer.invoke(ipcInvoke.chat.list),
  chatOpen: (id: string, branchId?: string) => ipcRenderer.invoke(ipcInvoke.chat.open, id, branchId),
  studioSyncExtension: (sourcePath: string, targets: string[]) =>
    ipcRenderer.invoke(ipcInvoke.studio.syncExtension, sourcePath, targets),

  generateStandup: () => ipcRenderer.invoke(ipcInvoke.report.standup),

  installCruxCli: () => ipcRenderer.invoke(ipcInvoke.bridge.installCruxCli),
  pullPendingFocus: () => ipcRenderer.invoke(ipcInvoke.bridge.pullFocus),
  copyToClipboard: (text: string) => ipcRenderer.invoke(ipcInvoke.util.clipboard, text),
  setCapsuleMode: (on: boolean) => ipcRenderer.send(ipcInvoke.win.capsule, on),
  openMainTask: (projectRoot: string, taskDir: string) => ipcRenderer.invoke(ipcInvoke.win.openTask, projectRoot, taskDir),
  setCapsuleOnTop: (on: boolean) => ipcRenderer.invoke(ipcInvoke.capsule.onTop, on),
  setCapsuleShape: (shape: 'pill' | 'card') => ipcRenderer.invoke(ipcInvoke.capsule.setShape, shape),
  closeCapsule: () => ipcRenderer.invoke(ipcInvoke.capsule.close),
  resizeCapsule: (width: number, height: number) => ipcRenderer.invoke(ipcInvoke.capsule.resize, width, height),
  showQuickTodo: () => ipcRenderer.invoke(ipcInvoke.quicktodo.show),
  closeQuickTodo: () => ipcRenderer.invoke(ipcInvoke.quicktodo.close),
  onQuickTodoShown: (cb: () => void) => subscribe(ipcEvent.quickTodoShown, cb),
  onToast: (cb: (e: ToastEvent) => void) => subscribe(ipcEvent.toast, cb),
  onBridgeTaskFocus: (cb: (taskDir: string) => void) => subscribe(ipcEvent.bridgeTaskFocus, cb),
  onMaterialUpdated: (cb: (e: MaterialUpdatedEvent) => void) => subscribe(ipcEvent.materialUpdated, cb),
  onFocusLastReading: (cb: () => void) => subscribe(ipcEvent.focusLastReading, cb),
  getMcpInfo: () => ipcRenderer.invoke(ipcInvoke.mcp.info),
  toggleHttpApi: (on: boolean) => ipcRenderer.invoke(ipcInvoke.mcp.toggle, on),

  jiraTest: (cfg: JiraConfig) => ipcRenderer.invoke(ipcInvoke.jira.test, cfg),
  jiraSearch: (cfg: JiraConfig, jql: string) => ipcRenderer.invoke(ipcInvoke.jira.search, cfg, jql),
  /* G4 第二片：分页查询（完整字段 + 完整性口径；sample ≠ 失败） */
  jiraSearchPaged: (cfg: JiraConfig, jql: string, opts?: { maxPages?: number }) =>
    ipcRenderer.invoke(ipcInvoke.jira.searchPaged, cfg, jql, opts),
  jiraTransitions: (cfg: JiraConfig, key: string) => ipcRenderer.invoke(ipcInvoke.jira.transitions, cfg, key),
  jiraTransition: (cfg: JiraConfig, key: string, transitionId: string) =>
    ipcRenderer.invoke(ipcInvoke.jira.transition, cfg, key, transitionId),
  jiraComment: (cfg: JiraConfig, key: string, body: string) => ipcRenderer.invoke(ipcInvoke.jira.comment, cfg, key, body),

  gitlabTest: (cfg: GitLabConfig) => ipcRenderer.invoke(ipcInvoke.gitlab.test, cfg),
  gitlabTaskStatus: (dirName: string) => ipcRenderer.invoke(ipcInvoke.gitlab.taskStatus, dirName),
  gitlabCreateMr: (dirName: string) => ipcRenderer.invoke(ipcInvoke.gitlab.createMr, dirName),

  createTask: (input: { title: string; description: string; priority: string }) =>
    ipcRenderer.invoke(ipcInvoke.task.create, input),

  todoList: () => ipcRenderer.invoke(ipcInvoke.todo.list),
  todoSave: (input: {
    id?: string
    title: string
    description: string
    priority?: string
    source?: 'jira' | 'manual'
    jiraKey?: string
    jiraUrl?: string
    status?: 'pending' | 'converted' | 'dismissed'
  }) => ipcRenderer.invoke(ipcInvoke.todo.save, input),
  todoDelete: (id: string) => ipcRenderer.invoke(ipcInvoke.todo.delete, id),

  onInboxNew: (cb: (e: InboxNewEvent) => void) => subscribe(ipcEvent.inboxNew, cb),

  docsSearch: (query: string, group: 'all' | 'spec' | 'workspace', requestId?: string) =>
    ipcRenderer.invoke(ipcInvoke.docs.search, query, group, requestId),
  cancelDocsSearch: (requestId: string) => ipcRenderer.invoke(ipcInvoke.docs.cancel, requestId),

  windowMinimize: () => ipcRenderer.send(ipcInvoke.win.minimize),
  windowMaximize: () => ipcRenderer.send(ipcInvoke.win.maximize),
  windowClose: () => ipcRenderer.send(ipcInvoke.win.close),
  appQuit: () => ipcRenderer.invoke(ipcInvoke.win.quit),
  onWindowMaximized: (cb: (maximized: boolean) => void) => subscribe(ipcEvent.windowMaximized, cb),
  onResourceTier: (cb: (event: ResourceTierEvent) => void) => subscribe<ResourceTierEvent>(ipcEvent.resourceTier, cb),
  clearWebFrameCache: () => { webFrame.clearCache() },
  prewarmIntent: (intent: PrewarmIntent) =>
    ipcRenderer.invoke(ipcInvoke.resource.prewarmIntent, intent) as Promise<{ ok: boolean; skipped?: boolean }>,

  docOpen: (opts: { key: string; title: string; file: string; theme: string }) =>
    ipcRenderer.invoke(ipcInvoke.doc.open, opts) as Promise<{ ok: boolean; focused?: boolean; error?: string }>,
  docRead: (path: string) =>
    ipcRenderer.invoke(ipcInvoke.doc.read, path) as Promise<{
      ok: boolean
      content?: string
      mtime?: number
      error?: string
    }>,
  docSetPin: (on: boolean) => ipcRenderer.invoke(ipcInvoke.doc.setPin, on) as Promise<{ ok: boolean; pinned?: boolean; error?: string }>,
  documentVersions: (...args: Parameters<DocumentWindowApi['documentVersions']>) => ipcRenderer.invoke(ipcInvoke.doc.versions, ...args),
  documentCaptureVersion: (...args: Parameters<DocumentWindowApi['documentCaptureVersion']>) => ipcRenderer.invoke(ipcInvoke.doc.captureVersion, ...args),
  documentCompareVersions: (...args: Parameters<DocumentWindowApi['documentCompareVersions']>) => ipcRenderer.invoke(ipcInvoke.doc.compareVersions, ...args),
  documentOpenWindow: (...args: Parameters<DocumentWindowApi['documentOpenWindow']>) => ipcRenderer.invoke(ipcInvoke.doc.openVersion, ...args),
  documentWindowBootstrap: () => ipcRenderer.invoke(ipcInvoke.doc.bootstrap),
  documentWindowSourceState: () => ipcRenderer.invoke(ipcInvoke.doc.sourceState),
  documentWindowRead: (...args: Parameters<DocumentWindowApi['documentWindowRead']>) => ipcRenderer.invoke(ipcInvoke.doc.current, ...args),
  documentWindowWatch: (...args: Parameters<DocumentWindowApi['documentWindowWatch']>) => ipcRenderer.invoke(ipcInvoke.doc.watch, ...args),
  documentWindowUnwatch: (...args: Parameters<DocumentWindowApi['documentWindowUnwatch']>) => ipcRenderer.invoke(ipcInvoke.doc.unwatch, ...args),
  documentWindowDiff: (...args: Parameters<DocumentWindowApi['documentWindowDiff']>) => ipcRenderer.invoke(ipcInvoke.doc.diff, ...args),
  documentWindowReturn: () => ipcRenderer.invoke(ipcInvoke.doc.returnOrigin),
  onDocumentOriginReturn: (callback: (origin: DocumentOriginReturn) => void) => subscribe(ipcEvent.documentOriginReturn, callback)
}

export type Api = typeof api

contextBridge.exposeInMainWorld('crux', api)

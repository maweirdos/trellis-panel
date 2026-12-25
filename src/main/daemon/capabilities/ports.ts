import type { DatabaseSync } from 'node:sqlite'
import type { BotConversationPort } from '@main/daemon/bot-domain/adopted-thread-driver'
import type { DaemonContext } from '@main/daemon/context'
import type { NativeGuiAuthority } from '@main/daemon/native-gui-grant'
import type { DaemonNativeState } from '@main/daemon/native-state'
import type { ProviderCancellation } from '@main/daemon/provider-cancellation'
import type { ProviderDomain } from '@main/daemon/provider-domain'
import type { DaemonRepository } from '@main/daemon/repository'
import type { RuntimeDispatchContext } from '@main/daemon/runtime/admission'
import type { RuntimeBlobs } from '@main/daemon/runtime/blobs'
import type { RuntimeCommands } from '@main/daemon/runtime/commands'
import type { RuntimeEvents } from '@main/daemon/runtime/events'
import type { ManagedTaskConversationPort } from '@main/daemon/runtime/managed-task-conversation'
import type { IntegrationScheduler } from '@main/daemon/scheduler'
import type { ProtectedSettingsOwner } from '@main/daemon/settings-owner'
import type { DaemonWorkspaceScope } from '@main/daemon/workspace-scope'
import type { OwnedAcpSessionFacts } from '@main/services/acp'
import type { ConversationDriverRegistration } from '@main/services/conversation/providers/registry'
import type { NativeTaskProgressSender } from '@main/services/crux/task-progress-sender'
import type { FeishuDocumentReadContext } from '@main/services/integrations/external-work/feishu-doc'
import type { JiraLocalSnapshot } from '@main/services/integrations/jira-workspace'
import type { IntegrationWorkspace } from '@main/services/integrations/work-ports'
import type { WorkcopyRecoveryEvidence } from '@main/services/workcopy-use/acp-recovery'
import type { WorkcopyUseRegistry } from '@main/services/workcopy-use/registry'
import type { DaemonRequest, ProcessOwner, WorkspaceGrant } from '@shared/daemon'
import type { DaemonActivity } from '@shared/daemon/lifecycle'
import type { DaemonCapabilityId } from '@shared/daemon/method-manifest'
import type { ProviderId } from '@shared/integrations'
import type { ResourceTier } from '@shared/resource-tier'
import type { WorkcopyOwner } from '@shared/workcopy-use'

export interface DaemonBlockerFact {
  domain: 'runtime' | 'workflow' | 'application' | 'work-copy'
  state: 'active' | 'unknown'
  label: string
  rootId?: string
  ownerGeneration?: string
  acquiredAt?: number
  evidence?: 'none' | 'job-witness' | 'kernel-transition' | 'cleanup-receipt'
}

export interface DaemonCapabilityLifecycle {
  readonly id: DaemonCapabilityId
  quiesce?(tier: ResourceTier): void | Promise<void>
  closeAdmission?(): void
  shutdown?(): Promise<void>
}

export interface RuntimeCapability extends DaemonCapabilityLifecycle {
  dispatchRuntime(method: string, raw: unknown, root: string, context: RuntimeDispatchContext): Promise<unknown>
  isMutation?(method: string, payload: unknown): boolean | undefined
  authorizeBeforeCommand?(method: string, raw: unknown, root: string, context: RuntimeDispatchContext): Promise<{
    recoverPreparation?: () => Promise<void>
    afterCommand?: () => Promise<void>
  }>
}

export interface PiCapability extends RuntimeCapability {
  readonly id: 'pi'
  readonly version: string
  createDriverRegistration(): ConversationDriverRegistration
}

export interface MobileConversationPort {
  listProjects(): readonly import('@shared/mobile-gateway').MobileProjectSummary[]
  resolveProject(projectId?: string, cwd?: string): import('@shared/mobile-gateway').MobileProjectSummary | null
  listDrivers(projectId?: string): readonly import('@shared/conversation/driverCatalog').ConversationDriverSummary[]
  describeDriver(instanceId: string, projectId?: string, refresh?: boolean): Promise<import('@shared/conversation/driverCatalog').ConversationDriverDescriptor>
  listAllThreads(filter?: {
    projectId?: string
    filter?: import('@shared/mobile-gateway').MobileThreadFilter
    q?: string
    archived?: boolean
  }): import('@shared/mobile-gateway').MobileThreadsResponse
  searchAllThreads(input: { query: string; projectId?: string; archived?: boolean; limit?: number }): readonly import('@shared/conversation/desktop').ConversationAggregatedSearchMatch[]
  createThread(input: import('@shared/mobile-gateway').MobileCreateThreadRequest): import('@shared/conversation/desktop').ConversationCommandState
  readThread(threadId: string): import('@shared/mobile-gateway').MobileThreadDetailResponse | null
  readHistory(
    threadId: string,
    cursor: import('@shared/conversation/command-runtime').ConversationThreadHistoryCursor,
    limit?: number,
  ): import('@shared/conversation/command-runtime').ConversationThreadHistoryPage | null
  readEventDelta(
    threadId: string,
    cursor: import('@shared/conversation/command-runtime').ConversationThreadEventCursor,
    limit?: number,
  ): import('@shared/conversation/command-runtime').ConversationThreadEventPage | null
  readCheckpointDiff(
    threadId: string,
    input: { runId: string; fromPhase?: 'before' | 'after'; toPhase?: 'before' | 'after' | 'workspace'; ignoreWhitespace?: boolean },
  ): Promise<import('@shared/conversation/desktop').ConversationCheckpointDiffResult>
  applyCommand(
    threadId: string,
    command: import('@shared/conversation/command-runtime').ConversationThreadCommand,
  ): Promise<import('@shared/conversation/command-runtime').ConversationThreadCommandState>
  listAllPendingRequests(): import('@shared/mobile-gateway').MobileApprovalsResponse
  onThreadActivity(listener: (threadIds: readonly string[], root?: string) => void): () => void
}

export interface ConversationCapability extends RuntimeCapability {
  readonly id: 'conversation'
  botDatabase(): DatabaseSync
  onThreadDeleted(listener: (threadId: string) => void): () => void
  botConversationPort(): BotConversationPort
  managedTaskConversationPort(): ManagedTaskConversationPort
  mobileConversationPort(): MobileConversationPort
  activityCount(): number
  ownsWorkspace(within: (path: string) => boolean): boolean
}

export interface AcpCapability extends RuntimeCapability {
  readonly id: 'acp'
  listOwnedAcpSessionFacts(): OwnedAcpSessionFacts[]
  listAcpSessionsForReset(root: string, limit: number): unknown
  preparePlatformAcpLaunch(root: string, engine: unknown): Promise<{
    assertCurrent(): void
    readonly digest: string
    readonly options: { readonly modelId?: string }
  }>
  routeWatcherEvent(root: string, path: string, event: 'add' | 'change' | 'unlink'): void
  verifyMaterialChangeAndEmit(root: string, generation: number, path: string, event: 'add' | 'change' | 'unlink'): Promise<void>
  cancelActiveSessions(): Promise<void>
}

export interface TaskExecutionCapability extends RuntimeCapability {
  readonly id: 'task-execution'
  readonly processRecoveryReady: Promise<void>
  isMutation: NonNullable<RuntimeCapability['isMutation']>
  authorizeBeforeCommand: NonNullable<RuntimeCapability['authorizeBeforeCommand']>
  inspectCommandReceipt(root: string, commandId: string, context: RuntimeDispatchContext): Promise<unknown>
  recoverWorkcopy(input: { leaseId: string; owner: WorkcopyOwner; acceptedEvidence?: WorkcopyRecoveryEvidence }): Promise<{
    released: boolean
    evidence?: WorkcopyRecoveryEvidence
    reason?: 'released' | 'already-released' | 'missing-evidence'
  }>
  workflowCountOwned(root?: string): Promise<number>
  workflowHasAny(): Promise<boolean>
  isManagedWorkflowOrigin(root: string, sessionId: string, generation?: string, associationOnly?: boolean): Promise<boolean>
  checkRequirementPredecessor(root: string, predecessor: unknown, expectedRun: unknown): Promise<unknown>
  withOrdinaryConnectionAdmission<T extends { ok: boolean }>(root: string, target: { sessionId?: string; profileId?: string }, action: () => Promise<T>): Promise<T>
  withOrdinaryWorkflowAdmission<T extends { ok: boolean }>(root: string, sessionId: string, expectedGeneration: string | undefined, action: (admitted: () => boolean) => Promise<T>): Promise<T>
  busy(): boolean
  ownsWorkspace(root: string): boolean
  recordTaskFailure(method: string, commandId: string | undefined, error: unknown): void
  runWithTaskReads<T>(method: string, action: () => Promise<T>): Promise<T>
}

export interface TeamCapability extends RuntimeCapability {
  readonly id: 'team'
  busy(): boolean
  createTaskProgressSender(teamDataDirectory: string, pin: {
    workspaceKey: string
    taskId: string
    spaceId: string
    connectionId: string
    origin: string
    pairingId: string
    ownerId: string
    deviceId: string
    projectId: string
    epoch: string
    instanceId: string
    handlerId: string
  }): NativeTaskProgressSender
  extractTaskTransportFailure(error: unknown): { phase: string; code: string; transport: unknown } | null
}

export interface KnowledgeCapability extends RuntimeCapability {
  readonly id: 'knowledge'
  isMutation: NonNullable<RuntimeCapability['isMutation']>
  stopReads(): void
}

interface ProviderCapability extends DaemonCapabilityLifecycle {
  ensureMethod(method: string): Promise<void>
  activateProvider(id: ProviderId): Promise<void>
  poll(): Promise<void>
  hasPollableWork(): boolean
}

export interface IntegrationsCapability extends ProviderCapability {
  readonly id: 'integrations'
  resolveWork(id: ProviderId): Promise<IntegrationWorkspace | undefined>
  dispatchLegacyExecute(request: DaemonRequest, actor: ProcessOwner): Promise<unknown>
}

export interface ImChannelsCapability extends ProviderCapability {
  readonly id: 'im-channels'
  dispatchBot(request: DaemonRequest, actor: ProcessOwner, assertProduct: () => void): Promise<unknown>
  hasActiveWork(root?: string): boolean
  activity(): DaemonActivity
  blockers(): DaemonBlockerFact[]
  assertIdleForRestart(): void
  probeIdle(): { busy(): boolean; release(): void }
  getFeishuDocumentContext(signal?: AbortSignal): Promise<FeishuDocumentReadContext | null>
}

export interface MobileGatewayCapability extends DaemonCapabilityLifecycle {
  readonly id: 'mobile-gateway'
  dispatchMobile(request: DaemonRequest, actor: ProcessOwner, assertProduct: () => void): Promise<unknown>
  isRunning(): boolean
}

export interface DaemonCapabilityMap {
  pi: PiCapability
  conversation: ConversationCapability
  acp: AcpCapability
  'task-execution': TaskExecutionCapability
  team: TeamCapability
  knowledge: KnowledgeCapability
  integrations: IntegrationsCapability
  'im-channels': ImChannelsCapability
  'mobile-gateway': MobileGatewayCapability
}

export interface DaemonCapabilityKernelPorts {
  readonly metrics: import('@main/platform/extension-metrics.mts').ExtensionMetrics
  readonly context: DaemonContext
  readonly repository: DaemonRepository
  readonly settings: ProtectedSettingsOwner
  readonly nativeState: DaemonNativeState
  readonly scheduler: IntegrationScheduler
  readonly scope: DaemonWorkspaceScope
  readonly workcopies: WorkcopyUseRegistry
  readonly blobs: RuntimeBlobs
  readonly runtimeCommands: RuntimeCommands
  readonly providerCommands: RuntimeCommands
  readonly events: RuntimeEvents
  readonly providers: ProviderDomain
  readonly cancellation: ProviderCancellation
  assertOwner(): void
  assertReady(): void
  assertAdmission(): void
  isClosed(): boolean
  isReleased(): boolean
  shouldContinueThreadsAfterRestart(): boolean
  isWorkspaceBlocked(root: string): boolean
  isRollbackRoot(root: string): boolean
  assertWorkspaceAdmission(root: string, method: string): void
  assertWorkspaceGrant(grant: WorkspaceGrant): void
  assertTaskRemovable(grant: WorkspaceGrant, task: JiraLocalSnapshot): void
  assertNativeGui(actor: ProcessOwner, nativeGui?: NativeGuiAuthority): void
  observeWorkspace(root: string, generation: number): void
  dispatchRuntime(method: string, payload: unknown, context: RuntimeDispatchContext): Promise<unknown>
  runtimeStatus(): Promise<{ authority: 'legacy' | 'daemon'; admission: 'open' | 'closed'; sessions: number; workflows: number; operations: number; released: boolean; reason?: string }>
  ensureCapability<K extends DaemonCapabilityId>(id: K): Promise<DaemonCapabilityMap[K]>
  getLoadedCapability<K extends DaemonCapabilityId>(id: K): DaemonCapabilityMap[K] | undefined
}

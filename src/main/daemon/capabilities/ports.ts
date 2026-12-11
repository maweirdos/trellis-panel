import type { DatabaseSync } from 'node:sqlite'
import type { DaemonRequest, ProcessOwner, WorkspaceGrant } from '../../../shared/daemon'
import type { DaemonActivity } from '../../../shared/daemon/lifecycle'
import type { DaemonCapabilityId } from '../../../shared/daemon/method-manifest'
import type { ResourceTier } from '../../../shared/resource-tier'
import type { IntegrationSource } from '../../../shared/integration-work'
import type { WorkcopyOwner } from '../../../shared/workcopy-use'
import type { DaemonContext } from '../context'
import type { DaemonRepository } from '../repository'
import type { ProtectedSettingsOwner } from '../settings-owner'
import type { DaemonNativeState } from '../native-state'
import type { IntegrationScheduler } from '../scheduler'
import type { DaemonWorkspaceScope } from '../workspace-scope'
import type { ProviderDomain } from '../provider-domain'
import type { ProviderCancellation } from '../provider-cancellation'
import type { NativeGuiAuthority } from '../native-gui-grant'
import type { RuntimeBlobs } from '../runtime/blobs'
import type { RuntimeCommands } from '../runtime/commands'
import type { RuntimeEvents } from '../runtime/events'
import type { WorkcopyUseRegistry } from '../../services/workcopy-use/registry'
import type { IntegrationRegistry } from '../../services/integrations/registry'
import type { ResolvedConnection } from '../../services/integrations/types'
import type { OwnedAcpSessionFacts } from '../../services/acp'
import type { BotConversationPort } from '../bot-domain/adopted-thread-driver'
import type { ConversationDriverRegistration } from '../../services/conversation/providers/registry'
import type { RuntimeDispatchContext } from '../runtime/admission'
import type { WorkcopyRecoveryEvidence } from '../../services/workcopy-use/acp-recovery'
import type { NativeTaskProgressSender } from '../../services/crux/task-progress-sender'
import type { ManagedTaskConversationPort } from '../runtime/managed-task-conversation'
import type { JiraLocalSnapshot } from '../../services/integrations/jira-workspace'
import type { FeishuDocumentReadContext } from '../../services/integrations/external-work/feishu-doc'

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

export interface PiCapability extends DaemonCapabilityLifecycle {
  readonly id: 'pi'
  readonly version: string
  createDriverRegistration(): ConversationDriverRegistration
  readPiImage(root: string, raw: unknown): Promise<unknown>
}

export interface ConversationCapability extends DaemonCapabilityLifecycle {
  readonly id: 'conversation'
  dispatchRuntime(method: string, raw: unknown, root: string, context: RuntimeDispatchContext): Promise<unknown>
  botDatabase(): DatabaseSync
  onThreadDeleted(listener: (threadId: string) => void): () => void
  botConversationPort(): BotConversationPort
  managedTaskConversationPort(): ManagedTaskConversationPort
  activityCount(): number
  ownsWorkspace(within: (path: string) => boolean): boolean
}

export interface AcpCapability extends DaemonCapabilityLifecycle {
  readonly id: 'acp'
  dispatchRuntime(method: string, raw: unknown, root: string, context: RuntimeDispatchContext): Promise<unknown>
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

export interface TaskExecutionCapability extends DaemonCapabilityLifecycle {
  readonly id: 'task-execution'
  readonly processRecoveryReady: Promise<void>
  dispatchRuntime(method: string, raw: unknown, root: string, context: RuntimeDispatchContext): Promise<unknown>
  isMutation(method: string, payload: unknown): boolean
  authorizeBeforeCommand(method: string, raw: unknown, root: string, context: RuntimeDispatchContext): Promise<{
    recoverPreparation?: () => Promise<void>
    afterCommand?: () => Promise<void>
  }>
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

export interface TeamCapability extends DaemonCapabilityLifecycle {
  readonly id: 'team'
  dispatchRuntime(method: string, raw: unknown, root: string, context: RuntimeDispatchContext): Promise<unknown>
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

export interface KnowledgeCapability extends DaemonCapabilityLifecycle {
  readonly id: 'knowledge'
  dispatchRuntime(method: string, raw: unknown, root: string): Promise<unknown>
  isMutation(payload: unknown): boolean
  stopReads(): void
}

export interface IntegrationsCapability extends DaemonCapabilityLifecycle {
  readonly id: 'integrations'
  readonly registry: IntegrationRegistry
  resolveAdmission(grant: WorkspaceGrant, source: IntegrationSource): Promise<ResolvedConnection>
  dispatchLegacyExecute(request: DaemonRequest, actor: ProcessOwner): Promise<unknown>
  poll(): Promise<void>
  hasPollableWork(): boolean
}

export interface ImChannelsCapability extends DaemonCapabilityLifecycle {
  readonly id: 'im-channels'
  dispatchBot(request: DaemonRequest, actor: ProcessOwner, assertProduct: () => void): Promise<unknown>
  poll(): Promise<void>
  hasActiveWork(root?: string): boolean
  hasPollableWork(): boolean
  activity(): DaemonActivity
  blockers(): DaemonBlockerFact[]
  assertIdleForRestart(): void
  probeIdle(): { busy(): boolean; release(): void }
  getFeishuDocumentContext(signal?: AbortSignal): Promise<FeishuDocumentReadContext | null>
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
}

export interface DaemonCapabilityKernelPorts {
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

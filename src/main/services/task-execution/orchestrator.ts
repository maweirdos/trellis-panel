import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { app, dialog, type BrowserWindow } from 'electron'
import { profileRoot } from '@main/platform/storage-paths'
import { broadcastToWindows } from '@main/services/bridge'
import {
  cruxStableWorkspaceGeneration,
  cruxWorkspaceSnapshot,
  cruxWorkspaceStatus,
  executeCruxWorkspace,
} from '@main/services/crux/connection-service'
import {
  getLocalAgentSlot,
  resolveSpaceExecutionRepo,
} from '@main/services/crux/space-context-store'
import { peekSnapshot } from '@main/services/crux/store'
import { callBotDaemon } from '@main/services/daemon-client/bots'
import {
  applyConversationCommand,
  createConversationThread,
  describeConversationDriver,
  listConversationDrivers,
  readConversationEventDelta,
  readConversationCommand,
  readConversationThread,
} from '@main/services/daemon-client/conversation'
import { daemonManager } from '@main/services/daemon-client/manager'
import { createExternalWorkClient } from '@main/services/daemon-client/provider-workspaces'
import { observeConversationWorkspace } from '@main/services/daemon-client/runtime'
import { checkedDirectory, directoryIdentity, pathKey } from '@main/services/private-conversations/files'
import { workbenchFile } from '@main/services/project-workbench/files'
import { getSettings } from '@main/services/store'
import { releaseTerminalsInDirectory } from '@main/services/terminal/worktree-coordinator'
import { getProjectGeneration, getProjectRoot } from '@main/state'
import { BOT_DAEMON } from '@shared/bot-domain'
import {
  encodeConversationAgentTags,
  encodeConversationBotOwnerTags,
  encodeConversationOriginTags,
  stripConversationAgentWirePrefix,
} from '@shared/conversation/agent-binding'
import type {
  ConversationThreadCommand,
  ConversationThreadEventCursor,
  ConversationThreadEventPage,
  ConversationThreadSnapshot,
} from '@shared/conversation/command-runtime'
import { CONVERSATION_READ_PAGE_LIMIT } from '@shared/conversation/desktop'
import type { ConversationDriverDescriptor, ConversationDriverSummary } from '@shared/conversation/driverCatalog'
import { providerIdSchema } from '@shared/integrations'
import { ipcEvent } from '@shared/ipc-channels'
import { IpcErrorCode } from '@shared/ipc-errors'
import type { LocalAgentExecutionSlotRecord } from '@shared/space-context'
import {
  taskAdoptionPreviewRequestSchema, taskAdoptionRequestSchema,
  type TaskAdoptionMember, type TaskAdoptionPreview, type TaskAdoptionPreviewRequest, type TaskAdoptionRequest,
} from '@shared/task-adoption'
import type { TaskChanges, TaskChangesRequest } from '@shared/task-changes'
import type { CodeDeliveryPreview, CodeDeliveryPreviewRequest, CodeDeliveryRequest } from '@shared/task-code-delivery'
import {
  type TaskExecutionBotDelegation,
  type TaskExecutionCheckResult,
  type TaskExecutionDeletePreflight,
  type TaskExecutionDeletePreflightInput,
  type TaskExecutionDelivery,
  type TaskExecutionEngine,
  type TaskExecutionEngineChoice,
  type TaskExecutionEvent,
  type TaskExecutionHandToBotInput,
  type TaskExecutionIsolation,
  type TaskExecutionLaunchRequest,
  type TaskExecutionListEnginesInput,
  type TaskExecutionListFilter,
  type TaskExecutionMergeReadiness,
  type TaskExecutionMessage,
  type TaskExecutionRepoInspection,
  type TaskExecutionRespondApprovalInput,
  type TaskExecutionResult,
  type TaskExecutionRunChecksInput,
  type TaskExecutionRuntimeMode,
  type TaskExecutionSession,
  type TaskExecutionStatus,
  type TaskExecutionSteerInput,
  type TaskExecutionSyncOutputsInput,
  type TaskExecutionWorkspace,
  type TaskTurnDelivery,
  formatUserFacingExecutionError,
  isActiveTaskExecutionStatus,
  isExternalPanelTask,
  panelSelectionError,
  sameTaskExternalRef,
  PANEL_READONLY_UNAVAILABLE,
  taskExecutionCheckSummarySchema,
  taskExecutionLaunchRequestSchema,
} from '@shared/task-execution-session'
import type { TaskReleaseRequest, TaskReleaseResult } from '@shared/task-release'
import { taskVerificationRecordSchema, type TaskVerificationRecord } from '@shared/task-verification'
import type { WorktreeResourceRequest, WorktreeResourceView } from '@shared/task-worktree-resources'
import { withTreeChanges } from './adoption-guard'
import {
  buildContextInspectionSnapshot,
  buildInitialWirePayload,
  computeTaskBriefDigest,
  resolveTaskExecutionKbContext,
} from './context-envelope'
import {
  createInitialContextReceipt,
  markContextReceiptActive,
  markContextReceiptAdmitted,
  markContextReceiptAdopted,
  markContextReceiptSettled,
  markContextReceiptUnverified,
} from './context-receipt'
import { inspectJiraTargetMismatches } from './jira-targets'
import { checkLaunchMembers, fetchLaunchBranches, launchTargets } from './launch-members'
import { OrphanReconciler } from './orphan-reconciler'
import {
  assertPanelDirectories,
  assertPanelPurpose,
  capturePanelSource,
  normalizePanelDriverKind,
  panelExecutionDirectory,
  resolvePanelExecutorAgentId,
  workspaceIdentity,
  type PanelExecutorProfile,
} from './panel-admission'
import {
  extractMessageText,
  extractRunFailureMessage,
  mapRuntimeRequestToApproval,
  projectWorkItemToStep,
  stepsEqual,
  toIsoTimestamp,
} from './projection'
import { TaskSessionStore } from './session-store'
import { captureTurnPoints, comparisonChildren, revertTaskTurn, taskChanges } from './task-changes'
import {
  prepareTaskExecutionCommand,
  type TaskCommandPolicyOutcome,
  type TaskCommandPostApplyMeta,
} from './task-command-policy'
import { directFileWrites, isDirectPersonalDelivery, observeTurnDelivery, settledTaskStatus, taskRun } from './turn-continuity'
import { adoptWorktreeChanges, previewAdoption } from './worktree-adoption'
import { resolveTargetBranchName, resolveWorktreeComparisonBase } from './worktree-baseline'
import { dueForReclamation, manageWorktree } from './worktree-management'
import {
  captureWorkspaceBaselineTree,
  collectDelivery,
  disposeWorktreePool,
  inspectRepository,
  provisionWorktree,
  pruneOrphanWorktreeDirs,
  removeWorktree,
  runHostVerificationChecks,
  verifyArtifactPaths,
} from './worktree-manager'
import { deliveryRemovalBlocker, inspectResources, inspectSessionRemoval, reclaimResources } from './worktree-resources'

/**
 * 兜底心跳间隔：正常流式事件由 Daemon push-events（~25ms 合并推送）实时驱动，
 * 仅保留低频心跳用于兜底 Bot 托管状态变化与订阅握手窗口，较旧版 280ms 轮询降低约 90% 空闲 IPC 开销。
 */
const EVENT_FALLBACK_POLL_MS = 2_500
const MAX_DELTA_PAGES_PER_TICK = 5
const MAX_CONSECUTIVE_POLL_FAILURES = 4

const FATAL_POLL_CODES = new Set(['E_NOT_FOUND', 'E_DENIED', 'E_VERSION'])

type ConversationInput = Parameters<typeof applyConversationCommand>[1]

interface SessionPoller {
  stopped: boolean
  cursor?: ConversationThreadEventCursor
  timer?: NodeJS.Timeout
  disposeObserver?: () => void
  inFlight: boolean
  pendingWakeup: boolean
  consecutiveFailures: number
}

function isNonGitParent(workspace: TaskExecutionWorkspace): boolean {
  return workspace.baseBranch === 'multi-repo' && !existsSync(join(workspace.repoRoot, '.git'))
}

function updateProjectChecks(
  delivery: TaskExecutionDelivery | undefined,
  results: readonly TaskExecutionCheckResult[] | 'clear',
): Pick<TaskExecutionDelivery, 'checks' | 'previousChecks'> {
  // Child commands include the repository prefix. Keep it as part of the exact key.
  const checks = new Map(delivery?.checks.map(check => [check.command, check]))
  const previous = new Map(delivery?.previousChecks?.map(check => [check.command, check]))
  const remember = (check: TaskExecutionCheckResult) => {
    previous.set(check.command, taskExecutionCheckSummarySchema.parse(check))
  }
  if (results === 'clear') {
    for (const check of checks.values()) remember(check)
    checks.clear()
  } else {
    for (const result of results) {
      const replaced = checks.get(result.command)
      if (replaced) remember(replaced)
      checks.set(result.command, result)
    }
  }
  return { checks: [...checks.values()], previousChecks: previous.size ? [...previous.values()] : undefined }
}

async function refreshDelivery(session: TaskExecutionSession, writes?: ReturnType<typeof directFileWrites>): Promise<TaskExecutionDelivery> {
  const cwd = assertPanelDirectories(session.workspace)
  const previous = session.delivery
  // A new turn replaces the previous tool evidence. A check or sync only revalidates known paths.
  const candidates = isDirectPersonalDelivery(session)
    ? writes ?? previous?.artifacts.filter(artifact => artifact.verifiedExists)
    : undefined
  const isWorktree = session.workspace.isolation === 'worktree'
  const parentTargetBranch = isWorktree
    ? resolveTargetBranchName(session.workspace, '.', session.workspace.baseBranch)
    : null
  const parentEffectiveBase = isWorktree
    ? await resolveWorktreeComparisonBase(cwd, previous?.baseSha, parentTargetBranch)
    : previous?.baseSha
  const children = await Promise.all(
    comparisonChildren(session.workspace).map(async (child) => {
      const childTargetBranch = isWorktree
        ? resolveTargetBranchName(session.workspace, child.relPath, 'baseBranch' in child ? child.baseBranch : undefined)
        : null
      const effectiveBaseSha = isWorktree
        ? await resolveWorktreeComparisonBase(child.worktreePath, child.baseSha, childTargetBranch)
        : child.baseSha
      return {
        ...child,
        effectiveBaseSha,
      }
    }),
  )
  const collected = await collectDelivery(
    cwd,
    previous?.baseSha,
    !isWorktree,
    children,
    candidates,
    parentEffectiveBase,
  )
  return {
    ...previous,
    ...collected,
    baseSha: previous?.baseSha ?? collected.baseSha,
    checks: previous?.checks ?? collected.checks,
  }
}

function fail<T>(error: string, code?: string): TaskExecutionResult<T> {
  return code ? { ok: false, code, error } : { ok: false, error }
}

function succeed<T>(data: T): TaskExecutionResult<T> {
  return { ok: true, data }
}

const personalModeDrivers = new Set(['codex', 'claudeCode', 'pi', 'opencode'])

function mapSlotApprovalToRuntimeMode(
  approvalMode?: LocalAgentExecutionSlotRecord['approvalMode'],
): TaskExecutionRuntimeMode | undefined {
  if (approvalMode === 'suggest') return 'approval-required'
  if (approvalMode === 'auto-edit') return 'auto-accept-edits'
  if (approvalMode === 'full-auto') return 'full-access'
  return undefined
}

function mapSlotIsolationMode(
  isolationMode?: LocalAgentExecutionSlotRecord['isolationMode'],
): TaskExecutionIsolation | undefined {
  if (isolationMode === 'worktree') return 'worktree'
  if (isolationMode === 'direct') return 'direct'
  return undefined
}

function needsLiveDescriptorRefresh(descriptor: ConversationDriverDescriptor): boolean {
  return Boolean(
    descriptor.provisional
    || !descriptor.configurationKey
    || !descriptor.models.length
    || descriptor.actions.chat.state === 'unsupported'
    || descriptor.actions.toolApproval.state !== 'verified',
  )
}

function summarizeMergeReadiness(
  members: readonly TaskAdoptionMember[],
  session: TaskExecutionSession,
  checkedAt: string,
): TaskExecutionMergeReadiness {
  const targetBranch = members.find((m) => m.target)?.target ?? session.workspace.baseBranch
  const hasPendingRecord =
    Boolean(session.adoptionRecords?.some((r) => r.state === 'pending'))
    || Boolean(session.codeDelivery?.records.some((r) => r.status === 'pending' || r.status === 'unknown'))
    || members.some((m) => m.state === 'unverified')
  if (hasPendingRecord) {
    const problem = members.find((m) => m.state === 'unverified')?.problem ?? '存在未确认的应用或交付记录，请先核对。'
    return {
      state: 'unknown',
      ...(targetBranch ? { targetBranch } : {}),
      problem,
      checkedAt,
    }
  }
  const conflictMembers = members.filter((m) => m.state === 'conflict')
  if (conflictMembers.length > 0) {
    const conflictFiles = Array.from(new Set(conflictMembers.flatMap((m) => m.conflictFiles ?? [])))
    const maxDrift = Math.max(0, ...conflictMembers.map((m) => m.driftCount ?? 0))
    const problem = conflictMembers.find((m) => m.problem)?.problem
    return {
      state: 'conflict',
      ...(targetBranch ? { targetBranch } : {}),
      ...(maxDrift > 0 ? { driftCount: maxDrift } : {}),
      ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
      ...(problem ? { problem } : {}),
      checkedAt,
    }
  }
  const mismatchMember = members.find((m) => m.state === 'branch_mismatch' && !m.applied && m.files.length > 0)
  if (mismatchMember) {
    return {
      state: 'branch_drifted',
      ...(targetBranch ? { targetBranch } : {}),
      ...(mismatchMember.problem ? { problem: mismatchMember.problem } : {}),
      checkedAt,
    }
  }
  const problemMember = members.find((m) => m.state === 'error' || Boolean(m.problem))
  if (problemMember) {
    return {
      state: 'unknown',
      ...(targetBranch ? { targetBranch } : {}),
      ...(problemMember.problem ? { problem: problemMember.problem } : {}),
      checkedAt,
    }
  }
  if (members.some((m) => !m.applied && m.files.length > 0)) {
    return {
      state: 'ready_to_adopt',
      ...(targetBranch ? { targetBranch } : {}),
      checkedAt,
    }
  }
  if (members.some((m) => m.applied)) {
    return {
      state: 'ready_to_deliver',
      ...(targetBranch ? { targetBranch } : {}),
      checkedAt,
    }
  }
  return {
    state: 'clean',
    ...(targetBranch ? { targetBranch } : {}),
    checkedAt,
  }
}

function sameMergeReadiness(
  a: TaskExecutionMergeReadiness | undefined,
  b: TaskExecutionMergeReadiness | undefined,
): boolean {
  if (!a || !b) return a === b
  return (
    a.state === b.state
    && a.targetBranch === b.targetBranch
    && a.driftCount === b.driftCount
    && a.problem === b.problem
    && JSON.stringify(a.conflictFiles ?? []) === JSON.stringify(b.conflictFiles ?? [])
  )
}

function normalizeDeliveryPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
}

function deliveryFilesOutOfSync(
  delivery: TaskExecutionDelivery | undefined,
  members: readonly TaskAdoptionMember[],
): boolean {
  const livePaths = new Set<string>()
  for (const member of members) {
    for (const file of member.files) {
      const fullPath = member.key === '.' ? file : `${member.key}/${file}`
      livePaths.add(normalizeDeliveryPath(fullPath))
    }
  }
  const storedPaths = new Set<string>(
    (delivery?.files ?? []).map(file => normalizeDeliveryPath(file.path)),
  )
  if (livePaths.size !== storedPaths.size) return true
  for (const filePath of livePaths) {
    if (!storedPaths.has(filePath)) return true
  }
  return false
}

function summarizeDirectMergeReadiness(
  session: TaskExecutionSession,
  hasFiles: boolean,
  checkedAt: string,
): TaskExecutionMergeReadiness {
  const targetBranch = session.workspace.baseBranch
  if (session.codeDelivery?.records.some((r) => r.status === 'pending' || r.status === 'unknown')) {
    return {
      state: 'unknown',
      ...(targetBranch ? { targetBranch } : {}),
      problem: '存在未确认的交付记录，请先核对。',
      checkedAt,
    }
  }
  return {
    state: hasFiles ? 'ready_to_deliver' : 'clean',
    ...(targetBranch ? { targetBranch } : {}),
    checkedAt,
  }
}

function engineSummary(driver: ConversationDriverSummary): TaskExecutionEngineChoice {
  return {
    instanceId: driver.instanceId,
    driverKind: driver.driverKind,
    displayName: driver.displayName || driver.instanceId,
    supportsManagedSandbox: driver.taskAccess?.execution === true,
    ...(!personalModeDrivers.has(driver.driverKind) && {
      unavailableReason: '该驱动未接入个人工作区的执行权限设置，请选择其他引擎。',
    }),
    models: [],
  }
}

export class TaskExecutionOrchestrator {
  private sessions!: TaskSessionStore
  private readonly pollers = new Map<string, SessionPoller>()
  private readonly runFailureCache = new Map<string, Map<string, string>>()
  private readonly pendingQueuedRequests = new Map<
    string,
    { req: TaskExecutionLaunchRequest; current: () => boolean; executorProfile?: PanelExecutorProfile }
  >()
  private readonly writeLocks = new Map<string, Promise<void>>()
  private readonly trustedRoots = new Map<string, { root: string; identity: string }>()
  private drainingQueue = false
  private retentionTimer?: NodeJS.Timeout
  private initialized = false
  private disposed = false

  private registerTrustedRoot(candidate?: string, expectedIdentity?: string): string | null {
    const raw = candidate?.trim()
    if (!raw || raw === 'pending') return null
    try {
      const verified = checkedDirectory(raw)
      const key = pathKey(verified)
      const identity = directoryIdentity(verified)
      if (expectedIdentity && expectedIdentity !== identity) return null
      this.trustedRoots.set(key, { root: verified, identity })
      return verified
    } catch {
      return null
    }
  }

  listTrustedExecutionRoots(): string[] {
    this.ensureInitialized()
    const roots = new Set<string>()
    for (const session of this.sessions.values()) {
      if (!session.threadId) continue
      try {
        assertPanelPurpose(session)
        roots.add(assertPanelDirectories(session.workspace))
      } catch {
        continue
      }
    }
    for (const [key, { root, identity }] of this.trustedRoots) {
      try {
        if (directoryIdentity(root) === identity) {
          roots.add(root)
          continue
        }
      } catch {
        this.trustedRoots.delete(key)
        continue
      }
      this.trustedRoots.delete(key)
    }
    return [...roots]
  }

  findTrustedExecutionRoot(requestedRoot: string): string | null {
    this.ensureInitialized()
    let requestedChecked: string
    try {
      requestedChecked = checkedDirectory(requestedRoot)
    } catch {
      return null
    }
    const targetKey = pathKey(requestedChecked)
    try {
      const direct = this.trustedRoots.get(targetKey)
      if (direct && directoryIdentity(requestedChecked) === direct.identity) return direct.root
    } catch {
      return null
    }
    for (const session of this.sessions.values()) {
      if (!session.threadId) continue
      try {
        if (pathKey(this.executionCwdFor(session)) !== targetKey) continue
        assertPanelPurpose(session)
        return assertPanelDirectories(session.workspace)
      } catch {
        continue
      }
    }
    return null
  }

  private ensureInitialized(): void {
    if (this.initialized) return
    const store = new TaskSessionStore(profileRoot(app))
    const { skipped } = store.restore()
    this.sessions = store
    this.initialized = true
    const activeDirNames = new Set<string>()
    for (const session of this.sessions.values()) {
      activeDirNames.add(session.id)
      if (session.status === 'reconciling' || session.status === 'stopping') void this.resumeObservation(session)
      if (session.workspace.worktreePath) {
        activeDirNames.add(basename(session.workspace.worktreePath))
      }
    }
    if (!skipped) {
      void pruneOrphanWorktreeDirs(activeDirNames).catch(() => undefined)
      this.scheduleRetention(30_000)
    }
  }

  private scheduleRetention(delay: number): void {
    if (this.disposed) return
    this.retentionTimer = setTimeout(() => {
      void this.sweepWorktrees().finally(() => this.scheduleRetention(60 * 60_000))
    }, delay)
    this.retentionTimer.unref()
  }

  private async sweepWorktrees(): Promise<void> {
    for (const session of this.sessions.values()) {
      if (this.disposed) return
      try {
        if (dueForReclamation(profileRoot(app), session)) await this.manageResources(session.id, () => !this.disposed)
      } catch {
        // Leave unavailable owners and interrupted operations for manual recovery.
        continue
      }
    }
  }

  async worktreeResources(input: WorktreeResourceRequest, window: BrowserWindow, current: () => boolean) {
    this.ensureInitialized()
    try {
      return succeed(await this.manageResources(input.sessionId, current, input, window))
    } catch (error) {
      return fail<WorktreeResourceView>(formatUserFacingExecutionError(error, '工作树状态待核对，请刷新。'), 'WORKTREE_CONFLICT')
    }
  }

  private manageResources(id: string, current: () => boolean, input?: WorktreeResourceRequest, window?: BrowserWindow) {
    return this.withSessionLock(id, async () => {
      const session = this.sessions.get(id)
      if (!session || !current()) throw new Error('原会话已变化，请刷新。')
      return manageWorktree(profileRoot(app), session, value => this.isCurrentMemberSession(value) && current(), value => {
        this.saveAndEmit(value)
        if (value.worktreeReclamation?.completedAt && session.workspace.worktreePath) {
          this.trustedRoots.delete(pathKey(session.workspace.worktreePath))
        }
      }, input, window)
    })
  }

  private emitEvent(event: TaskExecutionEvent): void {
    try {
      broadcastToWindows(ipcEvent.taskExecutionEvent, event)
    } catch {
      // 忽略无窗口或退出阶段广播错误
    }
  }

  private saveAndEmit(session: TaskExecutionSession): TaskExecutionSession {
    this.sessions.save(session)
    this.emitEvent({ type: 'session_updated', session })
    return session
  }

  private withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLocks.get(sessionId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const cleanup = next.then(
      () => undefined,
      () => undefined,
    )
    this.writeLocks.set(sessionId, cleanup)
    void cleanup.finally(() => {
      if (this.writeLocks.get(sessionId) === cleanup) {
        this.writeLocks.delete(sessionId)
      }
    })
    return next
  }

  private executionCwdFor(session: TaskExecutionSession): string {
    return panelExecutionDirectory(session.workspace)
  }

  private async ensureDaemonReady(): Promise<void> {
    const started = await daemonManager.start()
    if (!started.ok) {
      throw new Error(started.error || '本地执行守护进程启动失败')
    }
  }

  /** 仅在用户主动删除会话时记录：准备完成后回滚并销毁工作树与线程。 */
  private deletedDuringPreparation = new Set<string>()
  /** 用户在首轮准备期间点击「停止/打断」时记录：保留已就绪工作区但不自动发出或立即温和打断首轮回合。 */
  private stopRequestedDuringPreparation = new Set<string>()
  private readonly stopping = new Set<string>()

  private async describeSingleDriverChoice(
    executionCwd: string,
    driver: ConversationDriverSummary,
    current: () => boolean,
    refresh = false,
    refreshedInstances?: Set<string>,
  ): Promise<TaskExecutionEngineChoice> {
    const summary = engineSummary(driver)
    if (summary.unavailableReason) return summary
    let result = await describeConversationDriver(executionCwd, { instanceId: driver.instanceId, refresh }, current)
    if (refresh) refreshedInstances?.add(driver.instanceId)
    if (result.ok && !refresh && needsLiveDescriptorRefresh(result.descriptor)) {
      if (!current()) {
        return { ...summary, unavailableReason: '任务来源或工作目录已变化，请重新选择。' }
      }
      refreshedInstances?.add(driver.instanceId)
      result = await describeConversationDriver(executionCwd, { instanceId: driver.instanceId, refresh: true }, current)
    }
    if (!result.ok) {
      return { ...summary, unavailableReason: formatUserFacingExecutionError(result, '无法读取该实例的原生模型目录。') }
    }
    const descriptor = result.descriptor
    if (descriptor.provisional || !descriptor.configurationKey || !descriptor.models.length) {
      return { ...summary, unavailableReason: '没有可核实的原生模型，请检查该实例的配置或登录状态。' }
    }
    if (descriptor.actions.chat.state === 'unsupported' || descriptor.actions.toolApproval.state !== 'verified') {
      return { ...summary, unavailableReason: '该实例尚未验证个人工作区的工具权限控制，不能执行编码任务。' }
    }
    const selectedModel = getSettings().acp?.runtimeDefaults?.[driver.instanceId]?.modelId || descriptor.selectedModel
    return {
      ...summary,
      supportsSteer: descriptor.actions.steer?.state === 'verified',
      configurationKey: descriptor.configurationKey,
      models: descriptor.models.map(model => ({ ...model, displayName: model.displayName || model.id })),
      options: descriptor.options.filter(option => option.turnSelectable).map(option => ({
        ...option,
        current: typeof option.current === 'string' ? option.current : undefined,
        choices: [...option.choices],
      })),
      selectedModel,
    }
  }

  private async discoverEngineChoices(
    executionCwd: string,
    instanceId: string | undefined,
    current: () => boolean,
    expectedDriver?: string,
    refresh = false,
    refreshedInstances?: Set<string>,
  ): Promise<TaskExecutionEngineChoice[]> {
    await this.ensureDaemonReady()
    if (!current()) throw new Error('任务来源或工作目录已变化，请重新选择。')
    const driversRes = await listConversationDrivers(executionCwd, current)
    if (!driversRes.ok) {
      throw new Error(formatUserFacingExecutionError(driversRes, '查询可用对话引擎失败'))
    }
    if (new Set(driversRes.drivers.map(driver => driver.instanceId)).size !== driversRes.drivers.length) {
      throw new Error('存在重复的引擎实例标识，请检查引擎配置。')
    }
    if (!current()) throw new Error('任务来源或工作目录已变化，请重新选择。')
    const choices = await Promise.all(driversRes.drivers.map(driver => driver.instanceId === instanceId &&
      (!expectedDriver || driver.driverKind === expectedDriver)
      ? this.describeSingleDriverChoice(executionCwd, driver, current, refresh, refreshedInstances)
      : engineSummary(driver)))
    if (!current()) throw new Error('任务来源或工作目录已变化，请重新选择。')
    return choices
  }

  private async resolveLiveThreadModelSelection(
    executionCwd: string,
    threadId: string,
    engine: TaskExecutionEngine,
    current: () => boolean,
  ): Promise<{ readonly instanceId: string; readonly model: string; readonly options?: TaskExecutionEngine['modelOptions'] }> {
    // 单一真源：优先读取线程当前已落盘的 modelSelection（与底部选模器实时同步），
    // 仅当该模型已从外部配置目录移除时回退至对应实例当前默认模型。
    let targetInstanceId = engine.instanceId
    let targetModel = engine.model
    let targetOptions = engine.modelOptions
    try {
      const snap = await readConversationThread(executionCwd, threadId, current)
      if (snap.ok && snap.thread.modelSelection?.instanceId && snap.thread.modelSelection?.model) {
        targetInstanceId = snap.thread.modelSelection.instanceId
        targetModel = snap.thread.modelSelection.model
        targetOptions = snap.thread.modelSelection.options?.length
          ? snap.thread.modelSelection.options.map(opt => ({ id: opt.id, value: opt.value }))
          : undefined
      }
    } catch {
      // 快照读取失败时沿用任务当前引擎选择
    }
    const base = {
      instanceId: targetInstanceId,
      model: targetModel,
      ...(targetOptions?.length ? { options: [...targetOptions] } : {}),
    }
    try {
      const expectedDriver = targetInstanceId === engine.instanceId
        ? (normalizePanelDriverKind(engine.driverKind) ?? engine.driverKind)
        : undefined
      const choices = await this.discoverEngineChoices(executionCwd, targetInstanceId, current, expectedDriver, false)
      const chosen = choices.find(choice => choice.instanceId === targetInstanceId)
      if (!chosen || chosen.unavailableReason || !chosen.models?.length) return base
      if (!panelSelectionError(chosen, targetModel, targetOptions)) return base
      const preferredModel = (chosen.selectedModel && chosen.models.some(item => item.id === chosen.selectedModel)
        ? chosen.selectedModel
        : undefined)
        ?? chosen.models.find(item => item.isDefault)?.id
        ?? chosen.models[0]?.id
      if (!preferredModel) return base
      const validOptions = targetOptions?.filter(opt => {
        const spec = chosen.options?.find(item => item.id === opt.id)
        return Boolean(spec && spec.choices.some(choice => choice.value === opt.value))
      })
      return {
        instanceId: chosen.instanceId,
        model: preferredModel,
        ...(validOptions?.length ? { options: validOptions.map(opt => ({ id: opt.id, value: opt.value })) } : {}),
      }
    } catch {
      return base
    }
  }

  private async resolveEngine(
    executionCwd: string,
    req: TaskExecutionLaunchRequest | TaskExecutionEngine,
    current: () => boolean,
    refresh = false,
  ): Promise<TaskExecutionEngine> {
    const driverKind = normalizePanelDriverKind(req.driverKind) ?? req.driverKind
    const refreshedInstances = new Set<string>()
    let choices = await this.discoverEngineChoices(executionCwd, req.instanceId, current, driverKind, refresh, refreshedInstances)
    let chosen = choices.find(choice => choice.instanceId === req.instanceId)
    if (chosen && chosen.driverKind !== driverKind) throw new Error('原引擎驱动已变化，请重新选择。')
    let error = panelSelectionError(chosen, req.model, req.modelOptions)
    // 优先命中缓存目录（<5ms）；仅当所选模型/参数在缓存中缺失且本轮尚未实时刷新时，再向引擎拉取一次目录兜底。
    if (!refresh && !refreshedInstances.has(req.instanceId) && (!chosen || error)) {
      choices = await this.discoverEngineChoices(executionCwd, req.instanceId, current, driverKind, true)
      chosen = choices.find(choice => choice.instanceId === req.instanceId)
      if (chosen && chosen.driverKind !== driverKind) throw new Error('原引擎驱动已变化，请重新选择。')
      error = panelSelectionError(chosen, req.model, req.modelOptions)
    }
    if (!chosen || error) throw new Error(error || '原引擎实例不可用。')
    // configurationKey 是目录缓存指纹，会随 OAuth token 自动刷新或配置文件 mtime 变化；
    // 驱动类型、模型和参数已在上方核实，既有线程的真实账号/端点切换由 daemon 的稳定 v2 bindingFingerprint 拦截。
    return {
      driverKind: chosen.driverKind,
      supportsSteer: chosen.supportsSteer,
      instanceId: chosen.instanceId,
      configurationKey: chosen.configurationKey,
      model: req.model,
      modelOptions: req.modelOptions,
      supportsManagedSandbox: false,
      runtimeMode: req.runtimeMode,
    }
  }

  private normalizeRepoKey(repoPath?: string): string {
    const trimmed = repoPath?.trim() ?? ''
    if (!trimmed) return ''
    const cleaned = trimmed.replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned
  }

  private executorConcurrencyKey(
    executor: TaskExecutionLaunchRequest['executor'],
  ): string | null {
    if (executor.kind === 'defined_agent') return `agent:${executor.agentId}`
    if (executor.kind === 'crew') return `crew:${executor.crewId}`
    return null
  }

  private checkQueueBlocker(
    req: TaskExecutionLaunchRequest,
    excludeSessionId?: string,
  ): string | undefined {
    const runningStates = Array.from(this.sessions.values()).filter(
      (s) =>
        s.id !== excludeSessionId &&
        s.status !== 'queued' && isActiveTaskExecutionStatus(s.status),
    )

    const execKey = this.executorConcurrencyKey(req.executor)
    if (execKey) {
      const limit = Math.max(1, req.maxConcurrency ?? (req.isolation === 'worktree' ? 2 : 1))
      const activeForExec = runningStates.filter(
        (s) => this.executorConcurrencyKey(s.executor) === execKey,
      ).length
      if (activeForExec >= limit) {
        return `已达该 Agent 最大并发数 (${activeForExec}/${limit})，前置任务完成后将自动开始`
      }
    }

    if (req.isolation === 'direct' && req.repoRoot?.trim()) {
      const targetKey = this.normalizeRepoKey(req.repoRoot)
      const busySameDir = runningStates.find(
        (s) =>
          s.workspace.isolation === 'direct' &&
          this.normalizeRepoKey(s.workspace.repoRoot) === targetKey,
      )
      if (busySameDir) {
        return `当前原地目录正被任务「${busySameDir.taskId}」占用，释放后将自动开始`
      }
    }

    return undefined
  }

  private extractAgentTags(req: TaskExecutionLaunchRequest): string[] {
    if (req.executor.kind === 'defined_agent') {
      return encodeConversationAgentTags({
        id: req.executor.agentId,
        name: req.executor.agentName,
        spaceName: req.spaceName,
      })
    }
    if (req.executor.kind === 'crew') {
      return encodeConversationAgentTags({
        id: req.executor.captainAgentId ?? req.executor.crewId,
        name: req.executor.crewName,
        spaceName: req.spaceName,
      })
    }
    return []
  }

  private extractOriginTags(req: TaskExecutionLaunchRequest): string[] {
    if (req.externalRef) {
      return encodeConversationOriginTags({
        kind: 'external-work',
        id: req.externalRef.displayKey || req.taskId,
        providerId: req.externalRef.providerId,
        title: req.taskTitle,
        scope: `${req.externalRef.connectionId}:${req.externalRef.remoteId}`,
      })
    }
    return encodeConversationOriginTags({
      kind: 'space-task',
      id: req.taskId,
      providerId: 'crux',
      title: req.taskTitle,
      scope: req.spaceId,
    })
  }

  private async drainQueuedSessions(): Promise<void> {
    if (this.drainingQueue || this.disposed) return
    this.drainingQueue = true
    try {
      while (!this.disposed) {
        const nextEntry = Array.from(this.pendingQueuedRequests.entries()).find(([id, item]) => {
          const current = this.sessions.get(id)
          if (!current || current.status !== 'queued') return false
          return !this.checkQueueBlocker(item.req, id)
        })
        if (!nextEntry) break

        const [sessionId, entry] = nextEntry
        this.pendingQueuedRequests.delete(sessionId)
        const result = await this.startPreparedSession(sessionId, entry.req, entry.current, undefined, entry.executorProfile)
        if (!result.ok) {
          const existing = this.sessions.get(sessionId)
          if (existing && existing.status === 'queued') {
            const failedAt = new Date().toISOString()
            this.saveAndEmit({
              ...existing,
              status: 'failed',
              queueReason: undefined,
              error: result.error,
              updatedAt: failedAt,
              finishedAt: failedAt,
            })
          }
        }
      }
    } finally {
      this.drainingQueue = false
    }
  }

  private canFetchForLaunch(repo: TaskExecutionRepoInspection): boolean {
    const trusted = this.trustedRoots.get(pathKey(repo.repoRoot))
    return trusted?.identity === repo.repoIdentity && directoryIdentity(repo.repoRoot) === repo.repoIdentity
  }

  private async prepareWorkspace(
    sessionId: string,
    req: TaskExecutionLaunchRequest,
    current: () => boolean,
    preInspected?: TaskExecutionRepoInspection,
  ): Promise<{ workspace: TaskExecutionWorkspace; baseSha?: string }> {
    let inspection = preInspected ?? await inspectRepository(req.repoRoot, { bypassCache: true })
    if (!current() || inspection.repoIdentity !== req.repoIdentity || pathKey(inspection.repoRoot) !== pathKey(req.repoRoot)) {
      throw new Error('任务来源或原仓库已变化，请重新选择。')
    }

    const members = checkLaunchMembers(inspection, req)
    if (req.isolation === 'worktree') {
      if (!inspection.safeForWorktree) {
        throw new Error(inspection.warning || '该目录无法创建独立工作树，请重新选择仓库。')
      }
      if (members.some(member => member.fetchRevision)) {
        const source = inspection
        inspection = await fetchLaunchBranches(source, members, () => current() && this.canFetchForLaunch(source))
        if (!current() || inspection.repoIdentity !== req.repoIdentity || pathKey(inspection.repoRoot) !== pathKey(req.repoRoot)) {
          throw new Error('同步期间任务来源或仓库已变化。')
        }
        checkLaunchMembers(inspection, { ...req, members: members.map(member => ({ ...member, fetchRevision: undefined })) })
      }
      const provisioned = await provisionWorktree(
        inspection.repoRoot,
        req.baseBranch,
        sessionId,
        req.taskId,
        inspection,
        members,
        current,
      )
      return {
        workspace: {
          repoRoot: inspection.repoRoot,
          repoIdentity: inspection.repoIdentity,
          repoName: inspection.repoName,
          baseBranch: provisioned.baseBranch,
          targetBranches: launchTargets(members),
          isolation: 'worktree',
          worktreePath: provisioned.worktreePath,
          worktreeIdentity: workspaceIdentity(provisioned.worktreePath, provisioned.childWorktrees),
          worktreeBranch: provisioned.worktreeBranch,
          baseDriftCommits: provisioned.baseDriftCommits,
          dirtyAtStart: provisioned.dirtyAtStart,
          ...(provisioned.childWorktrees.length > 0
            ? { childWorktrees: provisioned.childWorktrees }
            : {}),
          ...(provisioned.materializedIncludes.length > 0
            ? { materializedIncludes: provisioned.materializedIncludes }
            : {}),
          ...(provisioned.hydratedDependencies.length > 0
            ? { hydratedDependencies: provisioned.hydratedDependencies }
            : {}),
        },
        baseSha: provisioned.baseSha || undefined,
      }
    }

    if (req.isolation !== 'direct') throw new Error(PANEL_READONLY_UNAVAILABLE)
    if (req.baseBranch && req.baseBranch !== inspection.currentBranch) {
      throw new Error('原地执行的当前分支已变化，请重新确认。')
    }
    const childRelPaths = inspection.childRepos?.map(child => child.relPath)
    const baseline = inspection.isGit ? await captureWorkspaceBaselineTree(inspection.repoRoot, childRelPaths) : undefined
    const directMembers = []
    for (const child of inspection.childRepos ?? []) {
      if (!child.repoIdentity || directoryIdentity(child.repoRoot) !== child.repoIdentity) throw new Error('无法核对子仓库目录，请重新选择。')
      const initial = await captureWorkspaceBaselineTree(child.repoRoot).catch(() => undefined)
      if (!current() || directoryIdentity(child.repoRoot) !== child.repoIdentity) throw new Error('子仓库已变化，请重新选择。')
      directMembers.push({
        relPath: child.relPath, repoIdentity: child.repoIdentity, repoRoot: child.repoRoot,
        baseBranch: child.currentBranch, baseSha: initial?.treeSha,
      })
    }
    return {
      workspace: {
        repoRoot: inspection.repoRoot,
        repoIdentity: inspection.repoIdentity,
        repoName: inspection.repoName,
        baseBranch: inspection.currentBranch,
        targetBranches: launchTargets(members),
        directMembers,
        isolation: 'direct',
        dirtyAtStart: inspection.dirty,
      },
      baseSha: baseline?.treeSha,
    }
  }

  private mergeSnapshotIntoSession(
    session: TaskExecutionSession,
    snapshot: ConversationThreadSnapshot,
  ): TaskExecutionSession {
    const now = new Date().toISOString()
    if (snapshot.thread.id !== session.threadId || snapshot.cursor.threadId !== session.threadId ||
      session.turnDelivery?.storageId && session.turnDelivery.storageId !== snapshot.cursor.storageId) {
      throw new Error('原会话存储已变化，须核对原执行记录。')
    }
    let next = observeTurnDelivery(session, snapshot)
    const latestRun = taskRun(snapshot, next)
    if (latestRun) {
      const runStatus = latestRun.status
      if (latestRun.outcomeUnknown || next.turnDelivery?.state === 'unknown') {
        const isInitialTurn = next.turnDelivery
          ? next.turnDelivery.kind === 'initial'
          : next.contextReceipt?.firstTurnState !== 'settled'
        const unverifiedReceipt = markContextReceiptUnverified(next.contextReceipt, now, { initialTurn: isInitialTurn })
        next = {
          ...next,
          status: 'reconciling',
          ...(unverifiedReceipt ? { contextReceipt: unverifiedReceipt } : {}),
          error: '原发送或工具结果待核对，已保留现场。',
        }
      } else if (!settledTaskStatus(latestRun)) {
        const activeRunStartedAt = toIsoTimestamp(
          latestRun.workStartedAt ?? latestRun.startedAt ?? latestRun.requestedAt,
          next.activeRunId === latestRun.id && next.activeRunStartedAt ? next.activeRunStartedAt : now,
        )
        next = {
          ...next,
          activeRunId: latestRun.id,
          activeRunStartedAt,
          status: next.stopIntent || latestRun.lifecycle?.stopRequested ? 'stopping' : 'running',
          finishedAt: undefined,
          error: undefined,
        }
      } else {
        next = { ...next, activeRunId: undefined, activeRunStartedAt: undefined, error: undefined }
        if (runStatus === 'failed') {
          const cached = this.runFailureCache.get(next.id)?.get(latestRun.id)
          const extracted = extractRunFailureMessage(latestRun, cached)
          if (extracted !== '执行过程发生异常' || !next.error) {
            next = { ...next, error: extracted }
          }
        }
      }
    }

    // 仅从后端线程补充 assistant/system 消息，绝不把线缆上的 user wireText 写回会话展示消息
    const messagesById = new Map(next.messages.map((m) => [m.id, m]))
    const turnCount = next.messages.filter((m) => m.role === 'user').length
    let messagesChanged = false

    for (const msg of snapshot.messages) {
      if (msg.role !== 'assistant' && msg.role !== 'system') {
        continue
      }
      const cleanText = stripConversationAgentWirePrefix(extractMessageText(msg.text)).body.trim()
      if (!cleanText) continue
      const existing = messagesById.get(msg.id)
      if (!existing || existing.text !== cleanText) {
        messagesById.set(msg.id, {
          id: msg.id,
          role: msg.role,
          text: cleanText,
          createdAt: toIsoTimestamp(msg.createdAt, now),
          turnIndex: existing?.turnIndex ?? Math.max(0, turnCount - 1),
        })
        messagesChanged = true
      }
    }

    const stepsById = new Map(next.steps.map((s) => [s.id, s]))
    let stepsChanged = false
    for (const item of snapshot.turnItems ?? []) {
      const existing = stepsById.get(item.id)
      const projected = projectWorkItemToStep(item, existing, now)
      if (!projected) continue
      if (!stepsEqual(existing, projected)) {
        stepsById.set(item.id, projected)
        stepsChanged = true
      }
    }

    const approvalsById = new Map(next.approvals.map((a) => [a.requestId, a]))
    let approvalsChanged = false

    const activeRequestIds = new Set<string>()
    for (const req of snapshot.runtimeRequests) {
      activeRequestIds.add(req.requestId)
      const existing = approvalsById.get(req.requestId)
      if (req.status === 'pending' && req.runId === next.activeRunId) {
        if (!existing) {
          approvalsById.set(req.requestId, mapRuntimeRequestToApproval(req))
          approvalsChanged = true
        }
      } else if (existing && !existing.resolvedAt) {
        approvalsById.set(req.requestId, {
          ...existing,
          resolvedAt: now,
          resolvedOptionName: existing.resolvedOptionName ?? req.status,
        })
        approvalsChanged = true
      }
    }
    for (const [requestId, approval] of approvalsById) {
      if (!approval.resolvedAt && !activeRequestIds.has(requestId)) {
        approvalsById.set(requestId, {
          ...approval,
          resolvedAt: now,
          resolvedOptionName: approval.resolvedOptionName ?? 'resolved',
        })
        approvalsChanged = true
      }
    }

    const updatedApprovals = Array.from(approvalsById.values())
    const hasPendingApproval = updatedApprovals.some((a) => !a.resolvedAt)

    let nextStatus: TaskExecutionStatus = next.status
    const allowAwaitingApproval =
      next.status !== 'stopping' && next.status !== 'reconciling' &&
      next.status !== 'failed' &&
      (next.status !== 'stopped' || next.botDelegation?.state === 'driving')
    if (hasPendingApproval && allowAwaitingApproval) {
      nextStatus = 'awaiting_approval'
    } else if (!hasPendingApproval && next.status === 'awaiting_approval') {
      nextStatus = 'running'
    }

    const nextMessages = messagesChanged ? Array.from(messagesById.values()) : next.messages
    const nextSteps = stepsChanged ? Array.from(stepsById.values()) : next.steps
    const hasObservedOutput =
      Boolean(latestRun?.firstOutputAt)
      || nextMessages.some((m) => m.role === 'assistant')
      || nextSteps.some((s) => s.kind !== 'status')
    const activeReceipt = hasObservedOutput && nextStatus !== 'reconciling'
      ? markContextReceiptActive(
          next.contextReceipt,
          { firstOutputAt: latestRun?.firstOutputAt, steps: nextSteps },
          now,
        )
      : next.contextReceipt

    return {
      ...next,
      status: nextStatus,
      ...(activeReceipt && activeReceipt !== next.contextReceipt ? { contextReceipt: activeReceipt } : {}),
      messages: nextMessages,
      steps: nextSteps,
      approvals: approvalsChanged ? updatedApprovals : next.approvals,
      updatedAt: now,
    }
  }

  private applyEventPage(
    session: TaskExecutionSession,
    page: ConversationThreadEventPage,
  ): {
    session: TaskExecutionSession
    needSnapshotSync?: boolean
  } {
    if (page.kind === 'reset') {
      const merged = this.mergeSnapshotIntoSession(session, page.snapshot)
      return { session: merged, needSnapshotSync: true }
    }

    let next = session
    const now = new Date().toISOString()
    const messages = next.messages.slice()
    const steps = next.steps.slice()
    const approvals = next.approvals.slice()
    const failureMap =
      this.runFailureCache.get(next.id) ?? new Map<string, string>()

    let changed = false
    let needSnapshotSync = false

    const turnIndex = Math.max(0, messages.filter((m) => m.role === 'user').length - 1)

    for (const entry of page.events) {
      const ev = entry.event
      if (ev.type === 'crux.run-evidence') {
        if (next.turnDelivery && next.turnDelivery.state !== 'delivered') needSnapshotSync = true
        if (typeof ev.payload.failure === 'string' && ev.payload.failure.trim()) {
          failureMap.set(ev.runId, ev.payload.failure.trim())
        }
        continue
      }

      if (ev.type === 'crux.message-delta') {
        const msgId = ev.payload.messageId
        const deltaText = ev.payload.text
        const existingIdx = messages.findIndex((m) => m.id === msgId)
        if (existingIdx >= 0) {
          const prev = messages[existingIdx]!
          if (prev.role === 'assistant') {
            messages[existingIdx] = { ...prev, text: `${prev.text}${deltaText}` }
            changed = true
          }
        } else {
          messages.push({
            id: msgId,
            role: 'assistant',
            text: deltaText,
            createdAt: toIsoTimestamp(ev.occurredAt, now),
            turnIndex,
          })
          changed = true
        }
        continue
      }

      if (ev.type === 'crux.lifecycle') {
        const lc = ev.payload
        if (lc.kind === 'request') {
          const req = lc.request
          const idx = approvals.findIndex((a) => a.requestId === req.requestId)
          if (req.status === 'pending') {
            if (idx < 0) {
              approvals.push(mapRuntimeRequestToApproval(req))
              changed = true
            }
          } else if (idx >= 0 && !approvals[idx]!.resolvedAt) {
            approvals[idx] = {
              ...approvals[idx]!,
              resolvedAt: now,
              resolvedOptionName: approvals[idx]!.resolvedOptionName ?? req.status,
            }
            changed = true
          }
        } else if (lc.kind === 'terminal-evidence') {
          if (
            lc.evidence.status === 'failed' ||
            lc.evidence.status === 'completed' ||
            lc.evidence.status === 'cancelled' ||
            lc.evidence.status === 'interrupted'
          ) {
            needSnapshotSync = true
          }
        } else if (lc.kind === 'dispatch' && lc.status === 'unknown') {
          needSnapshotSync = true
        } else if (lc.kind === 'usage-limit-recovery' && lc.recovery) {
          const rec = lc.recovery as unknown as Record<string, unknown>
          const summary =
            (typeof rec.message === 'string' && rec.message.trim()) ||
            (typeof rec.reason === 'string' && rec.reason.trim()) ||
            '触发用量限流保护，正在自动等待恢复'
          const stepId = `usage-limit-${ev.runId ?? ev.id}`
          const existingIdx = steps.findIndex((s) => s.id === stepId)
          if (existingIdx < 0) {
            steps.push({
              id: stepId,
              kind: 'status',
              title: '用量限流恢复提示',
              detail: summary,
              status: 'running',
              startedAt: toIsoTimestamp(ev.occurredAt, now),
            })
            changed = true
          }
        } else if (lc.kind === 'run' || lc.kind === 'queue' || lc.kind === 'thread-reset') {
          needSnapshotSync = true
        }
        continue
      }

      if (ev.type === 'message.updated') {
        const msg = ev.payload
        if (msg.role !== 'assistant' && msg.role !== 'system') {
          continue
        }
        const cleanText = stripConversationAgentWirePrefix(extractMessageText(msg.text)).body.trim()
        if (!cleanText) continue
        const existingIdx = messages.findIndex((m) => m.id === msg.id)
        if (existingIdx >= 0) {
          const prev = messages[existingIdx]!
          if (prev.text !== cleanText) {
            messages[existingIdx] = { ...prev, text: cleanText }
            changed = true
          }
        } else {
          messages.push({
            id: msg.id,
            role: msg.role,
            text: cleanText,
            createdAt: toIsoTimestamp(msg.createdAt, now),
            turnIndex,
          })
          changed = true
        }
        continue
      }

      if (ev.type === 'turn-item.updated') {
        const item = ev.payload
        const idx = steps.findIndex((s) => s.id === item.id)
        const existing = idx >= 0 ? steps[idx] : undefined
        const projected = projectWorkItemToStep(
          item as unknown as Record<string, unknown>,
          existing,
          now,
        )
        if (!projected) continue
        if (idx >= 0) {
          if (!stepsEqual(existing, projected)) {
            steps[idx] = projected
            changed = true
          }
        } else {
          steps.push(projected)
          changed = true
        }
        continue
      }

      if (ev.type === 'run.created' || ev.type === 'run.updated') {
        // A late event, queued turn or steer receipt cannot settle the writer.
        needSnapshotSync = true
      }
    }

    this.runFailureCache.set(next.id, failureMap)

    const hasPendingApproval = approvals.some((a) => !a.resolvedAt)
    let status = next.status
    const allowAwaitingApproval =
      status !== 'failed' && status !== 'stopping' && status !== 'reconciling' &&
      (status !== 'stopped' || next.botDelegation?.state === 'driving')
    if (hasPendingApproval && allowAwaitingApproval) {
      if (status !== 'awaiting_approval') {
        status = 'awaiting_approval'
        changed = true
      }
    } else if (!hasPendingApproval && status === 'awaiting_approval') {
      status = 'running'
      changed = true
    }

    if (changed) {
      next = {
        ...next,
        status,
        messages,
        steps,
        approvals,
        updatedAt: now,
      }
    }

    return { session: next, needSnapshotSync }
  }

  private async finalizeRunSettlement(
    sessionId: string,
    terminalStatus: 'completed' | 'failed' | 'stopped',
    snapshot: ConversationThreadSnapshot | undefined,
    runError?: string,
  ): Promise<void> {
    const current = this.sessions.get(sessionId)
    if (!current) return

    const directWrites = snapshot ? directFileWrites(current, snapshot) : []
    const now = new Date().toISOString()
    // 第一阶段：立即结算运行状态与队列，避免顶栏/全局运行数被全仓 Git Diff 拖延 5-15 秒；
    // 同时参考本轮文件变更项，避免 worktree 首轮结束时出现"已完成 -> 待验收"瞬间跳变。
    const hasTurnFileChanges = Boolean(
      snapshot?.turnItems?.some((item) => item.type === 'file_change' && item.status === 'completed'),
    )
    const hasImmediateFiles = (current.delivery?.files.length ?? 0) > 0 || directWrites.length > 0 || hasTurnFileChanges
    const initialFinalStatus: TaskExecutionStatus =
      terminalStatus === 'completed' && current.intent === 'implement' && hasImmediateFiles
        ? 'awaiting_review'
        : terminalStatus

    const hasVerifiedImmediate =
      hasImmediateFiles
      || (current.delivery?.artifacts.some((a) => a.verifiedExists) ?? false)
    const immediateReceipt = markContextReceiptSettled(
      current.contextReceipt,
      { status: terminalStatus, hasVerifiedChanges: hasVerifiedImmediate, steps: current.steps },
      now,
    )
    const finalized: TaskExecutionSession = {
      ...current,
      status: initialFinalStatus,
      ...(immediateReceipt ? { contextReceipt: immediateReceipt } : {}),
      activeRunId: undefined,
      activeRunStartedAt: undefined,
      stopIntent: undefined,
      error: terminalStatus === 'failed' ? runError ?? current.error : current.error,
      updatedAt: now,
      finishedAt: now,
    }
    this.saveAndEmit(finalized)
    void this.drainQueuedSessions()

    // 第二阶段：后台并行刷新变更点与多仓 diff，仅在未开启新一轮执行且仍在同一结算标记时回写。
    const before = current.delivery?.turnChanges?.before
    const shouldCaptureAfter = Boolean(
      before?.length && current.turnDelivery?.state === 'delivered' && !current.turnDelivery.continuityLost,
    )
    const settleMarker = now
    void (async () => {
      try {
        const [after, nextDelivery] = await Promise.all([
          shouldCaptureAfter && before
            ? captureTurnPoints(current.workspace, before).catch(() => undefined)
            : Promise.resolve(undefined),
          refreshDelivery(finalized, directWrites).catch((): TaskExecutionDelivery => ({
            ...finalized.delivery,
            comparison: 'unavailable',
            files: [],
            artifacts: [],
            checks: finalized.delivery?.checks ?? [],
          })),
        ])
        if (this.disposed) return
        nextDelivery.turnChanges = before && after ? { before, after } : undefined
        const readinessCheckedAt = new Date().toISOString()
        let computedReadiness: TaskExecutionMergeReadiness | undefined
        if (
          finalized.workspace.isolation === 'worktree'
          && finalized.workspace.worktreePath
          && finalized.workspace.repoIdentity
          && finalized.workspace.worktreeIdentity
        ) {
          computedReadiness = await previewAdoption(finalized)
            .then(({ members }) => summarizeMergeReadiness(members, finalized, readinessCheckedAt))
            .catch(() => undefined)
        } else if (finalized.workspace.isolation === 'direct') {
          computedReadiness = summarizeDirectMergeReadiness(finalized, nextDelivery.files.length > 0, readinessCheckedAt)
        }
        await this.withSessionLock(sessionId, async () => {
          const latest = this.sessions.get(sessionId)
          if (!latest || latest.finishedAt !== settleMarker || latest.activeRunId) return
          let resolvedStatus: TaskExecutionStatus = latest.status
          if (terminalStatus === 'completed' && (latest.status === 'completed' || latest.status === 'awaiting_review')) {
            const hasFiles = (nextDelivery.files.length ?? 0) > 0
            resolvedStatus = latest.intent === 'implement' && hasFiles ? 'awaiting_review' : 'completed'
          }
          const settleNow = new Date().toISOString()
          const hasVerifiedFinal =
            nextDelivery.files.length > 0
            || nextDelivery.artifacts.some((a) => a.verifiedExists)
          const settledReceipt = markContextReceiptSettled(
            latest.contextReceipt,
            { status: terminalStatus, hasVerifiedChanges: hasVerifiedFinal, steps: latest.steps },
            settleNow,
          )
          this.saveAndEmit({
            ...latest,
            status: resolvedStatus,
            ...(settledReceipt ? { contextReceipt: settledReceipt } : {}),
            // A check may have finished while the background diff was being collected.
            delivery: {
              ...nextDelivery,
              ...(computedReadiness ? { mergeReadiness: computedReadiness } : {}),
              checks: latest.delivery?.checks ?? [],
              previousChecks: latest.delivery?.previousChecks,
            },
            updatedAt: settleNow,
          })
        })
      } catch {
        // 异步 diff 刷新失败不影响已结算状态
      }
    })()
  }

  private async resumeObservation(session: TaskExecutionSession): Promise<void> {
    if (this.pollers.has(session.id) || this.disposed) return
    try {
      const root = assertPanelDirectories(session.workspace)
      const current = () => !this.disposed && this.sessions.get(session.id) === session &&
        assertPanelDirectories(session.workspace) === root
      const original = session.turnDelivery
      if (!session.threadId && original?.kind === 'initial') {
        const read = await readConversationCommand(root, original.commandId, current)
        const receipt = read.ok ? read.receipt : null
        if (!receipt || !current() || receipt.commandId !== original.commandId || receipt.messageId !== original.messageId ||
          !receipt.threadId || !receipt.runId) return
        const recoveredAt = new Date().toISOString()
        const admittedReceipt = markContextReceiptAdmitted(
          session.contextReceipt,
          { commandId: original.commandId, threadId: receipt.threadId, runId: receipt.runId },
          recoveredAt,
        )
        this.saveAndEmit({
          ...session,
          threadId: receipt.threadId,
          activeRunId: receipt.runId,
          activeRunStartedAt: session.activeRunStartedAt ?? recoveredAt,
          turnDelivery: { ...original, runId: receipt.runId },
          ...(admittedReceipt ? { contextReceipt: admittedReceipt } : {}),
          updatedAt: recoveredAt,
        })
      } else if (!session.threadId || !current()) return
      if (session.stopIntent && !session.stopIntent.runId) {
        void this.stop(session.id)
        return
      }
      this.startPoller(session.id)
    } catch {
      // Keep the persisted intent and owner for a later read, including missing directories.
    }
  }

  private stopPoller(sessionId: string): void {
    const poller = this.pollers.get(sessionId)
    if (!poller) return
    poller.stopped = true
    if (poller.timer) {
      clearTimeout(poller.timer)
      poller.timer = undefined
    }
    if (poller.disposeObserver) {
      try {
        poller.disposeObserver()
      } catch {
        // 忽略退订清理异常
      }
      poller.disposeObserver = undefined
    }
    this.pollers.delete(sessionId)
  }

  private startPoller(sessionId: string, initialCursor?: ConversationThreadEventCursor): void {
    this.stopPoller(sessionId)
    const poller: SessionPoller = {
      stopped: false,
      cursor: initialCursor,
      inFlight: false,
      pendingWakeup: false,
      consecutiveFailures: 0,
    }
    this.pollers.set(sessionId, poller)

    const handlePollFailure = (code: string | undefined, err: unknown): boolean => {
      poller.consecutiveFailures += 1
      const isFatal = Boolean(code && FATAL_POLL_CODES.has(code))
      if (!isFatal && poller.consecutiveFailures < MAX_CONSECUTIVE_POLL_FAILURES) {
        return false
      }
      const latestSession = this.sessions.get(sessionId)
      if (latestSession) {
        const now = new Date().toISOString()
        const isInitialTurn = latestSession.turnDelivery
          ? latestSession.turnDelivery.kind === 'initial'
          : latestSession.contextReceipt?.firstTurnState !== 'settled'
        const unverifiedReceipt = markContextReceiptUnverified(latestSession.contextReceipt, now, {
          initialTurn: isInitialTurn,
        })
        this.saveAndEmit({
          ...latestSession,
          status: 'reconciling',
          ...(unverifiedReceipt ? { contextReceipt: unverifiedReceipt } : {}),
          error: formatUserFacingExecutionError(
            err ?? (code ? { code } : undefined),
            '同步执行状态失败，后台连接已中断。',
          ),
          updatedAt: now,
          finishedAt: undefined,
        })
      }
      this.stopPoller(sessionId)
      return true
    }

    const scheduleFallbackHeartbeat = (): void => {
      if (this.disposed || poller.stopped) return
      if (poller.timer) clearTimeout(poller.timer)
      poller.timer = setTimeout(() => {
        poller.timer = undefined
        void drainDelta()
      }, EVENT_FALLBACK_POLL_MS)
    }

    const drainDelta = async (): Promise<boolean> => {
      if (this.disposed || poller.stopped) return false
      if (poller.inFlight) {
        poller.pendingWakeup = true
        return false
      }
      const session = this.sessions.get(sessionId)
      if (!session || !session.threadId) {
        this.stopPoller(sessionId)
        return false
      }
      if (!isActiveTaskExecutionStatus(session.status) && session.botDelegation?.state !== 'driving') {
        this.stopPoller(sessionId)
        return false
      }

      let hasMoreWork = false
      poller.pendingWakeup = false
      poller.inFlight = true
      try {
        await this.withSessionLock(sessionId, async () => {
          const latest = this.sessions.get(sessionId)
          if (!latest || !latest.threadId || poller.stopped) return

          const executionCwd = assertPanelDirectories(latest.workspace)

          if (!poller.cursor) {
            const snapRes = await readConversationThread(
              executionCwd,
              latest.threadId,
              () => !this.disposed && !poller.stopped,
            )
            if (!snapRes.ok) {
              handlePollFailure(snapRes.code, snapRes)
              return
            }
            poller.consecutiveFailures = 0
            poller.cursor = snapRes.cursor
            const synced = this.mergeSnapshotIntoSession(latest, snapRes)
            if (synced !== latest) {
              this.saveAndEmit(synced)
            }
            const lastRun = taskRun(snapRes, synced)
            const settledStatus = settledTaskStatus(lastRun)
            if (lastRun && settledStatus && synced.turnDelivery?.state !== 'unknown' &&
              !(synced.turnDelivery?.kind === 'steer' && ['pending', 'queued'].includes(synced.turnDelivery.state))) {
              if (latest.botDelegation?.state === 'driving') {
                await this.refreshBotDelegationState(sessionId, settledStatus, snapRes)
                return
              }
              const initialRunError =
                settledStatus === 'failed'
                  ? extractRunFailureMessage(lastRun, this.runFailureCache.get(sessionId)?.get(lastRun.id))
                  : undefined
              await this.finalizeRunSettlement(sessionId, settledStatus, snapRes, initialRunError)
              this.stopPoller(sessionId)
              return
            }
          }

          let pagesRead = 0
          let needSnapshotSync = false
          while (poller.cursor && !poller.stopped && pagesRead < MAX_DELTA_PAGES_PER_TICK) {
            pagesRead += 1
            const deltaRes = await readConversationEventDelta(
              executionCwd,
              {
                threadId: latest.threadId,
                cursor: poller.cursor,
                limit: CONVERSATION_READ_PAGE_LIMIT,
              },
              () => !this.disposed && !poller.stopped,
            )
            if (!deltaRes.ok) {
              handlePollFailure(deltaRes.code, deltaRes)
              return
            }

            poller.consecutiveFailures = 0
            poller.cursor =
              deltaRes.page.kind === 'reset'
                ? deltaRes.page.snapshot.cursor
                : deltaRes.page.cursor
            const currentBeforeDelta = this.sessions.get(sessionId) ?? latest
            const applied = this.applyEventPage(currentBeforeDelta, deltaRes.page)
            if (applied.session !== currentBeforeDelta) {
              this.saveAndEmit(applied.session)
            }
            if (applied.needSnapshotSync) {
              needSnapshotSync = true
            }
            if (deltaRes.page.kind !== 'events' || !deltaRes.page.hasMore) {
              break
            }
            if (pagesRead >= MAX_DELTA_PAGES_PER_TICK) {
              hasMoreWork = true
            }
          }

          if (needSnapshotSync && !poller.stopped) {
            poller.cursor = undefined
            hasMoreWork = true
          } else if (this.sessions.get(sessionId)?.status === 'reconciling') {
            poller.cursor = undefined
          }
        })
      } catch (error) {
        handlePollFailure(
          error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : undefined,
          error,
        )
      } finally {
        poller.inFlight = false
        if (!this.disposed && !poller.stopped) {
          if (hasMoreWork || poller.pendingWakeup) {
            poller.pendingWakeup = false
            if (poller.timer) clearTimeout(poller.timer)
            poller.timer = setTimeout(() => {
              poller.timer = undefined
              void drainDelta()
            }, 16)
          } else {
            scheduleFallbackHeartbeat()
          }
        }
      }
      return hasMoreWork
    }

    const initialSession = this.sessions.get(sessionId)
    if (initialSession) {
      const watchRoot = this.executionCwdFor(initialSession)
      poller.disposeObserver = observeConversationWorkspace(
        watchRoot,
        () => drainDelta(),
        () => {
          // 推送通道暂时不可用时自动退化到低频兜底心跳，绝不误判任务失败
          scheduleFallbackHeartbeat()
        },
      )
    }

    // 首次启动先做一次快速对齐，后续由 Daemon push-events (~25ms) 与低频心跳双保险驱动
    poller.timer = setTimeout(() => {
      poller.timer = undefined
      void drainDelta()
    }, 60)
  }

  private async refreshBotDelegationState(
    sessionId: string,
    lastRunStatus: 'completed' | 'failed' | 'stopped',
    snapshot: ConversationThreadSnapshot,
  ): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session || !session.threadId || !session.botDelegation) return

    try {
      const snap = await callBotDaemon(BOT_DAEMON.assistantSnapshot, {})
      const route = snap.adoptedRoutes.find((r) => r.threadId === session.threadId)
      if (!route || route.adoptedState === 'released') {
        const releasedSession: TaskExecutionSession = {
          ...session,
          botDelegation: { ...session.botDelegation, state: 'released' },
        }
        this.sessions.save(releasedSession)
        await this.finalizeRunSettlement(sessionId, lastRunStatus, snapshot)
        this.stopPoller(sessionId)
        return
      }
      if (route.adoptedState === 'paused_needs_you' && session.botDelegation.state !== 'paused_needs_you') {
        this.saveAndEmit({
          ...session,
          status: session.approvals.some((a) => !a.resolvedAt) ? 'awaiting_approval' : 'stopped',
          botDelegation: { ...session.botDelegation, state: 'paused_needs_you' },
          updatedAt: new Date().toISOString(),
        })
      }
    } catch {
      // 忽略快照瞬时拉取失败
    }
  }

  async list(filter?: TaskExecutionListFilter): Promise<TaskExecutionResult<TaskExecutionSession[]>> {
    try {
      this.ensureInitialized()
      // 后台低频核对孤儿会话（不等待 conversationListAll，打开运行历史即可自动自愈）
      this.reconcileOrphanSessions()
      let items = Array.from(this.sessions.values())
      if (filter?.workspaceKey) {
        items = items.filter((s) => s.workspaceKey === filter.workspaceKey)
      }
      if (filter?.spaceId) {
        items = items.filter((s) => s.spaceId === filter.spaceId)
      }
      if (filter?.taskId) {
        items = items.filter((s) => s.taskId === filter.taskId)
      }
      items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      return succeed(items)
    } catch (error) {
      return fail(formatUserFacingExecutionError(error, '读取任务执行列表失败'))
    }
  }

  isCurrentMemberSession(session: TaskExecutionSession): boolean {
    if (this.disposed || this.sessions.get(session.id) !== session || this.stopping.has(session.id)) return false
    this.sessions.assertCurrent(session.id)
    return true
  }

  async saveVerification(session: TaskExecutionSession, record: TaskVerificationRecord, current: () => boolean) {
    return this.withSessionLock(session.id, async () => {
      if (!current() || !this.isCurrentMemberSession(session)) throw new Error('任务已变化，请重新核对验证范围。')
      const verifications = [...(session.verifications ?? []), taskVerificationRecordSchema.parse(record)]
      return succeed(this.saveAndEmit({ ...session, verifications, updatedAt: new Date().toISOString() }))
    })
  }

  async get(sessionId: string): Promise<TaskExecutionResult<TaskExecutionSession>> {
    try {
      this.ensureInitialized()
      const session = this.sessions.get(sessionId)
      if (!session) {
        return fail('未找到对应的任务执行会话', 'NOT_FOUND')
      }
      if (session.status === 'reconciling' || session.status === 'stopping') await this.resumeObservation(session)
      return succeed(this.sessions.get(sessionId) ?? session)
    } catch (error) {
      return fail(formatUserFacingExecutionError(error, '读取任务执行会话失败'))
    }
  }

  async inspectRepo(repoRoot?: string): Promise<TaskExecutionResult<TaskExecutionRepoInspection>> {
    try {
      if (!repoRoot) return fail('请先选择工作目录。')
      const inspection = await inspectRepository(repoRoot)
      return succeed({ ...inspection, trustedForFetch: this.canFetchForLaunch(inspection) })
    } catch (error) {
      return fail(formatUserFacingExecutionError(error, '检查代码仓库状态失败'))
    }
  }

  async listEngines(
    input: TaskExecutionListEnginesInput,
    current: () => boolean = () => true,
  ): Promise<TaskExecutionResult<TaskExecutionEngineChoice[]>> {
    try {
      const { repoRoot, instanceId } = typeof input === 'string' ? { repoRoot: input, instanceId: undefined } : input
      const cwd = checkedDirectory(repoRoot)
      const identity = directoryIdentity(cwd)
      const engines = await this.discoverEngineChoices(cwd, instanceId,
        () => !this.disposed && current() && directoryIdentity(cwd) === identity)
      return succeed(engines)
    } catch (error) {
      return fail(formatUserFacingExecutionError(error, '读取可用执行引擎与模型列表失败'))
    }
  }

  async pickRepo(
    mainWindow: BrowserWindow | null,
  ): Promise<TaskExecutionResult<TaskExecutionRepoInspection | null>> {
    try {
      const dialogOptions: Electron.OpenDialogOptions = {
        title: '选择任务代码仓库目录',
        properties: ['openDirectory'],
      }
      const picked = mainWindow
        ? await dialog.showOpenDialog(mainWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions)

      if (picked.canceled || picked.filePaths.length === 0) {
        return succeed(null)
      }
      const inspection = await inspectRepository(picked.filePaths[0], { bypassCache: true })
      if (pathKey(checkedDirectory(picked.filePaths[0])) === pathKey(inspection.repoRoot)) {
        this.registerTrustedRoot(inspection.repoRoot, inspection.repoIdentity)
      }
      return succeed({ ...inspection, trustedForFetch: this.canFetchForLaunch(inspection) })
    } catch (error) {
      return fail(formatUserFacingExecutionError(error, '选择代码仓库目录失败'))
    }
  }

  private resolveExecutorProfileForKb(
    req: TaskExecutionLaunchRequest,
    captured?: PanelExecutorProfile,
  ): PanelExecutorProfile | undefined {
    if (captured) return captured
    if (req.workspaceKey !== 'local') return undefined
    const agentId = resolvePanelExecutorAgentId(req.executor)
    if (!agentId) return undefined
    try {
      const agent = peekSnapshot().agents.find((item) => item.id === agentId)
      if (!agent) return undefined
      return {
        agentId: agent.id,
        runtimeKind: normalizePanelDriverKind(agent.runtimeKind),
        ...(agent.knowledgeScope ? { knowledgeScope: agent.knowledgeScope } : {}),
        ...(agent.kbCollectionIds?.length ? { kbCollectionIds: [...agent.kbCollectionIds] } : {}),
      }
    } catch {
      return undefined
    }
  }

  /**
   * 当调用方未显式覆盖仓库、引擎实例、模型、权限或隔离模式时，
   * 在主进程按「显式参数 > 本机 Agent 执行槽 > 空间默认绑定仓库」补齐默认执行参数。
   */
  private async hydrateLaunchInputFromSpaceContext(
    rawInput: TaskExecutionLaunchRequest,
    current: () => boolean,
  ): Promise<{ readonly input: TaskExecutionLaunchRequest; readonly preInspected?: TaskExecutionRepoInspection }> {
    if (!rawInput || typeof rawInput !== 'object') {
      return { input: rawInput }
    }

    const draft = { ...rawInput } as Partial<TaskExecutionLaunchRequest> & Record<string, unknown>
    const scopeKey = typeof draft.workspaceKey === 'string' && draft.workspaceKey.trim()
      ? draft.workspaceKey.trim()
      : 'local'
    const spaceId = typeof draft.spaceId === 'string' && draft.spaceId.trim()
      ? draft.spaceId.trim()
      : null
    const agentId =
      draft.executor && typeof draft.executor === 'object'
        ? resolvePanelExecutorAgentId(draft.executor as TaskExecutionLaunchRequest['executor'])
        : undefined
    const slot = agentId ? getLocalAgentSlot(agentId) : null

    if (typeof draft.driverKind === 'string' && draft.driverKind.trim()) {
      draft.driverKind = normalizePanelDriverKind(draft.driverKind) ?? draft.driverKind.trim()
    }

    let preInspected: TaskExecutionRepoInspection | undefined
    const explicitRepoRoot = typeof draft.repoRoot === 'string' && draft.repoRoot.trim()
      ? draft.repoRoot.trim()
      : null

    if (!explicitRepoRoot) {
      const resolvedRepo = resolveSpaceExecutionRepo({
        scopeKey,
        spaceId,
        agentId,
        explicitRepoPath: null,
        preferRepo: true,
      })
      if (resolvedRepo.mode === 'directory' && resolvedRepo.repoPath) {
        try {
          const inspection = await inspectRepository(resolvedRepo.repoPath, { bypassCache: true })
          draft.repoRoot = inspection.repoRoot
          draft.repoIdentity = inspection.repoIdentity
          preInspected = inspection
        } catch {
          // 仓库无效时交由后续 schema / inspect 路径统一返回明确提示
        }
      }
    } else if (typeof draft.repoIdentity !== 'string' || !draft.repoIdentity.trim()) {
      try {
        const inspection = await inspectRepository(explicitRepoRoot, { bypassCache: true })
        draft.repoRoot = inspection.repoRoot
        draft.repoIdentity = inspection.repoIdentity
        preInspected = inspection
      } catch {
        // 保持原始错误提示
      }
    }

    if (!draft.isolation) {
      const slotIsolation = mapSlotIsolationMode(slot?.isolationMode)
      draft.isolation = slotIsolation ?? (preInspected && !preInspected.safeForWorktree ? 'direct' : 'worktree')
    }

    if (!draft.runtimeMode) {
      draft.runtimeMode = mapSlotApprovalToRuntimeMode(slot?.approvalMode) ?? 'approval-required'
    }

    const effectiveRepoRoot = typeof draft.repoRoot === 'string' && draft.repoRoot.trim()
      ? draft.repoRoot.trim()
      : ''
    const needsModel = typeof draft.model !== 'string' || !draft.model.trim() || draft.model.trim() === 'follow-runtime'
    const needsInstance = typeof draft.instanceId !== 'string' || !draft.instanceId.trim()
    const needsDriver = typeof draft.driverKind !== 'string' || !draft.driverKind.trim()
    const needsConfigKey = typeof draft.configurationKey !== 'string' || !draft.configurationKey.trim()

    if (effectiveRepoRoot && (needsInstance || needsDriver || needsConfigKey || needsModel)) {
      try {
        await this.ensureDaemonReady()
        if (current()) {
          const driversRes = await listConversationDrivers(effectiveRepoRoot, current)
          if (driversRes.ok && current()) {
            let snapshotAgentRuntime: ReturnType<typeof normalizePanelDriverKind> = null
            if (scopeKey === 'local' && agentId) {
              try {
                const localAgent = peekSnapshot().agents.find((item) => item.id === agentId)
                snapshotAgentRuntime = normalizePanelDriverKind(localAgent?.runtimeKind)
              } catch {
                // 忽略快照读取异常
              }
            }

            const preferredInstanceId = !needsInstance
              ? (draft.instanceId as string).trim()
              : slot?.engineInstanceId?.trim() || undefined
            const preferredDriverKind =
              (!needsDriver ? normalizePanelDriverKind(draft.driverKind as string) : null) ??
              normalizePanelDriverKind(slot?.runtimeKind) ??
              snapshotAgentRuntime

            const supportedDrivers = driversRes.drivers.filter((driver) => personalModeDrivers.has(driver.driverKind))
            const matchedDriver =
              (preferredInstanceId
                ? supportedDrivers.find((driver) => driver.instanceId === preferredInstanceId)
                : undefined) ??
              (preferredDriverKind
                ? supportedDrivers.find((driver) => driver.driverKind === preferredDriverKind)
                : undefined) ??
              supportedDrivers[0]

            if (matchedDriver) {
              const choice = await this.describeSingleDriverChoice(effectiveRepoRoot, matchedDriver, current, false)
              if (!choice.unavailableReason && choice.configurationKey && choice.models.length > 0) {
                if (needsInstance) draft.instanceId = choice.instanceId
                if (needsDriver) draft.driverKind = choice.driverKind
                if (needsConfigKey) draft.configurationKey = choice.configurationKey
                if (needsModel) {
                  const slotModel = slot?.model?.trim()
                  const slotModelAllowed =
                    slotModel &&
                    slotModel !== 'follow-runtime' &&
                    (!slot?.engineInstanceId || slot.engineInstanceId === choice.instanceId) &&
                    (!slot?.runtimeKind || normalizePanelDriverKind(slot.runtimeKind) === choice.driverKind) &&
                    choice.models.some((item) => item.id === slotModel)
                  const resolvedModel =
                    (slotModelAllowed ? slotModel : undefined) ??
                    (choice.selectedModel && choice.models.some((item) => item.id === choice.selectedModel)
                      ? choice.selectedModel
                      : undefined) ??
                    choice.models.find((item) => item.isDefault)?.id ??
                    choice.models[0]?.id
                  if (resolvedModel) draft.model = resolvedModel
                }
              }
            }
          }
        }
      } catch {
        // 引擎补全失败时不遮蔽参数校验与明确错误提示
      }
    }

    return {
      input: draft as TaskExecutionLaunchRequest,
      ...(preInspected ? { preInspected } : {}),
    }
  }

  async launch(
    input: TaskExecutionLaunchRequest,
    current: () => boolean = () => true,
  ): Promise<TaskExecutionResult<TaskExecutionSession>> {
    const hydrated = await this.hydrateLaunchInputFromSpaceContext(input, current)
    const parsed = taskExecutionLaunchRequestSchema.safeParse(hydrated.input)
    if (!parsed.success) return fail('请明确选择工作目录、引擎实例、模型和权限，并核对参数。', 'INVALID_ARGS')
    const req = parsed.data
    if (req.repairOf) {
      this.ensureInitialized()
      const parent = this.sessions.get(req.repairOf)
      if (!parent?.worktreeReclamation?.completedAt || req.isolation !== 'worktree' ||
          parent.workspaceKey !== req.workspaceKey || parent.spaceId !== req.spaceId ||
          parent.taskId !== req.taskId || parent.taskCreatedAt !== req.taskCreatedAt ||
          parent.workspace.repoIdentity !== req.repoIdentity ||
          ((parent.externalRef || req.externalRef) && (!sameTaskExternalRef(parent.externalRef, req.externalRef) ||
            parent.externalRef?.connectionId !== req.externalRef?.connectionId))) {
        return fail('返修来源已变化，请重新打开原任务。', 'INVALID_ARGS')
      }
      this.sessions.assertCurrent(parent.id)
    }
    let source: Awaited<ReturnType<typeof capturePanelSource>>
    let engine: TaskExecutionEngine
    let deliveryRules: TaskExecutionSession['deliveryRules']
    let preInspected: TaskExecutionRepoInspection | undefined = hydrated.preInspected
    try {
      source = await capturePanelSource(req, () => !this.disposed && current() &&
        directoryIdentity(req.repoRoot) === req.repoIdentity)
      if (req.reviewContext) return fail(PANEL_READONLY_UNAVAILABLE)
      if (req.isolation === 'worktree' || req.members) {
        const inspection = preInspected && pathKey(preInspected.repoRoot) === pathKey(req.repoRoot)
          ? preInspected
          : await inspectRepository(req.repoRoot, { bypassCache: true })
        if (req.isolation === 'worktree' && (!inspection.safeForWorktree || inspection.childRepos?.some(child => !child.safeForWorktree))) {
          return fail('所选仓库无法创建完整工作树，请重新选择仓库或明确选择原地执行。')
        }
        if (inspection.repoIdentity !== req.repoIdentity || pathKey(inspection.repoRoot) !== pathKey(req.repoRoot)) {
          return fail('原仓库已变化，请重新选择。')
        }
        const members = checkLaunchMembers(inspection, req)
        if (members.some(member => member.fetchRevision) && !this.canFetchForLaunch(inspection)) {
          return fail('请先通过目录选择器确认本次同步的仓库根目录。')
        }
        preInspected = inspection
      }
      if (req.intent === 'implement') {
        const { runtimeGroupStore } = await import('@main/services/app-runtime/task-runtime-group-store')
        deliveryRules = runtimeGroupStore(req.repoRoot, req.taskId).settings().delivery
      }
      engine = await this.resolveEngine(req.repoRoot, req, source.isCurrent)
      if (!source.isCurrent()) return fail('任务来源或工作目录已变化，请重新确认。')
    } catch (error) {
      return fail(formatUserFacingExecutionError(error, '核对引擎、任务和工作目录失败。'))
    }

    this.ensureInitialized()
    const sessionId = randomUUID()
    const blocker = this.checkQueueBlocker(req)
    const createdAt = new Date().toISOString()
    const initialWorkspace: TaskExecutionWorkspace = {
      repoRoot: req.repoRoot,
      repoIdentity: req.repoIdentity,
      repoName: basename(req.repoRoot) || req.repoRoot,
      ...(req.baseBranch ? { baseBranch: req.baseBranch } : {}),
      ...(req.members ? { targetBranches: launchTargets(req.members) } : {}),
      isolation: req.isolation,
    }
    const preparingSession: TaskExecutionSession = {
      id: sessionId,
      deliveryRules,
      parentSessionId: req.repairOf,
      sourceDigest: source.digest,
      continuationDigest: source.continuationDigest,
      workspaceKey: req.workspaceKey,
      spaceId: req.spaceId,
      taskId: req.taskId,
      taskCreatedAt: req.taskCreatedAt,
      ...(source.linkedTask ? { linkedTask: source.linkedTask } : {}),
      contextReceipt: createInitialContextReceipt(
        req,
        initialWorkspace,
        createdAt,
        Boolean(blocker),
        (() => {
          const gen = cruxStableWorkspaceGeneration()
          return Number.isInteger(gen) && gen >= 0 ? gen : undefined
        })(),
      ),
      executor: req.executor,
      intent: req.intent,
      status: blocker ? 'queued' : 'preparing',
      queueReason: blocker,
      engine,
      workspace: initialWorkspace,
      brief: {
        taskId: req.taskId,
        spaceId: req.spaceId,
        taskTitle: req.taskTitle,
        acceptanceCriteria: req.acceptanceCriteria ?? [],
        confirmedNotes: req.confirmedNotes ?? [],
        pinnedMaterials: (req.pinnedMaterials ?? []).map((m) => ({
          id: m.id,
          title: m.title,
          version: m.version,
        })),
        matchedRuleTitles: req.matchedRuleTitles ?? [],
        intent: req.intent,
        userNote: req.userNote?.trim() || undefined,
        ...(req.reviewContext ? { reviewContext: req.reviewContext } : {}),
        contextDigest: computeTaskBriefDigest(req.acceptanceCriteria, req.confirmedNotes),
      },
      ...(req.externalRef ? { externalRef: req.externalRef } : {}),
      ...(req.delegatedByBot ? { delegatedByBot: req.delegatedByBot } : {}),
      messages: [],
      steps: [
        {
          id: `prepare-workspace-${sessionId}`,
          kind: 'status',
          title: blocker ?? (req.isolation === 'worktree' ? '正在创建独立工作树…' : '正在检查工作目录…'),
          status: 'running',
          startedAt: createdAt,
        },
      ],
      approvals: [],
      maxConcurrency: req.maxConcurrency,
      createdAt,
      updatedAt: createdAt,
    }
    this.saveAndEmit(preparingSession)
    if (blocker) {
      this.pendingQueuedRequests.set(sessionId, {
        req,
        current: source.isCurrent,
        executorProfile: source.executorProfile,
      })
    } else {
      void this.startPreparedSession(sessionId, req, source.isCurrent, preInspected, source.executorProfile)
    }
    return succeed(preparingSession)
  }

  private async startPreparedSession(
    sessionId: string,
    req: TaskExecutionLaunchRequest,
    current: () => boolean,
    preInspected?: TaskExecutionRepoInspection,
    capturedExecutorProfile?: PanelExecutorProfile,
  ): Promise<TaskExecutionResult<TaskExecutionSession>> {
    const original = this.sessions.get(sessionId)
    if (!original) return fail('已取消任务启动。')
    const { createdAt, sourceDigest, continuationDigest } = original
    let linkedTask = original.linkedTask
    let executorProfile = capturedExecutorProfile

    let prepared: TaskExecutionWorkspace | undefined
    let submitted = false
    const discardPreparedWorktree = async (): Promise<void> => {
      if (!prepared?.worktreePath || !prepared.worktreeIdentity || submitted) return
      assertPanelDirectories(prepared)
      await removeWorktree(prepared.repoRoot, prepared.worktreePath, true, prepared.childWorktrees, isNonGitParent(prepared))
      prepared = undefined
    }

    try {
      if (!current()) throw new Error('排队期间任务或原目录已变化，请重新确认。')
      if (original.status === 'queued') {
        this.saveAndEmit({ ...original, status: 'preparing', queueReason: undefined,
          steps: original.steps.map(step => ({ ...step, title: '正在核对执行引擎和工作目录…' })) })
        await this.resolveEngine(req.repoRoot, req, current)
      }
      const { workspace, baseSha } = await this.prepareWorkspace(
        sessionId,
        req,
        current,
        original.status === 'queued' ? undefined : preInspected,
      )
      prepared = workspace

      // 若用户在准备期间主动删除会话，立即原子回滚已建 Worktree
      if (this.deletedDuringPreparation.has(sessionId) || !this.sessions.has(sessionId)) {
        this.deletedDuringPreparation.delete(sessionId)
        this.stopRequestedDuringPreparation.delete(sessionId)
        await discardPreparedWorktree()
        return fail('已取消任务启动', 'CANCELLED')
      }

      const executionCwd = assertPanelDirectories(workspace)
      const isCurrent = (): boolean => current() && this.sessions.has(sessionId) &&
        !this.deletedDuringPreparation.has(sessionId) && assertPanelDirectories(workspace) === executionCwd
      const engine = await this.resolveEngine(executionCwd, req, isCurrent)
      if (!isCurrent()) throw new Error('任务或执行目录已变化，已取消发送。')
      const before = await captureTurnPoints(workspace).catch(() => [])
      if (!isCurrent()) throw new Error('任务或执行目录已变化，已取消发送。')
      // A queued issue may have entered the team workflow while its worktree was being prepared.
      if (req.workspaceKey !== 'local' && req.externalRef?.providerId === 'jira' && !req.skipInitialTurn &&
        !this.stopRequestedDuringPreparation.has(sessionId)) {
        const refreshedSource = await capturePanelSource(req, isCurrent)
        linkedTask = refreshedSource.linkedTask ?? linkedTask
        executorProfile = refreshedSource.executorProfile ?? executorProfile
      }
      const effectiveKbSpaceId = linkedTask?.spaceId ?? (isExternalPanelTask(req) ? null : req.spaceId)
      const effectiveKbTaskId = linkedTask?.taskId ?? (isExternalPanelTask(req) ? null : req.taskId)
      const effectiveProfile = this.resolveExecutorProfileForKb(req, executorProfile)
      const kbContext = await resolveTaskExecutionKbContext(req, {
        spaceId: effectiveKbSpaceId,
        taskId: effectiveKbTaskId,
        knowledgeScope: effectiveProfile?.knowledgeScope,
        kbCollectionIds: effectiveProfile?.kbCollectionIds,
      })
      if (!isCurrent()) throw new Error('任务或执行目录已变化，已取消发送。')
      const wire = buildInitialWirePayload(req, workspace, kbContext)
      const contextSnapshot = buildContextInspectionSnapshot(req, workspace, wire, engine.driverKind)

      // 若用户在启动选项勾选"仅准备工作区"或在准备期间点了"停止/打断首轮"，保留已就绪的工作树与上下文，不自动发出首轮消息
      if (this.stopRequestedDuringPreparation.has(sessionId) || req.skipInitialTurn) {
        this.stopRequestedDuringPreparation.delete(sessionId)
        const stoppedAt = new Date().toISOString()
        const readyStoppedSession: TaskExecutionSession = {
          id: sessionId,
          deliveryRules: original.deliveryRules,
          parentSessionId: req.repairOf,
          workspaceKey: req.workspaceKey,
          spaceId: req.spaceId,
          taskId: req.taskId,
          taskCreatedAt: req.taskCreatedAt,
          ...(linkedTask ? { linkedTask } : {}),
          contextReceipt: markContextReceiptAdopted(
            original.contextReceipt,
            req,
            workspace,
            wire,
            engine.driverKind,
            stoppedAt,
            true,
            undefined,
            kbContext,
          ),
          executor: req.executor,
          intent: req.intent,
          status: 'stopped',
          manualStartReady: true,
          engine,
          workspace,
          brief: {
            taskId: req.taskId,
            spaceId: req.spaceId,
            taskTitle: req.taskTitle,
            acceptanceCriteria: req.acceptanceCriteria ?? [],
            confirmedNotes: req.confirmedNotes ?? [],
            pinnedMaterials: (req.pinnedMaterials ?? []).map((m) => ({
              id: m.id,
              title: m.title,
              version: m.version,
            })),
            matchedRuleTitles: req.matchedRuleTitles ?? [],
            intent: req.intent,
            userNote: wire.displayText || undefined,
            ...(req.reviewContext ? { reviewContext: req.reviewContext } : {}),
            contextDigest: wire.contextDigest,
            contextSnapshot,
          },
          ...(req.externalRef ? { externalRef: req.externalRef } : {}),
          ...(req.delegatedByBot ? { delegatedByBot: req.delegatedByBot } : {}),
          messages: [],
          steps: [
            {
              id: `prepare-workspace-${sessionId}`,
              kind: 'status',
              title:
                workspace.isolation === 'worktree'
                  ? `已就绪隔离工作树${workspace.childWorktrees?.length ? `（含 ${workspace.childWorktrees.length} 个子仓库）` : ''}，已按要求跳过首轮自动发送`
                  : '工作区已就绪，已按要求跳过首轮自动发送',
              status: 'done',
              startedAt: createdAt,
              finishedAt: stoppedAt,
            },
          ],
          approvals: [],
          delivery: baseSha
            ? { baseSha, files: [], checks: [], artifacts: [] }
            : undefined,
          sourceDigest,
          continuationDigest,
          queueReason: undefined,
          maxConcurrency: req.maxConcurrency,
          createdAt,
          updatedAt: stoppedAt,
          finishedAt: stoppedAt,
        }
        this.saveAndEmit(readyStoppedSession)
        void this.drainQueuedSessions()
        return succeed(readyStoppedSession)
      }

      const initialMessages: TaskExecutionMessage[] = []
      const initialMessageId = randomUUID()
      const commandId = randomUUID()
      if (wire.userPrompt) {
        initialMessages.push({
          id: initialMessageId,
          role: 'user',
          text: wire.userPrompt,
          createdAt,
          turnIndex: 0,
        })
      }

      const workspaceReadyAt = new Date().toISOString()
      const adoptedReceipt = markContextReceiptAdopted(
        original.contextReceipt,
        req,
        workspace,
        wire,
        engine.driverKind,
        workspaceReadyAt,
        false,
        undefined,
        kbContext,
      )
      const initialSession: TaskExecutionSession = {
        id: sessionId,
        deliveryRules: original.deliveryRules,
        parentSessionId: req.repairOf,
        workspaceKey: req.workspaceKey,
        spaceId: req.spaceId,
        taskId: req.taskId,
        taskCreatedAt: req.taskCreatedAt,
        ...(linkedTask ? { linkedTask } : {}),
        contextReceipt: adoptedReceipt,
        executor: req.executor,
        intent: req.intent,
        status: 'preparing',
        engine,
        workspace,
        brief: {
          taskId: req.taskId,
          spaceId: req.spaceId,
          taskTitle: req.taskTitle,
          acceptanceCriteria: req.acceptanceCriteria ?? [],
          confirmedNotes: req.confirmedNotes ?? [],
          pinnedMaterials: (req.pinnedMaterials ?? []).map((m) => ({
            id: m.id,
            title: m.title,
            version: m.version,
          })),
          matchedRuleTitles: req.matchedRuleTitles ?? [],
          intent: req.intent,
          userNote: wire.displayText || undefined,
          ...(req.reviewContext ? { reviewContext: req.reviewContext } : {}),
          contextDigest: wire.contextDigest,
          contextSnapshot,
        },
        ...(req.externalRef ? { externalRef: req.externalRef } : {}),
        ...(req.delegatedByBot ? { delegatedByBot: req.delegatedByBot } : {}),
        messages: initialMessages,
        steps: [
          {
            id: `prepare-workspace-${sessionId}`,
            kind: 'status',
            title:
              workspace.isolation === 'worktree'
                ? `已就绪隔离工作树${workspace.childWorktrees?.length ? `（含 ${workspace.childWorktrees.length} 个子仓库）` : ''}`
                : '已就绪执行环境与上下文信封',
            status: 'done',
            startedAt: createdAt,
            finishedAt: workspaceReadyAt,
          },
          {
            id: `prepare-thread-${sessionId}`,
            kind: 'status',
            title: `正在启动 ${engine.instanceId} · ${engine.model} 会话…`,
            status: 'running',
            startedAt: workspaceReadyAt,
          },
        ],
        approvals: [],
        delivery: { baseSha, turnChanges: { before }, files: [], checks: [], artifacts: [] },
        sourceDigest,
        continuationDigest,
        turnDelivery: { commandId, messageId: initialMessageId, kind: 'initial', state: 'pending', digest: wire.contextDigest, sourceDigest },
        queueReason: undefined,
        maxConcurrency: req.maxConcurrency,
        createdAt,
        updatedAt: workspaceReadyAt,
      }

      this.saveAndEmit(initialSession)

      const agentTags = this.extractAgentTags(req)
      const originTags = this.extractOriginTags(req)
      const botOwnerTags = req.delegatedByBot
        ? encodeConversationBotOwnerTags(req.delegatedByBot.botName)
        : []
      submitted = true
      const threadRes = await createConversationThread(
        executionCwd,
        {
          title: `${req.taskId} · ${req.taskTitle}`.slice(0, 80),
          text: wire.userPrompt,
          standingInstructions: wire.standingInstructions,
          hiddenContext: wire.hiddenContext,
          model: engine.model,
          ...(engine.modelOptions?.length ? { options: engine.modelOptions } : {}),
          instanceId: engine.instanceId,
          commandId,
          messageId: initialMessageId,
          runtimeMode: req.runtimeMode,
          interactionMode: 'default',
          tags: [
            'crux-task-execution',
            `task:${req.taskId}`,
            ...agentTags,
            ...originTags,
            ...botOwnerTags,
          ],
        },
        () => isCurrent() && !this.stopping.has(sessionId) && !this.stopRequestedDuringPreparation.has(sessionId),
      )

      if (!threadRes.ok) {
        const notAdmitted = 'outcome' in threadRes && threadRes.outcome === 'not-admitted'
        if (this.deletedDuringPreparation.has(sessionId) || !this.sessions.has(sessionId)) {
          this.deletedDuringPreparation.delete(sessionId)
          this.stopRequestedDuringPreparation.delete(sessionId)
          submitted = !notAdmitted
          await discardPreparedWorktree()
          return fail('已取消任务启动', 'CANCELLED')
        }
        const stopped = this.stopRequestedDuringPreparation.delete(sessionId) && notAdmitted
        const failedAt = new Date().toISOString()
        const translatedError = formatUserFacingExecutionError(threadRes, '创建执行线程失败')
        const failedReceipt = stopped
          ? markContextReceiptAdopted(
              initialSession.contextReceipt,
              req,
              workspace,
              wire,
              engine.driverKind,
              failedAt,
              true,
            )
          : notAdmitted
            ? markContextReceiptSettled(
                initialSession.contextReceipt,
                { status: 'failed', hasVerifiedChanges: false },
                failedAt,
              )
            : markContextReceiptUnverified(initialSession.contextReceipt, failedAt)
        this.saveAndEmit({
          ...initialSession,
          status: stopped ? 'stopped' : notAdmitted ? 'failed' : 'reconciling',
          ...(failedReceipt ? { contextReceipt: failedReceipt } : {}),
          stopIntent: notAdmitted ? undefined : this.sessions.get(sessionId)?.stopIntent,
          turnDelivery: notAdmitted ? undefined : initialSession.turnDelivery,
          ...(stopped && { manualStartReady: true as const }),
          messages: notAdmitted ? [] : initialSession.messages,
          error: stopped ? undefined : translatedError,
          updatedAt: failedAt,
          finishedAt: notAdmitted ? failedAt : undefined,
        })
        void this.drainQueuedSessions()
        return fail(translatedError, threadRes.code)
      }

      if (this.deletedDuringPreparation.has(sessionId) || !this.sessions.has(sessionId)) {
        this.deletedDuringPreparation.delete(sessionId)
        this.stopRequestedDuringPreparation.delete(sessionId)
        const removed = await applyConversationCommand(
          executionCwd,
          {
            command: {
              type: 'thread.delete',
              commandId: randomUUID(),
              threadId: threadRes.threadId,
              force: true,
            },
          },
          () => !this.disposed,
        )
        submitted = !removed.ok || removed.receipt.dispatch !== 'completed'
        await discardPreparedWorktree()
        return fail('已取消任务启动', 'CANCELLED')
      }

      const stopAfterCreation = this.stopRequestedDuringPreparation.delete(sessionId)
      const runningAt = new Date().toISOString()
      const admittedReceipt = markContextReceiptAdmitted(
        initialSession.contextReceipt,
        { commandId, threadId: threadRes.threadId, ...(threadRes.runId ? { runId: threadRes.runId } : {}) },
        runningAt,
      )
      const runningSession = this.saveAndEmit({
        ...initialSession,
        status: 'running',
        threadId: threadRes.threadId,
        activeRunId: threadRes.runId ?? undefined,
        activeRunStartedAt: runningAt,
        ...(admittedReceipt ? { contextReceipt: admittedReceipt } : {}),
        stopIntent: this.sessions.get(sessionId)?.stopIntent,
        steps: initialSession.steps.map((step) =>
          step.status === 'running' ? { ...step, status: 'done', finishedAt: runningAt } : step,
        ),
        updatedAt: runningAt,
      })

      if (stopAfterCreation) return this.stop(sessionId)
      this.startPoller(sessionId)
      return succeed(runningSession)
    } catch (error) {
      this.stopRequestedDuringPreparation.delete(sessionId)
      this.deletedDuringPreparation.delete(sessionId)
      const cleaned = await discardPreparedWorktree().then(() => true, () => false)
      const existing = this.sessions.get(sessionId)
      const translated = formatUserFacingExecutionError(error, '启动任务执行会话失败') +
        (cleaned ? '' : ' 原工作树未能安全回收，请核对目录。')
      if (existing && (existing.status === 'preparing' || existing.status === 'queued' || existing.status === 'stopping')) {
        const failedAt = new Date().toISOString()
        const catchReceipt = submitted
          ? markContextReceiptUnverified(existing.contextReceipt, failedAt)
          : markContextReceiptSettled(existing.contextReceipt, { status: 'failed', hasVerifiedChanges: false }, failedAt)
        this.saveAndEmit({
          ...existing,
          ...(prepared && { workspace: prepared }),
          status: submitted ? 'reconciling' : 'failed',
          ...(catchReceipt ? { contextReceipt: catchReceipt } : {}),
          queueReason: undefined,
          error: translated,
          updatedAt: failedAt,
          finishedAt: submitted ? undefined : failedAt,
        })
      }
      void this.drainQueuedSessions()
      return fail(translated)
    }
  }

  private async authorizeInput(
    session: TaskExecutionSession,
    current: () => boolean,
  ) {
    if (session.stopIntent || session.status === 'stopping' || session.status === 'reconciling') {
      throw new Error('请先核对原回合和工具的执行结果。')
    }
    assertPanelPurpose(session)
    if (!session.threadId && (session.status !== 'stopped' || !session.manualStartReady || !session.brief.contextSnapshot ||
      !session.engine.configurationKey || !session.workspace.repoIdentity || !session.sourceDigest ||
      (session.workspace.isolation === 'worktree' && !session.workspace.worktreeIdentity))) {
      throw new Error('原工作区尚未就绪或缺少身份记录，请重新启动。')
    }
    const executionCwd = assertPanelDirectories(session.workspace)
    const source = await capturePanelSource(session, () => {
      this.sessions.assertCurrent(session.id)
      return !this.disposed && current() && !this.stopping.has(session.id) &&
        !this.stopRequestedDuringPreparation.has(session.id) && assertPanelDirectories(session.workspace) === executionCwd
    }, 'original')
    const isCurrent = (expected = session): boolean => this.sessions.get(session.id) === expected && source.isCurrent()
    if (!isCurrent()) throw new Error('原任务或会话已变化，已取消发送。')
    let snapshot: ConversationThreadSnapshot | undefined
    if (session.threadId) {
      const read = await readConversationThread(executionCwd, session.threadId, isCurrent)
      if (!read.ok) throw new Error(formatUserFacingExecutionError(read, '无法核对原执行线程。'))
      if (read.thread.id !== session.threadId) {
        throw new Error('原线程归属已变化，请在原会话中核对。')
      }
      snapshot = read
    }
    const engine = session.threadId
      ? session.engine
      : await this.resolveEngine(executionCwd, session.engine, isCurrent)
    if (!isCurrent()) throw new Error('原任务或会话已变化，已取消发送。')
    return { executionCwd, snapshot, isCurrent, source, engine }
  }

  /**
   * 写前轻量纯策略校验与验收增量注入（< 2ms，不发额外 IPC、不拉引擎目录、不做同步 git 快照）。
   * 返回放行结果后，由 IPC 层直接调用守护进程 `applyConversationCommand`。
   */
  async prepareTaskCommand(
    root: string,
    body: ConversationInput,
    current: () => boolean,
    overrideBrief?: { readonly acceptanceCriteria?: string[]; readonly confirmedNotes?: string[] },
  ): Promise<TaskCommandPolicyOutcome> {
    const panel = body.task ? undefined : this.findSessionByThreadId(body.command.threadId)
    return prepareTaskExecutionCommand(
      panel ? this.sessions.get(panel.id) : undefined,
      root,
      body,
      current,
      {
        isDisposed: () => this.disposed,
        isStopping: id => this.stopping.has(id),
        isStopRequestedDuringPreparation: id => this.stopRequestedDuringPreparation.has(id),
        getSession: id => this.sessions.get(id),
        assertSessionCurrent: id => this.sessions.assertCurrent(id),
      },
      overrideBrief,
    )
  }

  /**
   * 只读投影侧回执同步：在守护进程直接受理命令后异步刷新任务卡片摘要并确保事件订阅存活，绝不阻塞写路径。
   */
  onDirectCommandApplied(
    sessionId: string,
    command: ConversationThreadCommand,
    result: Awaited<ReturnType<typeof applyConversationCommand>>,
    postApply?: TaskCommandPostApplyMeta,
  ): void {
    const session = this.sessions.get(sessionId)
    if (!session || !session.threadId || session.threadId !== command.threadId) return
    const now = new Date().toISOString()

    if (command.type === 'thread.runtime-mode.set') {
      if (!result.ok) return
      this.saveAndEmit({
        ...session,
        engine: { ...session.engine, runtimeMode: command.runtimeMode },
        updatedAt: now,
      })
      return
    }

    if (command.type === 'provider.switch') {
      if (!result.ok) return
      this.saveAndEmit({
        ...session,
        engine: {
          ...session.engine,
          instanceId: command.instanceId,
          model: command.model,
          modelOptions: command.options?.length ? [...command.options] : undefined,
        },
        updatedAt: now,
      })
      return
    }

    if (command.type === 'run.retry-failed') {
      if (!result.ok && 'outcome' in result && result.outcome === 'not-admitted') {
        return
      }
      const receipt = result.ok ? result.receipt : undefined
      const matched = receipt?.commandId === command.commandId
        && receipt.threadId === session.threadId
        && Boolean(receipt.runId && receipt.messageId)
      const unknown = !matched || receipt?.dispatch === 'pending-reconciliation'
      const nextTurnDelivery: TaskTurnDelivery = {
        commandId: command.commandId,
        messageId: matched && receipt.messageId ? receipt.messageId : command.messageId,
        digest: session.brief.contextDigest,
        kind: 'next',
        state: unknown ? 'unknown' : 'pending',
        ...(matched && receipt.runId ? { runId: receipt.runId } : {}),
      }
      const nextContextReceipt = unknown
        ? markContextReceiptUnverified(session.contextReceipt, now, { initialTurn: false })
        : session.contextReceipt
      this.saveAndEmit({
        ...session,
        status: unknown ? 'reconciling' : 'running',
        activeRunId: matched && receipt.runId ? receipt.runId : session.activeRunId,
        activeRunStartedAt: unknown ? session.activeRunStartedAt : now,
        turnDelivery: nextTurnDelivery,
        ...(nextContextReceipt ? { contextReceipt: nextContextReceipt } : {}),
        engine: {
          ...session.engine,
          instanceId: command.instanceId,
          model: command.model,
          modelOptions: command.options?.length ? [...command.options] : undefined,
        },
        delivery: {
          ...session.delivery,
          files: session.delivery?.files ?? [],
          artifacts: session.delivery?.artifacts ?? [],
          ...updateProjectChecks(session.delivery, 'clear'),
          mergeReadiness: undefined,
          turnChanges: undefined,
          lastTurnCheckpointSha: undefined,
          childTurnCheckpointShas: undefined,
          adoptedAt: undefined,
          adoptTargetBranch: undefined,
          syncedToTaskAt: undefined,
        },
        updatedAt: now,
        finishedAt: undefined,
        error: undefined,
      })
      this.startPoller(session.id)
      return
    }

    if (command.type === 'message.dispatch' || command.type === 'thread.handoff') {
      if (!result.ok && 'outcome' in result && result.outcome === 'not-admitted') {
        return
      }
      const receipt = result.ok ? result.receipt : undefined
      const matched = receipt?.commandId === command.commandId
        && receipt.threadId === session.threadId
        && receipt.messageId === command.messageId
      const unknown = !matched || receipt?.dispatch === 'pending-reconciliation'
      const isSteer = command.type === 'message.dispatch' && command.deliveryIntent === 'steer'
      const displayUserText = postApply?.userText ?? command.text
      const appendUserMsg = !command.manualContinuationOfRunId
        && displayUserText.trim().length > 0
        && !session.messages.some(item => item.id === command.messageId)
      const nextMessages = appendUserMsg
        ? [
            ...session.messages,
            {
              id: command.messageId,
              role: 'user' as const,
              text: displayUserText,
              createdAt: now,
              turnIndex: session.messages.filter(item => item.role === 'user').length,
            },
          ]
        : session.messages

      const digest = postApply?.nextContextDigest ?? session.brief.contextDigest
      const steerTargetRunId = command.type === 'message.dispatch'
        ? (command.targetRunId ?? session.activeRunId)
        : session.activeRunId
      const nextTurnDelivery: TaskTurnDelivery = {
        commandId: command.commandId,
        messageId: command.messageId,
        digest,
        kind: isSteer ? 'steer' : 'next',
        state: unknown ? 'unknown' : 'pending',
        ...(matched && receipt?.runId ? { runId: receipt.runId } : {}),
        ...(isSteer && steerTargetRunId ? { targetRunId: steerTargetRunId } : {}),
        ...(postApply?.sourceDigest ? { sourceDigest: postApply.sourceDigest } : {}),
        ...(postApply?.hasDelta ? { delta: true } : {}),
        ...(postApply?.brief ? { pendingBrief: postApply.brief } : {}),
      }
      const nextContextReceipt = unknown
        ? markContextReceiptUnverified(session.contextReceipt, now, { initialTurn: false })
        : session.contextReceipt

      this.saveAndEmit({
        ...session,
        status: unknown ? 'reconciling' : 'running',
        activeRunId: isSteer && steerTargetRunId
          ? steerTargetRunId
          : matched ? receipt.runId : session.activeRunId,
        activeRunStartedAt: isSteer
          ? (session.activeRunStartedAt ?? now)
          : (unknown ? session.activeRunStartedAt : now),
        turnDelivery: nextTurnDelivery,
        ...(nextContextReceipt ? { contextReceipt: nextContextReceipt } : {}),
        sourceDigest: session.sourceDigest,
        continuationDigest: postApply?.continuationDigest ?? session.continuationDigest,
        brief: session.brief,
        engine: {
          ...session.engine,
          instanceId: command.instanceId,
          model: command.model,
          ...(isSteer ? {} : { modelOptions: command.options?.length ? [...command.options] : undefined }),
        },
        messages: nextMessages,
        delivery: {
          ...session.delivery,
          files: session.delivery?.files ?? [],
          artifacts: session.delivery?.artifacts ?? [],
          ...updateProjectChecks(session.delivery, 'clear'),
          mergeReadiness: undefined,
          turnChanges: undefined,
          lastTurnCheckpointSha: undefined,
          childTurnCheckpointShas: undefined,
          adoptedAt: undefined,
          adoptTargetBranch: undefined,
          syncedToTaskAt: undefined,
        },
        updatedAt: now,
        finishedAt: undefined,
        error: undefined,
      })
      this.startPoller(session.id)
      return
    }

    if (
      (command.type === 'queued-message.promote-to-steer' || command.type === 'runtime-request.respond')
      && (result.ok || !('outcome' in result) || result.outcome !== 'not-admitted')
    ) {
      this.startPoller(session.id)
    }
  }

  async steer(input: TaskExecutionSteerInput, current: () => boolean = () => true): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    return this.withSessionLock(input.sessionId, async () => {
      try {
        const session = this.sessions.get(input.sessionId)
        if (!session) {
          return fail('未找到对应的任务执行会话', 'NOT_FOUND')
        }
        if (session.threadId) {
          const executionRoot = this.executionCwdFor(session)
          const steerSelection = input.targetRunId
            ? { instanceId: session.engine.instanceId, model: session.engine.model }
            : await this.resolveLiveThreadModelSelection(executionRoot, session.threadId, session.engine, current)
          const dispatchCommand: ConversationThreadCommand = {
            type: 'message.dispatch',
            threadId: session.threadId,
            commandId: randomUUID(),
            messageId: randomUUID(),
            text: input.text,
            ...(input.hiddenContext?.trim() ? { hiddenContext: input.hiddenContext.trim() } : {}),
            instanceId: steerSelection.instanceId,
            model: steerSelection.model,
            ...(input.targetRunId
              ? { deliveryIntent: 'steer', targetRunId: input.targetRunId }
              : steerSelection.options?.length
                ? { options: [...steerSelection.options] }
                : {}),
          }
          const prepared = await this.prepareTaskCommand(
            executionRoot,
            { command: dispatchCommand },
            current,
            { acceptanceCriteria: input.acceptanceCriteria, confirmedNotes: input.confirmedNotes },
          )
          if (!prepared.ok) return fail(prepared.failure.error, prepared.failure.code)
          const result = await applyConversationCommand(prepared.executionCwd, prepared.body, prepared.isCurrent)
          this.onDirectCommandApplied(session.id, prepared.body.command, result, prepared.postApply)
          return result.ok ? succeed(this.sessions.get(session.id) ?? session) : fail(result.error, result.code)
        }
        const { executionCwd, isCurrent, engine } = await this.authorizeInput(session, current)

        // 若用户在准备期打断了首轮自动发送或选择仅准备工作区，此时工作树已就绪但尚未建线程：直接以用户当前输入作为干净首轮建线程
        if (!session.threadId) {
          const effectiveEngine = input.runtimeMode ? { ...engine, runtimeMode: input.runtimeMode } : engine
          if (!effectiveEngine.runtimeMode) return fail('原任务没有明确的执行权限，请重新选择。')
          const now = new Date().toISOString()
          const messageId = randomUUID()
          const snapshot = session.brief.contextSnapshot
          const agentTags = encodeConversationAgentTags(
            session.executor.kind === 'defined_agent'
              ? {
                  id: session.executor.agentId,
                  name: session.executor.agentName,
                }
              : {
                  id: session.executor.captainAgentId ?? session.executor.crewId,
                  name: session.executor.crewName,
                },
          )
          const originTags = encodeConversationOriginTags(
            session.externalRef
              ? {
                  kind: 'external-work',
                  id: session.externalRef.displayKey || session.taskId,
                  providerId: session.externalRef.providerId,
                  title: session.brief.taskTitle,
                  scope: `${session.externalRef.connectionId}:${session.externalRef.remoteId}`,
                }
              : {
                  kind: 'space-task',
                  id: session.taskId,
                  providerId: 'crux',
                  title: session.brief.taskTitle,
                  scope: session.spaceId,
                },
          )
          const commandId = randomUUID()
          const before = await captureTurnPoints(session.workspace).catch(() => [])
          if (!isCurrent()) throw new Error('执行目录已变化，请重新核对。')
          const sendingReceipt = session.contextReceipt
            ? { ...session.contextReceipt, firstTurnState: 'sending' as const, updatedAt: now }
            : undefined
          const starting = this.saveAndEmit({ ...session, engine: effectiveEngine, status: 'preparing', manualStartReady: undefined, updatedAt: now,
            ...(sendingReceipt ? { contextReceipt: sendingReceipt } : {}),
            delivery: {
              files: [],
              artifacts: [],
              ...session.delivery,
              ...updateProjectChecks(session.delivery, 'clear'),
              mergeReadiness: undefined,
              turnChanges: { before },
            },
            turnDelivery: { commandId, messageId, kind: 'initial', state: 'pending', digest: session.brief.contextDigest, sourceDigest: session.sourceDigest },
            messages: [...session.messages, { id: messageId, role: 'user', text: input.text, createdAt: now, turnIndex: 0 }],
          })
          const combinedHidden = [snapshot?.evidenceBlock?.trim(), input.hiddenContext?.trim()]
            .filter((part): part is string => Boolean(part))
            .join('\n\n')
          const threadRes = await createConversationThread(
            executionCwd,
            {
              title: `${session.taskId} · ${session.brief.taskTitle}`.slice(0, 80),
              text: input.text,
              ...(snapshot?.standingInstructions ? { standingInstructions: snapshot.standingInstructions } : {}),
              ...(combinedHidden ? { hiddenContext: combinedHidden } : {}),
              model: effectiveEngine.model,
              ...(effectiveEngine.modelOptions?.length ? { options: effectiveEngine.modelOptions } : {}),
              instanceId: effectiveEngine.instanceId,
              commandId,
              messageId,
              runtimeMode: effectiveEngine.runtimeMode,
              interactionMode: 'default',
              tags: ['crux-task-execution', `task:${session.taskId}`, ...agentTags, ...originTags],
            },
            () => isCurrent(starting),
          )
          if (!threadRes.ok) {
            const notAdmitted = 'outcome' in threadRes && threadRes.outcome === 'not-admitted'
            const failedAt = new Date().toISOString()
            const failedReceipt = notAdmitted
              ? session.contextReceipt
              : markContextReceiptUnverified(starting.contextReceipt, failedAt)
            this.saveAndEmit({
              ...starting,
              status: notAdmitted ? 'stopped' : 'reconciling',
              ...(failedReceipt ? { contextReceipt: failedReceipt } : {}),
              ...(notAdmitted && { turnDelivery: undefined, messages: session.messages, delivery: session.delivery }),
              ...(notAdmitted && { manualStartReady: true as const }),
              error: formatUserFacingExecutionError(threadRes, '启动执行线程失败'),
              updatedAt: failedAt,
            })
            return fail(formatUserFacingExecutionError(threadRes, '启动执行线程失败'), threadRes.code)
          }
          const admittedAt = new Date().toISOString()
          const admittedReceipt = markContextReceiptAdmitted(
            starting.contextReceipt,
            { commandId, threadId: threadRes.threadId, ...(threadRes.runId ? { runId: threadRes.runId } : {}) },
            admittedAt,
          )
          const nextSession = this.saveAndEmit({
            ...starting,
            status: 'running',
            threadId: threadRes.threadId,
            activeRunId: threadRes.runId ?? undefined,
            activeRunStartedAt: admittedAt,
            ...(admittedReceipt ? { contextReceipt: admittedReceipt } : {}),
            brief: snapshot
              ? {
                  ...session.brief,
                  contextSnapshot: { ...snapshot, userPrompt: input.text },
                }
              : session.brief,
            messages: [
              ...session.messages,
              { id: messageId, role: 'user', text: input.text, createdAt: now, turnIndex: 0 },
            ],
            error: undefined,
            finishedAt: undefined,
            updatedAt: admittedAt,
          })
          this.startPoller(session.id)
          return succeed(nextSession)
        }

        return fail('未找到原执行线程。')
      } catch (error) {
        return fail(formatUserFacingExecutionError(error, '发送追问指令失败'))
      }
    })
  }

  async respondApproval(
    input: TaskExecutionRespondApprovalInput,
    current: () => boolean = () => true,
  ): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    return this.withSessionLock(input.sessionId, async () => {
      try {
        const session = this.sessions.get(input.sessionId)
        if (!session) {
          return fail('未找到对应的任务执行会话', 'NOT_FOUND')
        }
        if (!session.threadId) {
          return fail('当前会话尚未绑定执行线程')
        }

        const approvalIdx = session.approvals.findIndex((a) => a.requestId === input.requestId)
        if (approvalIdx < 0) {
          return fail('未找到对应的审批请求', 'NOT_FOUND')
        }

        const targetApproval = session.approvals[approvalIdx]
        if (targetApproval.resolvedAt || session.status !== 'awaiting_approval' || !session.activeRunId ||
          session.botDelegation?.state === 'driving') return fail('审批已处理、停止或转交，请刷新原会话。')
        const choices = targetApproval.options.filter(option => option.optionId === input.optionId)
        if (choices.length !== 1) return fail('该选项不属于原审批请求，或选项标识重复。')
        const { executionCwd, snapshot, isCurrent } = await this.authorizeInput(session, current)
        const requests = snapshot?.runtimeRequests.filter(request => request.requestId === input.requestId)
        const request = requests?.length === 1 ? requests[0] : undefined
        const run = snapshot?.runs.find(item => item.id === session.activeRunId)
        if (!request || request.status !== 'pending' || request.runId !== session.activeRunId ||
          targetApproval.runId !== request.runId || targetApproval.generation !== request.generation ||
          !run || run.lifecycle?.stopRequested || !['starting', 'running'].includes(run.status) ||
          JSON.stringify(mapRuntimeRequestToApproval(request).options) !== JSON.stringify(targetApproval.options)) {
          return fail('审批请求已失效，请在原会话中核对。')
        }
        const canRespond = (): boolean => isCurrent() && (!request.expiresAt || Date.parse(request.expiresAt) > Date.now())
        if (!canRespond()) return fail('审批请求已过期或原任务发生变化。')
        const base = {
          type: 'runtime-request.respond' as const, commandId: randomUUID(), threadId: session.threadId,
          requestId: request.requestId, generation: request.generation,
        }
        let command: ConversationThreadCommand
        if (request.payload.kind === 'approval') {
          const option = request.payload.options.find(item => (item.optionId ?? item.decision) === input.optionId)
          if (!option) return fail('原请求没有提供该审批选项。')
          command = { ...base, decision: option.decision, ...(option.optionId && { optionId: option.optionId }) }
        } else if (choices[0].kind === 'cancel') {
          command = { ...base, decision: 'cancel' }
        } else {
          const questions = request.payload.questions
          if (questions.length !== 1) return fail('请在原会话中完整回答问题。')
          command = { ...base, answers: { [questions[0].id]: input.optionId } }
        }

        const res = await applyConversationCommand(
          executionCwd,
          { command },
          canRespond,
        )
        if (!res.ok) {
          return fail(formatUserFacingExecutionError(res, '提交审批决策失败'), res.code)
        }

        const now = new Date().toISOString()
        const updatedApprovals = session.approvals.slice()
        updatedApprovals[approvalIdx] = {
          ...targetApproval,
          resolvedOptionId: input.optionId,
          resolvedOptionName: choices[0].name,
          resolvedAt: now,
        }
        const stillPending = updatedApprovals.some((a) => !a.resolvedAt)

        const nextSession = this.saveAndEmit({
          ...session,
          status: stillPending ? 'awaiting_approval' : 'running',
          approvals: updatedApprovals,
          updatedAt: now,
        })

        this.startPoller(session.id)
        return succeed(nextSession)
      } catch (error) {
        return fail(formatUserFacingExecutionError(error, '提交审批决策失败'))
      }
    })
  }

  async stop(sessionId: string): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    this.stopping.add(sessionId)
    return this.withSessionLock(sessionId, async () => {
      try {
        const session = this.sessions.get(sessionId)
        if (!session) {
          return fail('未找到对应的任务执行会话', 'NOT_FOUND')
        }

        this.pendingQueuedRequests.delete(sessionId)
        this.stopPoller(sessionId)
        if (!session.threadId) {
          if (session.status !== 'queued' && session.status !== 'preparing') {
            if (session.status === 'reconciling' || session.status === 'stopping') await this.resumeObservation(session)
            return succeed(this.sessions.get(sessionId) ?? session)
          }
          // 标记「停止首轮」而非删除会话：后台准备完成后将保留就绪工作区并停在 stopped，方便用户直接发自己的指令
          if (session.status === 'preparing') this.stopRequestedDuringPreparation.add(sessionId)
          const now = new Date().toISOString()
          const stoppedQueued = this.saveAndEmit({
            ...session,
            status: session.turnDelivery ? 'stopping' : 'stopped',
            ...(session.turnDelivery && { stopIntent: session.stopIntent ?? { commandId: randomUUID() } }),
            queueReason: undefined,
            activeRunId: undefined,
            activeRunStartedAt: undefined,
            updatedAt: now,
            finishedAt: session.turnDelivery ? undefined : now,
          })
          return succeed(stoppedQueued)
        }

        const executionCwd = assertPanelDirectories(session.workspace)
        const runId = session.stopIntent?.runId ?? session.activeRunId
        if (!runId) {
          this.startPoller(sessionId)
          return fail('正在核对原回合，请确认后再停止。')
        }
        const stopIntent = { commandId: session.stopIntent?.commandId ?? randomUUID(), runId }
        const stopping = this.saveAndEmit({ ...session, status: 'stopping', stopIntent,
          finishedAt: undefined, updatedAt: new Date().toISOString() })
        const result = await applyConversationCommand(executionCwd, { command: {
          type: 'run.interrupt', threadId: session.threadId, ...stopIntent,
        } }, () => !this.disposed && this.sessions.get(sessionId) === stopping)
        this.startPoller(sessionId)
        if (!result.ok || result.receipt.dispatch === 'pending-reconciliation') {
          const error = result.ok ? result.receipt.detail : result.error
          return succeed(this.saveAndEmit({ ...stopping, status: 'reconciling', error: error || '尚未确认原回合停止。' }))
        }
        return succeed(stopping)
      } catch (error) {
        return fail(formatUserFacingExecutionError(error, '停止任务执行会话失败'))
      } finally {
        this.stopping.delete(sessionId)
      }
    })
  }

  async handToBot(
    input: TaskExecutionHandToBotInput,
    current: () => boolean = () => true,
  ): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    return this.withSessionLock(input.sessionId, async () => {
      try {
        const session = this.sessions.get(input.sessionId)
        if (!session) {
          return fail('未找到对应的任务执行会话', 'NOT_FOUND')
        }
        if (!session.threadId) {
          return fail('当前会话尚未生成可执行线程，无法转交值守机器人')
        }

        const { executionCwd, isCurrent } = await this.authorizeInput(session, current)
        const botSnapshot = await callBotDaemon(BOT_DAEMON.assistantSnapshot, {})
        const botId = input.botId?.trim() || botSnapshot.profile.botId
        const botName = input.botName?.trim() || botSnapshot.profile.name
        const rawObjective =
          input.objective?.trim() ||
          `继续推进任务「${session.brief.taskTitle}」（模式: ${session.intent}），遇到高风险审批或交付关键点时暂停交还人工确认。`
        const objective = rawObjective.slice(0, 4000)

        if (!isCurrent()) return fail('原任务或执行目录已变化，无法转交。')
        const adopted = await callBotDaemon(BOT_DAEMON.assistantAdoptThread, {
          threadId: session.threadId,
          objective,
          workspaceRoot: executionCwd,
        })

        const now = new Date().toISOString()
        const delegationState =
          adopted.adoptedState === 'paused_needs_you' ? 'paused_needs_you' : 'driving'
        const delegation: TaskExecutionBotDelegation = {
          botId: adopted.botId || botId,
          botName,
          adoptedAt: adopted.createdAt || now,
          state: delegationState,
          routeId: adopted.routeId,
        }

        const hasPendingApproval = session.approvals.some((a) => !a.resolvedAt)
        const nextStatus: TaskExecutionStatus =
          delegationState === 'driving'
            ? hasPendingApproval
              ? 'awaiting_approval'
              : 'running'
            : session.status

        const updated = this.saveAndEmit({
          ...session,
          status: nextStatus,
          botDelegation: delegation,
          finishedAt: delegationState === 'driving' ? undefined : session.finishedAt,
          error: delegationState === 'driving' ? undefined : session.error,
          steps: [
            ...session.steps,
            {
              id: `bot-adopt-${now}`,
              kind: 'status',
              title: `已转交「${botName}」自动值守推进`,
              status: 'done',
              startedAt: now,
              finishedAt: now,
            },
          ],
          updatedAt: now,
        })

        this.startPoller(session.id)
        return succeed(updated)
      } catch (error) {
        return fail(formatUserFacingExecutionError(error, '转交 CruxBot 托管失败'))
      }
    })
  }

  async reclaimFromBot(sessionId: string): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    return this.withSessionLock(sessionId, async () => {
      try {
        const session = this.sessions.get(sessionId)
        if (!session) {
          return fail('未找到对应的任务执行会话', 'NOT_FOUND')
        }
        if (!session.threadId) {
          return fail('当前会话尚未绑定线程，无法执行接回操作')
        }

        await callBotDaemon(BOT_DAEMON.assistantTakeOverThread, {
          threadId: session.threadId,
        })

        const now = new Date().toISOString()
        const executionCwd = this.executionCwdFor(session)
        let next: TaskExecutionSession = {
          ...session,
          botDelegation: session.botDelegation
            ? { ...session.botDelegation, state: 'released' }
            : undefined,
          steps: [
            ...session.steps,
            {
              id: `bot-reclaim-${now}`,
              kind: 'status',
              title: '已从值守机器人接回人工控制权',
              status: 'done',
              startedAt: now,
              finishedAt: now,
            },
          ],
          updatedAt: now,
        }

        const snapRes = await readConversationThread(
          executionCwd,
          session.threadId,
          () => !this.disposed,
        )
        if (snapRes.ok) {
          next = this.mergeSnapshotIntoSession(next, snapRes)
        }

        const saved = this.saveAndEmit(next)
        if (
          saved.status === 'running' &&
          !saved.activeRunId &&
          !saved.approvals.some((a) => !a.resolvedAt)
        ) {
          const lastRun = snapRes.ok ? snapRes.runs[snapRes.runs.length - 1] : undefined
          const settledStatus: 'completed' | 'failed' | 'stopped' =
            lastRun?.status === 'completed'
              ? 'completed'
              : lastRun?.status === 'failed'
                ? 'failed'
                : 'stopped'
          const runErr =
            settledStatus === 'failed'
              ? extractRunFailureMessage(lastRun, this.runFailureCache.get(session.id)?.get(lastRun?.id ?? ''))
              : undefined
          await this.finalizeRunSettlement(saved.id, settledStatus, snapRes.ok ? snapRes : undefined, runErr)
          this.stopPoller(saved.id)
          return succeed(this.sessions.get(saved.id) ?? saved)
        }
        if (isActiveTaskExecutionStatus(saved.status)) {
          this.startPoller(saved.id)
        }
        return succeed(saved)
      } catch (error) {
        return fail(formatUserFacingExecutionError(error, '从 CruxBot 接回控制权失败'))
      }
    })
  }

  async runChecks(
    input: TaskExecutionRunChecksInput,
  ): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    return this.withSessionLock(input.sessionId, async () => {
      try {
        const session = this.sessions.get(input.sessionId)
        if (!session) {
          return fail('未找到对应的任务执行会话', 'NOT_FOUND')
        }

        if (isActiveTaskExecutionStatus(session.status)) return fail('请等原回合和工具结束后再运行检查。')
        const source = await capturePanelSource(session, () => !this.disposed && this.sessions.get(session.id) === session)
        const executionCwd = assertPanelDirectories(session.workspace)
        const checkResults = await runHostVerificationChecks(
          executionCwd,
          input.commands,
          session.workspace.childWorktrees,
        )
        if (!checkResults.length) return fail('未找到项目检查命令，请在原会话中验证并记录结果。')
        const collected = await refreshDelivery(session)
        if (!source.isCurrent() || assertPanelDirectories(session.workspace) !== executionCwd) {
          return fail('任务或工作目录已变化，请返回原会话重新检查。')
        }

        const now = new Date().toISOString()
        const updated = this.saveAndEmit({
          ...session,
          delivery: { ...collected, ...updateProjectChecks(session.delivery, checkResults) },
          updatedAt: now,
        })
        return succeed(updated)
      } catch (error) {
        return fail(formatUserFacingExecutionError(error, '运行本地验证检查失败'))
      }
    })
  }

  private async changeGuard(
    session: TaskExecutionSession,
    current: () => boolean,
    expected: () => TaskExecutionSession = () => session,
  ): Promise<() => void> {
    if (isActiveTaskExecutionStatus(session.status) || session.stopIntent || session.botDelegation?.state === 'driving') {
      throw new Error('请先结束本轮执行和审批。')
    }
    const workspace = session.workspace
    if (!workspace.repoIdentity || !session.sourceDigest || workspace.isolation === 'worktree' && !workspace.worktreeIdentity) {
      throw new Error('旧会话缺少目录身份记录，请在 IDE 中核对。')
    }
    const root = assertPanelDirectories(workspace)
    const source = await capturePanelSource(session, () => current() && this.isCurrentMemberSession(expected()) &&
      assertPanelDirectories(workspace) === root, 'follow-up')
    return () => {
      if (!source.isCurrent()) throw new Error('会话或工作树已变化，请重新查看。')
    }
  }

  async previewCodeDelivery(
    input: CodeDeliveryPreviewRequest, current: () => boolean,
  ): Promise<TaskExecutionResult<CodeDeliveryPreview>> {
    this.ensureInitialized()
    const session = this.sessions.get(input.sessionId)
    if (!session) return fail('未找到任务会话。', IpcErrorCode.NotFound)
    const guard = await this.changeGuard(session, current)
    const { previewCodeDelivery } = await import('./code-delivery')
    const [preview, jiraMismatches] = await Promise.all([
      previewCodeDelivery(session, input, guard),
      inspectJiraTargetMismatches(session, input.versionId),
    ])
    guard()
    if (jiraMismatches.size > 0) {
      return succeed({
        ...preview,
        members: preview.members.map(member => {
          const mismatch = !member.published ? jiraMismatches.get(member.key) : undefined
          return mismatch ? { ...member, jiraMismatch: mismatch } : member
        }),
      })
    }
    return succeed(preview)
  }

  async executeCodeDelivery(
    input: CodeDeliveryRequest, window: BrowserWindow, current: () => boolean,
  ): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    const initial = this.sessions.get(input.sessionId)
    if (!initial) return fail('未找到任务会话。', IpcErrorCode.NotFound)
    return this.withSessionLock(initial.id, async () => {
      let expected = initial
      const guard = await this.changeGuard(initial, current, () => expected)
      const { executeCodeDelivery } = await import('./code-delivery')
      await executeCodeDelivery(initial, input, window, guard, codeDelivery => {
        guard()
        const now = new Date().toISOString()
        const hasPendingDelivery = codeDelivery.records.some(r => r.status === 'pending' || r.status === 'unknown')
        const nextDelivery = expected.delivery
          ? hasPendingDelivery
            ? {
                ...expected.delivery,
                mergeReadiness: {
                  state: 'unknown' as const,
                  ...(expected.delivery.mergeReadiness?.targetBranch ? { targetBranch: expected.delivery.mergeReadiness.targetBranch } : {}),
                  problem: '存在未确认的代码交付记录，请先核对。',
                  checkedAt: now,
                },
              }
            : expected.delivery.mergeReadiness?.state === 'unknown'
              ? { ...expected.delivery, mergeReadiness: undefined }
              : expected.delivery
          : undefined
        expected = this.saveAndEmit({
          ...expected,
          codeDelivery,
          ...(nextDelivery ? { delivery: nextDelivery } : {}),
          updatedAt: now,
        })
      })
      guard()
      return succeed(expected)
    })
  }

  async release(
    input: TaskReleaseRequest, window: BrowserWindow, current: () => boolean,
  ): Promise<TaskExecutionResult<TaskReleaseResult>> {
    this.ensureInitialized()
    const initial = this.sessions.get(input.sessionId)
    if (!initial) return fail('未找到任务会话。', IpcErrorCode.NotFound)
    return this.withSessionLock(initial.id, async () => {
      let expected = initial
      const guard = await this.changeGuard(initial, current, () => expected)
      const { taskRelease } = await import('./task-release')
      const reply = await taskRelease(initial, input, window, guard, record => {
        guard()
        const releaseHistory = [...expected.releaseHistory ?? [], record]
        expected = this.saveAndEmit({ ...expected, releaseHistory, updatedAt: new Date().toISOString() })
      })
      guard()
      return succeed(reply)
    })
  }

  async readChanges(input: TaskChangesRequest, current: () => boolean): Promise<TaskExecutionResult<TaskChanges>> {
    this.ensureInitialized()
    const session = this.sessions.get(input.sessionId)
    if (!session) return fail('未找到任务会话。', IpcErrorCode.NotFound)
    try {
      const guard = await this.changeGuard(session, current)
      const result = await taskChanges(session, input.scope)
      guard()
      return succeed(result)
    } catch (error) {
      return fail(formatUserFacingExecutionError(error, '无法查看改动，请重新打开任务。'), IpcErrorCode.Conflict)
    }
  }

  async revertTurn(sessionId: string, window: BrowserWindow, current: () => boolean): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    const session = this.sessions.get(sessionId)
    if (!session) return fail('未找到任务会话。', IpcErrorCode.NotFound)
    return this.withSessionLock(sessionId, async () => {
      try {
        const guard = await this.changeGuard(session, current)
        const reverted = await revertTaskTurn(session, guard, async details => {
          const { response } = await dialog.showMessageBox(window, {
            type: 'warning', title: '撤销本轮修改', message: '将以下文件恢复到本轮开始时？',
            detail: `本轮新增的文件将被删除。\n${panelExecutionDirectory(session.workspace)}\n\n${details}`,
            buttons: ['取消', '撤销本轮修改'], defaultId: 0, cancelId: 0, noLink: true,
          })
          guard()
          return response === 1
        })
        if (!reverted) return succeed(session)
        guard()
        const collected = await refreshDelivery(session)
        guard()

        const now = new Date().toISOString()
        const turnIndex = Math.max(0, session.messages.filter((m) => m.role === 'user').length - 1)
        const updated = this.saveAndEmit({
          ...session,
          messages: [
            ...session.messages,
            {
              id: `revert-${now}`,
              role: 'system',
              text: '已撤销本轮修改。',
              createdAt: now,
              turnIndex,
            },
          ],
          delivery: {
            ...collected,
            mergeReadiness: undefined,
            turnChanges: undefined,
            ...updateProjectChecks(session.delivery, 'clear'),
            syncedToTaskAt: undefined,
            adoptedAt: undefined,
            adoptTargetBranch: undefined,
            lastTurnCheckpointSha: undefined,
            childTurnCheckpointShas: undefined,
          },
          updatedAt: now,
        })
        return succeed(updated)
      } catch (error) {
        return fail(formatUserFacingExecutionError(error, '未能确认撤销结果，请核对文件。'), IpcErrorCode.Conflict)
      }
    })
  }

  private async withAdoption<T>(
    sessionId: string,
    current: () => boolean,
    run: (session: TaskExecutionSession, guard: () => void, save: (next: TaskExecutionSession) => void) => Promise<T>,
  ): Promise<TaskExecutionResult<T>> {
    this.ensureInitialized()
    const generation = cruxStableWorkspaceGeneration()
    const initial = this.sessions.get(sessionId)
    if (!initial) return fail('未找到对应的任务执行会话', 'NOT_FOUND')
    return this.withSessionLock(sessionId, async () => {
      try {
        if (isActiveTaskExecutionStatus(initial.status) || initial.stopIntent || initial.botDelegation?.state === 'driving') {
          return fail('请先结束当前执行和审批，再应用改动。')
        }
        const workspace = initial.workspace
        if (workspace.isolation !== 'worktree' || !workspace.worktreePath || !workspace.repoIdentity || !workspace.worktreeIdentity) {
          return fail('缺少原项目或隔离工作树的身份记录，请核对目录。')
        }
        let expected = initial
        const root = assertPanelDirectories(workspace)
        const source = await capturePanelSource(initial, () => !this.disposed && current() &&
          generation === cruxStableWorkspaceGeneration() && this.sessions.get(sessionId) === expected &&
          assertPanelDirectories(workspace) === root)
        const guard = (): void => {
          this.sessions.assertCurrent(sessionId)
          if (!source.isCurrent()) throw new Error('任务、工作树或授权已变化，请重新预览。')
        }
        guard()
        const result = await run(initial, guard, next => {
          guard()
          expected = this.saveAndEmit(next)
        })
        guard()
        return succeed(result)
      } catch (error) {
        return fail(formatUserFacingExecutionError(error, '无法核对原项目，请重新预览。'))
      }
    })
  }

  async previewAdoption(
    input: TaskAdoptionPreviewRequest, current: () => boolean = () => true,
  ): Promise<TaskExecutionResult<TaskAdoptionPreview>> {
    const parsed = taskAdoptionPreviewRequestSchema.safeParse(input)
    if (!parsed.success) return fail('请选择任务和有效的目标分支。', 'INVALID_ARGS')
    return this.withAdoption(parsed.data.sessionId, current, async (session, guard, save) => {
      let persisted = session
      const [preview, jiraMismatches] = await Promise.all([
        previewAdoption(session, parsed.data.targets, healedRecords => {
          persisted = { ...persisted, adoptionRecords: healedRecords, updatedAt: new Date().toISOString() }
          save(persisted)
          return persisted
        }, (members) => {
          if (!persisted.delivery) return undefined
          const now = new Date().toISOString()
          const nextReadiness = summarizeMergeReadiness(members, persisted, now)
          if (sameMergeReadiness(persisted.delivery.mergeReadiness, nextReadiness)) return undefined
          persisted = {
            ...persisted,
            delivery: { ...persisted.delivery, mergeReadiness: nextReadiness },
            updatedAt: now,
          }
          save(persisted)
          return persisted
        }),
        inspectJiraTargetMismatches(session),
      ])
      guard()
      const membersReliable = preview.members.every(member => member.state !== 'unverified')
      if (membersReliable && deliveryFilesOutOfSync(persisted.delivery, preview.members)) {
        const collected = await refreshDelivery(persisted)
        guard()
        const now = new Date().toISOString()
        const nextReadiness = summarizeMergeReadiness(preview.members, persisted, now)
        persisted = {
          ...persisted,
          delivery: {
            ...collected,
            mergeReadiness: nextReadiness,
          },
          updatedAt: now,
        }
        save(persisted)
      }
      if (jiraMismatches.size > 0) {
        return {
          ...preview,
          members: preview.members.map(member => {
            const mismatch = !member.applied && member.state !== 'no_changes'
              ? jiraMismatches.get(member.key)
              : undefined
            return mismatch ? { ...member, jiraMismatch: mismatch } : member
          }),
        }
      }
      return preview
    })
  }

  async adoptChanges(
    input: TaskAdoptionRequest, current: () => boolean = () => true,
  ): Promise<TaskExecutionResult<TaskExecutionSession>> {
    const parsed = taskAdoptionRequestSchema.safeParse(input)
    if (!parsed.success) return fail('请重新预览并选择要应用的仓库。', 'INVALID_ARGS')
    const request = parsed.data
    return this.withAdoption(request.sessionId, current, async (session, guard, save) => {
      let latest = session
      await adoptWorktreeChanges(session, request, guard, adoptionRecords => {
        latest = {
          ...latest, adoptionRecords, updatedAt: new Date().toISOString(),
          delivery: latest.delivery && { ...latest.delivery, adoptedAt: undefined, adoptTargetBranch: undefined },
        }
        save(latest)
      })
      guard()
      const collected = await refreshDelivery(latest)
      guard()
      const { members } = await previewAdoption(latest, request.targets)
      const received = members.filter(member => member.applied)
      const complete = received.length > 0 && members.every(member => !member.problem && (member.applied || !member.files.length))
      const now = new Date().toISOString()
      const mergeReadiness = summarizeMergeReadiness(members, latest, now)
      const updated: TaskExecutionSession = {
        ...latest,
        ...(complete && latest.status === 'awaiting_review' && { status: 'completed', finishedAt: latest.finishedAt ?? now }),
        delivery: {
          ...collected,
          mergeReadiness,
          adoptedAt: complete ? now : undefined,
          adoptTargetBranch: complete ? received.map(member => `${member.name} ${member.target}`).join('、') : undefined,
        },
        updatedAt: now,
      }
      save(updated)
      return updated
    })
  }

  async readArtifact(
    input: { sessionId: string; runId: string; path: string },
    current: () => boolean,
  ): Promise<TaskExecutionResult<string>> {
    this.ensureInitialized()
    try {
      const session = this.sessions.get(input.sessionId)
      if (!session?.threadId || isActiveTaskExecutionStatus(session.status) || session.botDelegation?.state === 'driving' ||
        !session.delivery?.artifacts.some(item => item.verifiedExists && item.path === input.path && item.sourceRunId === input.runId)) {
        return fail('请从原任务的已核实产物中选择文件。')
      }
      const cwd = assertPanelDirectories(session.workspace)
      const source = await capturePanelSource(session, () => current() && !this.disposed &&
        this.sessions.get(session.id) === session && assertPanelDirectories(session.workspace) === cwd)
      const snapshot = await readConversationThread(cwd, session.threadId, source.isCurrent)
      if (!snapshot.ok || !source.isCurrent() || !directFileWrites(session, snapshot)
        .some(item => item.path === input.path && item.sourceRunId === input.runId)) {
        return fail('无法核对原回合的文件写入记录，请重新打开执行记录。')
      }
      return succeed(workbenchFile(cwd, input.path).text)
    } catch {
      return fail('无法预览该文件。请核对原目录和文件，预览支持 512 KB 以内的 UTF-8 文本。')
    }
  }

  async syncOutputs(
    input: TaskExecutionSyncOutputsInput,
  ): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    return this.withSessionLock(input.sessionId, async () => {
      try {
        const session = this.sessions.get(input.sessionId)
        if (!session) {
          return fail('未找到对应的任务执行会话', 'NOT_FOUND')
        }

        if (isActiveTaskExecutionStatus(session.status) || session.botDelegation?.state === 'driving') return fail('请先核对原回合和工具状态，再同步成果。')
        const source = await capturePanelSource(session, () => !this.disposed && this.sessions.get(session.id) === session)
        const collected = await refreshDelivery(session)
        const customArtifacts =
          input.artifactPaths && input.artifactPaths.length > 0
            ? verifyArtifactPaths(assertPanelDirectories(session.workspace), input.artifactPaths)
            : []
        for (const art of customArtifacts) {
          if (!collected.artifacts.some((existing) => pathKey(existing.path) === pathKey(art.path))) {
            collected.artifacts.push(art)
          }
        }

        const body = (
          input.commentBody?.trim() ||
          this.buildDefaultSyncComment(session, collected)
        ).slice(0, 16_000)

        if (!source.isCurrent()) return fail('任务依据已变化，请核对新要求后再同步。')
        if (session.externalRef) {
          const parsedProvider = providerIdSchema.safeParse(session.externalRef.providerId)
          if (!parsedProvider.success) {
            return fail(`不支持的外部任务源类型: ${session.externalRef.providerId}`)
          }
          const client = createExternalWorkClient(
            { root: getProjectRoot, generation: getProjectGeneration },
            new AbortController().signal,
          )
          const extRes = await client.addComment({
            providerId: parsedProvider.data,
            connectionId: session.externalRef.connectionId,
            connectionRevision: session.externalRef.connectionRevision,
            instanceId: session.externalRef.instanceId,
            remoteId: session.externalRef.remoteId,
            displayKey: session.externalRef.displayKey,
            body,
            commandId: randomUUID(),
          })
          if (!extRes.ok) {
            return fail(
              formatUserFacingExecutionError(extRes, '回写外部任务源评论失败'),
              extRes.code,
            )
          }
        } else {
          const status = await cruxWorkspaceStatus()
          if (status.key !== session.workspaceKey) {
            return fail('当前打开的 crux 工作区与会话所属工作区不一致，请切回原工作区后再同步结果')
          }

          const { snapshot, context } = await cruxWorkspaceSnapshot()
          const taskExists = context.key === session.workspaceKey && snapshot.tasks.some(
            task => task.id === session.taskId && task.spaceId === session.spaceId && task.createdAt === session.taskCreatedAt,
          )
          if (!taskExists) {
            return fail('在当前 crux 工作区中未找到对应任务，无法写入评论进展', 'NOT_FOUND')
          }

          const authorId =
            context.actorId ??
            snapshot.members.find((m) => m.role === 'owner')?.id ??
            snapshot.members[0]?.id ??
            'local-owner'

          await executeCruxWorkspace(
            'addComment',
            {
              taskId: session.taskId,
              body,
              authorId,
            },
            context.key,
          )
        }

        const now = new Date().toISOString()
        const updated = this.saveAndEmit({
          ...session,
          delivery: {
            ...collected,
            syncedToTaskAt: now,
          },
          updatedAt: now,
        })
        return succeed(updated)
      } catch (error) {
        return fail(formatUserFacingExecutionError(error, '同步成果到任务失败'))
      }
    })
  }

  private buildDefaultSyncComment(
    session: TaskExecutionSession,
    { comparison, files, checks, artifacts }: TaskExecutionDelivery,
  ): string {
    const executorLabel =
      session.executor.kind === 'defined_agent'
        ? session.executor.agentName
        : session.executor.crewName
    const passedCount = checks.filter((c) => c.passed).length
    const verifiedArtifacts = artifacts.filter((a) => a.verifiedExists).slice(0, 8)
    const lines = [
      `[任务执行同步] 执行器「${executorLabel}」已完成 ${session.intent} 会话（状态: ${session.status}）。`,
      comparison === 'no-baseline' ? '- 缺少 Git 基线，无法统计文件变更。'
        : comparison === 'unavailable' ? '- 无法核对 Git 文件变更。' : `- 代码变更文件数: ${files.length}`,
      `- 验证检查: ${checks.length > 0 ? `${passedCount}/${checks.length} 项通过` : '未运行本地验证脚本'}`,
    ]
    if (session.delivery?.adoptedAt) {
      lines.push(`- ${session.delivery.adoptedAt} 已应用到原项目 ${session.delivery.adoptTargetBranch ?? ''}`.trimEnd())
    }
    if (verifiedArtifacts.length > 0) {
      lines.push(`- 已验证产物: ${verifiedArtifacts.map((a) => a.path).join(', ')}`)
    }
    const lastAssistant = [...session.messages].reverse().find((m) => m.role === 'assistant')
    if (lastAssistant?.text) {
      const summary = lastAssistant.text.trim().slice(0, 400)
      lines.push('', `摘要:\n${summary}`)
    }
    return lines.join('\n')
  }

  async startReview(sessionId: string): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    if (!this.sessions.has(sessionId)) return fail('未找到对应的任务执行会话', 'NOT_FOUND')
    return fail(PANEL_READONLY_UNAVAILABLE, 'READONLY_UNAVAILABLE')
  }

  findSessionByThreadId(threadId: string): TaskExecutionSession | null {
    this.ensureInitialized()
    for (const session of this.sessions.values()) {
      if (session.threadId === threadId) return session
    }
    return null
  }

  async preflightRemove(
    input: TaskExecutionDeletePreflightInput,
  ): Promise<TaskExecutionResult<TaskExecutionDeletePreflight>> {
    this.ensureInitialized()
    const session = input.sessionId
      ? this.sessions.get(input.sessionId) ?? null
      : input.threadId
        ? this.findSessionByThreadId(input.threadId)
        : null
    if (!session) {
      return succeed({
        hasTaskSession: false,
        isRunning: false,
        hasWorktree: false,
        worktreeDirty: false,
        dirtyFileCount: 0,
        dirtyRepos: [],
        sampleFiles: [],
        adopted: false,
      })
    }
    const isRunning =
      isActiveTaskExecutionStatus(session.status) || session.botDelegation?.state === 'driving'
    const hasWorktree =
      session.workspace.isolation === 'worktree' && Boolean(session.workspace.worktreePath)
    if (!hasWorktree || !session.workspace.worktreePath) {
      const blocker = deliveryRemovalBlocker(session)
      if (blocker) return fail(blocker, 'WORKTREE_BUSY')
      return succeed({
        hasTaskSession: true,
        sessionId: session.id,
        isRunning,
        hasWorktree: false,
        worktreeDirty: false,
        dirtyFileCount: 0,
        dirtyRepos: [],
        sampleFiles: [],
        adopted: false,
      })
    }
    let inspection: Awaited<ReturnType<typeof inspectSessionRemoval>>
    try {
      assertPanelDirectories(session.workspace)
      inspection = await inspectSessionRemoval(session)
      this.sessions.assertCurrent(session.id)
      if (this.sessions.get(session.id) !== session) return fail('任务会话已变化，请重新核对。')
      assertPanelDirectories(session.workspace)
    } catch (error) {
      return fail(formatUserFacingExecutionError(error, '检查工作树改动失败'))
    }
    return succeed({
      hasTaskSession: true,
      sessionId: session.id,
      isRunning,
      hasWorktree: true,
      worktreeDirty: inspection.dirty,
      dirtyFileCount: inspection.dirtyFileCount,
      dirtyRepos: inspection.dirtyRepos,
      sampleFiles: inspection.sampleFiles,
      adopted: inspection.adopted,
    })
  }

  private readonly orphans = new OrphanReconciler({
    current: id => this.disposed ? undefined : this.sessions.get(id),
    directory: session => assertPanelDirectories(session.workspace),
    read: readConversationThread,
    retire: async (id, current) => {
      const session = this.sessions.get(id)
      if (!session || !current() || session.worktreeReclamation) return
      if (session.workspace.worktreePath) {
        if (this.retentionTimer && dueForReclamation(profileRoot(app), session)) await this.manageResources(id, () => !this.disposed)
        return
      }
      await this.removeSession(id, { skipThreadDelete: true, detachIfDirty: true }, current)
    }
  })

  /**
   * 启动/拉列表时的低频孤儿会话自愈：无需依赖打开对话页，只要读取任务列表就会在后台核对已删线程。
   */
  reconcileOrphanSessions(force = false): void {
    this.ensureInitialized()
    this.orphans.scan(this.sessions.values(), undefined, force)
  }

  /**
   * 后台自洁：当全局会话聚合发现某些已结束任务会话的 threadId 已不在活跃列表时，
   * 仅在二次核实该线程确实已删除（E_NOT_FOUND，非归档）后自动移除孤儿任务记录，彻底消灭三端不同步。
   */
  reconcileMissingThreads(
    succeededRootKeys: ReadonlySet<string>,
    liveThreadIds: ReadonlySet<string>,
  ): void {
    this.ensureInitialized()
    this.orphans.scan(this.sessions.values(), { succeededRootKeys, liveThreadIds })
  }

  async removeByThreadId(
    threadId: string,
    options?: {
      readonly force?: boolean
      readonly skipThreadDelete?: boolean
      readonly detachIfDirty?: boolean
    },
  ): Promise<TaskExecutionResult<{ sessionId: string } | null>> {
    const session = this.findSessionByThreadId(threadId)
    if (!session) return succeed(null)
    return this.remove(session.id, options)
  }

  async remove(
    sessionId: string,
    options?: {
      readonly force?: boolean
      readonly skipThreadDelete?: boolean
      readonly detachIfDirty?: boolean
    },
  ): Promise<TaskExecutionResult<{ sessionId: string }>> {
    return this.removeSession(sessionId, options)
  }

  private async removeSession(
    sessionId: string,
    options: Parameters<TaskExecutionOrchestrator['remove']>[1],
    current?: () => boolean,
  ): Promise<TaskExecutionResult<{ sessionId: string }>> {
    this.ensureInitialized()
    const force = options?.force === true
    const skipThreadDelete = options?.skipThreadDelete === true
    const detachIfDirty = options?.detachIfDirty === true
    return this.withSessionLock(sessionId, async () => {
      try {
        if (current && !current()) return fail('任务会话已变化，停止自动清理')
        const session = this.sessions.get(sessionId)
        if (!session) {
          // 幂等删除：若会话已先被后台自愈或另一入口清理，直接广播移除并返回成功
          this.emitEvent({ type: 'session_removed', sessionId })
          return succeed({ sessionId })
        }

        this.sessions.assertCurrent(sessionId)
        const blocker = deliveryRemovalBlocker(session)
        if (blocker) return fail(blocker, 'WORKTREE_BUSY')
        let expected = session
        const hasWorktree =
          session.workspace.isolation === 'worktree' && Boolean(session.workspace.worktreePath)
        const guard = (): void => {
          this.sessions.assertCurrent(sessionId)
          if (this.disposed || this.sessions.get(sessionId) !== expected || (current && !current())) throw new Error('任务会话已变化，已停止清理。')
        }
        let inspection: Awaited<ReturnType<typeof inspectSessionRemoval>> | undefined

        if (hasWorktree && session.workspace.worktreePath) {
          inspection = await inspectSessionRemoval(session)
          guard()
          assertPanelDirectories(session.workspace)
          if (inspection.dirty && !force) {
            if (detachIfDirty) {
              return fail('工作树存在待处理内容，已保留会话记录和工作树。', 'WORKTREE_DIRTY')
            } else {
              return fail(
                `隔离工作树存在 ${inspection.dirtyFileCount} 处待处理改动，请先应用到原项目、回退，或确认强制删除。`,
                'WORKTREE_DIRTY',
              )
            }
          }
        }

        if (current && !current()) return fail('任务会话已变化，停止自动清理')
        if (session.botDelegation?.state === 'driving' && session.threadId) {
          try {
            await callBotDaemon(BOT_DAEMON.assistantTakeOverThread, {
              threadId: session.threadId,
            })
          } catch {
            // 忽略删除前的机器人释放异常
          }
        }

        const wasActive =
          isActiveTaskExecutionStatus(session.status) || session.botDelegation?.state === 'driving'
        if (wasActive && !session.threadId && session.turnDelivery) return fail('原发送仍待核对，已保留工作区。')
        this.stopPoller(sessionId)

        // 先停运行并删除 Daemon 线程，释放 Windows 工作树目录句柄锁，再删 Worktree 目录！
        if (session.threadId && !skipThreadDelete && !session.worktreeReclamation?.completedAt) {
          const executionCwd = this.executionCwdFor(session)
          if (wasActive && session.activeRunId) {
            try {
              await applyConversationCommand(
                executionCwd,
                {
                  command: {
                    type: 'run.interrupt',
                    commandId: randomUUID(),
                    threadId: session.threadId,
                    runId: session.activeRunId,
                  },
                },
                () => !this.disposed,
              )
            } catch {
              // 继续走 force thread.delete 兜底
            }
          }
          try {
            const removed = await applyConversationCommand(
              executionCwd,
              {
                command: {
                  type: 'thread.delete',
                  commandId: randomUUID(),
                  threadId: session.threadId,
                  ...(force || wasActive ? { force: true as const } : {}),
                },
              },
              () => !this.disposed,
            )
            if (!removed.ok || removed.receipt.dispatch !== 'completed') {
              if (wasActive) this.startPoller(sessionId)
              return fail('未能确认原线程清理完成，已保留工作区。')
            }
          } catch {
            if (wasActive) this.startPoller(sessionId)
            return fail('原会话清理结果待核对，已保留工作区。')
          }
        }

        if (inspection && session.workspace.worktreePath) {
          const root = assertPanelDirectories(session.workspace)
          const terminalTargets = [root, ...(session.workspace.childWorktrees ?? []).map(c => c.worktreePath)]
          for (const dir of terminalTargets) {
            const released = await releaseTerminalsInDirectory(dir)
            if (released.remainingCount > 0) {
              return fail('工作树内仍有未退出的内嵌终端，请先关闭终端后再删除会话。', 'WORKTREE_BUSY')
            }
          }
          const reviewed = inspection
          if (!wasActive && !reviewed.dirty && !reviewed.adopted) {
            const resources = await inspectResources(session, null)
            await reclaimResources(session, resources, guard, progress => {
              expected = this.saveAndEmit({ ...expected, worktreeReclamation: progress,
                workspace: progress.completedAt ? { ...session.workspace, worktreePath: undefined } : session.workspace })
            })
          } else {
            // Explicit session deletion retains the existing recovery snapshots for reviewed local edits.
            await withTreeChanges([root], guard, async check => {
              assertPanelDirectories(session.workspace)
              await removeWorktree(
                session.workspace.repoRoot, root, force || reviewed.adopted,
                session.workspace.childWorktrees, isNonGitParent(session.workspace),
                async path => {
                  await check()
                  await reviewed.confirm(path)
                  guard()
                },
              )
            })
          }
          try {
            this.trustedRoots.delete(pathKey(session.workspace.worktreePath))
          } catch {
            // 忽略路径键清理异常
          }
        }

        this.sessions.remove(sessionId)
        this.pendingQueuedRequests.delete(sessionId)
        this.deletedDuringPreparation.add(sessionId)
        this.stopRequestedDuringPreparation.delete(sessionId)
        this.stopPoller(sessionId)
        this.runFailureCache.delete(sessionId)

        this.emitEvent({ type: 'session_removed', sessionId })
        void this.drainQueuedSessions()
        return succeed({ sessionId })
      } catch (error) {
        return fail(formatUserFacingExecutionError(error, '删除任务执行会话失败'))
      }
    })
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.retentionTimer)
    disposeWorktreePool()
    for (const sessionId of Array.from(this.pollers.keys())) {
      this.stopPoller(sessionId)
    }
  }
}

let singletonOrchestrator: TaskExecutionOrchestrator | undefined

export function getTaskExecutionOrchestrator(): TaskExecutionOrchestrator {
  if (!singletonOrchestrator) {
    singletonOrchestrator = new TaskExecutionOrchestrator()
  }
  return singletonOrchestrator
}

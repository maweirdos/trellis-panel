import { profileRoot } from '../../platform/storage-paths'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { TaskSessionStore } from './session-store'
import { continuousDigest, directFileWrites, isDirectPersonalDelivery, observeTurnDelivery, settledTaskStatus, taskRun } from './turn-continuity'
import { OrphanReconciler } from './orphan-reconciler'
import { basename, join } from 'node:path'
import { app, dialog, type BrowserWindow } from 'electron'
import type {
  ConversationThreadCommand,
  ConversationThreadEventCursor,
  ConversationThreadEventPage,
  ConversationThreadSnapshot,
} from '../../../shared/conversation/command-runtime'
import { CONVERSATION_READ_PAGE_LIMIT } from '../../../shared/conversation/desktop'
import {
  encodeConversationAgentTags,
  encodeConversationBotOwnerTags,
  encodeConversationOriginTags,
  stripConversationAgentWirePrefix,
} from '../../../shared/conversation/agent-binding'
import type { ConversationDriverSummary } from '../../../shared/conversation/driverCatalog'
import { BOT_DAEMON } from '../../../shared/bot-domain'
import { providerIdSchema } from '../../../shared/integrations'
import { ipcEvent } from '../../../shared/ipc-channels'
import { IpcErrorCode, ipcFail } from '../../../shared/ipc-errors'
import {
  type TaskExecutionApproval,
  type TaskExecutionBotDelegation,
  type TaskExecutionDeletePreflight,
  type TaskExecutionDeletePreflightInput,
  type TaskExecutionDelivery,
  type TaskExecutionEngine,
  type TaskExecutionEngineChoice,
  type TaskExecutionEvent,
  type TaskExecutionHandToBotInput,
  type TaskExecutionLaunchRequest,
  type TaskExecutionListEnginesInput,
  type TaskExecutionListFilter,
  type TaskExecutionMessage,
  type TaskExecutionRepoInspection,
  type TaskExecutionRespondApprovalInput,
  type TaskExecutionResult,
  type TaskExecutionRunChecksInput,
  type TaskExecutionSession,
  type TaskExecutionStatus,
  type TaskExecutionSteerInput,
  type TaskExecutionStep,
  type TaskExecutionSyncOutputsInput,
  type TaskExecutionWorkspace,
  type TaskTurnDelivery,
  formatUserFacingExecutionError,
  isActiveTaskExecutionStatus,
  panelSelectionError,
  PANEL_READONLY_UNAVAILABLE,
  taskExecutionLaunchRequestSchema,
} from '../../../shared/task-execution-session'
import { broadcastToWindows } from '../bridge'
import {
  extractMessageText,
  extractRunFailureMessage,
  mapRuntimeRequestToApproval,
  projectWorkItemToStep,
  stepsEqual,
  toIsoTimestamp,
} from './projection'
import {
  cruxWorkspaceSnapshot,
  cruxWorkspaceStatus,
  executeCruxWorkspace,
} from '../crux/connection-service'
import { callBotDaemon } from '../daemon-client/bots'
import {
  applyConversationCommand,
  createConversationThread,
  describeConversationDriver,
  listConversationDrivers,
  readConversationEventDelta,
  readConversationCommand,
  readConversationThread,
  readConversationThreadCommand,
} from '../daemon-client/conversation'
import { daemonManager } from '../daemon-client/manager'
import { observeConversationWorkspace } from '../daemon-client/runtime'
import { createExternalWorkClient } from '../daemon-client/provider-workspaces'
import { checkedDirectory, directoryIdentity, hash, pathKey } from '../private-conversations/files'
import { workbenchFile } from '../project-workbench/files'
import {
  assertPanelDirectories,
  assertPanelPurpose,
  capturePanelSource,
  panelExecutionDirectory,
  workspaceIdentity,
} from './panel-admission'
import { getProjectGeneration, getProjectRoot } from '../../state'
import { getSettings } from '../store'
import {
  buildContextInspectionSnapshot,
  buildInitialWirePayload,
  buildRideAlongDelta,
} from './context-envelope'
import {
  adoptWorktreeChanges,
  captureWorkspaceBaselineTree,
  checkpointCompositeTurn,
  collectDelivery,
  inspectRepository,
  inspectWorktreeDeletion,
  provisionWorktree,
  pruneOrphanWorktreeDirs,
  removeWorktree,
  revertLastTurn,
  runHostVerificationChecks,
  verifyArtifactPaths,
} from './worktree-manager'

/**
 * 兜底心跳间隔：正常流式事件由 Daemon push-events（~25ms 合并推送）实时驱动，
 * 仅保留低频心跳用于兜底 Bot 托管状态变化与订阅握手窗口，较旧版 280ms 轮询降低约 90% 空闲 IPC 开销。
 */
const EVENT_FALLBACK_POLL_MS = 2_500
const MAX_DELTA_PAGES_PER_TICK = 5
const MAX_CONSECUTIVE_POLL_FAILURES = 4

const FATAL_POLL_CODES = new Set(['E_NOT_FOUND', 'E_DENIED', 'E_VERSION'])

type ConversationInput = Parameters<typeof applyConversationCommand>[1]
type MessageCommand = Extract<ConversationThreadCommand, { type: 'message.dispatch' }>

interface SessionPoller {
  stopped: boolean
  cursor?: ConversationThreadEventCursor
  timer?: NodeJS.Timeout
  disposeObserver?: () => void
  inFlight: boolean
  consecutiveFailures: number
}

function isNonGitParent(workspace: TaskExecutionWorkspace): boolean {
  return workspace.baseBranch === 'multi-repo' && !existsSync(join(workspace.repoRoot, '.git'))
}

async function refreshDelivery(session: TaskExecutionSession, writes?: ReturnType<typeof directFileWrites>): Promise<TaskExecutionDelivery> {
  const cwd = assertPanelDirectories(session.workspace)
  const previous = session.delivery
  // A new turn replaces the previous tool evidence. A check or sync only revalidates known paths.
  const candidates = isDirectPersonalDelivery(session)
    ? writes ?? previous?.artifacts.filter(artifact => artifact.verifiedExists)
    : undefined
  const collected = await collectDelivery(cwd, previous?.baseSha, session.workspace.isolation !== 'worktree',
    session.workspace.childWorktrees, candidates)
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
    { req: TaskExecutionLaunchRequest; current: () => boolean }
  >()
  private readonly writeLocks = new Map<string, Promise<void>>()
  private readonly trustedRoots = new Map<string, { root: string; identity: string }>()
  private drainingQueue = false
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
    if (!skipped) void pruneOrphanWorktreeDirs(activeDirNames).catch(() => undefined)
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
  ): Promise<TaskExecutionEngineChoice> {
    const summary = engineSummary(driver)
    if (summary.unavailableReason) return summary
    const result = await describeConversationDriver(executionCwd, { instanceId: driver.instanceId, refresh: true }, current)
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
      ? this.describeSingleDriverChoice(executionCwd, driver, current)
      : engineSummary(driver)))
    if (!current()) throw new Error('任务来源或工作目录已变化，请重新选择。')
    return choices
  }

  private async resolveEngine(
    executionCwd: string,
    req: TaskExecutionLaunchRequest | TaskExecutionEngine,
    current: () => boolean,
  ): Promise<TaskExecutionEngine> {
    const driverKind = !req.configurationKey && req.instanceId === 'claude' && req.driverKind === 'claude'
      ? 'claudeCode' : req.driverKind
    const choices = await this.discoverEngineChoices(executionCwd, req.instanceId, current, driverKind)
    const chosen = choices.find(choice => choice.instanceId === req.instanceId)
    if (chosen && chosen.driverKind !== driverKind) throw new Error('原引擎驱动已变化，请重新选择。')
    const error = panelSelectionError(chosen, req.model, req.modelOptions)
    if (!chosen || error) throw new Error(error || '原引擎实例不可用。')
    if (req.configurationKey && req.configurationKey !== chosen.configurationKey) {
      throw new Error('引擎驱动或配置已变化，请重新选择原实例和模型。')
    }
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
        const result = await this.startPreparedSession(sessionId, entry.req, entry.current)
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

  private async prepareWorkspace(
    sessionId: string,
    req: TaskExecutionLaunchRequest,
    current: () => boolean,
  ): Promise<{ workspace: TaskExecutionWorkspace; baseSha?: string }> {
    const inspection = await inspectRepository(req.repoRoot, { bypassCache: true })
    if (!current() || inspection.repoIdentity !== req.repoIdentity || pathKey(inspection.repoRoot) !== pathKey(req.repoRoot)) {
      throw new Error('任务来源或原仓库已变化，请重新选择。')
    }

    if (req.isolation === 'worktree') {
      if (!inspection.safeForWorktree) {
        throw new Error(inspection.warning || '该目录无法创建独立工作树，请重新选择仓库。')
      }
      if (req.baseBranch && !inspection.branches.includes(req.baseBranch)) {
        throw new Error('所选基线分支已不可用，请重新选择。')
      }
      const provisioned = await provisionWorktree(
        inspection.repoRoot,
        req.baseBranch,
        sessionId,
        req.taskId,
        inspection,
      )
      return {
        workspace: {
          repoRoot: inspection.repoRoot,
          repoIdentity: inspection.repoIdentity,
          repoName: inspection.repoName,
          baseBranch: provisioned.baseBranch,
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
    return {
      workspace: {
        repoRoot: inspection.repoRoot,
        repoIdentity: inspection.repoIdentity,
        repoName: inspection.repoName,
        baseBranch: inspection.currentBranch,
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
        next = { ...next, status: 'reconciling', error: '原发送或工具结果待核对，已保留现场。' }
      } else if (!settledTaskStatus(latestRun)) {
        next = {
          ...next,
          activeRunId: latestRun.id,
          status: next.stopIntent || latestRun.lifecycle?.stopRequested ? 'stopping' : 'running',
          finishedAt: undefined,
          error: undefined,
        }
      } else {
        next = { ...next, activeRunId: undefined, error: undefined }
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

    for (const req of snapshot.runtimeRequests) {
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

    return {
      ...next,
      status: nextStatus,
      messages: messagesChanged ? Array.from(messagesById.values()) : next.messages,
      steps: stepsChanged ? Array.from(stepsById.values()) : next.steps,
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

    let nextDelivery: TaskExecutionDelivery
    try {
      nextDelivery = await refreshDelivery(current, snapshot ? directFileWrites(current, snapshot) : [])
    } catch {
      nextDelivery = { ...current.delivery, comparison: 'unavailable', files: [], artifacts: [], checks: current.delivery?.checks ?? [] }
    }

    let finalStatus: TaskExecutionStatus = terminalStatus
    if (terminalStatus === 'completed') {
      const hasFiles = (nextDelivery?.files.length ?? 0) > 0
      finalStatus = current.intent === 'implement' && hasFiles ? 'awaiting_review' : 'completed'
    }

    const now = new Date().toISOString()
    const finalized: TaskExecutionSession = {
      ...current,
      status: finalStatus,
      activeRunId: undefined,
      stopIntent: undefined,
      delivery: nextDelivery,
      error: terminalStatus === 'failed' ? runError ?? current.error : current.error,
      updatedAt: now,
      finishedAt: now,
    }
    this.saveAndEmit(finalized)
    void this.drainQueuedSessions()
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
        this.saveAndEmit({ ...session, threadId: receipt.threadId, activeRunId: receipt.runId,
          turnDelivery: { ...original, runId: receipt.runId }, updatedAt: new Date().toISOString() })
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
        this.saveAndEmit({
          ...latestSession,
          status: 'reconciling',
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
      if (poller.inFlight) return false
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
          scheduleFallbackHeartbeat()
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
      return succeed(inspection)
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
      const inspection = await inspectRepository(picked.filePaths[0])
      this.registerTrustedRoot(inspection.repoRoot, inspection.repoIdentity)
      return succeed(inspection)
    } catch (error) {
      return fail(formatUserFacingExecutionError(error, '选择代码仓库目录失败'))
    }
  }

  async launch(
    input: TaskExecutionLaunchRequest,
    current: () => boolean = () => true,
  ): Promise<TaskExecutionResult<TaskExecutionSession>> {
    const parsed = taskExecutionLaunchRequestSchema.safeParse(input)
    if (!parsed.success) return fail('请明确选择工作目录、引擎实例、模型和权限，并核对参数。', 'INVALID_ARGS')
    const req = parsed.data
    let source: Awaited<ReturnType<typeof capturePanelSource>>
    let engine: TaskExecutionEngine
    try {
      source = await capturePanelSource(req, () => !this.disposed && current() &&
        directoryIdentity(req.repoRoot) === req.repoIdentity)
      if (req.reviewContext) return fail(PANEL_READONLY_UNAVAILABLE)
      if (req.isolation === 'worktree') {
        const inspection = await inspectRepository(req.repoRoot, { bypassCache: true })
        if (!inspection.safeForWorktree || inspection.childRepos?.some(child => !child.safeForWorktree)) {
          return fail('所选仓库无法创建完整工作树，请重新选择仓库或明确选择原地执行。')
        }
        if (inspection.repoIdentity !== req.repoIdentity || pathKey(inspection.repoRoot) !== pathKey(req.repoRoot)) {
          return fail('原仓库已变化，请重新选择。')
        }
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
    const preparingSession: TaskExecutionSession = {
      id: sessionId,
      sourceDigest: source.digest,
      continuationDigest: source.continuationDigest,
      workspaceKey: req.workspaceKey,
      spaceId: req.spaceId,
      taskId: req.taskId,
      taskCreatedAt: req.taskCreatedAt,
      executor: req.executor,
      intent: req.intent,
      status: blocker ? 'queued' : 'preparing',
      queueReason: blocker,
      engine,
      workspace: {
        repoRoot: req.repoRoot,
        repoIdentity: req.repoIdentity,
        repoName: basename(req.repoRoot) || req.repoRoot,
        ...(req.baseBranch ? { baseBranch: req.baseBranch } : {}),
        isolation: req.isolation,
      },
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
        contextDigest: randomUUID(),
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
    if (blocker) this.pendingQueuedRequests.set(sessionId, { req, current: source.isCurrent })
    else void this.startPreparedSession(sessionId, req, source.isCurrent)
    return succeed(preparingSession)
  }

  private async startPreparedSession(
    sessionId: string,
    req: TaskExecutionLaunchRequest,
    current: () => boolean,
  ): Promise<TaskExecutionResult<TaskExecutionSession>> {
    const original = this.sessions.get(sessionId)
    if (!original) return fail('已取消任务启动。')
    const { createdAt, sourceDigest, continuationDigest } = original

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
      const { workspace, baseSha } = await this.prepareWorkspace(sessionId, req, current)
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
      const wire = buildInitialWirePayload(req, workspace)
      const contextSnapshot = buildContextInspectionSnapshot(req, workspace, wire, engine.driverKind)

      // 若用户在工作区准备期间点了「停止/打断首轮」，保留已就绪的工作树与上下文，不自动发出首轮消息，交回用户直接发指令
      if (this.stopRequestedDuringPreparation.has(sessionId)) {
        this.stopRequestedDuringPreparation.delete(sessionId)
        const stoppedAt = new Date().toISOString()
        const readyStoppedSession: TaskExecutionSession = {
          id: sessionId,
          workspaceKey: req.workspaceKey,
          spaceId: req.spaceId,
          taskId: req.taskId,
          taskCreatedAt: req.taskCreatedAt,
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
      const initialSession: TaskExecutionSession = {
        id: sessionId,
        workspaceKey: req.workspaceKey,
        spaceId: req.spaceId,
        taskId: req.taskId,
        taskCreatedAt: req.taskCreatedAt,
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
        delivery: baseSha
          ? { baseSha, files: [], checks: [], artifacts: [] }
          : undefined,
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
        this.saveAndEmit({
          ...initialSession,
          status: stopped ? 'stopped' : notAdmitted ? 'failed' : 'reconciling',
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
      const runningSession = this.saveAndEmit({
        ...initialSession,
        status: 'running',
        threadId: threadRes.threadId,
        activeRunId: threadRes.runId ?? undefined,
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
        this.saveAndEmit({
          ...existing,
          ...(prepared && { workspace: prepared }),
          status: submitted ? 'reconciling' : 'failed',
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

  private async authorizeInput(session: TaskExecutionSession, current: () => boolean, followUp = false) {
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
    }, followUp ? 'follow-up' : 'original')
    const isCurrent = (expected = session): boolean => this.sessions.get(session.id) === expected && source.isCurrent()
    if (!isCurrent()) throw new Error('原任务或会话已变化，已取消发送。')
    let snapshot: ConversationThreadSnapshot | undefined
    if (session.threadId) {
      const read = await readConversationThread(executionCwd, session.threadId, isCurrent)
      if (!read.ok) throw new Error(formatUserFacingExecutionError(read, '无法核对原执行线程。'))
      const thread = read.thread
      if (thread.id !== session.threadId || thread.providerInstanceId !== session.engine.instanceId ||
        thread.modelSelection.instanceId !== session.engine.instanceId || thread.modelSelection.model !== session.engine.model ||
        (session.engine.runtimeMode && thread.runtimeMode !== session.engine.runtimeMode) ||
        JSON.stringify(thread.modelSelection.options ?? []) !== JSON.stringify(session.engine.modelOptions ?? [])) {
        throw new Error('原线程已切换引擎、模型、参数或权限，请在原会话中核对。')
      }
      snapshot = read
    }
    const engine = await this.resolveEngine(executionCwd, session.engine, isCurrent)
    if (!isCurrent()) throw new Error('原任务或会话已变化，已取消发送。')
    return { executionCwd, snapshot, isCurrent, source, engine }
  }

  async applyPanelCommand(root: string, body: ConversationInput, current: () => boolean) {
    const { command } = body
    if (body.task || command.type !== 'message.dispatch' && command.type !== 'queued-message.promote-to-steer') {
      return applyConversationCommand(root, body, current)
    }
    const panel = this.findSessionByThreadId(command.threadId)
    if (!panel) return applyConversationCommand(root, body, current)
    return this.withSessionLock(panel.id, async () => {
      const session = this.sessions.get(panel.id)
      if (!session || session.threadId !== command.threadId || pathKey(this.executionCwdFor(session)) !== pathKey(root)) {
        return ipcFail(IpcErrorCode.Conflict, '原会话或目录已变化。', { commandId: command.commandId, outcome: 'not-admitted' })
      }
      if (command.type === 'queued-message.promote-to-steer') {
        try {
          const { executionCwd, snapshot, isCurrent, source } = await this.authorizeInput(session, current, true)
          const queued = session.turnDelivery
          const target = snapshot?.runs.find(run => run.id === command.targetRunId)
          if (!snapshot || !target?.nativeTurnId || target.status !== 'running' || !queued ||
            queued.runId !== command.queuedRunId || queued.sourceDigest !== source.digest ||
            queued.storageId !== snapshot.cursor.storageId || session.botDelegation?.state === 'driving') {
            throw new Error('排队时的任务要求或目标回合已变化，请核对后再补充。')
          }
          const result = await applyConversationCommand(executionCwd, body, isCurrent)
          if (result.ok || !('outcome' in result) || result.outcome !== 'not-admitted') {
            this.saveAndEmit({ ...session, turnDelivery: {
              ...queued, kind: 'steer', commandId: command.commandId, targetRunId: target.id,
              nativeTurnId: target.nativeTurnId, nativeThreadId: target.providerThreadId ?? undefined,
              state: result.ok ? 'pending' : 'unknown',
            } })
            this.startPoller(session.id)
          }
          return result
        } catch (error) {
          return ipcFail(IpcErrorCode.Conflict, formatUserFacingExecutionError(error, '核对排队消息失败。'),
            { commandId: command.commandId, outcome: 'not-admitted' })
        }
      }
      return this.sendFollowUp(session, command, current, undefined, body)
    })
  }

  private async sendFollowUp(session: TaskExecutionSession, command: MessageCommand, current: () => boolean,
    input?: TaskExecutionSteerInput, body?: ConversationInput): ReturnType<typeof applyConversationCommand> {
    const { commandId, messageId } = command
    let submitted = false
    try {
      if (session.turnDelivery?.commandId === commandId) {
        if (session.turnDelivery.messageId !== messageId || session.turnDelivery.commandDigest !== hash(JSON.stringify(command))) {
          throw new Error('原命令对应另一条补充，请核对原发送。')
        }
        const prior = await readConversationThreadCommand(assertPanelDirectories(session.workspace),
          { threadId: command.threadId, commandId }, current)
        if (prior.ok && prior.receipt?.messageId === messageId) return { ok: true, receipt: prior.receipt }
        return ipcFail(IpcErrorCode.Unknown, '原补充仍待核对，已保留发送记录。', { commandId, outcome: 'unknown' })
      }
      if (session.botDelegation?.state === 'driving') throw new Error('请先从值守机器人接回控制权。')
      const { executionCwd, snapshot, isCurrent, source, engine } = await this.authorizeInput(session, current, true)
      if (!snapshot || command.instanceId !== engine.instanceId || command.model !== engine.model ||
        command.options && JSON.stringify(command.options) !== JSON.stringify(engine.modelOptions ?? [])) {
        throw new Error('请在原执行会话中核对模型和参数。')
      }
      const observed = observeTurnDelivery(session, snapshot)
      const active = taskRun(snapshot, observed)
      if (observed.turnDelivery?.state === 'unknown' || active?.lifecycle?.stopRequested && !settledTaskStatus(active) || active?.outcomeUnknown ||
        active?.lifecycle?.backgroundRunning || active?.status === 'waiting') {
        throw new Error('请先核对原回合和工具状态，再发送补充。')
      }
      const directed = command.deliveryIntent === 'steer'
      if (directed && (!command.targetRunId || command.targetRunId !== active?.id || active.status !== 'running' ||
        command.targetNativeTurnId && command.targetNativeTurnId !== active.nativeTurnId)) {
        throw new Error('要补充的回合已经结束或切换。请核对后再发送。')
      }
      const steer = engine.supportsSteer && active?.status === 'running' && active.nativeTurnId &&
        (directed || input && session.activeRunId === active.id) ? active : undefined
      const latest = source.brief ?? {
        acceptanceCriteria: input?.acceptanceCriteria ?? session.brief.acceptanceCriteria,
        confirmedNotes: input?.confirmedNotes ?? session.brief.confirmedNotes,
      }
      if (source.brief && (input?.acceptanceCriteria && JSON.stringify(input.acceptanceCriteria) !== JSON.stringify(latest.acceptanceCriteria)
        || input?.confirmedNotes && JSON.stringify(input.confirmedNotes) !== JSON.stringify(latest.confirmedNotes))) {
        throw new Error('验收条件或已确认笔记已变化，请查看任务里的最新要求。')
      }
      const previous = observed.turnDelivery?.sourceDigest === source.digest ? continuousDigest(observed, snapshot) : undefined
      const delta = buildRideAlongDelta(previous, latest, command.text)
      const checkpoint = await checkpointCompositeTurn(executionCwd, session.workspace.childWorktrees).catch(() => undefined)
      if (!isCurrent()) throw new Error('原任务或执行目录已变化，请核对后再发送。')
      const now = new Date().toISOString()
      const turnDelivery: TaskTurnDelivery = {
        commandId, messageId, commandDigest: hash(JSON.stringify(command)), kind: steer ? 'steer' : 'next', state: 'pending',
        digest: delta.nextDigest, delta: delta.hasDelta, sourceDigest: source.digest, storageId: snapshot.cursor.storageId,
        pendingBrief: latest,
        ...(steer && { targetRunId: steer.id, nativeTurnId: steer.nativeTurnId, nativeThreadId: steer.providerThreadId ?? undefined }),
      }
      const sending = this.saveAndEmit({
        ...observed, status: 'running', turnDelivery, continuationDigest: source.continuationDigest,
        messages: command.manualContinuationOfRunId ? session.messages : [...session.messages, {
          id: messageId, role: 'user', text: delta.userText, createdAt: now,
          turnIndex: session.messages.filter(item => item.role === 'user').length }],
        delivery: {
          ...session.delivery, files: session.delivery?.files ?? [], artifacts: session.delivery?.artifacts ?? [], checks: [],
          lastTurnCheckpointSha: checkpoint?.parentSha ?? session.delivery?.lastTurnCheckpointSha,
          childTurnCheckpointShas: checkpoint?.childShas ?? session.delivery?.childTurnCheckpointShas,
          adoptedAt: undefined, adoptTargetBranch: undefined, syncedToTaskAt: undefined,
        },
        updatedAt: now, finishedAt: undefined, error: undefined,
      })
      submitted = true
      const result = await applyConversationCommand(executionCwd, { ...body, command: {
        ...command, hiddenContext: delta.hiddenContext, deliveryIntent: steer ? 'steer' : 'auto',
        targetRunId: steer?.id, targetNativeTurnId: steer?.nativeTurnId,
        options: steer ? undefined : engine.modelOptions,
      } }, () => isCurrent(sending))
      if (!result.ok && 'outcome' in result && result.outcome === 'not-admitted') {
        this.saveAndEmit(session)
        return result
      }
      const receipt = result.ok ? result.receipt : undefined
      const matched = receipt?.commandId === commandId && receipt.threadId === session.threadId && receipt.messageId === messageId
      const unknown = !matched || receipt?.dispatch === 'pending-reconciliation'
      this.saveAndEmit({
        ...sending, status: unknown ? 'reconciling' : 'running',
        turnDelivery: { ...turnDelivery, runId: matched ? receipt.runId : undefined,
          state: unknown ? 'unknown' : receipt?.dispatch === 'queued' ? 'queued' : 'pending' },
        activeRunId: active && !settledTaskStatus(active) ? active.id : matched ? receipt.runId : undefined,
      })
      this.startPoller(session.id)
      return result
    } catch (error) {
      if (submitted) this.startPoller(session.id)
      return ipcFail(submitted ? IpcErrorCode.Unknown : IpcErrorCode.Conflict,
        formatUserFacingExecutionError(error, '发送补充失败。'), { commandId, outcome: submitted ? 'unknown' : 'not-admitted' })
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
          const result = await this.sendFollowUp(session, {
            type: 'message.dispatch', threadId: session.threadId, commandId: randomUUID(), messageId: randomUUID(),
            text: input.text, instanceId: session.engine.instanceId, model: session.engine.model,
            deliveryIntent: input.targetRunId ? 'steer' : undefined, targetRunId: input.targetRunId,
          }, current, input)
          return result.ok ? succeed(this.sessions.get(session.id) ?? session) : fail(result.error, result.code)
        }
        const { executionCwd, isCurrent } = await this.authorizeInput(session, current)

        // 若用户在准备期打断了首轮自动发送，此时工作树已就绪但尚未建线程：直接以用户当前输入作为干净首轮建线程
        if (!session.threadId) {
          if (!session.engine.runtimeMode) return fail('原任务没有明确的执行权限，请重新选择。')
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
          const starting = this.saveAndEmit({ ...session, status: 'preparing', manualStartReady: undefined, updatedAt: now,
            turnDelivery: { commandId, messageId, kind: 'initial', state: 'pending', digest: session.brief.contextDigest, sourceDigest: session.sourceDigest },
            messages: [...session.messages, { id: messageId, role: 'user', text: input.text, createdAt: now, turnIndex: 0 }],
          })
          const threadRes = await createConversationThread(
            executionCwd,
            {
              title: `${session.taskId} · ${session.brief.taskTitle}`.slice(0, 80),
              text: input.text,
              ...(snapshot?.standingInstructions ? { standingInstructions: snapshot.standingInstructions } : {}),
              ...(snapshot?.evidenceBlock ? { hiddenContext: snapshot.evidenceBlock } : {}),
              model: session.engine.model,
              ...(session.engine.modelOptions?.length ? { options: session.engine.modelOptions } : {}),
              instanceId: session.engine.instanceId,
              commandId,
              messageId,
              runtimeMode: session.engine.runtimeMode,
              interactionMode: 'default',
              tags: ['crux-task-execution', `task:${session.taskId}`, ...agentTags, ...originTags],
            },
            () => isCurrent(starting),
          )
          if (!threadRes.ok) {
            const notAdmitted = 'outcome' in threadRes && threadRes.outcome === 'not-admitted'
            this.saveAndEmit({
              ...starting,
              status: notAdmitted ? 'stopped' : 'reconciling',
              ...(notAdmitted && { turnDelivery: undefined, messages: session.messages }),
              ...(notAdmitted && { manualStartReady: true as const }),
              error: formatUserFacingExecutionError(threadRes, '启动执行线程失败'),
              updatedAt: new Date().toISOString(),
            })
            return fail(formatUserFacingExecutionError(threadRes, '启动执行线程失败'), threadRes.code)
          }
          const nextSession = this.saveAndEmit({
            ...starting,
            status: 'running',
            threadId: threadRes.threadId,
            activeRunId: threadRes.runId ?? undefined,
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
            updatedAt: now,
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
        await capturePanelSource(session, () => !this.disposed && this.sessions.get(session.id) === session)
        const executionCwd = assertPanelDirectories(session.workspace)
        const checkResults = await runHostVerificationChecks(
          executionCwd,
          input.commands,
          session.workspace.childWorktrees,
        )
        const collected = await refreshDelivery(session)

        const mergedChecks = [...(session.delivery?.checks ?? [])]
        for (const result of checkResults) {
          const existingIdx = mergedChecks.findIndex((c) => c.command === result.command)
          if (existingIdx >= 0) {
            mergedChecks[existingIdx] = result
          } else {
            mergedChecks.push(result)
          }
        }

        const now = new Date().toISOString()
        const updated = this.saveAndEmit({
          ...session,
          delivery: { ...collected, checks: mergedChecks },
          updatedAt: now,
        })
        return succeed(updated)
      } catch (error) {
        return fail(formatUserFacingExecutionError(error, '运行本地验证检查失败'))
      }
    })
  }

  async revertTurn(sessionId: string): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    return this.withSessionLock(sessionId, async () => {
      try {
        const session = this.sessions.get(sessionId)
        if (!session) {
          return fail('未找到对应的任务执行会话', 'NOT_FOUND')
        }
        if (session.botDelegation?.state === 'driving' && session.threadId) {
          try {
            await callBotDaemon(BOT_DAEMON.assistantTakeOverThread, {
              threadId: session.threadId,
            })
          } catch {
            // 忽略回退前的机器人释放异常
          }
        }

        if (isActiveTaskExecutionStatus(session.status) || session.botDelegation?.state === 'driving') {
          return fail('会话仍在运行或等待审批中，请先停止执行后再回退轮次')
        }
        const checkpointSha = session.delivery?.lastTurnCheckpointSha
        const childCheckpointShas = session.delivery?.childTurnCheckpointShas
        if (!checkpointSha && (!childCheckpointShas || Object.keys(childCheckpointShas).length === 0)) {
          return fail('当前会话暂无可回退的轮次检查点')
        }

        await capturePanelSource(session, () => !this.disposed && this.sessions.get(session.id) === session)
        const executionCwd = assertPanelDirectories(session.workspace)
        await revertLastTurn(
          executionCwd,
          checkpointSha,
          session.workspace.childWorktrees,
          childCheckpointShas,
        )
        const collected = await refreshDelivery(session)

        const now = new Date().toISOString()
        const turnIndex = Math.max(0, session.messages.filter((m) => m.role === 'user').length - 1)
        const updated = this.saveAndEmit({
          ...session,
          messages: [
            ...session.messages,
            {
              id: `revert-${now}`,
              role: 'system',
              text: '已将工作区文件安全回退至上一轮交互检查点。',
              createdAt: now,
              turnIndex,
            },
          ],
          delivery: {
            ...collected,
            lastTurnCheckpointSha: undefined,
            childTurnCheckpointShas: undefined,
          },
          updatedAt: now,
        })
        return succeed(updated)
      } catch (error) {
        return fail(formatUserFacingExecutionError(error, '回退本轮工作区改动失败'))
      }
    })
  }

  async adoptChanges(sessionId: string): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    return this.withSessionLock(sessionId, async () => {
      try {
        const session = this.sessions.get(sessionId)
        if (!session) {
          return fail('未找到对应的任务执行会话', 'NOT_FOUND')
        }
        if (session.botDelegation?.state === 'driving' && session.threadId) {
          try {
            await callBotDaemon(BOT_DAEMON.assistantTakeOverThread, {
              threadId: session.threadId,
            })
          } catch {
            // 忽略采纳前的机器人释放异常
          }
        }

        if (isActiveTaskExecutionStatus(session.status) || session.botDelegation?.state === 'driving') {
          return fail('会话尚未停稳（仍在执行或等待审批中），请先完成后再采纳改动')
        }
        if (session.workspace.isolation !== 'worktree' || !session.workspace.worktreePath) {
          return fail('仅 Worktree 隔离模式的会话需要执行采纳到主仓库操作')
        }

        await capturePanelSource(session, () => !this.disposed && this.sessions.get(session.id) === session)
        assertPanelDirectories(session.workspace)
        const result = await adoptWorktreeChanges(
          session.workspace.worktreePath,
          session.workspace.repoRoot,
          session.delivery?.baseSha,
          session.workspace.childWorktrees,
        )

        const collected = await refreshDelivery(session)
        const now = new Date().toISOString()
        const updated = this.saveAndEmit({
          ...session,
          status: 'completed',
          delivery: {
            ...collected,
            adoptedAt: result.adoptedAt,
            adoptTargetBranch: result.targetBranch,
          },
          updatedAt: now,
          finishedAt: session.finishedAt ?? now,
        })
        return succeed(updated)
      } catch (error) {
        return fail(formatUserFacingExecutionError(error, '采纳改动到主仓库失败'))
      }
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
      lines.push(`- 主仓库采纳: 已于 ${session.delivery.adoptedAt} 采纳到 ${session.delivery.adoptTargetBranch ?? '当前分支'}`)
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
    const adopted = Boolean(session.delivery?.adoptedAt)
    if (!hasWorktree || !session.workspace.worktreePath) {
      return succeed({
        hasTaskSession: true,
        sessionId: session.id,
        isRunning,
        hasWorktree: false,
        worktreeDirty: false,
        dirtyFileCount: 0,
        dirtyRepos: [],
        sampleFiles: [],
        adopted,
      })
    }
    let inspection: Awaited<ReturnType<typeof inspectWorktreeDeletion>>
    try {
      inspection = await inspectWorktreeDeletion(
        session.workspace.worktreePath,
        session.workspace.childWorktrees,
        isNonGitParent(session.workspace),
      )
    } catch (error) {
      return fail(formatUserFacingExecutionError(error, '检查工作树改动失败'))
    }
    return succeed({
      hasTaskSession: true,
      sessionId: session.id,
      isRunning,
      hasWorktree: inspection.exists,
      worktreeDirty: inspection.dirty && !adopted,
      dirtyFileCount: adopted ? 0 : inspection.dirtyFileCount,
      dirtyRepos: adopted ? [] : inspection.dirtyRepos,
      sampleFiles: adopted ? [] : inspection.sampleFiles,
      adopted,
    })
  }

  private readonly orphans = new OrphanReconciler({
    current: id => this.disposed ? undefined : this.sessions.get(id),
    directory: session => assertPanelDirectories(session.workspace),
    read: readConversationThread,
    retire: (id, current) => this.removeSession(id, { skipThreadDelete: true, detachIfDirty: true }, current)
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
        const hasWorktree =
          session.workspace.isolation === 'worktree' && Boolean(session.workspace.worktreePath)
        if (hasWorktree && session.workspace.worktreeIdentity) assertPanelDirectories(session.workspace)
        const adopted = Boolean(session.delivery?.adoptedAt)
        let preserveDirtyWorktree = false

        // 先做脏工作树门禁：未显式 force 时提前拦截；若线程本身已被删除（detachIfDirty），则保留脏目录但必须摘除孤儿任务记录
        if (hasWorktree && session.workspace.worktreePath && !force && !adopted) {
          const inspection = await inspectWorktreeDeletion(
            session.workspace.worktreePath,
            session.workspace.childWorktrees,
            isNonGitParent(session.workspace),
          )
          if (inspection.dirty) {
            if (detachIfDirty) {
              preserveDirtyWorktree = true
            } else {
              return fail(
                `隔离工作树存在 ${inspection.dirtyFileCount} 处未采纳改动，请先采纳、回退，或确认强制删除以清理工作树。`,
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
        if (session.threadId && !skipThreadDelete) {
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

        if (hasWorktree && session.workspace.worktreePath && !preserveDirtyWorktree) {
          if (session.workspace.worktreeIdentity) assertPanelDirectories(session.workspace)
          await removeWorktree(
            session.workspace.repoRoot,
            session.workspace.worktreePath,
            force || adopted,
            session.workspace.childWorktrees,
            isNonGitParent(session.workspace),
          )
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

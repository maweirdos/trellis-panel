import { profileRoot } from '../../platform/storage-paths'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { TaskSessionStore } from './session-store'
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
  readConversationThread,
} from '../daemon-client/conversation'
import { daemonManager } from '../daemon-client/manager'
import { observeConversationWorkspace } from '../daemon-client/runtime'
import { createExternalWorkClient } from '../daemon-client/provider-workspaces'
import { checkedDirectory, directoryIdentity, pathKey } from '../private-conversations/files'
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
        (s.status === 'preparing' || s.status === 'running' || s.status === 'awaiting_approval'),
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
    let next = session

    const latestRun = snapshot.runs[snapshot.runs.length - 1]
    if (latestRun) {
      const runStatus = latestRun.status
      if (runStatus === 'running' || runStatus === 'starting' || runStatus === 'queued') {
        next = {
          ...next,
          activeRunId: latestRun.id,
          status: next.status === 'awaiting_approval' ? 'awaiting_approval' : 'running',
          finishedAt: undefined,
          error: undefined,
        }
      } else {
        if (next.activeRunId === latestRun.id) {
          next = { ...next, activeRunId: undefined }
        }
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
      if (req.status === 'pending') {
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
    terminalRunStatus?: 'completed' | 'failed' | 'stopped'
    error?: string
    needSnapshotSync?: boolean
  } {
    if (page.kind === 'reset') {
      const merged = this.mergeSnapshotIntoSession(session, page.snapshot)
      const lastRun = page.snapshot.runs[page.snapshot.runs.length - 1]
      let terminalRunStatus: 'completed' | 'failed' | 'stopped' | undefined
      let runError: string | undefined
      if (lastRun) {
        if (lastRun.status === 'completed') terminalRunStatus = 'completed'
        else if (lastRun.status === 'failed') {
          terminalRunStatus = 'failed'
          const cached = this.runFailureCache.get(session.id)?.get(lastRun.id)
          runError = extractRunFailureMessage(lastRun, cached)
        } else if (lastRun.status === 'cancelled' || lastRun.status === 'interrupted') {
          terminalRunStatus = 'stopped'
        }
      }
      return { session: merged, terminalRunStatus, error: runError }
    }

    let next = session
    const now = new Date().toISOString()
    const messages = next.messages.slice()
    const steps = next.steps.slice()
    const approvals = next.approvals.slice()
    const failureMap =
      this.runFailureCache.get(next.id) ?? new Map<string, string>()

    let changed = false
    let terminalRunStatus: 'completed' | 'failed' | 'stopped' | undefined
    let runError: string | undefined
    let needSnapshotSync = false

    const turnIndex = Math.max(0, messages.filter((m) => m.role === 'user').length - 1)

    for (const entry of page.events) {
      const ev = entry.event
      if (ev.type === 'crux.run-evidence') {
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
        } else if (lc.kind === 'run') {
          if (lc.phase === 'settled' && !terminalRunStatus) {
            needSnapshotSync = true
          } else if (lc.phase === 'stop-unconfirmed') {
            needSnapshotSync = true
          }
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
        const run = ev.payload
        const runStatus = run.status
        if (runStatus === 'running' || runStatus === 'starting' || runStatus === 'queued') {
          if (next.activeRunId !== run.id || next.status !== 'running') {
            next = {
              ...next,
              activeRunId: run.id,
              status: 'running',
              finishedAt: undefined,
              error: undefined,
            }
            changed = true
          }
        } else {
          if (next.activeRunId === run.id) {
            next = { ...next, activeRunId: undefined }
            changed = true
          }
          if (runStatus === 'completed') {
            terminalRunStatus = 'completed'
          } else if (runStatus === 'failed') {
            terminalRunStatus = 'failed'
            runError = extractRunFailureMessage(run, failureMap.get(run.id))
          } else if (runStatus === 'cancelled' || runStatus === 'interrupted') {
            terminalRunStatus = 'stopped'
          }
        }
      }
    }

    this.runFailureCache.set(next.id, failureMap)

    const hasPendingApproval = approvals.some((a) => !a.resolvedAt)
    let status = next.status
    const allowAwaitingApproval =
      status !== 'failed' && (status !== 'stopped' || next.botDelegation?.state === 'driving')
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

    return { session: next, terminalRunStatus, error: runError, needSnapshotSync }
  }

  private async finalizeRunSettlement(
    sessionId: string,
    terminalStatus: 'completed' | 'failed' | 'stopped',
    runError?: string,
  ): Promise<void> {
    const current = this.sessions.get(sessionId)
    if (!current) return

    const executionCwd = this.executionCwdFor(current)
    let nextDelivery: TaskExecutionDelivery | undefined = current.delivery

    try {
      const collected = await collectDelivery(
        executionCwd,
        current.delivery?.baseSha,
        current.workspace.isolation !== 'worktree',
        current.workspace.childWorktrees,
      )
      nextDelivery = {
        ...current.delivery,
        baseSha: current.delivery?.baseSha ?? collected.baseSha,
        files: collected.files,
        checks: current.delivery?.checks ?? collected.checks,
        artifacts: collected.artifacts,
      }
    } catch {
      // 保留现有交付摘要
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
      delivery: nextDelivery,
      error: terminalStatus === 'failed' ? runError ?? current.error : current.error,
      updatedAt: now,
      finishedAt: now,
    }
    this.saveAndEmit(finalized)
    void this.drainQueuedSessions()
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
          status: 'failed',
          activeRunId: undefined,
          error: formatUserFacingExecutionError(
            err ?? (code ? { code } : undefined),
            '同步执行状态失败，后台连接已中断。',
          ),
          updatedAt: now,
          finishedAt: now,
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

          const executionCwd = this.executionCwdFor(latest)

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
            const lastRun = snapRes.runs[snapRes.runs.length - 1]
            if (
              lastRun &&
              (lastRun.status === 'completed' ||
                lastRun.status === 'failed' ||
                lastRun.status === 'cancelled' ||
                lastRun.status === 'interrupted') &&
              latest.botDelegation?.state !== 'driving'
            ) {
              const settledStatus =
                lastRun.status === 'completed'
                  ? 'completed'
                  : lastRun.status === 'failed'
                    ? 'failed'
                    : 'stopped'
              const initialRunError =
                settledStatus === 'failed'
                  ? extractRunFailureMessage(lastRun, this.runFailureCache.get(sessionId)?.get(lastRun.id))
                  : undefined
              await this.finalizeRunSettlement(sessionId, settledStatus, initialRunError)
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
            if (applied.terminalRunStatus) {
              if (applied.session.botDelegation?.state === 'driving') {
                await this.refreshBotDelegationState(sessionId, applied.terminalRunStatus)
              } else {
                await this.finalizeRunSettlement(
                  sessionId,
                  applied.terminalRunStatus,
                  applied.error,
                )
                this.stopPoller(sessionId)
              }
              return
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
        await this.finalizeRunSettlement(sessionId, lastRunStatus)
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
      return succeed(session)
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
    const { createdAt, sourceDigest } = original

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
          commandId: randomUUID(),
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
          status: stopped ? 'stopped' : 'failed',
          ...(stopped && { manualStartReady: true as const }),
          messages: notAdmitted ? [] : initialSession.messages,
          error: stopped ? undefined : translatedError,
          updatedAt: failedAt,
          finishedAt: failedAt,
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
        submitted = !removed.ok
        await discardPreparedWorktree()
        return fail('已取消任务启动', 'CANCELLED')
      }

      // 若用户在建线程期间点了「停止/打断首轮」，温和打断刚建好的首轮回合，但保留线程与工作区供随时发下一条指令
      if (this.stopRequestedDuringPreparation.has(sessionId)) {
        this.stopRequestedDuringPreparation.delete(sessionId)
        const interruptRes = threadRes.runId
          ? await applyConversationCommand(
              executionCwd,
              {
                command: {
                  type: 'run.interrupt',
                  commandId: randomUUID(),
                  threadId: threadRes.threadId,
                  runId: threadRes.runId,
                },
              },
              () => !this.disposed,
            ).catch(() => ({ ok: false as const }))
          : { ok: false as const }
        if (!interruptRes.ok) {
          await applyConversationCommand(
            executionCwd,
            {
              command: {
                type: 'thread.stop',
                commandId: randomUUID(),
                threadId: threadRes.threadId,
                ...(threadRes.runId ? { runId: threadRes.runId } : {}),
              },
            },
            () => !this.disposed,
          ).catch(() => undefined)
        }
        const stoppedAt = new Date().toISOString()
        const stoppedSession = this.saveAndEmit({
          ...initialSession,
          status: 'stopped',
          threadId: threadRes.threadId,
          activeRunId: undefined,
          steps: initialSession.steps.map((step) =>
            step.status === 'running' ? { ...step, status: 'done', finishedAt: stoppedAt } : step,
          ),
          updatedAt: stoppedAt,
          finishedAt: stoppedAt,
        })
        void this.drainQueuedSessions()
        return succeed(stoppedSession)
      }

      const runningAt = new Date().toISOString()
      const runningSession = this.saveAndEmit({
        ...initialSession,
        status: 'running',
        threadId: threadRes.threadId,
        activeRunId: threadRes.runId ?? undefined,
        steps: initialSession.steps.map((step) =>
          step.status === 'running' ? { ...step, status: 'done', finishedAt: runningAt } : step,
        ),
        updatedAt: runningAt,
      })

      this.startPoller(sessionId)
      return succeed(runningSession)
    } catch (error) {
      this.stopRequestedDuringPreparation.delete(sessionId)
      this.deletedDuringPreparation.delete(sessionId)
      const cleaned = await discardPreparedWorktree().then(() => true, () => false)
      const existing = this.sessions.get(sessionId)
      const translated = formatUserFacingExecutionError(error, '启动任务执行会话失败') +
        (cleaned ? '' : ' 原工作树未能安全回收，请核对目录。')
      if (existing && (existing.status === 'preparing' || existing.status === 'queued')) {
        const failedAt = new Date().toISOString()
        this.saveAndEmit({
          ...existing,
          ...(prepared && { workspace: prepared }),
          status: 'failed',
          queueReason: undefined,
          error: translated,
          updatedAt: failedAt,
          finishedAt: failedAt,
        })
      }
      void this.drainQueuedSessions()
      return fail(translated)
    }
  }

  private async authorizeInput(session: TaskExecutionSession, current: () => boolean) {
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
    })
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
    await this.resolveEngine(executionCwd, session.engine, isCurrent)
    if (!isCurrent()) throw new Error('原任务或会话已变化，已取消发送。')
    return { executionCwd, snapshot, isCurrent }
  }

  async steer(input: TaskExecutionSteerInput, current: () => boolean = () => true): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    return this.withSessionLock(input.sessionId, async () => {
      try {
        const session = this.sessions.get(input.sessionId)
        if (!session) {
          return fail('未找到对应的任务执行会话', 'NOT_FOUND')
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
          const starting = this.saveAndEmit({ ...session, status: 'preparing', manualStartReady: undefined, updatedAt: now })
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
              commandId: randomUUID(),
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
              status: notAdmitted ? 'stopped' : 'failed',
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

        if (session.botDelegation?.state === 'driving') {
          return fail('当前会话正由值守机器人接管推进，请先接回控制权后再手动发送指令', 'BOT_DRIVING')
        }

        let checkpointSha = session.delivery?.lastTurnCheckpointSha
        let childCheckpointShas = session.delivery?.childTurnCheckpointShas
        try {
          const nextCheckpoint = await checkpointCompositeTurn(
            executionCwd,
            session.workspace.childWorktrees,
          )
          if (nextCheckpoint.parentSha) {
            checkpointSha = nextCheckpoint.parentSha
          }
          if (nextCheckpoint.childShas) {
            childCheckpointShas = nextCheckpoint.childShas
          }
        } catch {
          // 非 Git 或无变更时跳过检查点记录
        }

        const latestCriteria = input.acceptanceCriteria ?? session.brief.acceptanceCriteria
        const latestNotes = input.confirmedNotes ?? session.brief.confirmedNotes
        const prevDeliveredDigests = session.brief.contextSnapshot?.deliveredDeltaDigests ?? [
          session.brief.contextDigest,
        ]
        const delta = buildRideAlongDelta(
          session.brief.contextDigest,
          { acceptanceCriteria: latestCriteria, confirmedNotes: latestNotes },
          input.text,
          prevDeliveredDigests,
        )

        const now = new Date().toISOString()
        const nextTurnIndex = session.messages.filter((m) => m.role === 'user').length
        const messageId = randomUUID()
        const isCurrentlyActive =
          Boolean(session.activeRunId) &&
          (session.status === 'running' || session.status === 'preparing')

        const dispatchRes = await applyConversationCommand(
          executionCwd,
          {
            command: {
              type: 'message.dispatch',
              commandId: randomUUID(),
              threadId: session.threadId,
              messageId,
              text: delta.userText,
              ...(delta.hiddenContext ? { hiddenContext: delta.hiddenContext } : {}),
              model: session.engine.model,
              instanceId: session.engine.instanceId,
              ...(!isCurrentlyActive && session.engine.modelOptions?.length
                ? { options: session.engine.modelOptions }
                : {}),
              deliveryIntent: isCurrentlyActive ? 'steer' : 'auto',
            },
          },
          isCurrent,
        )

        if (!dispatchRes.ok) {
          return fail(formatUserFacingExecutionError(dispatchRes, '发送追问指令失败'), dispatchRes.code)
        }

        const nextDelivery: TaskExecutionDelivery | undefined =
          session.delivery || checkpointSha || childCheckpointShas
            ? {
                ...(session.delivery ?? { files: [], checks: [], artifacts: [] }),
                ...(checkpointSha ? { lastTurnCheckpointSha: checkpointSha } : {}),
                ...(childCheckpointShas ? { childTurnCheckpointShas: childCheckpointShas } : {}),
                adoptedAt: undefined,
                adoptTargetBranch: undefined,
                syncedToTaskAt: undefined,
              }
            : undefined

        const nextContextSnapshot = session.brief.contextSnapshot
          ? {
              ...session.brief.contextSnapshot,
              ...(delta.hasDelta
                ? {
                    deliveredDeltaDigests: [
                      ...prevDeliveredDigests.filter((item) => item !== delta.nextDigest).slice(-31),
                      delta.nextDigest,
                    ],
                    lastDeltaAt: now,
                  }
                : {}),
            }
          : undefined

        const nextSession = this.saveAndEmit({
          ...session,
          status: 'running',
          activeRunId: dispatchRes.receipt.runId ?? session.activeRunId,
          brief: {
            ...session.brief,
            acceptanceCriteria: latestCriteria,
            confirmedNotes: latestNotes,
            contextDigest: delta.nextDigest,
            ...(nextContextSnapshot ? { contextSnapshot: nextContextSnapshot } : {}),
          },
          messages: [
            ...session.messages,
            {
              id: messageId,
              role: 'user',
              text: input.text,
              createdAt: now,
              turnIndex: nextTurnIndex,
            },
          ],
          delivery: nextDelivery,
          error: undefined,
          finishedAt: undefined,
          updatedAt: now,
        })

        this.startPoller(session.id)
        return succeed(nextSession)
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
          if (session.status !== 'queued' && session.status !== 'preparing') return succeed(session)
          // 标记「停止首轮」而非删除会话：后台准备完成后将保留就绪工作区并停在 stopped，方便用户直接发自己的指令
          if (session.status === 'preparing') this.stopRequestedDuringPreparation.add(sessionId)
          const now = new Date().toISOString()
          const stoppedQueued = this.saveAndEmit({
            ...session,
            status: 'stopped',
            queueReason: undefined,
            activeRunId: undefined,
            updatedAt: now,
            finishedAt: now,
          })
          return succeed(stoppedQueued)
        }

        const executionCwd = this.executionCwdFor(session)
        if (session.threadId) {
          // 优先发温和的 run.interrupt（保留 Codex app-server 热进程与已加载线程，次轮追问毫秒级响应），
          // 仅在无 activeRunId 或温和打断未受理时再升级为 thread.stop 强制止损。
          let interrupted = false
          if (session.activeRunId) {
            const interruptRes = await applyConversationCommand(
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
            interrupted = interruptRes.ok
          }
          if (!interrupted) {
            const stopped = await applyConversationCommand(
              executionCwd,
              {
                command: {
                  type: 'thread.stop',
                  commandId: randomUUID(),
                  threadId: session.threadId,
                  ...(session.activeRunId ? { runId: session.activeRunId } : {}),
                },
              },
              () => !this.disposed,
            )
            if (!stopped.ok) {
              this.startPoller(sessionId)
              return fail(formatUserFacingExecutionError(stopped, '原会话尚未确认停止，请重试。'), stopped.code)
            }
          }
        }

        // 先立即落盘并通知 UI 进入 stopped（<50ms 瞬时响应），再后台异步收集实际代码差异，不卡死停止按钮
        const now = new Date().toISOString()
        const stoppedSession = this.saveAndEmit({
          ...session,
          status: 'stopped',
          activeRunId: undefined,
          updatedAt: now,
          finishedAt: now,
        })
        void this.drainQueuedSessions()

        const baseSha = session.delivery?.baseSha
        const isBaselineTree = session.workspace.isolation !== 'worktree'
        const childWorktrees = session.workspace.childWorktrees
        void collectDelivery(executionCwd, baseSha, isBaselineTree, childWorktrees)
          .then((collected) => {
            if (this.disposed) return
            const latest = this.sessions.get(sessionId)
            if (!latest || latest.status !== 'stopped' || latest.updatedAt !== now) return
            if (collected.files.length === 0 && collected.artifacts.length === 0) return
            this.saveAndEmit({
              ...latest,
              delivery: {
                ...latest.delivery,
                baseSha: latest.delivery?.baseSha ?? collected.baseSha,
                files: collected.files,
                checks: latest.delivery?.checks ?? [],
                artifacts: collected.artifacts,
              },
            })
          })
          .catch(() => {
            // 忽略目录暂不可读取情况
          })

        return succeed(stoppedSession)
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
          await this.finalizeRunSettlement(saved.id, settledStatus, runErr)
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

        await capturePanelSource(session, () => !this.disposed && this.sessions.get(session.id) === session)
        const executionCwd = assertPanelDirectories(session.workspace)
        const checkResults = await runHostVerificationChecks(
          executionCwd,
          input.commands,
          session.workspace.childWorktrees,
        )
        const collected = await collectDelivery(
          executionCwd,
          session.delivery?.baseSha,
          session.workspace.isolation !== 'worktree',
          session.workspace.childWorktrees,
        )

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
          delivery: {
            ...session.delivery,
            baseSha: session.delivery?.baseSha ?? collected.baseSha,
            files: collected.files,
            checks: mergedChecks,
            artifacts: collected.artifacts,
          },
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
        const collected = await collectDelivery(
          executionCwd,
          session.delivery?.baseSha,
          session.workspace.isolation !== 'worktree',
          session.workspace.childWorktrees,
        )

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
            ...session.delivery,
            baseSha: session.delivery?.baseSha ?? collected.baseSha,
            lastTurnCheckpointSha: undefined,
            childTurnCheckpointShas: undefined,
            files: collected.files,
            checks: session.delivery?.checks ?? [],
            artifacts: collected.artifacts,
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

        const collected = await collectDelivery(
          session.workspace.worktreePath,
          session.delivery?.baseSha,
          false,
          session.workspace.childWorktrees,
        )
        const now = new Date().toISOString()
        const updated = this.saveAndEmit({
          ...session,
          status: 'completed',
          delivery: {
            ...session.delivery,
            baseSha: session.delivery?.baseSha ?? collected.baseSha,
            files: collected.files,
            checks: session.delivery?.checks ?? [],
            artifacts: collected.artifacts,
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

        const executionCwd = assertPanelDirectories(session.workspace)
        const collected = await collectDelivery(
          executionCwd,
          session.delivery?.baseSha,
          session.workspace.isolation !== 'worktree',
          session.workspace.childWorktrees,
        )
        const customArtifacts =
          input.artifactPaths && input.artifactPaths.length > 0
            ? verifyArtifactPaths(executionCwd, input.artifactPaths)
            : []
        const mergedArtifacts = [...collected.artifacts]
        for (const art of customArtifacts) {
          if (!mergedArtifacts.some((existing) => existing.path === art.path)) {
            mergedArtifacts.push(art)
          }
        }

        const checks = session.delivery?.checks ?? []
        const body = (
          input.commentBody?.trim() ||
          this.buildDefaultSyncComment(session, collected.files.length, checks, mergedArtifacts)
        ).slice(0, 16_000)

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
            ...session.delivery,
            baseSha: session.delivery?.baseSha ?? collected.baseSha,
            files: collected.files,
            checks,
            artifacts: mergedArtifacts,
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
    fileCount: number,
    checks: NonNullable<TaskExecutionSession['delivery']>['checks'],
    artifacts: NonNullable<TaskExecutionSession['delivery']>['artifacts'],
  ): string {
    const executorLabel =
      session.executor.kind === 'defined_agent'
        ? session.executor.agentName
        : session.executor.crewName
    const passedCount = checks.filter((c) => c.passed).length
    const verifiedArtifacts = artifacts.filter((a) => a.verifiedExists).slice(0, 8)
    const lines = [
      `[任务执行同步] 执行器「${executorLabel}」已完成 ${session.intent} 会话（状态: ${session.status}）。`,
      `- 代码变更文件数: ${fileCount}`,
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
            await applyConversationCommand(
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
          } catch {
            // 若目录或守护线程已先被清理，继续收口任务会话与工作树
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

import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { app, dialog, type BrowserWindow } from 'electron'
import type {
  ConversationProjectedWorkItem,
  ConversationRuntimeRequest,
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
import { DEFAULT_RUNTIME_MODE } from '../../../shared/conversation/providerPolicy'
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
  type TaskExecutionListFilter,
  type TaskExecutionMessage,
  type TaskExecutionRepoInspection,
  type TaskExecutionRespondApprovalInput,
  type TaskExecutionResult,
  type TaskExecutionReviewContext,
  type TaskExecutionRunChecksInput,
  type TaskExecutionSession,
  type TaskExecutionStatus,
  type TaskExecutionSteerInput,
  type TaskExecutionStep,
  type TaskExecutionSyncOutputsInput,
  type TaskExecutionWorkspace,
  formatUserFacingExecutionError,
  isActiveTaskExecutionStatus,
  taskExecutionSessionSchema,
} from '../../../shared/task-execution-session'
import { broadcastToWindows } from '../bridge'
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
  listConversationModels,
  readConversationEventDelta,
  readConversationThread,
} from '../daemon-client/conversation'
import { daemonManager } from '../daemon-client/manager'
import { observeConversationWorkspace } from '../daemon-client/runtime'
import { createExternalWorkClient } from '../daemon-client/provider-workspaces'
import { checkedDirectory, pathKey } from '../private-conversations/files'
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

const SESSIONS_DIRNAME = 'task-execution-sessions'
const FALLBACK_WORKSPACES_DIRNAME = 'task-execution-workspaces'
/**
 * 兜底心跳间隔：正常流式事件由 Daemon push-events（~25ms 合并推送）实时驱动，
 * 仅保留低频心跳用于兜底 Bot 托管状态变化与订阅握手窗口，较旧版 280ms 轮询降低约 90% 空闲 IPC 开销。
 */
const EVENT_FALLBACK_POLL_MS = 2_500
const MAX_DELTA_PAGES_PER_TICK = 5
const MAX_CONSECUTIVE_POLL_FAILURES = 4
const SAFE_ID_PATTERN = /^[a-zA-Z0-9_-]+$/

const PROJECTED_WORK_ITEM_TYPES = new Set([
  'command_execution',
  'file_search',
  'web_search',
  'reasoning',
  'file_change',
  'dynamic_tool',
  'proposed_plan',
  'todo_list',
  'system_notice',
  'error',
])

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

function formatEngineDisplayName(
  driverKind: TaskExecutionEngine['driverKind'],
  instanceId: string,
): string {
  if (driverKind === 'claude') return instanceId === 'claude' ? 'Claude Code' : `Claude (${instanceId})`
  if (driverKind === 'pi') return instanceId === 'pi' ? 'Pi Agent' : `Pi (${instanceId})`
  return instanceId === 'codex' ? 'Codex' : `Codex (${instanceId})`
}

function boundedText(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}...` : trimmed
}

function sanitizeSafeKey(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'task'
}

function normalizeDriverKind(rawDriver: string | undefined): TaskExecutionEngine['driverKind'] {
  const lower = (rawDriver ?? '').toLowerCase()
  if (lower.includes('claude')) return 'claude'
  if (lower.includes('pi')) return 'pi'
  return 'codex'
}

function resolvePreferredInstanceOrder(req: TaskExecutionLaunchRequest): string[] {
  const candidates: string[] = []
  if (req.instanceId?.trim()) {
    candidates.push(req.instanceId.trim())
  }
  if (req.preferredRuntimeKind === 'claude-code') {
    candidates.push('claude', 'codex', 'pi')
  } else if (req.preferredRuntimeKind === 'codex') {
    candidates.push('codex', 'claude', 'pi')
  } else if (req.preferredRuntimeKind === 'custom') {
    candidates.push('pi', 'codex', 'claude')
  } else {
    candidates.push('codex', 'claude', 'pi')
  }
  return Array.from(new Set(candidates))
}

function resolveFallbackModel(driverKind: TaskExecutionEngine['driverKind']): string {
  if (driverKind === 'claude') return 'claude-sonnet-4-5'
  if (driverKind === 'pi') return 'default'
  return 'gpt-5-codex'
}

function mapProjectedItemStatus(status: string): TaskExecutionStep['status'] {
  if (status === 'failed' || status === 'error') return 'error'
  if (status === 'completed' || status === 'done' || status === 'declined') return 'done'
  return 'running'
}

function extractMessageText(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (raw && typeof raw === 'object' && 'body' in raw && typeof (raw as { body?: unknown }).body === 'string') {
    return (raw as { body: string }).body
  }
  return ''
}

function toIsoTimestamp(val: unknown, fallback: string): string {
  if (typeof val === 'string' && val.trim()) {
    return val
  }
  if (val && typeof val === 'object' && 'epochMillis' in val) {
    const ms = (val as { epochMillis?: unknown }).epochMillis
    if (typeof ms === 'number' && Number.isFinite(ms)) {
      return new Date(ms).toISOString()
    }
  }
  return fallback
}

function formatStructuredField(label: string, val: unknown, maxLen: number): string | undefined {
  if (val === undefined || val === null) return undefined
  if (typeof val === 'string') {
    const trimmed = val.trim()
    if (!trimmed) return undefined
    const bounded = trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}...` : trimmed
    return `${label}: ${bounded}`
  }
  if (typeof val === 'object') {
    if (Array.isArray(val) && val.length === 0) return undefined
    if (!Array.isArray(val) && Object.keys(val).length === 0) return undefined
    try {
      const json = JSON.stringify(val)
      if (!json || json === '{}' || json === '[]') return undefined
      const bounded = json.length > maxLen ? `${json.slice(0, maxLen)}...` : json
      return `${label}: ${bounded}`
    } catch {
      return undefined
    }
  }
  return undefined
}

function extractRunFailureMessage(run: unknown, cachedFailure?: string): string {
  const rec = (run && typeof run === 'object' ? run : {}) as Record<string, unknown>
  const failureField = rec.failure
  let raw: string | undefined
  if (typeof failureField === 'string' && failureField.trim()) {
    raw = failureField.trim()
  } else if (failureField && typeof failureField === 'object' && 'message' in failureField) {
    const msg = (failureField as { message?: unknown }).message
    if (typeof msg === 'string' && msg.trim()) raw = msg.trim()
  }
  if (!raw && typeof rec.error === 'string' && rec.error.trim()) raw = rec.error.trim()
  if (!raw && typeof rec.summary === 'string' && rec.summary.trim()) raw = rec.summary.trim()
  if (!raw && cachedFailure?.trim()) raw = cachedFailure.trim()
  if (!raw) return '执行过程发生异常'

  if (/(?:--trellis-[a-z-]+|E_VERSION|outdated or unverified|\b404\b|model_not_found|unknown model)/i.test(raw)) {
    return formatUserFacingExecutionError(raw, '执行过程发生异常')
  }
  return raw
}

function projectWorkItemToStep(
  rawItem: ConversationProjectedWorkItem | Record<string, unknown>,
  existing: TaskExecutionStep | undefined,
  now: string,
): TaskExecutionStep | null {
  const rec = rawItem as Record<string, unknown>
  const itemType = typeof rec.type === 'string' ? rec.type : ''
  const itemId = typeof rec.id === 'string' ? rec.id : ''
  if (!itemId || !PROJECTED_WORK_ITEM_TYPES.has(itemType)) {
    return null
  }

  const mappedStatus = mapProjectedItemStatus(typeof rec.status === 'string' ? rec.status : 'running')
  const startedAt = existing?.startedAt ?? toIsoTimestamp(rec.startedAt, now)
  const finishedAt =
    mappedStatus === 'done' || mappedStatus === 'error'
      ? existing?.finishedAt ?? toIsoTimestamp(rec.completedAt, now)
      : undefined

  let kind: TaskExecutionStep['kind'] = 'status'
  let title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : `步骤: ${itemType}`
  let detail: string | undefined
  let command: string | undefined
  let exitCode: number | undefined
  let output: string | undefined
  let filePaths: string[] | undefined

  switch (itemType) {
    case 'command_execution': {
      kind = 'command'
      title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : '运行命令'
      const cmd = boundedText(rec.input, 800)
      command = cmd
      detail = cmd
      output = boundedText(rec.output, 4000)
      if (typeof rec.exitCode === 'number' && Number.isInteger(rec.exitCode)) {
        exitCode = rec.exitCode
      }
      if (rec.outputIndicatesFailure === true && mappedStatus === 'done') {
        // 保持执行层语义，输出提示非零或异常
      }
      break
    }
    case 'file_search': {
      kind = 'tool'
      title = '搜索代码'
      detail = boundedText(rec.pattern, 400)
      break
    }
    case 'web_search': {
      kind = 'tool'
      title = '检索资料'
      if (Array.isArray(rec.patterns)) {
        const joined = rec.patterns
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          .join(', ')
        detail = boundedText(joined, 600)
      }
      break
    }
    case 'reasoning': {
      kind = 'thinking'
      title = '思考分析'
      detail = boundedText(rec.text, 1200)
      break
    }
    case 'file_change': {
      kind = 'file'
      title = '修改文件'
      const paths = new Set<string>()
      if (typeof rec.fileName === 'string' && rec.fileName.trim()) {
        paths.add(rec.fileName.trim())
      }
      if (Array.isArray(rec.changes)) {
        for (const ch of rec.changes) {
          if (ch && typeof ch === 'object' && 'path' in ch && typeof ch.path === 'string' && ch.path.trim()) {
            paths.add(ch.path.trim())
          }
        }
      }
      if (paths.size > 0) {
        filePaths = Array.from(paths)
      }
      const parts: string[] = []
      if (filePaths && filePaths.length > 0) {
        parts.push(filePaths.slice(0, 8).join(', '))
      }
      if (typeof rec.additions === 'number' || typeof rec.deletions === 'number') {
        parts.push(`+${typeof rec.additions === 'number' ? rec.additions : 0}/-${typeof rec.deletions === 'number' ? rec.deletions : 0}`)
      }
      detail = parts.length > 0 ? boundedText(parts.join(' · '), 800) : undefined
      break
    }
    case 'dynamic_tool': {
      kind = 'tool'
      title =
        (typeof rec.title === 'string' && rec.title.trim()) ||
        (typeof rec.toolName === 'string' && rec.toolName.trim()) ||
        '调用工具'
      const detailParts: string[] = []
      const inputStr = formatStructuredField('输入', rec.input, 600)
      if (inputStr) detailParts.push(inputStr)
      if (typeof rec.summary === 'string' && rec.summary.trim()) {
        detailParts.push(rec.summary.trim())
      }
      detail = detailParts.length > 0 ? boundedText(detailParts.join('\n'), 1200) : undefined
      output =
        typeof rec.output === 'string'
          ? boundedText(rec.output, 2000)
          : formatStructuredField('输出', rec.output, 2000)
      break
    }
    case 'proposed_plan': {
      kind = 'thinking'
      title = (typeof rec.title === 'string' && rec.title.trim()) || '生成执行方案'
      detail = boundedText(rec.markdown, 1500)
      break
    }
    case 'todo_list': {
      kind = 'status'
      title = (typeof rec.title === 'string' && rec.title.trim()) || '任务步骤清单'
      const summaryLines: string[] = []
      if (typeof rec.explanation === 'string' && rec.explanation.trim()) {
        summaryLines.push(rec.explanation.trim())
      }
      if (Array.isArray(rec.steps)) {
        for (const step of rec.steps) {
          if (step && typeof step === 'object') {
            const s = step as { status?: unknown; text?: unknown }
            if (typeof s.text === 'string' && s.text.trim()) {
              const mark = s.status === 'completed' ? '✓' : s.status === 'running' ? '▶' : '○'
              summaryLines.push(`${mark} ${s.text.trim()}`)
            }
          }
        }
      }
      detail = summaryLines.length > 0 ? boundedText(summaryLines.join('\n'), 1500) : undefined
      break
    }
    case 'system_notice': {
      kind = 'status'
      title = '系统提示'
      detail = boundedText(rec.message, 1200)
      break
    }
    case 'error': {
      kind = 'status'
      title = '执行异常'
      const failure = rec.failure
      if (typeof failure === 'string') {
        detail = formatUserFacingExecutionError(failure)
      } else if (failure && typeof failure === 'object' && 'message' in failure) {
        detail = formatUserFacingExecutionError((failure as { message?: unknown }).message)
      }
      break
    }
    default:
      break
  }

  return {
    id: itemId,
    kind,
    title,
    ...(detail !== undefined ? { detail } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(filePaths !== undefined ? { filePaths } : {}),
    status: mappedStatus,
    startedAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  }
}

function stepsEqual(a: TaskExecutionStep | undefined, b: TaskExecutionStep): boolean {
  if (!a) return false
  return (
    a.status === b.status &&
    a.title === b.title &&
    a.detail === b.detail &&
    a.command === b.command &&
    a.exitCode === b.exitCode &&
    a.output === b.output &&
    JSON.stringify(a.filePaths ?? null) === JSON.stringify(b.filePaths ?? null)
  )
}

function mapRuntimeRequestToApproval(request: ConversationRuntimeRequest): TaskExecutionApproval {
  const payload = request.payload
  const options: TaskExecutionApproval['options'] = []
  let command: string | undefined

  if (payload.kind === 'approval') {
    for (const opt of payload.options) {
      options.push({
        optionId: opt.decision,
        name: opt.label,
        kind: opt.decision,
      })
    }
    if (payload.details?.trim()) {
      command = payload.details.trim()
    }
  } else {
    const firstQuestion = payload.questions[0]
    if (firstQuestion?.choices && firstQuestion.choices.length > 0) {
      for (const choice of firstQuestion.choices) {
        options.push({
          optionId: choice.value,
          name: choice.label,
          kind: 'user-input',
        })
      }
    }
    if (!options.some((opt) => opt.optionId === 'cancel')) {
      options.push({ optionId: 'cancel', name: '取消本次请求', kind: 'cancel' })
    }
    if (firstQuestion?.prompt) {
      command = firstQuestion.prompt
    }
  }

  if (options.length === 0) {
    options.push(
      { optionId: 'accept', name: '允许本次', kind: 'accept' },
      { optionId: 'acceptForSession', name: '本会话始终允许', kind: 'acceptForSession' },
      { optionId: 'decline', name: '拒绝', kind: 'decline' },
    )
  }

  const tool =
    payload.title.trim() ||
    (payload.kind === 'approval' && payload.requestKind ? payload.requestKind : request.kind)

  return {
    requestId: request.requestId,
    tool,
    command,
    options,
    createdAt: request.createdAt || new Date().toISOString(),
  }
}

function mapApprovalOptionToDecision(
  optionId: string,
  optionKind?: string,
): 'accept' | 'acceptForSession' | 'acceptAlways' | 'decline' | 'cancel' {
  const normalized = optionId.trim()
  if (
    normalized === 'accept' ||
    normalized === 'acceptForSession' ||
    normalized === 'acceptAlways' ||
    normalized === 'decline' ||
    normalized === 'cancel'
  ) {
    return normalized
  }
  const lower = `${normalized}:${optionKind ?? ''}`.toLowerCase()
  if (lower.includes('cancel')) return 'cancel'
  if (lower.includes('reject') || lower.includes('decline') || lower.includes('deny')) {
    return 'decline'
  }
  if (lower.includes('always')) return 'acceptAlways'
  if (lower.includes('session')) return 'acceptForSession'
  return 'accept'
}

interface CachedRuntimeRequestMeta {
  generation: number
  kind: 'approval' | 'user-input'
  firstQuestionId?: string
}

export class TaskExecutionOrchestrator {
  private readonly sessions = new Map<string, TaskExecutionSession>()
  private readonly pollers = new Map<string, SessionPoller>()
  private readonly requestMetaCache = new Map<string, Map<string, CachedRuntimeRequestMeta>>()
  private readonly runFailureCache = new Map<string, Map<string, string>>()
  private readonly pendingQueuedRequests = new Map<
    string,
    { req: TaskExecutionLaunchRequest; parentSessionId?: string }
  >()
  private readonly writeLocks = new Map<string, Promise<void>>()
  private readonly trustedRoots = new Map<string, string>()
  private drainingQueue = false
  private initialized = false
  private disposed = false

  private registerTrustedRoot(candidate?: string): string | null {
    const raw = candidate?.trim()
    if (!raw || raw === 'pending') return null
    try {
      const verified = checkedDirectory(raw)
      const key = pathKey(verified)
      if (!this.trustedRoots.has(key)) {
        this.trustedRoots.set(key, verified)
      }
      return verified
    } catch {
      return null
    }
  }

  listTrustedExecutionRoots(): string[] {
    this.ensureInitialized()
    for (const session of this.sessions.values()) {
      this.registerTrustedRoot(session.workspace.repoRoot)
      this.registerTrustedRoot(session.workspace.worktreePath)
    }
    return Array.from(this.trustedRoots.values())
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
    const direct = this.trustedRoots.get(targetKey)
    if (direct) return direct
    for (const session of this.sessions.values()) {
      this.registerTrustedRoot(session.workspace.repoRoot)
      this.registerTrustedRoot(session.workspace.worktreePath)
    }
    return this.trustedRoots.get(targetKey) ?? null
  }

  private getSessionsDir(): string {
    const dir = join(app.getPath('userData'), SESSIONS_DIRNAME)
    mkdirSync(dir, { recursive: true })
    return dir
  }

  private getSessionFilePath(sessionId: string): string {
    if (!SAFE_ID_PATTERN.test(sessionId)) {
      throw new Error(`非法会话 ID: ${sessionId}`)
    }
    return join(this.getSessionsDir(), `${sessionId}.json`)
  }

  private ensureInitialized(): void {
    if (this.initialized) return
    this.initialized = true

    const dir = this.getSessionsDir()
    const files = readdirSync(dir).filter((name) => name.endsWith('.json'))
    const now = new Date().toISOString()

    for (const fileName of files) {
      const fullPath = join(dir, fileName)
      try {
        const raw = readFileSync(fullPath, 'utf8')
        const parsed = taskExecutionSessionSchema.safeParse(JSON.parse(raw))
        if (!parsed.success) {
          try {
            unlinkSync(fullPath)
          } catch {
            // 忽略损坏或废弃格式脏文件清理异常
          }
          continue
        }
        let session = parsed.data
        this.registerTrustedRoot(session.workspace.repoRoot)
        this.registerTrustedRoot(session.workspace.worktreePath)
        if (
          session.status === 'running' ||
          session.status === 'preparing' ||
          session.status === 'queued'
        ) {
          session = {
            ...session,
            status: 'stopped',
            activeRunId: undefined,
            queueReason: undefined,
            updatedAt: now,
            finishedAt: session.finishedAt ?? now,
            steps: session.steps.map((step) =>
              step.status === 'running'
                ? { ...step, status: 'error', finishedAt: now }
                : step,
            ),
            error: session.error ?? '应用重启前任务仍在执行或排队，已安全收敛为已停止。',
          }
          this.writeSessionAtomic(session)
        }
        this.sessions.set(session.id, session)
      } catch {
        // 忽略损坏或临时未完成文件
      }
    }

    // 启动后台静默回收历史 `.trash` 及空工作树外壳目录（同时保留旧版 sessionId 目录名与新版 8 位短目录名）
    const activeDirNames = new Set<string>(this.sessions.keys())
    for (const session of this.sessions.values()) {
      if (session.workspace.worktreePath) {
        activeDirNames.add(basename(session.workspace.worktreePath))
      }
    }
    void pruneOrphanWorktreeDirs(activeDirNames).catch(() => undefined)
  }

  private writeSessionAtomic(session: TaskExecutionSession): void {
    const dest = this.getSessionFilePath(session.id)
    const tmp = `${dest}.tmp.${randomUUID().slice(0, 8)}`
    try {
      writeFileSync(tmp, JSON.stringify(session, null, 2), 'utf8')
      renameSync(tmp, dest)
    } catch (error) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp)
      } catch {
        // 忽略临时文件清理失败
      }
      throw error
    }
  }

  private emitEvent(event: TaskExecutionEvent): void {
    try {
      broadcastToWindows(ipcEvent.taskExecutionEvent, event)
    } catch {
      // 忽略无窗口或退出阶段广播错误
    }
  }

  private saveAndEmit(session: TaskExecutionSession): TaskExecutionSession {
    this.sessions.set(session.id, session)
    this.writeSessionAtomic(session)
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
    if (session.workspace.isolation === 'worktree' && session.workspace.worktreePath) {
      return session.workspace.worktreePath
    }
    return session.workspace.repoRoot
  }

  private async ensureDaemonReady(): Promise<void> {
    const started = await daemonManager.start()
    if (!started.ok) {
      throw new Error(started.error || '本地执行守护进程启动失败')
    }
  }

  private async resolveDefaultEngineCwd(repoRoot?: string): Promise<string> {
    const raw = repoRoot?.trim()
    if (raw) {
      return raw
    }
    const recent = getSettings().recentProjects[0]?.trim()
    if (recent && existsSync(recent)) {
      return recent
    }
    const userHome = process.env.USERPROFILE?.trim() || process.env.HOME?.trim()
    if (userHome && existsSync(userHome)) {
      return userHome
    }
    return process.cwd()
  }

  private engineChoicesCache = new Map<
    string,
    { readonly expiresAt: number; readonly choices: TaskExecutionEngineChoice[] }
  >()
  /** 仅在用户主动删除会话时记录：准备完成后回滚并销毁工作树与线程。 */
  private deletedDuringPreparation = new Set<string>()
  /** 用户在首轮准备期间点击「停止/打断」时记录：保留已就绪工作区但不自动发出或立即温和打断首轮回合。 */
  private stopRequestedDuringPreparation = new Set<string>()

  private async describeSingleDriverChoice(
    executionCwd: string,
    driver: { readonly instanceId: string; readonly driverKind?: string },
  ): Promise<TaskExecutionEngineChoice> {
    const driverKind = normalizeDriverKind(driver.driverKind || driver.instanceId)
    const descRes = await describeConversationDriver(
      executionCwd,
      { instanceId: driver.instanceId },
      () => !this.disposed,
    )

    let models: TaskExecutionEngineChoice['models'] = []
    let options: NonNullable<TaskExecutionEngineChoice['options']> = []
    let provisional = false
    let descSelectedModel: string | undefined
    let unavailableReason: string | undefined

    if (descRes.ok && 'descriptor' in descRes && descRes.descriptor) {
      provisional = Boolean(descRes.descriptor.provisional)
      models = descRes.descriptor.models.map((m) => ({
        id: m.id,
        displayName: m.displayName || m.id,
        isDefault: Boolean(m.isDefault),
      }))
      options = (descRes.descriptor.options ?? [])
        .filter((opt) => opt.choices.length > 0)
        .map((opt) => ({
          id: opt.id,
          label: opt.label,
          ...(opt.category ? { category: opt.category } : {}),
          ...(opt.modelId ? { modelId: opt.modelId } : {}),
          ...(opt.turnSelectable ? { turnSelectable: true } : {}),
          ...(typeof opt.current === 'string' && opt.current.trim() ? { current: opt.current } : {}),
          choices: opt.choices.map((c) => ({ value: c.value, label: c.label })),
        }))
      descSelectedModel = descRes.descriptor.selectedModel?.trim() || undefined
    } else if (!descRes.ok) {
      unavailableReason = formatUserFacingExecutionError(descRes, '当前执行引擎暂不可用')
    }

    if (models.length === 0 && (driverKind === 'codex' || driver.instanceId === 'codex')) {
      const modelsRes = await listConversationModels(executionCwd, () => !this.disposed)
      if (modelsRes.ok) {
        models = modelsRes.models.map((m) => ({
          id: m.id,
          displayName: m.displayName || m.id,
          isDefault: Boolean(m.isDefault),
        }))
      }
    }

    const settingsModel = getSettings().acp?.runtimeDefaults?.[driver.instanceId]?.modelId?.trim()
    const validIds = new Set(models.map((m) => m.id))
    const pickValid = (candidate?: string): string | undefined => {
      if (!candidate) return undefined
      if (provisional || validIds.size === 0) return candidate
      return validIds.has(candidate) ? candidate : undefined
    }

    const selectedModel =
      pickValid(settingsModel) ??
      pickValid(descSelectedModel) ??
      models.find((m) => m.isDefault)?.id ??
      models[0]?.id

    return {
      instanceId: driver.instanceId,
      driverKind,
      displayName: formatEngineDisplayName(driverKind, driver.instanceId),
      supportsManagedSandbox: driverKind === 'codex',
      ...(provisional ? { provisional: true } : {}),
      models,
      ...(options.length > 0 ? { options } : {}),
      ...(selectedModel ? { selectedModel } : {}),
      ...(unavailableReason ? { unavailableReason } : {}),
    }
  }

  private async discoverEngineChoices(
    executionCwd: string,
    options?: { readonly onlyInstanceId?: string; readonly bypassCache?: boolean },
  ): Promise<TaskExecutionEngineChoice[]> {
    const cacheKey = `${this.normalizeRepoKey(executionCwd)}::${options?.onlyInstanceId ?? '*'}`
    if (!options?.bypassCache) {
      const cached = this.engineChoicesCache.get(cacheKey)
      if (cached && cached.expiresAt > Date.now()) {
        return cached.choices
      }
      // 如果已有全量缓存，按需筛选单引擎直接 0ms 命中
      if (options?.onlyInstanceId) {
        const fullCached = this.engineChoicesCache.get(`${this.normalizeRepoKey(executionCwd)}::*`)
        if (fullCached && fullCached.expiresAt > Date.now()) {
          const hit = fullCached.choices.filter((c) => c.instanceId === options.onlyInstanceId)
          if (hit.length > 0) return hit
        }
      }
    }

    await this.ensureDaemonReady()
    const driversRes = await listConversationDrivers(executionCwd, () => !this.disposed)
    if (!driversRes.ok) {
      throw new Error(formatUserFacingExecutionError(driversRes, '查询可用对话引擎失败'))
    }

    const targetDrivers = options?.onlyInstanceId
      ? driversRes.drivers.filter((d) => d.instanceId === options.onlyInstanceId)
      : driversRes.drivers
    const effectiveDrivers = targetDrivers.length > 0 ? targetDrivers : driversRes.drivers

    // 全部目标驱动并行探测，彻底消除串行冷启动等待
    const choices = await Promise.all(
      effectiveDrivers.map((driver) => this.describeSingleDriverChoice(executionCwd, driver)),
    )

    if (choices.length > 0 && choices.some((c) => c.models.length > 0 && !c.provisional)) {
      this.engineChoicesCache.set(cacheKey, { expiresAt: Date.now() + 30_000, choices })
    }
    return choices
  }

  private async resolveEngine(
    executionCwd: string,
    req: TaskExecutionLaunchRequest,
    catalogRepoRoot?: string,
  ): Promise<TaskExecutionEngine> {
    const probeCwd = catalogRepoRoot || executionCwd
    const order = resolvePreferredInstanceOrder(req)
    const preferredInstanceId = req.instanceId?.trim() || order[0]

    // 快速直连路径：先仅探测目标引擎（如 Codex），不再拖累扫描全部无关引擎
    let choices = await this.discoverEngineChoices(probeCwd, {
      ...(preferredInstanceId ? { onlyInstanceId: preferredInstanceId } : {}),
    })
    let chosen =
      order
        .map((id) => choices.find((c) => c.instanceId === id && !c.unavailableReason))
        .find((c): c is NonNullable<typeof c> => Boolean(c)) ??
      choices.find((c) => !c.unavailableReason)

    if (!chosen && preferredInstanceId) {
      choices = await this.discoverEngineChoices(probeCwd)
      chosen =
        order
          .map((id) => choices.find((c) => c.instanceId === id))
          .find((c): c is NonNullable<typeof c> => Boolean(c)) ?? choices[0]
    } else if (!chosen) {
      chosen = choices[0]
    }

    if (!chosen) {
      throw new Error('当前未检测到可用的本地 Agent 驱动（Codex / Claude / Pi）')
    }

    const validIds = new Set(chosen.models.map((m) => m.id))
    const pickValid = (candidate?: string): string | undefined => {
      const trimmed = candidate?.trim()
      if (!trimmed) return undefined
      // 严禁用冷启动临时兜底清单（provisional）去否决用户显式选择或 Runtime 预设的真实模型
      if (chosen.provisional || validIds.size === 0) return trimmed
      return validIds.has(trimmed) ? trimmed : undefined
    }

    const settingsModel = getSettings().acp?.runtimeDefaults?.[chosen.instanceId]?.modelId?.trim()
    const model =
      pickValid(req.model) ??
      pickValid(settingsModel) ??
      pickValid(chosen.selectedModel) ??
      chosen.models.find((m) => m.isDefault)?.id ??
      chosen.models[0]?.id ??
      resolveFallbackModel(chosen.driverKind)

    const turnSelectableOptions = (chosen.options ?? []).filter(
      (opt) => opt.turnSelectable && (!opt.modelId || opt.modelId === model),
    )
    const resolvedModelOptions = (req.modelOptions ?? []).filter((item) => {
      if (turnSelectableOptions.length > 0) {
        return turnSelectableOptions.some(
          (opt) =>
            opt.id === item.id &&
            (typeof item.value !== 'string' || opt.choices.some((c) => c.value === item.value)),
        )
      }
      return Boolean(chosen.provisional && chosen.driverKind === 'codex' && item.id === 'reasoningEffort' && typeof item.value === 'string')
    })

    const runtimeMode = req.runtimeMode ?? DEFAULT_RUNTIME_MODE
    return {
      driverKind: chosen.driverKind,
      instanceId: chosen.instanceId,
      model,
      ...(resolvedModelOptions.length > 0 ? { modelOptions: resolvedModelOptions } : {}),
      supportsManagedSandbox: chosen.supportsManagedSandbox,
      runtimeMode,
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
        const result = await this.startPreparedSession(sessionId, entry.req, entry.parentSessionId)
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
  ): Promise<{ workspace: TaskExecutionWorkspace; baseSha?: string }> {
    const rawRepo = req.repoRoot?.trim()

    if (req.isolation === 'worktree') {
      if (!rawRepo) {
        throw new Error('选择 Worktree 隔离模式时，必须指定有效的 Git 代码仓库目录')
      }
      const inspection = await inspectRepository(rawRepo)
      if (!inspection.safeForWorktree) {
        // 非 Git 目录或尚无提交记录时安全降级为当前目录直接执行，不让一键派发中断
        let baselineTreeSha: string | undefined
        if (inspection.isGit) {
          const childRelPaths = (inspection.childRepos ?? []).map((child) => child.relPath)
          const captured = await captureWorkspaceBaselineTree(inspection.repoRoot, childRelPaths).catch(
            () => undefined,
          )
          baselineTreeSha = captured?.treeSha
        }
        return {
          workspace: {
            repoRoot: inspection.repoRoot,
            repoName: inspection.repoName,
            baseBranch: inspection.currentBranch,
            isolation: 'direct',
            dirtyAtStart: inspection.dirty,
          },
          baseSha: baselineTreeSha,
        }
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
          repoName: inspection.repoName,
          baseBranch: provisioned.baseBranch,
          isolation: 'worktree',
          worktreePath: provisioned.worktreePath,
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

    if (rawRepo) {
      const inspection = await inspectRepository(rawRepo)
      let baselineTreeSha: string | undefined
      if (inspection.isGit) {
        const childRelPaths = (inspection.childRepos ?? []).map((child) => child.relPath)
        const captured = await captureWorkspaceBaselineTree(inspection.repoRoot, childRelPaths)
        baselineTreeSha = captured.treeSha
      }
      return {
        workspace: {
          repoRoot: inspection.repoRoot,
          repoName: inspection.repoName,
          baseBranch: inspection.currentBranch,
          isolation: req.isolation,
          dirtyAtStart: inspection.dirty,
        },
        baseSha: baselineTreeSha,
      }
    }

    const fallbackRoot = join(
      app.getPath('userData'),
      FALLBACK_WORKSPACES_DIRNAME,
      sanitizeSafeKey(req.taskId),
    )
    mkdirSync(fallbackRoot, { recursive: true })
    return {
      workspace: {
        repoRoot: fallbackRoot,
        repoName: basename(fallbackRoot),
        isolation: req.isolation,
      },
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
    const reqMetaMap = this.requestMetaCache.get(next.id) ?? new Map<string, CachedRuntimeRequestMeta>()
    let approvalsChanged = false

    for (const req of snapshot.runtimeRequests) {
      reqMetaMap.set(req.requestId, {
        generation: req.generation > 0 ? req.generation : 1,
        kind: req.kind,
        firstQuestionId: req.payload.kind === 'user-input' ? req.payload.questions[0]?.id : undefined,
      })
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
    this.requestMetaCache.set(next.id, reqMetaMap)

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
    const reqMetaMap =
      this.requestMetaCache.get(next.id) ?? new Map<string, CachedRuntimeRequestMeta>()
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
          reqMetaMap.set(req.requestId, {
            generation: req.generation > 0 ? req.generation : 1,
            kind: req.kind,
            firstQuestionId:
              req.payload.kind === 'user-input' ? req.payload.questions[0]?.id : undefined,
          })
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

    this.requestMetaCache.set(next.id, reqMetaMap)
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
        this.sessions.set(sessionId, releasedSession)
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
      const candidate = repoRoot?.trim() || (await this.resolveDefaultEngineCwd())
      const inspection = await inspectRepository(candidate)
      return succeed(inspection)
    } catch (error) {
      return fail(formatUserFacingExecutionError(error, '检查代码仓库状态失败'))
    }
  }

  async listEngines(repoRoot?: string): Promise<TaskExecutionResult<TaskExecutionEngineChoice[]>> {
    try {
      const cwd = await this.resolveDefaultEngineCwd(repoRoot)
      const engines = await this.discoverEngineChoices(cwd)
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
      const inspection = await inspectRepository(picked.filePaths[0]!)
      this.registerTrustedRoot(inspection.repoRoot)
      return succeed(inspection)
    } catch (error) {
      return fail(formatUserFacingExecutionError(error, '选择代码仓库目录失败'))
    }
  }

  async launch(
    req: TaskExecutionLaunchRequest,
    parentSessionId?: string,
  ): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    const sessionId = randomUUID()
    const blocker = this.checkQueueBlocker(req)
    if (blocker) {
      const createdAt = new Date().toISOString()
      const rawRepo = req.repoRoot?.trim() || ''
      const fallbackDriver =
        req.preferredRuntimeKind === 'claude-code'
          ? 'claude'
          : req.preferredRuntimeKind === 'custom'
            ? 'pi'
            : 'codex'
      const queuedSession: TaskExecutionSession = {
        id: sessionId,
        workspaceKey: req.workspaceKey,
        spaceId: req.spaceId,
        taskId: req.taskId,
        taskCreatedAt: req.taskCreatedAt,
        executor: req.executor,
        intent: req.intent,
        status: 'queued',
        engine: {
          driverKind: fallbackDriver,
          instanceId: req.instanceId || fallbackDriver,
          model: req.model || 'pending',
          supportsManagedSandbox: fallbackDriver === 'codex',
          runtimeMode: req.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        },
        workspace: {
          repoRoot: rawRepo || 'pending',
          repoName: rawRepo ? basename(rawRepo) : '托管目录',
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
        messages: [],
        steps: [
          {
            id: `queue-${sessionId}`,
            kind: 'status',
            title: blocker,
            status: 'running',
            startedAt: createdAt,
          },
        ],
        approvals: [],
        parentSessionId,
        queueReason: blocker,
        maxConcurrency: req.maxConcurrency,
        createdAt,
        updatedAt: createdAt,
      }
      this.pendingQueuedRequests.set(sessionId, { req, parentSessionId })
      this.saveAndEmit(queuedSession)
      return succeed(queuedSession)
    }

    // 对齐 Cindy / Orca 秒开架构：同步创建 preparing 会话 (<5ms) 并立刻返回给前端切入工作台，后台并行完成 Worktree 与建线程
    const createdAt = new Date().toISOString()
    const rawRepo = req.repoRoot?.trim() || ''
    const fallbackDriver =
      req.instanceId === 'claude' || req.preferredRuntimeKind === 'claude-code'
        ? 'claude'
        : req.instanceId === 'pi' || req.preferredRuntimeKind === 'custom'
          ? 'pi'
          : 'codex'
    const preparingSession: TaskExecutionSession = {
      id: sessionId,
      workspaceKey: req.workspaceKey,
      spaceId: req.spaceId,
      taskId: req.taskId,
      taskCreatedAt: req.taskCreatedAt,
      executor: req.executor,
      intent: req.intent,
      status: 'preparing',
      engine: {
        driverKind: fallbackDriver,
        instanceId: req.instanceId || fallbackDriver,
        model: req.model || '自动选择',
        ...(req.modelOptions?.length ? { modelOptions: req.modelOptions } : {}),
        supportsManagedSandbox: fallbackDriver === 'codex',
        runtimeMode: req.runtimeMode ?? DEFAULT_RUNTIME_MODE,
      },
      workspace: {
        repoRoot: rawRepo || 'pending',
        repoName: rawRepo ? basename(rawRepo) : '托管目录',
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
          title:
            req.isolation === 'worktree'
              ? '正在并行创建隔离工作树并连接执行引擎…'
              : '正在检查工作目录并连接执行引擎…',
          status: 'running',
          startedAt: createdAt,
        },
      ],
      approvals: [],
      parentSessionId,
      maxConcurrency: req.maxConcurrency,
      createdAt,
      updatedAt: createdAt,
    }
    this.saveAndEmit(preparingSession)
    void this.startPreparedSession(sessionId, req, parentSessionId)
    return succeed(preparingSession)
  }

  private async startPreparedSession(
    sessionId: string,
    req: TaskExecutionLaunchRequest,
    parentSessionId?: string,
  ): Promise<TaskExecutionResult<TaskExecutionSession>> {
    const createdAt = this.sessions.get(sessionId)?.createdAt ?? new Date().toISOString()

    let provisionedWorktreePath: string | undefined
    let provisionedChildWorktrees: TaskExecutionWorkspace['childWorktrees']
    let nonGitParent = false
    let workspaceRepoRoot: string | undefined

    try {
      // 并行准备工作区（含并行子仓 Worktree）与目标引擎探测，端到端耗时减半
      const engineProbeCwd = req.repoRoot?.trim() || (await this.resolveDefaultEngineCwd())
      const [{ workspace, baseSha }, engine] = await Promise.all([
        this.prepareWorkspace(sessionId, req),
        this.resolveEngine(engineProbeCwd, req, req.repoRoot?.trim() || undefined),
      ])
      workspaceRepoRoot = workspace.repoRoot
      nonGitParent = isNonGitParent(workspace)
      provisionedWorktreePath =
        workspace.isolation === 'worktree' ? workspace.worktreePath : undefined
      provisionedChildWorktrees =
        workspace.isolation === 'worktree' ? workspace.childWorktrees : undefined

      // 若用户在准备期间主动删除会话，立即原子回滚已建 Worktree
      if (this.deletedDuringPreparation.has(sessionId) || !this.sessions.has(sessionId)) {
        this.deletedDuringPreparation.delete(sessionId)
        this.stopRequestedDuringPreparation.delete(sessionId)
        if (provisionedWorktreePath && workspaceRepoRoot) {
          await removeWorktree(
            workspaceRepoRoot,
            provisionedWorktreePath,
            true,
            provisionedChildWorktrees,
            nonGitParent,
          ).catch(() => undefined)
        }
        return fail('已取消任务启动', 'CANCELLED')
      }

      const executionCwd = provisionedWorktreePath ?? workspace.repoRoot
      this.registerTrustedRoot(workspace.repoRoot)
      this.registerTrustedRoot(executionCwd)
      for (const child of workspace.childWorktrees ?? []) {
        this.registerTrustedRoot(child.worktreePath)
      }
      const runtimeMode = engine.runtimeMode ?? req.runtimeMode ?? DEFAULT_RUNTIME_MODE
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
          parentSessionId,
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
        parentSessionId,
        queueReason: undefined,
        maxConcurrency: req.maxConcurrency,
        createdAt,
        updatedAt: workspaceReadyAt,
      }

      this.saveAndEmit(initialSession)

      const interactionMode =
        req.intent === 'plan' || req.isolation === 'readonly' ? 'plan' : 'default'
      const agentTags = this.extractAgentTags(req)
      const originTags = this.extractOriginTags(req)
      const botOwnerTags = req.delegatedByBot
        ? encodeConversationBotOwnerTags(req.delegatedByBot.botName)
        : []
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
          runtimeMode,
          interactionMode,
          tags: [
            'crux-task-execution',
            `task:${req.taskId}`,
            ...agentTags,
            ...originTags,
            ...botOwnerTags,
          ],
        },
        () => !this.disposed,
      )

      if (!threadRes.ok) {
        if (this.deletedDuringPreparation.has(sessionId) || !this.sessions.has(sessionId)) {
          this.deletedDuringPreparation.delete(sessionId)
          this.stopRequestedDuringPreparation.delete(sessionId)
          if (provisionedWorktreePath && workspaceRepoRoot) {
            await removeWorktree(workspaceRepoRoot, provisionedWorktreePath, true, provisionedChildWorktrees, nonGitParent).catch(() => undefined)
          }
          return fail('已取消任务启动', 'CANCELLED')
        }
        const failedAt = new Date().toISOString()
        const translatedError = formatUserFacingExecutionError(threadRes, '创建执行线程失败')
        this.saveAndEmit({
          ...initialSession,
          status: 'failed',
          error: translatedError,
          updatedAt: failedAt,
          finishedAt: failedAt,
        })
        void this.drainQueuedSessions()
        return fail(translatedError, threadRes.code)
      }

      if (this.deletedDuringPreparation.has(sessionId) || !this.sessions.has(sessionId)) {
        this.deletedDuringPreparation.delete(sessionId)
        this.stopRequestedDuringPreparation.delete(sessionId)
        await applyConversationCommand(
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
        ).catch(() => undefined)
        if (provisionedWorktreePath && workspaceRepoRoot) {
          await removeWorktree(workspaceRepoRoot, provisionedWorktreePath, true, provisionedChildWorktrees, nonGitParent).catch(() => undefined)
        }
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
      if (provisionedWorktreePath && workspaceRepoRoot) {
        try {
          await removeWorktree(
            workspaceRepoRoot,
            provisionedWorktreePath,
            true,
            provisionedChildWorktrees,
            nonGitParent,
          )
        } catch {
          // 忽略失败清理异常
        }
      }
      const existing = this.sessions.get(sessionId)
      const translated = formatUserFacingExecutionError(error, '启动任务执行会话失败')
      if (existing && (existing.status === 'preparing' || existing.status === 'queued')) {
        const failedAt = new Date().toISOString()
        this.saveAndEmit({
          ...existing,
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

  async steer(input: TaskExecutionSteerInput): Promise<TaskExecutionResult<TaskExecutionSession>> {
    this.ensureInitialized()
    return this.withSessionLock(input.sessionId, async () => {
      try {
        const session = this.sessions.get(input.sessionId)
        if (!session) {
          return fail('未找到对应的任务执行会话', 'NOT_FOUND')
        }
        const executionCwd = this.executionCwdFor(session)

        // 若用户在准备期打断了首轮自动发送，此时工作树已就绪但尚未建线程：直接以用户当前输入作为干净首轮建线程
        if (!session.threadId) {
          if (session.status === 'preparing' || session.workspace.repoRoot === 'pending') {
            return fail('工作区仍在准备中，请稍候片刻后再发送指令')
          }
          const now = new Date().toISOString()
          const messageId = randomUUID()
          const snapshot = session.brief.contextSnapshot
          const runtimeMode = session.engine.runtimeMode ?? DEFAULT_RUNTIME_MODE
          const interactionMode =
            session.intent === 'plan' || session.workspace.isolation === 'readonly' ? 'plan' : 'default'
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
              runtimeMode,
              interactionMode,
              tags: ['crux-task-execution', `task:${session.taskId}`, ...agentTags, ...originTags],
            },
            () => !this.disposed,
          )
          if (!threadRes.ok) {
            return fail(formatUserFacingExecutionError(threadRes, '启动执行线程失败'), threadRes.code)
          }
          const nextSession = this.saveAndEmit({
            ...session,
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
          () => !this.disposed,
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

        const targetApproval = session.approvals[approvalIdx]!
        if (targetApproval.resolvedAt) {
          return succeed(session)
        }

        const chosenOption = targetApproval.options.find((opt) => opt.optionId === input.optionId)
        const meta = this.requestMetaCache.get(session.id)?.get(input.requestId)
        const generation = meta?.generation && meta.generation > 0 ? meta.generation : 1
        const executionCwd = this.executionCwdFor(session)

        let command: ConversationThreadCommand
        if (meta?.kind === 'user-input' && meta.firstQuestionId && input.optionId !== 'cancel' && input.optionId !== 'decline') {
          command = {
            type: 'runtime-request.respond',
            commandId: randomUUID(),
            threadId: session.threadId,
            requestId: input.requestId,
            generation,
            answers: {
              [meta.firstQuestionId]: chosenOption?.name ?? input.optionId,
            },
          }
        } else {
          const decision = mapApprovalOptionToDecision(input.optionId, chosenOption?.kind)
          command = {
            type: 'runtime-request.respond',
            commandId: randomUUID(),
            threadId: session.threadId,
            requestId: input.requestId,
            generation,
            decision,
          }
        }

        const res = await applyConversationCommand(
          executionCwd,
          { command },
          () => !this.disposed,
        )
        if (!res.ok) {
          return fail(formatUserFacingExecutionError(res, '提交审批决策失败'), res.code)
        }

        const now = new Date().toISOString()
        const updatedApprovals = session.approvals.slice()
        updatedApprovals[approvalIdx] = {
          ...targetApproval,
          resolvedOptionId: input.optionId,
          resolvedOptionName: chosenOption?.name ?? input.optionId,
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
    return this.withSessionLock(sessionId, async () => {
      try {
        const session = this.sessions.get(sessionId)
        if (!session) {
          return fail('未找到对应的任务执行会话', 'NOT_FOUND')
        }

        this.pendingQueuedRequests.delete(sessionId)
        this.stopPoller(sessionId)
        const executionCwd = this.executionCwdFor(session)

        if (session.status === 'queued' || (session.status === 'preparing' && !session.threadId)) {
          // 标记「停止首轮」而非删除会话：后台准备完成后将保留就绪工作区并停在 stopped，方便用户直接发自己的指令
          this.stopRequestedDuringPreparation.add(sessionId)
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
            await applyConversationCommand(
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
      }
    })
  }

  async handToBot(
    input: TaskExecutionHandToBotInput,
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

        const executionCwd = this.executionCwdFor(session)
        const botSnapshot = await callBotDaemon(BOT_DAEMON.assistantSnapshot, {})
        const botId = input.botId?.trim() || botSnapshot.profile.botId
        const botName = input.botName?.trim() || botSnapshot.profile.name
        const rawObjective =
          input.objective?.trim() ||
          `继续推进任务「${session.brief.taskTitle}」（模式: ${session.intent}），遇到高风险审批或交付关键点时暂停交还人工确认。`
        const objective = rawObjective.slice(0, 4000)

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

        const executionCwd = this.executionCwdFor(session)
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

        const executionCwd = this.executionCwdFor(session)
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

        const executionCwd = this.executionCwdFor(session)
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
            return fail('当前打开的 Crux 工作区与会话所属工作区不一致，请切回原工作区后再同步结果')
          }

          const { snapshot, context } = await cruxWorkspaceSnapshot()
          const taskExists = snapshot.tasks.some(
            (task) => task.id === session.taskId && task.spaceId === session.spaceId,
          )
          if (!taskExists) {
            return fail('在当前 Crux 工作区中未找到对应任务，无法写入评论进展', 'NOT_FOUND')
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
    try {
      const parent = this.sessions.get(sessionId)
      if (!parent) {
        return fail('未找到对应的任务执行会话', 'NOT_FOUND')
      }
      if (isActiveTaskExecutionStatus(parent.status)) {
        return fail('原执行会话仍在运行中，请等待本轮停稳后再发起独立审查')
      }

      const executionCwd = this.executionCwdFor(parent)
      const collected = await collectDelivery(
        executionCwd,
        parent.delivery?.baseSha,
        parent.workspace.isolation !== 'worktree',
        parent.workspace.childWorktrees,
      )
      const hasAssistantOutput = parent.messages.some(
        (m) => m.role === 'assistant' && m.text.trim().length > 0,
      )
      if (collected.files.length === 0 && !hasAssistantOutput) {
        return fail('当前执行未产生代码改动或方案输出，暂无可独立审查的内容')
      }

      const parentExecutorName =
        parent.executor.kind === 'defined_agent'
          ? parent.executor.agentName
          : parent.executor.crewName

      const reviewContext: TaskExecutionReviewContext = {
        parentSessionId: parent.id,
        parentExecutorName,
        files: collected.files.map((f) => ({
          path: f.path,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
        })),
        checks: (parent.delivery?.checks ?? []).map((c) => ({
          command: c.command,
          passed: c.passed,
          exitCode: c.exitCode,
        })),
      }

      const childReq: TaskExecutionLaunchRequest = {
        workspaceKey: parent.workspaceKey,
        spaceId: parent.spaceId,
        taskId: parent.taskId,
        taskCreatedAt: parent.taskCreatedAt,
        taskTitle: `[独立审查] ${parent.brief.taskTitle}`,
        acceptanceCriteria: parent.brief.acceptanceCriteria,
        confirmedNotes: parent.brief.confirmedNotes,
        pinnedMaterials: parent.brief.pinnedMaterials,
        matchedRuleTitles: parent.brief.matchedRuleTitles,
        executor: parent.executor,
        intent: 'review',
        isolation: 'readonly',
        repoRoot: executionCwd,
        baseBranch: parent.workspace.worktreeBranch ?? parent.workspace.baseBranch,
        instanceId: parent.engine.instanceId,
        model: parent.engine.model,
        ...(parent.engine.modelOptions?.length ? { modelOptions: parent.engine.modelOptions } : {}),
        runtimeMode: parent.engine.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        reviewContext,
        externalRef: parent.externalRef,
      }

      const launched = await this.launch(childReq, parent.id)
      if (!launched.ok) {
        return launched
      }

      await this.withSessionLock(parent.id, async () => {
        const latestParent = this.sessions.get(parent.id)
        if (!latestParent) return
        const now = new Date().toISOString()
        this.saveAndEmit({
          ...latestParent,
          delivery: {
            ...latestParent.delivery,
            baseSha: latestParent.delivery?.baseSha ?? collected.baseSha,
            files: collected.files,
            checks: latestParent.delivery?.checks ?? [],
            artifacts: collected.artifacts,
            reviewSessionId: launched.data.id,
          },
          updatedAt: now,
        })
      })

      return launched
    } catch (error) {
      return fail(formatUserFacingExecutionError(error, '发起独立审查会话失败'))
    }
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

  private orphanCheckInFlight = new Set<string>()
  private lastOrphanReconcileAt = 0

  private verifyAndPruneOrphanSession(session: TaskExecutionSession): void {
    if (!session.threadId) return
    if (isActiveTaskExecutionStatus(session.status)) return
    if (this.orphanCheckInFlight.has(session.id)) return
    const cwd = this.executionCwdFor(session)
    try {
      checkedDirectory(cwd)
    } catch {
      // 工作树目录已经不存在：直接清理孤儿记录
      this.orphanCheckInFlight.add(session.id)
      void this.remove(session.id, {
        skipThreadDelete: true,
        detachIfDirty: true,
      }).finally(() => this.orphanCheckInFlight.delete(session.id))
      return
    }
    this.orphanCheckInFlight.add(session.id)
    const threadId = session.threadId
    const sessionId = session.id
    void readConversationThread(cwd, threadId, () => !this.disposed)
      .then(async (res) => {
        // 归档线程 readConversationThread 依然返回 ok: true；守护进程重启瞬断返回 E_UNAVAILABLE，
        // 仅明确 E_NOT_FOUND 时才判定线程已被彻底删除，避免任何误删。
        if (!res.ok && res.code === 'E_NOT_FOUND') {
          await this.remove(sessionId, {
            skipThreadDelete: true,
            detachIfDirty: true,
          })
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.orphanCheckInFlight.delete(sessionId)
      })
  }

  /**
   * 启动/拉列表时的低频孤儿会话自愈：无需依赖打开对话页，只要读取任务列表就会在后台核对已删线程。
   */
  reconcileOrphanSessions(force = false): void {
    this.ensureInitialized()
    const now = Date.now()
    if (!force && now - this.lastOrphanReconcileAt < 15_000) return
    this.lastOrphanReconcileAt = now
    for (const session of Array.from(this.sessions.values())) {
      this.verifyAndPruneOrphanSession(session)
    }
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
    for (const session of Array.from(this.sessions.values())) {
      if (!session.threadId) continue
      if (isActiveTaskExecutionStatus(session.status)) continue
      if (liveThreadIds.has(session.threadId)) continue
      const cwd = this.executionCwdFor(session)
      try {
        const cwdKey = pathKey(checkedDirectory(cwd))
        if (!succeededRootKeys.has(cwdKey)) continue
      } catch {
        // 目录已消失，交由 verifyAndPruneOrphanSession 直接清理
      }
      this.verifyAndPruneOrphanSession(session)
    }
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
    this.ensureInitialized()
    const force = options?.force === true
    const skipThreadDelete = options?.skipThreadDelete === true
    const detachIfDirty = options?.detachIfDirty === true
    return this.withSessionLock(sessionId, async () => {
      try {
        const session = this.sessions.get(sessionId)
        if (!session) {
          // 幂等删除：若会话已先被后台自愈或另一入口清理，直接广播移除并返回成功
          this.emitEvent({ type: 'session_removed', sessionId })
          return succeed({ sessionId })
        }

        const hasWorktree =
          session.workspace.isolation === 'worktree' && Boolean(session.workspace.worktreePath)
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

        // 铁律（参照 Cindy sessionRemovalRecycle）：先停运行并删除 Daemon 线程，释放 Windows 工作树目录句柄锁，再删 Worktree 目录！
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

        this.pendingQueuedRequests.delete(sessionId)
        this.deletedDuringPreparation.add(sessionId)
        this.stopRequestedDuringPreparation.delete(sessionId)
        this.stopPoller(sessionId)
        this.sessions.delete(sessionId)
        this.requestMetaCache.delete(sessionId)
        this.runFailureCache.delete(sessionId)

        const filePath = this.getSessionFilePath(sessionId)
        if (existsSync(filePath)) {
          unlinkSync(filePath)
        }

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

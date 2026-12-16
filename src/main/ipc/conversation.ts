import { profileRoot } from '../platform/storage-paths'
import { app, dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import { workspaceGrantSchema } from '../../shared/daemon/identity'
import { desktopConversationTaskFields, runtimeBodies } from '../../shared/daemon-runtime'
import { ipcInvoke } from '../../shared/ipc-channels'
import { ipcFail, IpcErrorCode, noProject, type IpcFail } from '../../shared/ipc-errors'
import { modelSelectionIdSchema } from '../../shared/model-selection'
import type { ConversationAggregatedThread } from '../../shared/conversation/agent-binding'
import type { ConversationAggregatedSearchMatch } from '../../shared/conversation/desktop'
import { ConversationAttachmentBytesInputSchema } from '../../shared/conversation/attachments'
import { conversationKnowledgeReferenceSchema } from '../../shared/conversation/knowledge-reference'
import { conversationTaskLocatorSchema, sameConversationTaskLocator, type ConversationTaskLocator } from '../../shared/conversation/task-scope'
import type { NativeConversationTask } from '../../shared/conversation/task-native'
import { DaemonError } from '../platform/errors'
import { getProjectGeneration, getProjectRoot } from '../state'
import { getSettings } from '../services/store'
import {
  createConversationThread, describeConversationDriver, listConversationDrivers, listConversationModels,
  listConversationThreads, readConversationCommand, readConversationEventDelta, readConversationEvents, readConversationHistory,
  readConversationThread, readConversationThreadCommand, listConversationAttachments, readConversationAttachment,
  readConversationTaskScope, releaseConversationAttachment, readConversationCheckpointDiff, searchConversationThreads, stageConversationAttachment,
} from '../services/daemon-client/conversation'
import { readHostConversationAttachmentFile } from '../services/conversation/attachments'
import { readConversationUsageLimits } from '../services/conversation/providers/usage-limits'
import { captureDesktopConversationTask, conversationTaskDirectoryName } from '../services/conversation/task-scope'
import { checkedDirectory, directoryIdentity, ownedDirectory, pathKey } from '../services/private-conversations/files'
import { getTaskExecutionOrchestrator } from '../services/task-execution/orchestrator'
import { cruxAutomationRuntime } from '../services/crux/automation-runtime'
import { captureAppWindowDocument } from '../services/window-navigation'
import { registerProjectWorkbenchIpc } from './project-workbench'
import { registerModelCollaborationIpc } from './model-collaboration'
import { openArtifactService } from '../services/open-artifact/service'
import { parseArtifactsSlashCommand } from '../services/open-artifact/intent'
import { personalPreferenceScope } from '../services/conversation/personal-preferences'
import { cruxStableWorkspaceGeneration, cruxWorkspaceStatus } from '../services/crux/connection-service'
import type { PersonalPreferenceSend } from '../../shared/conversation/preferences'
import { handle } from './registry'
import { losesConversationReadAccess, registerConversationObservations } from './conversation-observation'

const rootSchema = workspaceGrantSchema.shape.root.regex(/^[^\u0000-\u001f\u007f]+$/u)
const createBody = runtimeBodies['runtime.conversationCreate'].omit({ knowledgePageId: true, artifactMcp: true, personalPreferences: true })
const createSchema = createBody.extend({
  ...desktopConversationTaskFields,
  cwd: rootSchema,
  model: modelSelectionIdSchema.refine(value => value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value)),
  instanceId: createBody.shape.instanceId.regex(/^[\w.-]+$/)
})
const threadIdSchema = runtimeBodies['runtime.conversationRead'].shape.threadId.regex(/^[\w.-]+$/)
const commandIdSchema = runtimeBodies['runtime.conversationCommand'].shape.commandId
const desktopTaskScope = { cwd: rootSchema, ...desktopConversationTaskFields }
const eventsSchema = runtimeBodies['runtime.conversationEvents'].extend({ ...desktopTaskScope, threadId: threadIdSchema })
const applySchema = runtimeBodies['runtime.conversationApply'].omit({ knowledgePageId: true, artifactMcp: true, personalPreferences: true }).extend(desktopTaskScope)
const threadCommandSchema = runtimeBodies['runtime.conversationThreadCommand'].extend(desktopTaskScope)
const deltaSchema = runtimeBodies['runtime.conversationEventDelta'].omit({ observe: true }).extend(desktopTaskScope)
const historySchema = runtimeBodies['runtime.conversationHistory'].extend(desktopTaskScope)
const listSchema = runtimeBodies['runtime.conversationList'].extend(desktopConversationTaskFields)
const listAllSchema = z.object({ archived: z.boolean().optional(), query: z.string().trim().max(160).optional() }).strict()
const searchSchema = runtimeBodies['runtime.conversationSearch'].extend(desktopConversationTaskFields)
const checkpointDiffSchema = runtimeBodies['runtime.conversationCheckpointDiff'].extend(desktopTaskScope)
const searchAllSchema = z.object({
  query: z.string().trim().min(1).max(160),
  archived: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict()
const recentMetadataCommands = new Set([
  'thread.pin', 'thread.archive', 'thread.rename', 'thread.delete',
  'thread.visit', 'thread.mark-unread', 'thread.tag.set', 'thread.snooze', 'thread.title.regenerate',
])
const MAX_RECENT_AGGREGATE_ROOTS = 24
const MAX_AGGREGATED_THREADS = 150

function isInsideTaskWorkspace(userData: string, candidate: string): boolean {
  const taskRoot = pathKey(join(userData, conversationTaskDirectoryName))
  const rel = relative(taskRoot, pathKey(candidate))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function findRegisteredRecentProject(userData: string, requestedRoot: string): string | null {
  const requestedKey = pathKey(requestedRoot)
  const recents = getSettings().recentProjects ?? []
  for (const recent of recents) {
    if (!recent || isInsideTaskWorkspace(userData, recent)) continue
    try {
      const checked = checkedDirectory(recent)
      if (pathKey(recent) === requestedKey || pathKey(checked) === requestedKey) return checked
    } catch {
      continue
    }
  }
  if (!isInsideTaskWorkspace(userData, requestedRoot)) {
    const trusted = getTaskExecutionOrchestrator().findTrustedExecutionRoot(requestedRoot)
    if (trusted) return trusted
    const automationRoot = cruxAutomationRuntime.findTrustedAutomationRoot(requestedRoot)
    if (automationRoot) return automationRoot
  }
  return null
}

function threadTimestampMs(value: unknown): number {
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  if (value && typeof value === 'object' && 'epochMilliseconds' in value) {
    const ms = Number((value as { epochMilliseconds: unknown }).epochMilliseconds)
    return Number.isFinite(ms) ? ms : 0
  }
  return 0
}
const describeDriverSchema = runtimeBodies['runtime.conversationDescribeDriver'].extend(desktopTaskScope)
const attachmentTarget = runtimeBodies['runtime.conversationAttachmentList'].extend(desktopTaskScope)
const attachmentStage = z.union([
  attachmentTarget.extend(ConversationAttachmentBytesInputSchema.shape),
  attachmentTarget.extend({ knowledge: conversationKnowledgeReferenceSchema }),
])
const attachmentRelease = runtimeBodies['runtime.conversationAttachmentRelease'].extend(desktopTaskScope)
const attachmentRead = runtimeBodies['runtime.conversationAttachmentRead'].extend(desktopTaskScope)
const workDirectoryName = 'conversation-v2-workspace'
/** Only plain Work conversations may attach this trusted per-send identity. */
async function personalPreferenceOwner(scope: ConversationScope, cwd: string): Promise<PersonalPreferenceSend | undefined> {
  const profile = profileRoot(app)
  if (scope.isProject || scope.task || pathKey(cwd) !== pathKey(join(profile, workDirectoryName))) return
  try {
    const generation = cruxStableWorkspaceGeneration()
    const context = await cruxWorkspaceStatus()
    if (!scope.isCurrent() || generation !== cruxStableWorkspaceGeneration()) return
    return { scope: personalPreferenceScope(profile, context), connectionId: context.connectionId }
  } catch { /* The original Work message remains usable when its optional preferences cannot be read. */ }
}

type ConversationScope = {
  root: string
  isProject: boolean
  canObserve: boolean
  matchesRoot: (value: unknown) => boolean
  isCurrent: () => boolean
  task?: NativeConversationTask
  knowledgePage?: { id: string; generation: number; isCurrent: () => boolean }
}

type DesktopTaskGrant = {
  task: NativeConversationTask
  root: string
  identity: string
  isCurrent: () => boolean
}

const taskGrants = new WeakMap<BrowserWindow, Map<string, DesktopTaskGrant>>()
const knowledgePages = new WeakMap<BrowserWindow, NonNullable<ConversationScope['knowledgePage']>>()

function rememberTaskGrant(window: BrowserWindow, grant: DesktopTaskGrant, scopeKey: string): void {
  let grants = taskGrants.get(window)
  if (!grants) {
    grants = new Map()
    taskGrants.set(window, grants)
  }
  grants.set(scopeKey, grant)
  if (grants.size > 64) {
    const oldest = grants.keys().next().value
    if (oldest) grants.delete(oldest)
  }
}

function withTask<T extends { task?: ConversationTaskLocator }>(scope: ConversationScope, input: T): Omit<T, 'task'> & { task?: NativeConversationTask } {
  const { task: _locator, ...body } = input
  return { ...body, ...(scope.task && { task: scope.task }) }
}

const taskScopeFailure = (error: unknown): IpcFail => {
  const code = error instanceof DaemonError ? Object.values(IpcErrorCode).find(value => value === error.code) : undefined
  return ipcFail(code ?? IpcErrorCode.Unavailable, error instanceof DaemonError ? error.message : '无法核实原团队任务。', { outcome: 'not-admitted' })
}

function captureScope(
  window: BrowserWindow | null,
  event: IpcMainInvokeEvent,
  getMain: () => BrowserWindow | null,
  requestedRoot: unknown,
  requestedTask: unknown,
  allowRecentPersonal = false,
): ConversationScope | IpcFail {
  const isDocumentCurrent = window && captureAppWindowDocument(window, event)
  if (!isDocumentCurrent) return ipcFail(IpcErrorCode.Denied, '请从应用主页面访问会话。', { outcome: 'not-admitted' })
  const userData = profileRoot(app)
  const managed = join(userData, workDirectoryName)
  const requested = rootSchema.safeParse(requestedRoot)
  const task = conversationTaskLocatorSchema.optional().safeParse(requestedTask)
  if (!requested.success) {
    const issue = requested.error.issues[0]
    return ipcFail(IpcErrorCode.InvalidArg, `会话请求参数无效（cwd: ${issue?.message ?? '格式错误'}）。`, { outcome: 'not-admitted' })
  }
  if (!task.success) {
    const issue = task.error.issues[0]
    const field = `task${issue?.path?.length ? `.${issue.path.join('.')}` : ''}`
    return ipcFail(IpcErrorCode.InvalidArg, `会话请求参数无效（${field}: ${issue?.message ?? '格式错误'}）。`, { outcome: 'not-admitted' })
  }
  const sameDocument = (): boolean => getMain() === window && isDocumentCurrent() && profileRoot(app) === userData
  const isWork = pathKey(requested.data) === pathKey(managed)
  const generation = getProjectGeneration()
  const activeProjectRoot = getProjectRoot()
  let selected = isWork ? managed : activeProjectRoot
  let isRecentProject = false
  let taskGrant: DesktopTaskGrant | undefined
  if (task.data) {
    taskGrant = window && task.data.scopeKey ? taskGrants.get(window)?.get(task.data.scopeKey) : undefined
    if (!taskGrant || !taskGrant.isCurrent() || !sameConversationTaskLocator(taskGrant.task.locator, task.data)
        || pathKey(taskGrant.root) !== pathKey(requested.data)) {
      return ipcFail(IpcErrorCode.Conflict, '任务或原工程目录发生了变化。', { outcome: 'not-admitted' })
    }
    selected = taskGrant.root
  } else if (!isWork && allowRecentPersonal && (!selected || pathKey(selected) !== pathKey(requested.data))) {
    const matchedRecent = findRegisteredRecentProject(userData, requested.data)
    if (matchedRecent) {
      selected = matchedRecent
      isRecentProject = true
    }
  }
  if (!selected) return noProject()
  try {
    const root = rootSchema.parse(checkedDirectory(rootSchema.parse(selected)))
    const identity = directoryIdentity(selected)
    if (taskGrant && identity !== taskGrant.identity) {
      return ipcFail(IpcErrorCode.Conflict, '任务工作目录的物理身份发生了变化。', { outcome: 'not-admitted' })
    }
    const isCurrent = (): boolean => {
      if (!sameDocument()) return false
      if (!task.data && !isWork && !isRecentProject && (getProjectRoot() !== selected || getProjectGeneration() !== generation)) return false
      try { return (taskGrant?.isCurrent() ?? true) && directoryIdentity(selected) === identity } catch { return false }
    }
    const isProject = !isWork && !taskGrant && !isRecentProject && pathKey(root) !== pathKey(managed)
    let knowledgePage: ConversationScope['knowledgePage']
    if (window && isProject && [selected, root].some(candidate => pathKey(candidate) === pathKey(requested.data))) {
      knowledgePage = knowledgePages.get(window)
      if (!knowledgePage?.isCurrent()) {
        knowledgePage = { id: randomUUID(), generation, isCurrent }
        knowledgePages.set(window, knowledgePage)
      }
    }
    return {
      root,
      isProject,
      canObserve: !taskGrant && (isWork || isProject),
      matchesRoot: value => {
        const parsed = rootSchema.safeParse(value)
        return parsed.success && [selected, root].some(candidate => pathKey(candidate) === pathKey(parsed.data))
      },
      isCurrent,
      task: taskGrant?.task,
      knowledgePage,
    }
  } catch {
    return ipcFail(IpcErrorCode.Conflict, '原工程目录无法核实，请重新选择工程。', { outcome: 'not-admitted' })
  }
}

async function inScope<T extends { ok: boolean }>(scope: ConversationScope, request: () => Promise<T>, commandId?: string): Promise<T | IpcFail> {
  const changed = (): IpcFail => ipcFail(IpcErrorCode.Conflict, '页面或工程已变化，请重新加载会话。', commandId ? { commandId, outcome: 'not-admitted' } : undefined)
  if (!scope.isCurrent()) return changed()
  const result = await request()
  if (scope.isCurrent()) return result
  if (!commandId || (!result.ok && 'outcome' in result && result.outcome === 'not-admitted')) return changed()
  return ipcFail(IpcErrorCode.Conflict, '页面或工程已变化，请回到原工程按原命令核对发送结果。', { commandId, outcome: 'unknown' })
}

export function registerConversationIpc(getMain: () => BrowserWindow | null): void {
  registerModelCollaborationIpc(getMain, (event, cwd) => captureScope(getMain(), event, getMain, cwd, undefined, true))
  const readWithObservation = registerConversationObservations(getMain)
  registerProjectWorkbenchIpc(getMain, (event, cwd, task) => captureScope(getMain(), event, getMain, cwd, task))
  handle(ipcInvoke.conversation.workRoot, (event, ...args: unknown[]) => {
    const window = getMain()
    if (!window || !captureAppWindowDocument(window, event)) return ipcFail(IpcErrorCode.Denied, '请从应用主页面访问会话。')
    if (args.length) return ipcFail(IpcErrorCode.InvalidArg, '会话请求参数无效。')
    try {
      return { ok: true as const, root: rootSchema.parse(ownedDirectory(profileRoot(app), workDirectoryName)) }
    } catch {
      return ipcFail(IpcErrorCode.Io, '无法打开 Work 会话目录。')
    }
  })
  handle(ipcInvoke.conversation.taskScope, async (event, raw: unknown, ...extra: unknown[]) => {
    const window = getMain()
    const current = window && captureAppWindowDocument(window, event)
    if (!window || !current) return ipcFail(IpcErrorCode.Denied, '请从应用主页面访问任务会话。')
    const task = conversationTaskLocatorSchema.safeParse(raw)
    if (!task.success || extra.length) return ipcFail(IpcErrorCode.InvalidArg, '任务会话请求参数无效。')
    const userData = profileRoot(app)
    const isCurrent = (): boolean => getMain() === window && current() && profileRoot(app) === userData
    try {
      const captured = await captureDesktopConversationTask(userData, task.data, isCurrent)
      const result = await readConversationTaskScope(captured.task, isCurrent)
      captured.assertCurrent()
      if (result.ok) {
        const { scope } = result
        if (!sameConversationTaskLocator(task.data, scope.locator) || scope.locator.scopeKey !== scope.scopeKey) {
          return ipcFail(IpcErrorCode.Conflict, '原任务授权回执不匹配。')
        }
        const root = checkedDirectory(scope.cwd)
        rememberTaskGrant(window, {
          root, identity: directoryIdentity(root), task: { ...captured.task, locator: scope.locator },
          isCurrent: () => {
            try { captured.assertCurrent(); return true } catch { return false }
          },
        }, scope.scopeKey)
      }
      return result
    } catch (error) { return taskScopeFailure(error) }
  })
  const register = <T>(
    channel: string, action: (scope: ConversationScope, args: unknown[]) => T,
    rootIndex = 0, taskIndex = rootIndex, taskField = true,
    allowRecentPersonal?: (args: unknown[]) => boolean,
  ): void => {
    handle(channel, (event, ...args: unknown[]) => {
      const argument = args[rootIndex]
      const taskArgument = args[taskIndex]
      const requestedRoot = argument && typeof argument === 'object' && 'cwd' in argument ? argument.cwd : argument
      const requestedTask = !taskField ? taskArgument
        : taskArgument && typeof taskArgument === 'object' && 'task' in taskArgument ? taskArgument.task : undefined
      const scope = captureScope(getMain(), event, getMain, requestedRoot, requestedTask, allowRecentPersonal?.(args) ?? false)
      return 'ok' in scope ? scope : action(scope, args)
    })
  }
  const invalid = (error?: z.ZodError): IpcFail => {
    const issue = error?.issues[0]
    const field = issue?.path?.length ? issue.path.join('.') : undefined
    const detail = issue ? `${field ? `${field}: ` : ''}${issue.message}` : undefined
    if (error) console.warn('[conversation-ipc] invalid argument:', JSON.stringify(error.issues))
    return ipcFail(
      IpcErrorCode.InvalidArg,
      detail ? `会话请求参数无效（${detail}）。` : '会话请求参数无效。',
      { outcome: 'not-admitted' },
    )
  }
  const changed = (): IpcFail => ipcFail(IpcErrorCode.Conflict, '页面所属工程已变化，请重新打开会话。', { outcome: 'not-admitted' })

  const collectAggregateTargets = (userData: string): Array<{ root: string; source: 'work' | 'code'; projectName: string; identity: string }> => {
    const targets: Array<{ root: string; source: 'work' | 'code'; projectName: string; identity: string }> = []
    const seenKeys = new Set<string>()
    const addTarget = (candidate: string, source: 'work' | 'code', projectName?: string): void => {
      if (!candidate || (source === 'code' && isInsideTaskWorkspace(userData, candidate))) return
      try {
        const verified = rootSchema.parse(checkedDirectory(rootSchema.parse(candidate)))
        const key = pathKey(verified)
        if (seenKeys.has(key)) return
        const identity = directoryIdentity(verified)
        seenKeys.add(key)
        targets.push({
          root: verified,
          source,
          projectName: projectName ?? (basename(verified) || verified),
          identity,
        })
      } catch {
        /* 跳过已删除或不可访问的历史目录，不影响其余有效目录的会话聚合 */
      }
    }
    try {
      addTarget(ownedDirectory(userData, workDirectoryName), 'work', '托管目录')
    } catch {
      /* 托管目录不可用时继续尝试其余目录 */
    }
    const currentProject = getProjectRoot()
    if (currentProject) addTarget(currentProject, 'code')
    for (const recent of (getSettings().recentProjects ?? []).slice(0, MAX_RECENT_AGGREGATE_ROOTS)) {
      addTarget(recent, 'code')
    }
    for (const trusted of getTaskExecutionOrchestrator().listTrustedExecutionRoots()) {
      addTarget(trusted, 'code')
    }
    return targets
  }

  register(ipcInvoke.conversation.search, (scope, [root, input, ...extra]) => {
    const parsed = searchSchema.safeParse(input)
    if (extra.length || !parsed.success || !rootSchema.safeParse(root).success) return invalid()
    if (!scope.matchesRoot(root)) return changed()
    return inScope(scope, () => searchConversationThreads(scope.root, withTask(scope, parsed.data), scope.isCurrent))
  }, 0, 1, true, ([root, input]) => !input || typeof input !== 'object' || !('task' in input) || input.task === undefined)

  register(ipcInvoke.conversation.checkpointDiff, (scope, [input, ...extra]) => {
    const parsed = checkpointDiffSchema.safeParse(input)
    if (extra.length || !parsed.success) return invalid()
    const { cwd, ...body } = parsed.data
    if (!scope.matchesRoot(cwd)) return changed()
    return inScope(scope, () => readConversationCheckpointDiff(scope.root, withTask(scope, body), scope.isCurrent))
  }, 0, 0, true, ([input]) => Boolean(input && typeof input === 'object' && (!('task' in input) || input.task === undefined)))

  handle(ipcInvoke.conversation.listAll, async (event, rawFilter: unknown, ...extra: unknown[]) => {
    const window = getMain()
    const isDocumentCurrent = window && captureAppWindowDocument(window, event)
    if (!window || !isDocumentCurrent) return ipcFail(IpcErrorCode.Denied, '请从应用主页面访问会话。', { outcome: 'not-admitted' })
    const parsed = listAllSchema.safeParse(rawFilter ?? {})
    if (extra.length || !parsed.success) return invalid()
    const userData = profileRoot(app)
    const sameDocument = (): boolean => getMain() === window && isDocumentCurrent() && profileRoot(app) === userData

    const targets = collectAggregateTargets(userData)
    if (targets.length === 0) return { ok: true as const, items: [] }

    const results = await Promise.allSettled(
      targets.map(async (target) => {
        const isCurrent = (): boolean => {
          if (!sameDocument()) return false
          try { return directoryIdentity(target.root) === target.identity } catch { return false }
        }
        const res = await listConversationThreads(target.root, isCurrent, parsed.data)
        return { target, res }
      }),
    )

    if (!sameDocument()) return changed()
    const deduped = new Map<string, ConversationAggregatedThread>()
    const succeededRootKeys = new Set<string>()
    let firstFailure: IpcFail | null = null
    let succeededCount = 0

    for (const settled of results) {
      if (settled.status !== 'fulfilled') continue
      const { target, res } = settled.value
      if (!res.ok) {
        if (!firstFailure) firstFailure = res
        continue
      }
      succeededCount += 1
      succeededRootKeys.add(pathKey(target.root))
      for (const thread of res.threads) {
        if (!deduped.has(thread.id)) {
          deduped.set(thread.id, {
            thread,
            cwd: target.root,
            source: target.source,
            projectName: target.projectName,
          })
        }
      }
    }

    if (succeededCount === 0 && firstFailure) return firstFailure
    if (!parsed.data.archived && !parsed.data.query && succeededRootKeys.size > 0) {
      getTaskExecutionOrchestrator().reconcileMissingThreads(
        succeededRootKeys,
        new Set(deduped.keys()),
      )
    }
    const items = [...deduped.values()]
      .sort((a, b) => {
        const pinDiff = threadTimestampMs(b.thread.pinnedAt) - threadTimestampMs(a.thread.pinnedAt)
        if (pinDiff !== 0) return pinDiff
        return threadTimestampMs(b.thread.updatedAt) - threadTimestampMs(a.thread.updatedAt)
      })
      .slice(0, MAX_AGGREGATED_THREADS)
    return { ok: true as const, items }
  })

  handle(ipcInvoke.conversation.searchAll, async (event, rawInput: unknown, ...extra: unknown[]) => {
    const window = getMain()
    const isDocumentCurrent = window && captureAppWindowDocument(window, event)
    if (!window || !isDocumentCurrent) return ipcFail(IpcErrorCode.Denied, '请从应用主页面访问会话。', { outcome: 'not-admitted' })
    const parsed = searchAllSchema.safeParse(rawInput ?? {})
    if (extra.length || !parsed.success) return invalid()
    const userData = profileRoot(app)
    const sameDocument = (): boolean => getMain() === window && isDocumentCurrent() && profileRoot(app) === userData

    const targets = collectAggregateTargets(userData)
    if (targets.length === 0) return { ok: true as const, matches: [] }

    const results = await Promise.allSettled(
      targets.map(async (target) => {
        const isCurrent = (): boolean => {
          if (!sameDocument()) return false
          try { return directoryIdentity(target.root) === target.identity } catch { return false }
        }
        const res = await searchConversationThreads(target.root, parsed.data, isCurrent)
        return { target, res }
      }),
    )

    if (!sameDocument()) return changed()
    const deduped = new Map<string, ConversationAggregatedSearchMatch>()
    let firstFailure: IpcFail | null = null
    let succeededCount = 0

    for (const settled of results) {
      if (settled.status !== 'fulfilled') continue
      const { target, res } = settled.value
      if (!res.ok) {
        if (!firstFailure) firstFailure = res
        continue
      }
      succeededCount += 1
      for (const match of res.matches) {
        const existing = deduped.get(match.threadId)
        if (!existing || (existing.matchedField === 'title' && match.matchedField === 'body')) {
          deduped.set(match.threadId, {
            ...match,
            cwd: target.root,
            source: target.source,
            projectName: target.projectName,
          })
        }
      }
    }

    if (succeededCount === 0 && firstFailure) return firstFailure
    const limit = parsed.data.limit ?? 25
    const matches = [...deduped.values()]
      .sort((a, b) => threadTimestampMs(b.updatedAt) - threadTimestampMs(a.updatedAt))
      .slice(0, limit)
    return { ok: true as const, matches }
  })

  register(ipcInvoke.conversation.models, (scope, [cwd, task, ...extra]) => {
    const parsed = conversationTaskLocatorSchema.optional().safeParse(task)
    if (!parsed.success || extra.length || !rootSchema.safeParse(cwd).success) return invalid()
    if (!scope.matchesRoot(cwd)) return changed()
    return inScope(scope, () => listConversationModels(scope.root, scope.isCurrent, scope.task))
  }, 0, 1, false)
  register(ipcInvoke.conversation.create, (scope, [input, ...extra]) => {
    if (extra.length) return invalid()
    const parsed = createSchema.safeParse(input)
    if (!parsed.success) return invalid(parsed.error)
    const { cwd, ...body } = parsed.data
    if (!scope.matchesRoot(cwd)) return changed()
    if (body.role && !scope.isProject) {
      return ipcFail(IpcErrorCode.Denied, '项目角色只能从当前工程开始对话。', { commandId: body.commandId, outcome: 'not-admitted' })
    }
    return inScope(scope, async () => {
      const slash = parseArtifactsSlashCommand(body.text)
      const personalPreferences = slash ? undefined : await personalPreferenceOwner(scope, cwd)
      let artifactMcp
      if (slash) {
        try {
          const enabled = await openArtifactService().enableThread({
            threadId: body.commandId,
            cwd: scope.root,
            ...(slash.type ? { preferredType: slash.type } : {}),
            source: 'slash'
          })
          artifactMcp = enabled.descriptor
        } catch { /* fall back to normal dialogue if daemon fails */ }
      }
      const result = await createConversationThread(scope.root, withTask(scope, {
        ...body, knowledgePageId: scope.knowledgePage?.id, ...(artifactMcp ? { artifactMcp } : {}), ...(personalPreferences && { personalPreferences }),
      }), scope.isCurrent)
      if (result.ok && result.threadId && slash) {
        openArtifactService().bindSessionAlias(body.commandId, result.threadId)
        void openArtifactService().enableThread({
          threadId: result.threadId,
          cwd: scope.root,
          ...(slash.type ? { preferredType: slash.type } : {}),
          source: 'slash'
        }).catch(() => undefined)
      }
      return result
    }, body.commandId)
  })
  register(ipcInvoke.conversation.list, (scope, [root, filter, ...extra]) => {
    const parsed = listSchema.safeParse(filter ?? {})
    if (extra.length || !parsed.success || !rootSchema.safeParse(root).success) return invalid()
    if (!scope.matchesRoot(root)) return changed()
    return inScope(scope, () => listConversationThreads(scope.root, scope.isCurrent, withTask(scope, parsed.data)))
  }, 0, 1, true, ([, filter]) => !filter || typeof filter !== 'object' || !('task' in filter) || filter.task === undefined)
  register(ipcInvoke.conversation.read, (scope, [threadId, root, task, observationId, ...extra]) => {
    const parsed = threadIdSchema.safeParse(threadId)
    const locator = conversationTaskLocatorSchema.optional().safeParse(task)
    if (!locator.success || extra.length || !parsed.success || !rootSchema.safeParse(root).success) return invalid()
    if (!scope.matchesRoot(root)) return changed()
    return readWithObservation(observationId, scope, parsed.data, binding => inScope(scope, async () => {
      const service = openArtifactService()
      let artifactMcp
      if (service.isThreadEnabled(parsed.data)) {
        try {
          artifactMcp = (await service.getThreadMcpDescriptor(parsed.data, scope.root)) ?? undefined
        } catch { /* fall back to reading without artifact MCP */ }
      }
      const first = await readConversationThread(scope.root, parsed.data, scope.isCurrent, scope.task, artifactMcp, binding)
      if (!first.ok || artifactMcp || service.isThreadEnabled(parsed.data)) return first
      // 重启后若原会话使用过 /artifacts 命令，自动恢复线程的 Open Artifact 绑定并重新触发待激活的续接。
      const slash = first.messages
        .map(message => (message.role === 'user' ? parseArtifactsSlashCommand(message.text) : null))
        .find((entry): entry is NonNullable<typeof entry> => entry !== null)
      if (!slash) return first
      if (!scope.isCurrent() || (binding && !await binding.authorized())) return changed()
      try {
        const enabled = await service.enableThread({
          threadId: parsed.data,
          cwd: scope.root,
          ...(slash.type ? { preferredType: slash.type } : {}),
          source: 'slash',
        })
        if (!scope.isCurrent()) return first
        const refreshed = await readConversationThread(scope.root, parsed.data, scope.isCurrent, scope.task, enabled.descriptor, binding)
        return refreshed.ok || losesConversationReadAccess(refreshed.code) ? refreshed : first
      } catch {
        return first
      }
    }))
  }, 1, 2, false, ([, , task]) => task === undefined)
  register(ipcInvoke.conversation.events, (scope, [input, ...extra]) => {
    const parsed = eventsSchema.safeParse(input)
    if (extra.length || !parsed.success) return invalid()
    const { cwd, ...body } = parsed.data
    if (!scope.matchesRoot(cwd)) return changed()
    return inScope(scope, () => readConversationEvents(scope.root, withTask(scope, body), scope.isCurrent))
  }, 0, 0, true, ([input]) => Boolean(input && typeof input === 'object' && (!('task' in input) || input.task === undefined)))
  register(ipcInvoke.conversation.command, (scope, [commandId, root, task, ...extra]) => {
    const parsed = commandIdSchema.safeParse(commandId)
    const locator = conversationTaskLocatorSchema.optional().safeParse(task)
    if (!locator.success || extra.length || !parsed.success || !rootSchema.safeParse(root).success) return invalid()
    if (!scope.matchesRoot(root)) return changed()
    return inScope(scope, () => readConversationCommand(scope.root, parsed.data, scope.isCurrent, scope.task))
  }, 1, 2, false, ([, , task]) => task === undefined)
  register(ipcInvoke.conversation.apply, (scope, [input, ...extra]) => {
    const parsed = applySchema.safeParse(input)
    if (extra.length) return invalid()
    if (!parsed.success) return invalid(parsed.error)
    const commandIdCheck = commandIdSchema.safeParse(parsed.data.command.commandId)
    if (!commandIdCheck.success) return invalid(commandIdCheck.error)
    const { cwd, ...parsedBody } = parsed.data
    const body = { ...parsedBody, command: { ...parsedBody.command } }
    if (!scope.matchesRoot(cwd)) return changed()
    return inScope(scope, async () => {
      let artifactMcp
      let personalPreferences: PersonalPreferenceSend | undefined
      if (body.command.type === 'message.dispatch') {
        const threadId = body.command.threadId
        const slash = parseArtifactsSlashCommand(body.command.text)
        if (!slash) personalPreferences = await personalPreferenceOwner(scope, cwd)
        const service = openArtifactService()
        if (slash) {
          try {
            const enabled = await service.enableThread({
              threadId,
              cwd: scope.root,
              ...(slash.type ? { preferredType: slash.type } : {}),
              source: 'slash'
            })
            artifactMcp = enabled.descriptor
          } catch { /* keep ordinary dialogue working */ }
        } else if (service.isThreadEnabled(threadId)) {
          try {
            artifactMcp = (await service.getThreadMcpDescriptor(threadId, scope.root)) ?? undefined
          } catch { /* keep ordinary dialogue working */ }
        }
      }
      const result = await getTaskExecutionOrchestrator().applyPanelCommand(scope.root, withTask(scope, {
        ...body, knowledgePageId: scope.knowledgePage?.id, ...(artifactMcp ? { artifactMcp } : {}), ...(personalPreferences && { personalPreferences }),
      }), scope.isCurrent)
      if (
        result.ok
        && result.receipt.rollbackArtifacts
        && (body.command.type === 'checkpoint.rollback' || body.command.type === 'message.edit-and-rerun')
      ) {
        await openArtifactService().syncAfterCheckpointRollback({
          threadId: body.command.threadId,
          cwd: scope.root,
          restoredIds: result.receipt.rollbackArtifacts.restoredIds,
          removedIds: result.receipt.rollbackArtifacts.removedIds,
        }).catch(() => undefined)
      }
      if (
        result.ok
        && body.command.type === 'thread.delete'
        && result.receipt.dispatch === 'completed'
      ) {
        await getTaskExecutionOrchestrator()
          .removeByThreadId(body.command.threadId, {
            skipThreadDelete: true,
            force: body.command.force === true,
            detachIfDirty: true,
          })
          .catch(() => undefined)
      }
      return result
    }, body.command.commandId)
  }, 0, 0, true, ([input]) => {
    if (!input || typeof input !== 'object' || ('task' in input && input.task !== undefined)) return false
    const cwd = 'cwd' in input && typeof input.cwd === 'string' ? input.cwd : undefined
    if (cwd && getTaskExecutionOrchestrator().findTrustedExecutionRoot(cwd)) return true
    const command = 'command' in input ? input.command : undefined
    return Boolean(command && typeof command === 'object' && 'type' in command && typeof command.type === 'string' && recentMetadataCommands.has(command.type))
  })
  register(ipcInvoke.conversation.threadCommand, (scope, [input, ...extra]) => {
    const parsed = threadCommandSchema.safeParse(input)
    if (extra.length || !parsed.success) return invalid()
    const { cwd, ...body } = parsed.data
    if (!scope.matchesRoot(cwd)) return changed()
    return inScope(scope, () => readConversationThreadCommand(scope.root, withTask(scope, body), scope.isCurrent))
  }, 0, 0, true, ([input]) => Boolean(input && typeof input === 'object' && (!('task' in input) || input.task === undefined)))
  register(ipcInvoke.conversation.eventDelta, (scope, [input, observationId, ...extra]) => {
    const parsed = deltaSchema.safeParse(input)
    if (extra.length || !parsed.success) return invalid()
    const { cwd, ...body } = parsed.data
    if (!scope.matchesRoot(cwd)) return changed()
    return readWithObservation(observationId, scope, body.threadId,
      binding => inScope(scope, () => readConversationEventDelta(scope.root, withTask(scope, body), scope.isCurrent, binding)))
  }, 0, 0, true, ([input]) => Boolean(input && typeof input === 'object' && (!('task' in input) || input.task === undefined)))
  register(ipcInvoke.conversation.history, (scope, [input, ...extra]) => {
    const parsed = historySchema.safeParse(input)
    if (extra.length || !parsed.success) return invalid()
    const { cwd, ...body } = parsed.data
    if (!scope.matchesRoot(cwd)) return changed()
    return inScope(scope, () => readConversationHistory(scope.root, withTask(scope, body), scope.isCurrent))
  }, 0, 0, true, ([input]) => Boolean(input && typeof input === 'object' && (!('task' in input) || input.task === undefined)))
  register(ipcInvoke.conversation.drivers, (scope, [cwd, task, ...extra]) => {
    const parsed = conversationTaskLocatorSchema.optional().safeParse(task)
    if (!parsed.success || extra.length || !rootSchema.safeParse(cwd).success) return invalid()
    if (!scope.matchesRoot(cwd)) return changed()
    return inScope(scope, () => listConversationDrivers(scope.root, scope.isCurrent, scope.task))
  }, 0, 1, false, ([, task]) => task === undefined)
  register(ipcInvoke.conversation.describeDriver, (scope, [input, ...extra]) => {
    const parsed = describeDriverSchema.safeParse(input)
    if (extra.length || !parsed.success) return invalid()
    const { cwd, ...body } = parsed.data
    if (!scope.matchesRoot(cwd)) return changed()
    return inScope(scope, () => describeConversationDriver(scope.root, withTask(scope, body), scope.isCurrent))
  }, 0, 0, true, ([input]) => Boolean(input && typeof input === 'object' && (!('task' in input) || input.task === undefined)))
  register(ipcInvoke.conversation.attachmentStage, (scope, [input, ...extra]) => {
    const parsed = attachmentStage.safeParse(input)
    if (extra.length || !parsed.success) return invalid()
    const { cwd, ...body } = parsed.data
    if (!scope.matchesRoot(cwd)) return changed()
    if ('knowledge' in body) {
      const page = scope.knowledgePage
      if (!page || body.knowledge.projectGeneration !== page.generation || !page.isCurrent()) {
        return ipcFail(IpcErrorCode.Conflict, '所选资料的项目或页面已变化，请重新选择。')
      }
      return inScope(scope, () => stageConversationAttachment(scope.root, withTask(scope, {
        ...body, knowledge: { ...body.knowledge, pageId: page.id },
      }), page.isCurrent))
    }
    return inScope(scope, () => stageConversationAttachment(scope.root, withTask(scope, body), scope.isCurrent))
  }, 0, 0, true, ([input]) => Boolean(input && typeof input === 'object' && (!('task' in input) || input.task === undefined)))
  register(ipcInvoke.conversation.attachmentPick, async (scope, [input, ...extra]) => {
    const parsed = attachmentTarget.safeParse(input)
    if (extra.length || !parsed.success) return invalid()
    const { cwd, ...target } = parsed.data
    if (!scope.matchesRoot(cwd) || !scope.isCurrent()) return changed()
    const window = getMain()
    if (!window) return changed()
    try {
      const selection = await dialog.showOpenDialog(window, { title: '添加会话附件', defaultPath: scope.root, properties: ['openFile'] })
      if (!scope.isCurrent()) return changed()
      const [path] = selection.filePaths
      if (selection.canceled || !path) return { ok: true as const, attachments: [] }
      const file = await readHostConversationAttachmentFile(path)
      const result = await inScope(scope, () => stageConversationAttachment(scope.root, withTask(scope, { ...target, ...file }), scope.isCurrent))
      return result.ok ? { ok: true as const, attachments: [result.attachment] } : result
    } catch (error) {
      const code = error instanceof DaemonError && error.code === 'E_INVALID_ARG' ? IpcErrorCode.InvalidArg
        : error instanceof DaemonError && error.code === 'E_CONFLICT' ? IpcErrorCode.Conflict : IpcErrorCode.Io
      return ipcFail(code, error instanceof DaemonError ? error.message : '无法读取所选文件。')
    }
  }, 0, 0, true, ([input]) => Boolean(input && typeof input === 'object' && (!('task' in input) || input.task === undefined)))
  register(ipcInvoke.conversation.attachmentList, (scope, [input, ...extra]) => {
    const parsed = attachmentTarget.safeParse(input)
    if (extra.length || !parsed.success) return invalid()
    const { cwd, ...target } = parsed.data
    if (!scope.matchesRoot(cwd)) return changed()
    return inScope(scope, () => listConversationAttachments(scope.root, withTask(scope, target), scope.isCurrent))
  }, 0, 0, true, ([input]) => Boolean(input && typeof input === 'object' && (!('task' in input) || input.task === undefined)))
  register(ipcInvoke.conversation.attachmentRelease, (scope, [input, ...extra]) => {
    const parsed = attachmentRelease.safeParse(input)
    if (extra.length || !parsed.success) return invalid()
    const { cwd, ...body } = parsed.data
    if (!scope.matchesRoot(cwd)) return changed()
    return inScope(scope, () => releaseConversationAttachment(scope.root, withTask(scope, body), scope.isCurrent))
  }, 0, 0, true, ([input]) => Boolean(input && typeof input === 'object' && (!('task' in input) || input.task === undefined)))
  register(ipcInvoke.conversation.attachmentRead, (scope, [input, ...extra]) => {
    const parsed = attachmentRead.safeParse(input)
    if (extra.length || !parsed.success) return invalid()
    const { cwd, ...body } = parsed.data
    if (!scope.matchesRoot(cwd)) return changed()
    return inScope(scope, () => readConversationAttachment(scope.root, withTask(scope, body), scope.isCurrent))
  }, 0, 0, true, ([input]) => Boolean(input && typeof input === 'object' && (!('task' in input) || input.task === undefined)))
  handle(ipcInvoke.conversation.usageLimits, (event, raw?: unknown, ...extra: unknown[]) => {
    const window = getMain()
    if (!window || !captureAppWindowDocument(window, event)) {
      return ipcFail(IpcErrorCode.Denied, '请从应用主页面访问会话用量。')
    }
    if (extra.length) return ipcFail(IpcErrorCode.InvalidArg, '会话用量请求参数无效。')
    const parsed = z.object({ refresh: z.boolean().optional() }).optional().safeParse(raw)
    if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '会话用量请求参数无效。')
    try {
      const report = readConversationUsageLimits({ bypassCache: parsed.data?.refresh === true })
      return { ok: true as const, report }
    } catch {
      return ipcFail(IpcErrorCode.Io, '无法读取本地账号用量记录。')
    }
  })
}

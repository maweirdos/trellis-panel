import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import type { RuntimeDispatchContext } from '@main/daemon/runtime/admission'
import { collaborationBridge } from '@main/daemon/runtime/collaboration/bridge'
import { ConversationRuntime, type PersonalConversationSend } from '@main/daemon/runtime/conversation'
import { managedTaskConversationPort } from '@main/daemon/runtime/managed-task-conversation'
import { observePlanningConversation, startPlanningConversation } from '@main/daemon/runtime/planning-conversations'
import { DaemonError } from '@main/platform/errors'
import { profileData } from '@main/platform/storage-paths'
import { isPersonalPreferenceConnectionSelected, PersonalPreferences } from '@main/services/conversation/personal-preferences-core'
import { resolveProjectRole } from '@main/services/conversation/project-role'
import { loadDriverFingerprintKey } from '@main/services/conversation/providers/core/catalog'
import { createNativeConversationDriverRegistry, summarizeConversationDriver } from '@main/services/conversation/providers/registry'
import { conversationTaskDirectoryName, resolveDaemonConversationTask } from '@main/services/conversation/task-scope-daemon'
import { checkedDirectory, directoryIdentity, ownedDirectory, pathKey } from '@main/services/private-conversations/files'
import { resolveTaskPlanningLaunch } from '@main/services/task-planning/runtime-authority'
import type { ConversationAggregatedThread } from '@shared/conversation/agent-binding'
import {
  conversationThreadCommandSchema,
  type ConversationRuntimeRequest,
  type ConversationThreadCommand,
} from '@shared/conversation/command-runtime'
import type { ConversationAggregatedSearchMatch, ConversationAuthority } from '@shared/conversation/desktop'
import type { PersonalPreferenceSend } from '@shared/conversation/preferences'
import { nativeConversationTaskSchema } from '@shared/conversation/task-native'
import type { TaskPlanningRuntimeCatalog } from '@shared/conversation/task-planning-runtime'
import { runtimeBodies } from '@shared/daemon-runtime'
import {
  mobileCreateThreadRequestSchema,
  type MobileApprovalItem,
  type MobileApprovalRiskLevel,
  type MobileProjectSummary,
  type MobileThreadSummary,
} from '@shared/mobile-gateway'
import type { ConversationCapability, DaemonCapabilityKernelPorts, MobileConversationPort } from './ports'

type ScopedConversationAuthority = ConversationAuthority & {
  readonly taskWritable?: boolean
  readonly taskContext?: string
  assertReadable?(): Promise<void>
  assertCurrent(): void | Promise<void>
  assertSpawnCurrent(): void
}

interface MobileRunState {
  latest: string
  active: 'running' | 'pending-reconciliation' | null
  queued: number
  paused: number | null
}

function mobileThreadStatus(run: MobileRunState | undefined, approvals: number): MobileThreadSummary['status'] {
  if (approvals) return 'awaiting_approval'
  if (run?.active) return run.active
  if (run?.queued) return run.paused ? 'paused' : 'queued'
  return run?.latest === 'failed' ? 'error' : 'idle'
}

export async function install(ports: DaemonCapabilityKernelPorts): Promise<ConversationCapability> {
  const pi = await ports.ensureCapability('pi')
  const profile = ports.context.userData ?? ports.context.directory
  const conversationDrivers = createNativeConversationDriverRegistry(
    profile,
    [pi.createDriverRegistration()],
    loadDriverFingerprintKey(ports.context.directory)
  )
  const conversation = new ConversationRuntime({
    directory: ports.context.directory,
    openArtifactHomeDir: join(profile, 'open-artifact'),
    assertOwner: () => ports.assertOwner(),
    driverRegistry: conversationDrivers,
    workcopies: ports.workcopies,
    shouldContinueThreadsAfterRestart: () => ports.shouldContinueThreadsAfterRestart(),
    onWorkspaceActivity: root => ports.events.notifyActivity(root)
  })
  const collaboration = collaborationBridge({
    profile, directory: ports.context.directory, kernel: conversation, drivers: conversationDrivers,
    registry: ports.workcopies, notify: root => ports.events.notifyActivity(root),
  })
  const managedConversation = managedTaskConversationPort({
    kernel: conversation,
    drivers: conversationDrivers,
    assertOwner: () => { ports.assertOwner(); ports.assertReady() }
  })

  const isPersonalWork = (authority: ConversationAuthority): boolean =>
    authority.binding.kind === 'personal' && pathKey(authority.cwd) === pathKey(profileData(profile).workspace)

  function assertWorkTaskSource(authority: ConversationAuthority, text: string, sourceText?: string): void {
    if (sourceText !== undefined && (!isPersonalWork(authority) || !text.includes(sourceText))) {
      throw new DaemonError('E_DENIED', '任务草稿文字必须来自原 Work 消息。')
    }
  }

  function personalSend(
    source: PersonalPreferenceSend | undefined,
    authority: ConversationAuthority,
    commandId: string,
    kind: 'create' | 'dispatch'
  ): PersonalConversationSend | undefined {
    if (!source) return
    if (!isPersonalWork(authority)) {
      throw new DaemonError('E_DENIED', '个人习惯只用于原 Work 对话。')
    }
    const preferences = new PersonalPreferences(profile, async () => source.scope)
    return {
      commandId,
      async load() {
        if (!isPersonalPreferenceConnectionSelected(profile, source.connectionId)) return null
        const available = await preferences.enabledForInjection()
        return isPersonalPreferenceConnectionSelected(profile, source.connectionId) ? available : null
      },
      record: applied => preferences.recordUsage(source.scope, commandId, kind, applied)
    }
  }

  async function conversationAuthority(context: RuntimeDispatchContext, raw: unknown, method: string): Promise<ScopedConversationAuthority> {
    const { workspace, native } = context
    if (!workspace || !native) throw new DaemonError('E_DENIED', 'Conversation access requires a protected desktop workspace.')
    native.assertProduct()
    const identity = directoryIdentity(workspace.root)
    const assertCurrent = (): void => {
      ports.assertOwner()
      ports.assertReady()
      ports.assertWorkspaceGrant(workspace)
      native.assertProduct()
      if (ports.isClosed() || ports.isReleased()) throw new DaemonError('E_UNAVAILABLE', 'Conversation admission is closed.')
      ports.assertWorkspaceAdmission(workspace.root, method)
      if (directoryIdentity(workspace.root) !== identity) throw new DaemonError('E_CONFLICT', 'The conversation workspace directory changed.')
    }
    assertCurrent()
    if (raw && typeof raw === 'object' && 'task' in raw && (raw as { task?: unknown }).task !== undefined) {
      const task = await resolveDaemonConversationTask(profile, nativeConversationTaskSchema.parse((raw as { task: unknown }).task), native.actor.userId, assertCurrent, workspace.root)
      return { ...task, taskWritable: task.scope.canSend }
    }
    const taskRoot = pathKey(join(profile, conversationTaskDirectoryName))
    const fromTaskRoot = relative(taskRoot, pathKey(workspace.root))
    if (fromTaskRoot === '' || (!isAbsolute(fromTaskRoot) && fromTaskRoot !== '..' && !fromTaskRoot.startsWith(`..${sep}`))) {
      throw new DaemonError('E_DENIED', '任务工作目录需要原任务授权。')
    }
    const projectId = createHash('sha256').update(JSON.stringify([pathKey(workspace.root), identity])).digest('hex')
    return { ownerId: native.actor.userId, spaceId: 'personal', projectId, cwd: workspace.root, binding: { kind: 'personal' }, assertCurrent, assertSpawnCurrent: assertCurrent }
  }

  function planningWorkspace(context: RuntimeDispatchContext, method: string) {
    const { workspace, native } = context
    if (!workspace || !native) throw new DaemonError('E_DENIED', '任务规划需要原生桌面和原工程授权。')
    const identity = directoryIdentity(workspace.root)
    const guard = (): void => {
      ports.assertOwner()
      ports.assertReady()
      ports.assertWorkspaceGrant(workspace)
      native.assertProduct()
      if (method !== 'runtime.taskPlanningStop') {
        if (ports.isClosed() || ports.isReleased()) throw new DaemonError('E_UNAVAILABLE', '规划暂时无法受理。')
        ports.assertWorkspaceAdmission(workspace.root, method)
      }
      if (directoryIdentity(workspace.root) !== identity) throw new DaemonError('E_CONFLICT', '原规划工程的物理目录已变化。')
    }
    guard()
    return { userId: native.actor.userId, cwd: workspace.root, identity, guard }
  }

  const MOBILE_ALLOWED_COMMAND_TYPES = new Set<ConversationThreadCommand['type']>([
    'message.dispatch',
    'run.interrupt',
    'thread.stop',
    'queued-run.cancel',
    'queued-run.start',
    'queued-run.edit',
    'queue.resume',
    'runtime-request.respond',
    'provider.switch',
    'thread.runtime-mode.set',
    'thread.interaction-mode.set',
    'thread.rename',
    'thread.pin',
    'thread.archive',
    'thread.visit',
    'thread.mark-unread',
    'thread.goal.set',
    'thread.goal.pause',
    'thread.goal.resume',
    'thread.goal.clear',
  ])

  const HIGH_RISK_COMMAND_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly reason: string }> = [
    { pattern: /\brm\s+-[a-z]*r[a-z]*f\b|\brm\s+-[a-z]*f[a-z]*r\b/i, reason: '包含强制递归删除命令' },
    { pattern: /\bdel\s+\/[a-z]*[fsq]/i, reason: '包含强制删除文件命令' },
    { pattern: /\bgit\s+push\b[^\n]*--force|\bgit\s+push\s+-f\b/i, reason: '包含强制推送远端分支操作' },
    { pattern: /\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-[a-z]*f/i, reason: '包含不可逆工作区清理操作' },
    { pattern: /\b(?:drop\s+(?:table|database)|truncate\s+table)\b/i, reason: '包含数据库结构或全表清除语句' },
    { pattern: /\b(?:sudo|chmod\s+777|reg\s+delete|format\s+[a-z]:)\b/i, reason: '包含高权限系统修改命令' },
    { pattern: /\b(?:curl|wget)\b[^\n]*\|\s*(?:sh|bash|pwsh|powershell)\b/i, reason: '包含远程脚本管道执行' },
  ]

  function toTimestampMs(value: unknown): number {
    if (typeof value === 'string') {
      const parsed = Date.parse(value)
      return Number.isFinite(parsed) ? parsed : 0
    }
    if (value instanceof Date) return value.getTime()
    if (value && typeof value === 'object' && 'epochMilliseconds' in value) {
      const ms = Number((value as { epochMilliseconds: unknown }).epochMilliseconds)
      return Number.isFinite(ms) ? ms : 0
    }
    return 0
  }

  function toIsoString(value: unknown): string | null {
    if (typeof value === 'string') return value
    if (value instanceof Date) return value.toISOString()
    if (value && typeof value === 'object' && 'epochMilliseconds' in value) {
      const ms = Number((value as { epochMilliseconds: unknown }).epochMilliseconds)
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null
    }
    return null
  }

  function assessMobileApprovalRisk(request: ConversationRuntimeRequest): { level: MobileApprovalRiskLevel; reason?: string } {
    if (request.payload.kind === 'user-input') {
      return { level: 'low' }
    }
    const text = `${request.payload.title}\n${request.payload.details ?? ''}`
    for (const entry of HIGH_RISK_COMMAND_PATTERNS) {
      if (entry.pattern.test(text)) {
        return { level: 'high', reason: entry.reason }
      }
    }
    const kind = String(request.payload.requestKind ?? '').toLowerCase()
    if (kind.includes('command') || kind.includes('shell') || kind.includes('terminal') || kind.includes('exec')) {
      return { level: 'medium', reason: '将执行本机终端命令' }
    }
    if (kind.includes('write') || kind.includes('change') || kind.includes('patch') || kind.includes('edit')) {
      return { level: 'medium', reason: '将修改本地工作区文件' }
    }
    return { level: 'low' }
  }

  function isInsideTaskDir(candidate: string): boolean {
    const taskRoot = pathKey(join(profile, conversationTaskDirectoryName))
    const rel = relative(taskRoot, pathKey(candidate))
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
  }

  type VerifiedMobileProject = MobileProjectSummary & { readonly identity: string }

  function collectMobileProjects(): VerifiedMobileProject[] {
    const projects: VerifiedMobileProject[] = []
    const seen = new Set<string>()
    const activeRoot = ports.scope.current()?.root
    const activeKey = activeRoot ? pathKey(activeRoot) : null

    const add = (candidate: string, source: 'work' | 'code', explicitName?: string): void => {
      if (!candidate || (source === 'code' && isInsideTaskDir(candidate))) return
      try {
        const verified = checkedDirectory(candidate)
        const key = pathKey(verified)
        if (seen.has(key)) return
        const identity = directoryIdentity(verified)
        seen.add(key)
        const projectId = createHash('sha256').update(JSON.stringify([key, identity])).digest('hex')
        projects.push({
          projectId,
          name: explicitName ?? (basename(verified) || verified),
          cwd: verified,
          source,
          ...(source === 'code' && activeKey === key ? { isActive: true } : {}),
          hasTrellis: source === 'code' && existsSync(join(verified, '.trellis')),
          identity,
        })
      } catch {
        /* 跳过已删除或无法访问的历史目录 */
      }
    }

    try {
      add(ownedDirectory(profile, 'conversation-v2-workspace'), 'work', 'Work 空间')
    } catch {
      try { add(profileData(profile).workspace, 'work', 'Work 空间') } catch { /* ignore */ }
    }
    if (activeRoot) add(activeRoot, 'code')
    try {
      for (const recent of (ports.nativeState.readSettings().recentProjects ?? []).slice(0, 24)) {
        add(recent, 'code')
      }
    } catch { /* settings unavailable */ }
    return projects
  }

  function personalAuthorityForProject(project: VerifiedMobileProject, method: string): ScopedConversationAuthority {
    const assertCurrent = (): void => {
      ports.assertOwner()
      ports.assertReady()
      if (ports.isClosed() || ports.isReleased()) throw new DaemonError('E_UNAVAILABLE', 'Conversation admission is closed.')
      ports.assertWorkspaceAdmission(project.cwd, method)
      if (directoryIdentity(project.cwd) !== project.identity) {
        throw new DaemonError('E_CONFLICT', '原工程物理目录已变化。')
      }
    }
    assertCurrent()
    return {
      ownerId: ports.context.identity.userId,
      spaceId: 'personal',
      projectId: project.projectId,
      cwd: project.cwd,
      binding: { kind: 'personal' },
      assertCurrent,
      assertSpawnCurrent: assertCurrent,
    }
  }

  function resolveMobileProject(projectId?: string, cwd?: string): VerifiedMobileProject | null {
    const projects = collectMobileProjects()
    if (projectId) {
      return projects.find(entry => entry.projectId === projectId) ?? null
    }
    if (cwd) {
      try {
        const key = pathKey(checkedDirectory(cwd))
        return projects.find(entry => pathKey(entry.cwd) === key) ?? null
      } catch {
        return null
      }
    }
    return projects.find(entry => entry.source === 'work') ?? projects[0] ?? null
  }

  function resolveThreadProject(threadId: string): { project: VerifiedMobileProject; authority: ScopedConversationAuthority } | null {
    const db = conversation.databaseHandle()
    const row = db.prepare(
      'SELECT project_id FROM conversation_v2_projection_threads WHERE thread_id = ? AND owner_id = ? AND space_id = ? AND deleted_at IS NULL',
    ).get(threadId, ports.context.identity.userId, 'personal') as { project_id: string } | undefined
    if (!row) return null
    const project = collectMobileProjects().find(entry => entry.projectId === row.project_id)
    if (!project) return null
    return { project, authority: personalAuthorityForProject(project, 'mobile.conversation') }
  }

  function buildMobileConversationPort(): MobileConversationPort {
    return {
      listProjects: () => collectMobileProjects().map(({ identity: _identity, ...summary }) => summary),
      resolveProject: (projectId, cwd) => {
        const resolved = resolveMobileProject(projectId, cwd)
        if (!resolved) return null
        const { identity: _identity, ...summary } = resolved
        return summary
      },
      listDrivers: () => conversationDrivers.list().map(summarizeConversationDriver),
      describeDriver: async (instanceId, projectId, refresh) => {
        const project = resolveMobileProject(projectId)
        if (!project) throw new DaemonError('E_INVALID_ARG', '未找到可用的工程目录。')
        const authority = personalAuthorityForProject(project, 'runtime.conversationDescribeDriver')
        return conversation.describeDriver(project.cwd, project.projectId, instanceId, authority.assertSpawnCurrent, {
          ordinaryTask: false,
          refresh,
        })
      },
      listAllThreads: (filter = {}) => {
        const projects = filter.projectId
          ? collectMobileProjects().filter(entry => entry.projectId === filter.projectId)
          : collectMobileProjects()
        const db = conversation.databaseHandle()
        const ownerId = ports.context.identity.userId
        // The newest message may be queued behind an earlier, still active turn.
        const runStateStmt = db.prepare(`SELECT latest.status AS latest, control.paused,
          EXISTS(SELECT 1 FROM conversation_v2_projection_runs
            WHERE thread_id = latest.thread_id AND status = 'queued') AS queued,
          (SELECT CASE WHEN json_extract(payload_json, '$.outcomeUnknown') = 1
            THEN 'pending-reconciliation' ELSE 'running' END
            FROM conversation_v2_projection_runs
            WHERE thread_id = latest.thread_id AND status IN ('preparing', 'starting', 'running', 'waiting')
            ORDER BY ordinal DESC LIMIT 1) AS active
          FROM conversation_v2_projection_runs latest
          LEFT JOIN conversation_v2_thread_control control ON control.thread_id = latest.thread_id
          WHERE latest.thread_id = ? ORDER BY latest.ordinal DESC LIMIT 1`)
        const lastMsgStmt = db.prepare(
          "SELECT json_extract(payload_json, '$.text') AS text FROM conversation_v2_projection_messages WHERE thread_id = ? AND role IN ('user', 'assistant') ORDER BY created_at DESC LIMIT 1",
        )
        const unreadStmt = db.prepare(
          'SELECT t.last_visited_sequence AS visited, COALESCE((SELECT MAX(e.sequence) FROM conversation_v2_events e WHERE e.thread_id = t.thread_id), 0) AS latest FROM conversation_v2_projection_threads t WHERE t.thread_id = ?',
        )
        const items: MobileThreadSummary[] = []
        let totalPendingApprovals = 0
        const seen = new Set<string>()
        for (const project of projects) {
          const authority = personalAuthorityForProject(project, 'runtime.conversationList')
          conversation.activateRestartContinuations(authority)
          const threads = conversation.listThreads(ownerId, 'personal', project.projectId, {
            archived: filter.archived,
            query: filter.q,
          })
          for (const thread of threads) {
            if (seen.has(thread.id)) continue
            seen.add(thread.id)
            const pendingApprovalCount = thread.pendingApprovalCount ?? 0
            totalPendingApprovals += pendingApprovalCount
            const runState = runStateStmt.get(thread.id) as unknown as MobileRunState | undefined
            const latestRunStatus = runState?.latest ?? null
            const lastMsg = lastMsgStmt.get(thread.id) as { text?: string } | undefined
            const unreadRow = unreadStmt.get(thread.id) as { visited?: number; latest?: number } | undefined
            const unread = Boolean(
              unreadRow && typeof unreadRow.latest === 'number' && typeof unreadRow.visited === 'number'
              && unreadRow.latest > unreadRow.visited && latestRunStatus !== null,
            )
            const summary: MobileThreadSummary = {
              threadId: thread.id,
              projectId: project.projectId,
              projectName: project.name,
              cwd: project.cwd,
              source: project.source,
              title: thread.title,
              providerInstanceId: thread.providerInstanceId,
              model: thread.modelSelection.model,
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              status: mobileThreadStatus(runState, pendingApprovalCount),
              latestRunStatus,
              pendingApprovalCount,
              unread,
              pinnedAt: toIsoString(thread.pinnedAt),
              archivedAt: toIsoString(thread.archivedAt),
              createdAt: toIsoString(thread.createdAt) ?? new Date(0).toISOString(),
              updatedAt: toIsoString(thread.updatedAt) ?? new Date(0).toISOString(),
              ...(typeof lastMsg?.text === 'string' && lastMsg.text.trim()
                ? { lastMessagePreview: lastMsg.text.trim().replace(/\s+/g, ' ').slice(0, 180) }
                : {}),
              ...(thread.tags?.length ? { tags: thread.tags } : {}),
              thread,
            }
            if (filter.filter === 'running' && summary.status !== 'running') continue
            if (filter.filter === 'awaiting_approval' && summary.pendingApprovalCount === 0) continue
            if (filter.filter === 'unread' && !summary.unread) continue
            items.push(summary)
          }
        }
        items.sort((left, right) => {
          const leftPin = left.pinnedAt ? Date.parse(left.pinnedAt) : 0
          const rightPin = right.pinnedAt ? Date.parse(right.pinnedAt) : 0
          if (rightPin !== leftPin) return rightPin - leftPin
          return Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
        })
        return { threads: items.slice(0, 150), totalPendingApprovals }
      },
      searchAllThreads: (input) => {
        const projects = input.projectId
          ? collectMobileProjects().filter(entry => entry.projectId === input.projectId)
          : collectMobileProjects()
        const ownerId = ports.context.identity.userId
        const matches: ConversationAggregatedSearchMatch[] = []
        for (const project of projects) {
          for (const match of conversation.searchThreads(ownerId, 'personal', project.projectId, {
            query: input.query,
            archived: input.archived,
            limit: input.limit ?? 25,
          })) {
            matches.push({ ...match, cwd: project.cwd, source: project.source, projectName: project.name })
          }
        }
        matches.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        return matches.slice(0, input.limit ?? 25)
      },
      createThread: (rawInput) => {
        const parsed = mobileCreateThreadRequestSchema.parse(rawInput)
        const project = resolveMobileProject(parsed.projectId, parsed.cwd)
        if (!project) throw new DaemonError('E_INVALID_ARG', '未找到可创建会话的已授权工程目录。')
        const authority = personalAuthorityForProject(project, 'runtime.conversationCreate')
        return conversation.createThread({
          title: parsed.title,
          text: parsed.text,
          model: parsed.model,
          instanceId: parsed.instanceId,
          commandId: parsed.commandId,
          messageId: parsed.messageId,
          runtimeMode: parsed.runtimeMode,
          interactionMode: parsed.interactionMode,
          options: parsed.options,
          tags: parsed.tags,
          ...authority,
          assertCurrent: authority.assertSpawnCurrent,
          assertAuthorityCurrent: authority.assertCurrent,
        })
      },
      readThread: (threadId) => {
        const resolved = resolveThreadProject(threadId)
        if (!resolved) return null
        conversation.activateRestartContinuations(resolved.authority, { threadId, allowWithoutArtifactMcp: true })
        const snapshot = conversation.readThread(
          threadId,
          resolved.authority.ownerId,
          resolved.authority.spaceId,
          resolved.authority.projectId,
          resolved.project.cwd,
        )
        if (!snapshot) return null
        return {
          snapshot,
          projectId: resolved.project.projectId,
          projectRoot: resolved.project.cwd,
          projectName: resolved.project.name,
          source: resolved.project.source,
        }
      },
      readHistory: (threadId, cursor, limit) => {
        const resolved = resolveThreadProject(threadId)
        if (!resolved) return null
        return conversation.readHistory({ threadId, cursor, limit }, resolved.authority)
      },
      readEventDelta: (threadId, cursor, limit) => {
        const resolved = resolveThreadProject(threadId)
        if (!resolved) return null
        return conversation.readEventDelta({ threadId, cursor, limit }, resolved.authority)
      },
      readCheckpointDiff: async (threadId, input) => {
        const resolved = resolveThreadProject(threadId)
        if (!resolved) throw new DaemonError('E_INVALID_ARG', '会话不存在或不属于当前工作区。')
        return conversation.readCheckpointDiff({ threadId, ...input }, resolved.authority)
      },
      applyCommand: async (threadId, rawCommand) => {
        const command = conversationThreadCommandSchema.parse(rawCommand)
        if (command.threadId !== threadId) {
          throw new DaemonError('E_INVALID_ARG', '命令所属会话编号不匹配。')
        }
        if (!MOBILE_ALLOWED_COMMAND_TYPES.has(command.type)) {
          throw new DaemonError('E_DENIED', `移动端暂不支持命令类型 ${command.type}。`)
        }
        if (command.type === 'thread.stop' && !command.runId?.trim()) {
          throw new DaemonError('E_INVALID_ARG', '强制停止需要原回合编号，请更新控制端后重新打开会话。')
        }
        const resolved = resolveThreadProject(threadId)
        if (!resolved) throw new DaemonError('E_INVALID_ARG', '会话不存在或不属于当前工作区。')
        if (command.type === 'run.interrupt' || command.type === 'thread.stop') {
          return conversation.command(command, { ...resolved.authority, requireActiveTurn: true })
        }
        return conversation.command(command, resolved.authority)
      },
      listAllPendingRequests: () => {
        const projectsById = new Map(collectMobileProjects().map(project => [project.projectId, project]))
        const db = conversation.databaseHandle()
        const rows = db.prepare(`SELECT request.payload_json AS request_json, thread.thread_id, thread.project_id, thread.title
          FROM conversation_v2_projection_runtime_requests request
          JOIN conversation_v2_projection_threads thread ON thread.thread_id = request.thread_id
          WHERE thread.owner_id = ? AND thread.space_id = 'personal' AND thread.deleted_at IS NULL
            AND request.status IN ('pending', 'responding', 'pending-reconciliation')
            AND NOT (json_extract(request.payload_json, '$.payload.kind') IS 'user-input'
              AND json_extract(request.payload_json, '$.payload.responseMode') IS 'message')
            AND COALESCE(julianday(json_extract(request.payload_json, '$.expiresAt')) > julianday('now'), 1)
          ORDER BY request.created_at DESC LIMIT 100`)
          .all(ports.context.identity.userId) as Array<{ request_json: string; thread_id: string; project_id: string; title: string }>
        const approvals: MobileApprovalItem[] = []
        for (const row of rows) {
          const project = projectsById.get(row.project_id)
          if (!project) continue
          let parsed: ConversationRuntimeRequest
          try { parsed = JSON.parse(row.request_json) as ConversationRuntimeRequest } catch { continue }
          approvals.push({
            requestId: parsed.requestId,
            threadId: row.thread_id,
            runId: parsed.runId,
            generation: parsed.generation,
            kind: parsed.kind,
            status: parsed.status,
            projectId: project.projectId,
            projectName: project.name,
            cwd: project.cwd,
            threadTitle: row.title,
            title: parsed.payload.title,
            ...(parsed.payload.kind === 'approval'
              ? {
                  ...(parsed.payload.details ? { details: parsed.payload.details } : {}),
                  ...(parsed.payload.requestKind ? { requestKind: parsed.payload.requestKind } : {}),
                  options: parsed.payload.options,
                }
              : {
                  questions: parsed.payload.questions,
                  ...(parsed.payload.responseMode ? { responseMode: parsed.payload.responseMode } : {}),
                }),
            risk: assessMobileApprovalRisk(parsed),
            createdAt: parsed.createdAt,
            ...(parsed.expiresAt ? { expiresAt: parsed.expiresAt } : {}),
          })
        }
        return { approvals }
      },
      onThreadActivity: listener => conversation.onThreadActivity(listener),
    }
  }

  return {
    id: 'conversation',
    botDatabase: () => conversation.databaseHandle(),
    onThreadDeleted: listener => conversation.onThreadDeleted(listener),
    botConversationPort: () => conversation.botConversationPort(),
    managedTaskConversationPort: () => managedConversation,
    mobileConversationPort: () => buildMobileConversationPort(),
    activityCount: collaboration.activityCount,
    ownsWorkspace: collaboration.ownsWorkspace,
    quiesce(tier) {
      conversation.quiesce(tier)
    },
    shutdown: collaboration.shutdown,
    async dispatchRuntime(method, raw, root, context) {
      if (method === 'runtime.conversationListAll' || method === 'runtime.conversationSearchAll') {
        const native = context.native
        if (!native || context.workspace) {
          throw new DaemonError('E_DENIED', 'Aggregated conversation access requires protected desktop profile authority.')
        }
        ports.assertOwner()
        ports.assertReady()
        native.assertProduct()
        if (ports.isClosed() || ports.isReleased()) {
          throw new DaemonError('E_UNAVAILABLE', 'Conversation admission is closed.')
        }
        const ownerId = native.actor.userId
        const underlyingMethod = method === 'runtime.conversationListAll' ? 'runtime.conversationList' : 'runtime.conversationSearch'

        if (method === 'runtime.conversationListAll') {
          const input = runtimeBodies[method].parse(raw)
          if (input.targets.length === 0) return { items: [], succeededRoots: [], liveThreadIds: [] }
          const seenRoots = new Set<string>()
          const deduped = new Map<string, ConversationAggregatedThread>()
          const succeededRoots: string[] = []
          let firstError: unknown = null

          for (const target of input.targets) {
            try {
              if (isInsideTaskDir(target.root)) continue
              const verified = checkedDirectory(target.root)
              if (isInsideTaskDir(verified)) continue
              const key = pathKey(verified)
              if (seenRoots.has(key)) continue
              seenRoots.add(key)
              const identity = directoryIdentity(verified)
              const projectId = createHash('sha256').update(JSON.stringify([key, identity])).digest('hex')
              const authority = personalAuthorityForProject(
                { projectId, name: target.projectName, cwd: verified, source: target.source, hasTrellis: false, identity },
                underlyingMethod,
              )
              conversation.activateRestartContinuations(authority)
              const threads = conversation.listThreads(ownerId, 'personal', projectId, {
                archived: input.archived,
                query: input.query,
              })
              succeededRoots.push(verified)
              for (const thread of threads) {
                if (!deduped.has(thread.id)) {
                  deduped.set(thread.id, {
                    thread,
                    cwd: verified,
                    source: target.source,
                    projectName: target.projectName,
                  })
                }
              }
            } catch (error) {
              firstError ??= error
            }
          }

          if (succeededRoots.length === 0 && firstError) throw firstError
          const limit = input.limit ?? 150
          const liveThreadIds = [...deduped.keys()]
          const items = [...deduped.values()]
            .sort((a, b) => {
              const pinDiff = toTimestampMs(b.thread.pinnedAt) - toTimestampMs(a.thread.pinnedAt)
              if (pinDiff !== 0) return pinDiff
              return toTimestampMs(b.thread.updatedAt) - toTimestampMs(a.thread.updatedAt)
            })
            .slice(0, limit)
          return { items, succeededRoots, liveThreadIds }
        }

        const input = runtimeBodies[method].parse(raw)
        if (input.targets.length === 0) return { matches: [] }
        const seenRoots = new Set<string>()
        const deduped = new Map<string, ConversationAggregatedSearchMatch>()
        let succeededCount = 0
        let firstError: unknown = null

        for (const target of input.targets) {
          try {
            if (isInsideTaskDir(target.root)) continue
            const verified = checkedDirectory(target.root)
            if (isInsideTaskDir(verified)) continue
            const key = pathKey(verified)
            if (seenRoots.has(key)) continue
            seenRoots.add(key)
            const identity = directoryIdentity(verified)
            const projectId = createHash('sha256').update(JSON.stringify([key, identity])).digest('hex')
            personalAuthorityForProject(
              { projectId, name: target.projectName, cwd: verified, source: target.source, hasTrellis: false, identity },
              underlyingMethod,
            )
            const matches = conversation.searchThreads(ownerId, 'personal', projectId, {
              query: input.query,
              archived: input.archived,
              limit: input.limit,
            })
            succeededCount += 1
            for (const match of matches) {
              const existing = deduped.get(match.threadId)
              if (!existing || (existing.matchedField === 'title' && match.matchedField === 'body')) {
                deduped.set(match.threadId, {
                  ...match,
                  cwd: verified,
                  source: target.source,
                  projectName: target.projectName,
                })
              }
            }
          } catch (error) {
            firstError ??= error
          }
        }

        if (succeededCount === 0 && firstError) throw firstError
        const limit = input.limit ?? 25
        const matches = [...deduped.values()]
          .sort((a, b) => toTimestampMs(b.updatedAt) - toTimestampMs(a.updatedAt))
          .slice(0, limit)
        return { matches }
      }
      if (method === 'runtime.conversationTaskScope') {
        const native = context.native
        if (!native || context.workspace) throw new DaemonError('E_DENIED', 'Opening a task conversation requires protected desktop profile authority.')
        const current = (): void => {
          ports.assertOwner()
          ports.assertReady()
          native.assertProduct()
          if (ports.isClosed() || ports.isReleased()) throw new DaemonError('E_UNAVAILABLE', 'Conversation admission is closed.')
        }
        const { scope } = await resolveDaemonConversationTask(profile, nativeConversationTaskSchema.parse(raw), native.actor.userId, current)
        return { scope }
      }
      if (method === 'runtime.taskPlanningCatalog') {
        const { instanceId, purpose } = runtimeBodies[method].parse(raw)
        const { cwd, userId, guard } = planningWorkspace(context, method)
        if (pathKey(cwd) !== pathKey(checkedDirectory(profileData(profile).workspace))) {
          throw new DaemonError('E_DENIED', '规划模型查询需要宿主管理的查询授权。')
        }
        const drivers = conversationDrivers.list().map(summarizeConversationDriver)
          .filter(driver => driver.taskAccess?.[purpose ?? 'planning'])
        if (!instanceId) return { drivers, ...(purpose && { purpose }) } satisfies TaskPlanningRuntimeCatalog
        if (!drivers.some(driver => driver.instanceId === instanceId)) {
          throw new DaemonError('E_UNAVAILABLE', purpose === 'execution' ? '此引擎没有托管工作副本执行能力。' : '此引擎没有原工程只读规划能力。')
        }
        const catalogRoot = ownedDirectory(profile, 'conversation-planning-catalog')
        const identity = directoryIdentity(catalogRoot)
        const assertCatalog = (): void => {
          guard()
          if (directoryIdentity(catalogRoot) !== identity || readdirSync(catalogRoot).length !== 0) {
            throw new DaemonError('E_CONFLICT', '规划模型探测需要原来的空目录。')
          }
        }
        const projectId = createHash('sha256').update(JSON.stringify([userId, pathKey(catalogRoot), identity, 'planning-catalog'])).digest('hex')
        const nativeDescriptor = await conversation.describeDriver(catalogRoot, projectId, instanceId, assertCatalog, {
          ordinaryTask: true, ownerScope: 'planning-catalog', purpose: purpose ?? 'planning'
        })
        assertCatalog()
        const descriptor = purpose === 'execution' ? {
          ...nativeDescriptor,
          actions: {
            ...nativeDescriptor.actions,
            execution: {
              state: 'unknown' as const,
              source: 'host-policy' as const,
              detail: '模型可从原生目录选择。正式启动后会核对原工作副本和执行能力。'
            }
          }
        } : nativeDescriptor
        return { drivers, descriptor, ...(purpose && { purpose }) } satisfies TaskPlanningRuntimeCatalog
      }
      if (method === 'runtime.taskPlanningLaunch' || method === 'runtime.taskPlanningObserve' || method === 'runtime.taskPlanningStop') {
        const input = runtimeBodies[method].parse(raw)
        const mode = method === 'runtime.taskPlanningLaunch' ? 'launch' : method === 'runtime.taskPlanningObserve' ? 'observe' : 'stop'
        const requestedCommand = method === 'runtime.taskPlanningStop'
          ? runtimeBodies['runtime.taskPlanningStop'].parse(input).stopCommandId
          : input.commandId
        if (mode !== 'observe' && context.commandId !== requestedCommand) throw new DaemonError('E_CONFLICT', '规划操作须沿用原命令编号。')
        const { cwd, guard, userId } = planningWorkspace(context, method)
        const launch = await resolveTaskPlanningLaunch(profile, input, userId, guard, mode)
        if (pathKey(cwd) !== pathKey(launch.authority.cwd)) throw new DaemonError('E_DENIED', '规划不属于已授权的原工程。')
        guard()
        if (mode === 'observe') return observePlanningConversation(conversation, launch)
        if (mode === 'stop') {
          const { ownerId, spaceId, projectId } = launch.authority
          const receipt = conversation.readCommand(launch.commandId, ownerId, spaceId, projectId)
          const cleanupConfirmed = await conversation.cleanupTaskConversation(
            { receipt, commandId: requestedCommand, instanceId: launch.selection.instanceId },
            { ...launch.authority, assertCurrent: guard, assertSpawnCurrent: guard }
          )
          guard()
          return { threadId: null, runId: null, state: cleanupConfirmed ? 'cancelled' : 'unknown', cleanupConfirmed }
        }
        if (!conversationDrivers.require(launch.selection.instanceId).planningAccess) {
          throw new DaemonError('E_UNAVAILABLE', '此引擎没有原工程只读规划能力。')
        }
        return startPlanningConversation(conversation, launch)
      }

      const scopedConversation = (): Promise<ScopedConversationAuthority> => conversationAuthority(context, raw, method)
      switch (method) {
        case 'runtime.collaborationStart':
        case 'runtime.collaborationList':
        case 'runtime.collaborationControl':
          return collaboration.dispatch(method, raw, await scopedConversation(), context.commandId)
        case 'runtime.conversationModels': {
          const { instanceId } = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          if (authority.taskWritable === false) throw new DaemonError('E_DENIED', '任务当前不可启动引擎。')
          return conversation.listModels(root, authority.projectId, instanceId, authority.assertSpawnCurrent, authority.binding.kind === 'task')
        }
        case 'runtime.conversationDrivers': {
          runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          return conversationDrivers.list()
            .filter(driver => authority.binding.kind === 'personal' || driver.ordinaryTaskAccess)
            .map(summarizeConversationDriver)
        }
        case 'runtime.conversationDescribeDriver': {
          const { instanceId, refresh } = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          if (authority.taskWritable === false) throw new DaemonError('E_DENIED', '任务当前不可启动引擎。')
          return conversation.describeDriver(root, authority.projectId, instanceId, authority.assertSpawnCurrent, {
            ordinaryTask: authority.binding.kind === 'task', refresh
          })
        }
        case 'runtime.conversationCreate': {
          const { role, personalPreferences, ...input } = runtimeBodies[method].parse(raw)
          if (context.commandId !== input.commandId) throw new DaemonError('E_DENIED', 'The conversation command ID does not match its admitted dispatch.')
          const authority = await scopedConversation()
          if (authority.taskWritable === false) throw new DaemonError('E_DENIED', '任务当前不可发送消息。')
          assertWorkTaskSource(authority, input.text, input.workTaskSourceText)
          if (role && (authority.binding.kind !== 'personal' || pathKey(authority.cwd) === pathKey(profileData(profile).workspace))) {
            throw new DaemonError('E_DENIED', '项目角色只能从当前工程开始对话。')
          }
          return conversation.createThread({
            ...input,
            ...authority,
            knowledgePageId: input.knowledgePageId,
            ...(role && { role: { selection: role, resolve: () => resolveProjectRole(authority.cwd, role, input) } }),
            personalPreference: personalSend(personalPreferences, authority, input.commandId, 'create'),
            assertCurrent: authority.assertSpawnCurrent,
            assertAuthorityCurrent: authority.assertCurrent
          })
        }
        case 'runtime.conversationWorkTaskDraftStart':
        case 'runtime.conversationWorkTaskDraftRead': {
          const authority = await scopedConversation()
          if (!isPersonalWork(authority)) throw new DaemonError('E_DENIED', '任务草稿须从原 Work 对话打开。')
          if (method === 'runtime.conversationWorkTaskDraftRead') return conversation.readWorkTaskDraft(runtimeBodies[method].parse(raw), authority)
          const input = runtimeBodies[method].parse(raw)
          if (input.commandId !== context.commandId) throw new DaemonError('E_CONFLICT', '请沿原命令整理任务草稿。')
          return conversation.startWorkTaskDraft(input, authority)
        }
        case 'runtime.conversationList': {
          const filter = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          if (authority.binding.kind === 'personal') conversation.activateRestartContinuations(authority)
          return conversation.listThreads(authority.ownerId, authority.spaceId, authority.projectId, filter)
        }
        case 'runtime.conversationSearch': {
          const filter = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          return conversation.searchThreads(authority.ownerId, authority.spaceId, authority.projectId, filter)
        }
        case 'runtime.conversationCheckpointDiff': {
          const input = runtimeBodies[method].parse(raw)
          return conversation.readCheckpointDiff(input, await scopedConversation())
        }
        case 'runtime.conversationTranslateReasoning': {
          const input = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          if (authority.taskWritable === false) throw new DaemonError('E_DENIED', '任务当前不可启动引擎。')
          return conversation.translateReasoning(input, authority, authority.assertSpawnCurrent)
        }
        case 'runtime.conversationDraftCommitMessage': {
          const input = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          if (authority.taskWritable === false) throw new DaemonError('E_DENIED', '任务当前不可启动引擎。')
          return conversation.draftCommitMessage(input, authority, authority.assertSpawnCurrent)
        }
        case 'runtime.conversationRead': {
          const input = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          if (authority.taskWritable !== false) {
            conversation.activateRestartContinuations(authority, { threadId: input.threadId, artifactMcp: input.artifactMcp })
          }
          return conversation.readThread(input.threadId, authority.ownerId, authority.spaceId, authority.projectId, authority.cwd)
        }
        case 'runtime.conversationCommand': {
          const input = runtimeBodies[method].parse(raw)
          const { ownerId, spaceId, projectId } = await scopedConversation()
          return conversation.readCommand(input.commandId, ownerId, spaceId, projectId)
        }
        case 'runtime.conversationEvents': {
          const input = runtimeBodies[method].parse(raw)
          return conversation.readEvents(input, await scopedConversation())
        }
        case 'runtime.conversationApply': {
          const { command, knowledgePageId, artifactMcp, personalPreferences } = runtimeBodies[method].parse(raw)
          if (context.commandId !== command.commandId) throw new DaemonError('E_DENIED', 'The conversation command ID does not match its admitted dispatch.', 'not-admitted')
          const authority = await scopedConversation()
          if (command.type === 'message.dispatch') assertWorkTaskSource(authority, command.text, command.workTaskSourceText)
          return conversation.command(
            command,
            {
              ...authority,
              knowledgePageId,
              personalPreference: command.type === 'message.dispatch' ? personalSend(personalPreferences, authority, command.commandId, 'dispatch') : undefined
            },
            artifactMcp
          )
        }
        case 'runtime.conversationThreadCommand':
          return conversation.readThreadCommand(runtimeBodies[method].parse(raw), await scopedConversation())
        case 'runtime.conversationEventDelta': {
          const input = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          if (input.observe) {
            authority.assertSpawnCurrent()
            return conversation.observeEventDelta(input, input.observe, authority)
          }
          if (authority.taskWritable !== false) {
            conversation.activateRestartContinuations(authority, { threadId: input.threadId, allowWithoutArtifactMcp: true })
          }
          return conversation.readEventDelta(input, authority)
        }
        case 'runtime.conversationHistory':
          return conversation.readHistory(runtimeBodies[method].parse(raw), await scopedConversation())
        case 'runtime.conversationAttachmentStage': {
          const input = runtimeBodies[method].parse(raw)
          const { draftId, threadId, requestId, generation } = input
          const authority = await scopedConversation()
          if (authority.taskWritable === false) throw new DaemonError('E_DENIED', '任务当前不可添加附件。')
          const target = { draftId, threadId, requestId, generation }
          if ('knowledge' in input) return conversation.stageKnowledgeAttachment(target, input.knowledge, authority)
          const { data, name, mimeType, source } = input
          const bytes = Buffer.from(data, 'base64')
          if (bytes.toString('base64') !== data) throw new DaemonError('E_INVALID_ARG', '附件内容编码无效。')
          return conversation.stageAttachment(target, { name, mimeType, source, bytes }, authority)
        }
        case 'runtime.conversationAttachmentList':
          return conversation.listAttachments(runtimeBodies[method].parse(raw), await scopedConversation())
        case 'runtime.conversationAttachmentRelease':
          return conversation.releaseAttachment(runtimeBodies[method].parse(raw), await scopedConversation())
        case 'runtime.conversationAttachmentRead': {
          const content = await conversation.readAttachment(runtimeBodies[method].parse(raw), await scopedConversation())
          if (!content) return null
          const { bytes, ...metadata } = content
          return { ...metadata, data: Buffer.from(bytes).toString('base64') }
        }
        default:
          throw new DaemonError('E_INVALID_ARG', 'Unsupported conversation runtime method.')
      }
    }
  }
}

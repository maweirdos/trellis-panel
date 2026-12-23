import { cruxWorkspaceStatus } from '@main/services/crux/connection-service'
import { pathKey } from '@main/services/private-conversations/files'
import type { RuntimeBody } from '@shared/daemon-runtime'
import { ipcFail, IpcErrorCode, type IpcFail } from '@shared/ipc-errors'
import {
  formatUserFacingExecutionError,
  panelSessionAuthority,
  type TaskExecutionSession,
} from '@shared/task-execution-session'
import { buildRideAlongDelta, computeTaskBriefDigest } from './context-envelope'
import { assertPanelDirectories, assertPanelPurpose, capturePanelSource, panelExecutionDirectory } from './panel-admission'

export type TaskConversationApplyBody = RuntimeBody<'runtime.conversationApply'>

export interface TaskCommandPostApplyMeta {
  readonly sourceDigest?: string
  readonly continuationDigest?: string
  readonly brief?: {
    readonly acceptanceCriteria: string[]
    readonly confirmedNotes: string[]
  }
  readonly nextContextDigest?: string
  readonly hasDelta?: boolean
  readonly userText?: string
}

export type TaskCommandPolicyOutcome =
  | {
      readonly ok: true
      readonly sessionId?: string
      readonly executionCwd: string
      readonly body: TaskConversationApplyBody
      readonly isCurrent: () => boolean
      readonly postApply?: TaskCommandPostApplyMeta
    }
  | {
      readonly ok: false
      readonly failure: IpcFail
    }

const MUTATING_WRITE_COMMANDS = new Set([
  'message.dispatch',
  'message.edit-and-rerun',
  'thread.handoff',
  'provider.switch',
  'thread.runtime-mode.set',
  'queued-message.promote-to-steer',
])

const REQUIRES_ACTIVE_PURPOSE_COMMANDS = new Set([
  'message.dispatch',
  'message.edit-and-rerun',
  'thread.handoff',
  'queued-message.promote-to-steer',
])

export interface TaskCommandPolicyContext {
  readonly isDisposed: () => boolean
  readonly isStopping: (sessionId: string) => boolean
  readonly isStopRequestedDuringPreparation: (sessionId: string) => boolean
  readonly getSession: (sessionId: string) => TaskExecutionSession | undefined
  readonly assertSessionCurrent: (sessionId: string) => void
  readonly getWorkspaceStatus?: () => Promise<{ readonly key: string; readonly state: string }>
}

function mergeHiddenContext(existing: string | undefined, deltaHidden: string | undefined): string | undefined {
  const parts = [existing?.trim(), deltaHidden?.trim()].filter((part): part is string => Boolean(part))
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

/**
 * 任务执行会话的轻量纯策略前置钩子（< 2ms，零额外 IPC / 零目录探测 / 零 git 快照阻塞）：
 * 统一承接 4 项任务域安全不变式中的写前校验与验收增量注入，随后直接放行给守护进程 `ConversationKernel`。
 *
 * 1. 工作树与仓库物理目录身份防替换校验（`assertPanelDirectories`）
 * 2. 值守机器人接管互斥与只读/非实施会话写保护
 * 3. 任务归属与权威源一致性核验（`capturePanelSource`，纯内存快照）
 * 4. 验收条件/已确认笔记变更增量注入（`buildRideAlongDelta` → `command.hiddenContext`）
 */
export async function prepareTaskExecutionCommand(
  session: TaskExecutionSession | undefined,
  root: string,
  body: TaskConversationApplyBody,
  current: () => boolean,
  context: TaskCommandPolicyContext,
  overrideBrief?: { readonly acceptanceCriteria?: string[]; readonly confirmedNotes?: string[] },
): Promise<TaskCommandPolicyOutcome> {
  const { command } = body
  if (body.task || !session) {
    return { ok: true, executionCwd: root, body, isCurrent: current }
  }

  const failNotAdmitted = (code: IpcErrorCode, message: string): TaskCommandPolicyOutcome => ({
    ok: false,
    failure: ipcFail(code, message, { commandId: command.commandId, outcome: 'not-admitted' }),
  })

  if (session.threadId !== command.threadId || pathKey(panelExecutionDirectory(session.workspace)) !== pathKey(root)) {
    return failNotAdmitted(IpcErrorCode.Conflict, '原会话或目录已变化。')
  }

  let executionCwd: string
  try {
    executionCwd = assertPanelDirectories(session.workspace)
  } catch (error) {
    return failNotAdmitted(IpcErrorCode.Conflict, formatUserFacingExecutionError(error, '原任务执行目录已变化。'))
  }

  const checkDirectoryCurrent = (): boolean => {
    try {
      context.assertSessionCurrent(session.id)
      return !context.isDisposed()
        && current()
        && !context.isStopping(session.id)
        && !context.isStopRequestedDuringPreparation(session.id)
        && context.getSession(session.id)?.threadId === command.threadId
        && assertPanelDirectories(session.workspace) === executionCwd
    } catch {
      return false
    }
  }

  if (!MUTATING_WRITE_COMMANDS.has(command.type)) {
    return {
      ok: true,
      sessionId: session.id,
      executionCwd,
      body,
      isCurrent: checkDirectoryCurrent,
    }
  }

  if (session.botDelegation?.state === 'driving') {
    return failNotAdmitted(IpcErrorCode.Conflict, '请先从值守机器人接回控制权。')
  }

  let workspaceStatus: { readonly key: string; readonly state: string }
  try {
    workspaceStatus = await (context.getWorkspaceStatus ?? cruxWorkspaceStatus)()
  } catch (error) {
    return failNotAdmitted(IpcErrorCode.Conflict, formatUserFacingExecutionError(error, '无法核对当前工作区状态。'))
  }
  if (workspaceStatus.state === 'access-revoked') {
    return failNotAdmitted(IpcErrorCode.Denied, '当前团队工作区权限已失效，请重新连接核对。')
  }
  if (session.workspaceKey !== 'local' && workspaceStatus.state !== 'connected') {
    return failNotAdmitted(IpcErrorCode.Denied, '团队连接已断开，请重新连接后操作。')
  }
  const authority = panelSessionAuthority(session, workspaceStatus.key)
  if (!authority.resumable) {
    return failNotAdmitted(IpcErrorCode.Denied, authority.viewOnlyReason ?? '当前任务会话不支持此操作。')
  }

  const writableImplement = session.workspace.isolation !== 'readonly' && session.intent === 'implement'
  if (command.type === 'thread.runtime-mode.set') {
    if (session.stopIntent || session.status === 'stopping' || session.status === 'reconciling') {
      return failNotAdmitted(IpcErrorCode.Conflict, '请先核对原回合和工具的执行结果。')
    }
    if (!writableImplement) {
      return failNotAdmitted(IpcErrorCode.Denied, '只读或非实施会话不支持切换执行权限。')
    }
    return { ok: true, sessionId: session.id, executionCwd, body, isCurrent: checkDirectoryCurrent }
  }

  if (command.type === 'provider.switch') {
    if (session.stopIntent || session.status === 'stopping' || session.status === 'reconciling') {
      return failNotAdmitted(IpcErrorCode.Conflict, '请先核对原回合和工具的执行结果。')
    }
    if (!writableImplement) {
      return failNotAdmitted(IpcErrorCode.Denied, '只读或非实施会话不支持切换引擎或模型。')
    }
    return { ok: true, sessionId: session.id, executionCwd, body, isCurrent: checkDirectoryCurrent }
  }

  if (command.type === 'thread.handoff' || command.type === 'message.dispatch' || command.type === 'message.edit-and-rerun') {
    const crossInstance = command.instanceId !== session.engine.instanceId
    if (crossInstance && !writableImplement) {
      return failNotAdmitted(IpcErrorCode.Denied, '只读或非实施会话不支持切换引擎。')
    }
  }

  if (REQUIRES_ACTIVE_PURPOSE_COMMANDS.has(command.type)) {
    if (session.stopIntent || session.status === 'stopping' || session.status === 'reconciling') {
      return failNotAdmitted(IpcErrorCode.Conflict, '请先核对原回合和工具的执行结果。')
    }
    try {
      assertPanelPurpose(session)
    } catch (error) {
      return failNotAdmitted(IpcErrorCode.Denied, formatUserFacingExecutionError(error, '当前任务会话不支持此操作。'))
    }
  }

  let source: Awaited<ReturnType<typeof capturePanelSource>>
  try {
    source = await capturePanelSource(session, checkDirectoryCurrent, 'follow-up')
  } catch (error) {
    return failNotAdmitted(IpcErrorCode.Conflict, formatUserFacingExecutionError(error, '原任务或工作区已变化，已取消发送。'))
  }

  const combinedIsCurrent = (): boolean => checkDirectoryCurrent() && source.isCurrent()
  if (!combinedIsCurrent()) {
    return failNotAdmitted(IpcErrorCode.Conflict, '原任务或会话已变化，已取消发送。')
  }

  if (command.type === 'queued-message.promote-to-steer') {
    if (session.sourceDigest && source.digest !== session.sourceDigest) {
      return failNotAdmitted(IpcErrorCode.Conflict, '排队时的任务要求已变化，请核对后再补充。')
    }
    return { ok: true, sessionId: session.id, executionCwd, body, isCurrent: combinedIsCurrent }
  }

  if (command.type === 'message.dispatch' || command.type === 'thread.handoff') {
    const latestBrief = source.brief ?? {
      acceptanceCriteria: overrideBrief?.acceptanceCriteria ?? session.brief.acceptanceCriteria,
      confirmedNotes: overrideBrief?.confirmedNotes ?? session.brief.confirmedNotes,
    }
    if (source.brief && (
      (overrideBrief?.acceptanceCriteria && JSON.stringify(overrideBrief.acceptanceCriteria) !== JSON.stringify(latestBrief.acceptanceCriteria))
      || (overrideBrief?.confirmedNotes && JSON.stringify(overrideBrief.confirmedNotes) !== JSON.stringify(latestBrief.confirmedNotes))
    )) {
      return failNotAdmitted(IpcErrorCode.Conflict, '验收条件或已确认笔记已变化，请查看任务里的最新要求。')
    }
    const previousEmpty = !session.brief.acceptanceCriteria.some((item) => item.trim().length > 0)
      && !session.brief.confirmedNotes.some((item) => item.trim().length > 0)
    const latestEmpty = !latestBrief.acceptanceCriteria.some((item) => item.trim().length > 0)
      && !latestBrief.confirmedNotes.some((item) => item.trim().length > 0)
    const previousDigest = previousEmpty && latestEmpty
      ? undefined
      : session.sourceDigest === source.digest
        ? session.brief.contextDigest
        : previousEmpty
          ? undefined
          : computeTaskBriefDigest(session.brief.acceptanceCriteria, session.brief.confirmedNotes)
    const delta = buildRideAlongDelta(previousDigest, latestBrief, command.text)
    const nextHidden = mergeHiddenContext(command.hiddenContext, delta.hiddenContext)
    const enrichedCommand = nextHidden !== command.hiddenContext
      ? { ...command, ...(nextHidden ? { hiddenContext: nextHidden } : {}) }
      : command
    return {
      ok: true,
      sessionId: session.id,
      executionCwd,
      body: enrichedCommand === command ? body : { ...body, command: enrichedCommand },
      isCurrent: combinedIsCurrent,
      postApply: {
        sourceDigest: source.digest,
        continuationDigest: source.continuationDigest,
        brief: latestBrief,
        nextContextDigest: delta.nextDigest,
        hasDelta: delta.hasDelta,
        userText: delta.userText,
      },
    }
  }

  return { ok: true, sessionId: session.id, executionCwd, body, isCurrent: combinedIsCurrent }
}

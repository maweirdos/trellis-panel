import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import { ipcInvoke } from '../../shared/ipc-channels'
import { worktreeResourceRequestSchema } from '../../shared/task-worktree-resources'
import { taskAdoptionPreviewRequestSchema, taskAdoptionRequestSchema } from '../../shared/task-adoption'
import { taskEditorRequestSchema } from '../../shared/task-editor'
import { taskChangesRequestSchema } from '../../shared/task-changes'
import { codeDeliveryExecuteSchema, codeDeliveryPreviewSchema } from '../../shared/task-code-delivery'
import { taskReleaseRequestSchema } from '../../shared/task-release'
import { taskVerificationRequestSchema } from '../../shared/task-verification'
import { taskEditor } from '../services/task-execution/task-editor'
import { inspectVerification, recordVerification } from '../services/task-execution/verification'
import {
  type TaskExecutionResult,
  formatUserFacingExecutionError,
  taskExecutionDeletePreflightInputSchema,
  taskExecutionHandToBotInputSchema,
  taskExecutionInspectRepoInputSchema,
  taskExecutionLaunchRequestSchema,
  taskExecutionListEnginesInputSchema,
  taskExecutionListFilterSchema,
  taskExecutionRemoveInputSchema,
  taskExecutionRespondApprovalInputSchema,
  taskExecutionRunChecksInputSchema,
  taskExecutionSessionIdSchema,
  taskExecutionSteerInputSchema,
  taskExecutionSyncOutputsInputSchema,
} from '../../shared/task-execution-session'
import { getTaskExecutionOrchestrator } from '../services/task-execution/orchestrator'
import { personalLaunchGuard } from '../services/crux/personal/launch'
import { captureAppWindowDocument } from '../services/window-navigation'
import type { WindowDeps } from './deps'
import { handle } from './registry'

function assertTrustedMainFrame(
  deps: WindowDeps,
  event: IpcMainInvokeEvent,
): { ok: true; window: BrowserWindow; current: () => boolean } | { ok: false; result: TaskExecutionResult<never> } {
  const win = deps.getMain()
  if (!win || win.isDestroyed()) {
    return {
      ok: false,
      result: { ok: false, code: 'FORBIDDEN', error: '主窗口不可用，拒绝执行任务操作' },
    }
  }
  const current = captureAppWindowDocument(win, event)
  if (
    event.sender !== win.webContents ||
    !event.senderFrame ||
    event.senderFrame.parent !== null ||
    event.senderFrame !== win.webContents.mainFrame ||
    !current
  ) {
    return {
      ok: false,
      result: {
        ok: false,
        code: 'FORBIDDEN',
        error: '安全拦截：仅允许受信任的应用主框架发起任务执行请求',
      },
    }
  }
  return { ok: true, window: win, current: () => deps.getMain() === win && current() }
}

function registerValidated<S extends z.ZodTypeAny, R>(
  channel: string,
  deps: WindowDeps,
  schema: S,
  executor: (input: z.infer<S>, window: BrowserWindow, current: () => boolean) => Promise<TaskExecutionResult<R>>,
): void {
  handle(channel, async (event, rawInput: unknown) => {
    const auth = assertTrustedMainFrame(deps, event)
    if (!auth.ok) {
      return auth.result
    }
    const parsed = schema.safeParse(rawInput)
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]
      const issueDetail = firstIssue
        ? `${firstIssue.path.join('.') || 'input'}: ${firstIssue.message}`
        : '参数格式无效'
      return {
        ok: false,
        code: 'INVALID_ARGS',
        error: channel === ipcInvoke.taskExecution.launch
          ? '请明确选择工作目录、引擎实例、模型和权限，并核对参数。'
          : `参数校验失败 (${issueDetail})`,
      } satisfies TaskExecutionResult<never>
    }
    try {
      return await executor(parsed.data, auth.window, auth.current)
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : undefined
      return {
        ok: false,
        ...(code ? { code } : {}),
        error: formatUserFacingExecutionError(error, '任务执行请求处理失败，请稍后重试。'),
      } satisfies TaskExecutionResult<never>
    }
  })
}

export function registerTaskExecutionIpc(deps: WindowDeps): void {
  const orchestrator = getTaskExecutionOrchestrator()

  registerValidated(
    ipcInvoke.taskExecution.list,
    deps,
    taskExecutionListFilterSchema.optional(),
    (filter) => orchestrator.list(filter),
  )

  registerValidated(
    ipcInvoke.taskExecution.get,
    deps,
    taskExecutionSessionIdSchema,
    (sessionId) => orchestrator.get(sessionId),
  )

  registerValidated(
    ipcInvoke.taskExecution.inspectRepo,
    deps,
    taskExecutionInspectRepoInputSchema,
    (repoRoot) => orchestrator.inspectRepo(repoRoot),
  )

  registerValidated(
    ipcInvoke.taskExecution.listEngines,
    deps,
    taskExecutionListEnginesInputSchema,
    (input, _window, current) => orchestrator.listEngines(input, current),
  )

  registerValidated(
    ipcInvoke.taskExecution.pickRepo,
    deps,
    z.unknown().optional(),
    (_unused, win) => orchestrator.pickRepo(win),
  )

  registerValidated(
    ipcInvoke.taskExecution.launch,
    deps,
    taskExecutionLaunchRequestSchema,
    async (req, _window, current) => orchestrator.launch(req, await personalLaunchGuard(req, current)),
  )

  registerValidated(
    ipcInvoke.taskExecution.steer,
    deps,
    taskExecutionSteerInputSchema,
    async (input, _window, current) => {
      const session = await orchestrator.get(input.sessionId)
      if (!session.ok) return session
      return orchestrator.steer(input, await personalLaunchGuard(session.data, current))
    },
  )

  registerValidated(
    ipcInvoke.taskExecution.respondApproval,
    deps,
    taskExecutionRespondApprovalInputSchema,
    (input, _window, current) => orchestrator.respondApproval(input, current),
  )

  registerValidated(
    ipcInvoke.taskExecution.stop,
    deps,
    taskExecutionSessionIdSchema,
    (sessionId) => orchestrator.stop(sessionId),
  )

  registerValidated(
    ipcInvoke.taskExecution.handToBot,
    deps,
    taskExecutionHandToBotInputSchema,
    async (input, _window, current) => {
      const session = await orchestrator.get(input.sessionId)
      if (!session.ok) return session
      return orchestrator.handToBot(input, await personalLaunchGuard(session.data, current))
    },
  )

  registerValidated(
    ipcInvoke.taskExecution.reclaimFromBot,
    deps,
    taskExecutionSessionIdSchema,
    (sessionId) => orchestrator.reclaimFromBot(sessionId),
  )

  registerValidated(
    ipcInvoke.taskExecution.runChecks,
    deps,
    taskExecutionRunChecksInputSchema,
    (input) => orchestrator.runChecks(input),
  )

  registerValidated(ipcInvoke.taskExecution.readChanges, deps, taskChangesRequestSchema,
    (input, _window, current) => orchestrator.readChanges(input, current))
  registerValidated(ipcInvoke.taskExecution.revertTurn, deps, taskExecutionSessionIdSchema,
    (sessionId, window, current) => orchestrator.revertTurn(sessionId, window, current))

  registerValidated(ipcInvoke.taskExecution.editor, deps, taskEditorRequestSchema, taskEditor)
  registerValidated(ipcInvoke.taskExecution.previewCodeDelivery, deps, codeDeliveryPreviewSchema,
    (input, _window, current) => orchestrator.previewCodeDelivery(input, current))
  registerValidated(ipcInvoke.taskExecution.executeCodeDelivery, deps, codeDeliveryExecuteSchema,
    (input, window, current) => orchestrator.executeCodeDelivery(input, window, current))
  registerValidated(ipcInvoke.taskExecution.release, deps, taskReleaseRequestSchema,
    (input, window, current) => orchestrator.release(input, window, current))
  registerValidated(ipcInvoke.taskExecution.inspectVerification, deps, taskExecutionSessionIdSchema,
    async sessionId => ({ ok: true as const, data: await inspectVerification(sessionId) }))
  registerValidated(ipcInvoke.taskExecution.recordVerification, deps, taskVerificationRequestSchema,
    (input, _window, current) => recordVerification(input, current))
  registerValidated(ipcInvoke.taskExecution.previewAdoption, deps, taskAdoptionPreviewRequestSchema,
    (input, _window, current) => orchestrator.previewAdoption(input, current))
  registerValidated(ipcInvoke.taskExecution.adoptChanges, deps, taskAdoptionRequestSchema,
    (input, _window, current) => orchestrator.adoptChanges(input, current))

  registerValidated(
    ipcInvoke.taskExecution.readArtifact,
    deps,
    z.strictObject({
      sessionId: taskExecutionSessionIdSchema,
      runId: z.string().min(1).max(512),
      path: z.string().min(1).max(256),
    }),
    (input, _window, current) => orchestrator.readArtifact(input, current),
  )

  registerValidated(
    ipcInvoke.taskExecution.syncOutputs,
    deps,
    taskExecutionSyncOutputsInputSchema,
    (input) => orchestrator.syncOutputs(input),
  )

  registerValidated(
    ipcInvoke.taskExecution.startReview,
    deps,
    taskExecutionSessionIdSchema,
    (sessionId) => orchestrator.startReview(sessionId),
  )

  registerValidated(
    ipcInvoke.taskExecution.preflightRemove,
    deps,
    taskExecutionDeletePreflightInputSchema,
    (input) => orchestrator.preflightRemove(input),
  )

  registerValidated(ipcInvoke.taskExecution.worktreeResources, deps, worktreeResourceRequestSchema,
    (input, window, current) => orchestrator.worktreeResources(input, window, current))

  registerValidated(
    ipcInvoke.taskExecution.remove,
    deps,
    taskExecutionRemoveInputSchema,
    (input) =>
      typeof input === 'string'
        ? orchestrator.remove(input)
        : orchestrator.remove(input.sessionId, { force: input.force }),
  )
}

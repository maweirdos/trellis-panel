import { randomUUID } from 'node:crypto'
import * as Effect from 'effect/Effect'
import { DaemonError } from '@main/platform/errors'
import { CodexDriver } from '@main/services/conversation/providers/codex/driver'
import type {
  ConversationDriverEventListener,
  ConversationDriverOpenInput,
  ConversationDriverSession,
} from '@main/services/conversation/providers/registry'
import type { PreflightAgentExecutor } from './preflight-worktree'

export type CodexPreflightOpenDriver = (
  input: ConversationDriverOpenInput,
) => Effect.Effect<ConversationDriverSession, Error>

export interface CodexPreflightExecutorOptions {
  readonly daemonDirectory: string
  readonly assertOwner: () => void
  readonly modelOverride?: () => string | null | undefined
  readonly openDriver?: CodexPreflightOpenDriver
}

function buildPreflightPrompt(instruction: string, attempt: number, previousGateError?: string): string {
  const sections = [
    '[手机隔离副本预做模式 · 严禁触碰原仓库主分支与远端]',
    '你当前运行在独立隔离的 Git Worktree 副本目录中：',
    '1. 只允许在当前工作目录修改必要代码，严禁执行 git push、强推、reset --hard 或改写外部工单。',
    '2. 完成后请简洁列出修改文件与改动要点，宿主随后会自动运行本地验证命令检查退出码。',
    `用户需求：${instruction}`,
  ]
  if (attempt > 1 && previousGateError?.trim()) {
    sections.push(
      `第 ${attempt - 1} 次宿主机验证门禁未通过，请直接根据以下真实报错修复后再收尾：\n${previousGateError.trim().slice(-2000)}`,
    )
  }
  return sections.join('\n\n')
}

function computeWeightedUsageTokens(usage: {
  inputTokens: number
  outputTokens: number
  reasoningOutputTokens?: number
}): number {
  const input = Math.max(0, Math.trunc(usage.inputTokens))
  const output = Math.max(0, Math.trunc(usage.outputTokens))
  const reasoning = Math.max(0, Math.trunc(usage.reasoningOutputTokens ?? 0))
  return input + output * 4 + reasoning * 4
}

/**
 * 构建真实受管的 Codex 隔离预做执行器：
 * - 通过 `CodexDriver.open(..., { managedExecution: true })` 强绑定 `workspaceWrite` 沙箱与子命令禁网（`networkAccess: false`）；
 * - 支持失败后带着真实报错自动重修（受外层最多 2 次约束），响应 AbortSignal 并在结束时强制关闭子进程。
 */
export function createCodexPreflightExecutor(options: CodexPreflightExecutorOptions): PreflightAgentExecutor {
  const openDriver: CodexPreflightOpenDriver = options.openDriver ?? CodexDriver.open

  return async (input) => {
    if (input.engine !== 'codex') {
      throw new DaemonError('E_DENIED', `当前引擎（${input.engine}）不支持受管离线写沙箱。`)
    }
    if (input.signal.aborted) {
      throw new DaemonError('E_CONFLICT', '预做任务已取消。')
    }

    const assertCurrent = (): void => {
      options.assertOwner()
      if (input.signal.aborted) {
        throw new DaemonError('E_CONFLICT', '预做任务已由用户中止或超时。')
      }
    }

    const driver = await Effect.runPromise(
      openDriver({
        instanceId: 'codex-bot-preflight',
        ownerScope: `bot-preflight:${input.preflightId}:${input.attempt}`,
        managedExecution: true,
        directory: options.daemonDirectory,
        cwd: input.worktreePath,
        assertCanSpawn: assertCurrent,
        onSpawn: () => {},
      }),
    )

    let nativeThreadId: string | undefined
    let activeTurnId: string | undefined
    let abortedDuringTurn = false

    const onAbort = (): void => {
      abortedDuringTurn = true
      if (nativeThreadId && activeTurnId && driver.interruptTurn) {
        void Effect.runPromise(
          driver.interruptTurn({ nativeThreadId, turnId: activeTurnId }),
        ).catch(() => {})
      }
    }
    input.signal.addEventListener('abort', onAbort, { once: true })

    try {
      const overrideModel = options.modelOverride?.()?.trim() || ''
      let model = overrideModel
      if (!model) {
        const models = await Effect.runPromise(driver.listModels())
        const picked = models.find(item => item.isDefault) ?? models[0]
        if (!picked) {
          throw new DaemonError('E_UNAVAILABLE', '当前本机 Codex 没有可用模型，请先在设置页检查 Codex 连接或模型目录。')
        }
        model = picked.id
      }

      assertCurrent()
      nativeThreadId = await Effect.runPromise(driver.startThread(model, input.worktreePath))

      let textSummary = ''
      let weightedTokensUsed = 0
      let completedStatus: string | null = null
      let completedError: string | undefined

      const onEvent: ConversationDriverEventListener = (event) => {
        if (event.type === 'turn-receipt') {
          activeTurnId = event.turnId
          if (abortedDuringTurn && nativeThreadId && driver.interruptTurn) {
            void Effect.runPromise(
              driver.interruptTurn({ nativeThreadId, turnId: event.turnId }),
            ).catch(() => {})
          }
          return
        }
        if (event.type === 'text-final') {
          textSummary = event.text.trim()
          return
        }
        if (event.type === 'text-delta' && !textSummary) {
          textSummary = (textSummary + event.text).slice(-1000)
          return
        }
        if (event.type === 'usage') {
          weightedTokensUsed = Math.max(
            weightedTokensUsed,
            computeWeightedUsageTokens(event.usage),
          )
          return
        }
        if (event.type === 'turn-completed') {
          completedStatus = event.status
          completedError = event.error
        }
      }

      const prompt = buildPreflightPrompt(input.instruction, input.attempt, input.previousGateError)
      const returnedTurnId = await Effect.runPromise(
        driver.startTurn(nativeThreadId, input.worktreePath, prompt, model, onEvent, {
          requestId: randomUUID(),
          assertCurrent,
        }),
      )
      activeTurnId = activeTurnId ?? returnedTurnId

      if (
        abortedDuringTurn ||
        input.signal.aborted ||
        completedStatus === 'interrupted' ||
        completedStatus === 'cancelled'
      ) {
        throw new DaemonError('E_CONFLICT', '预做任务在执行过程中被中止。')
      }
      if (completedStatus === 'failed') {
        throw new DaemonError('E_UNAVAILABLE', completedError || 'Codex 在隔离副本中执行本轮修改失败。')
      }

      return {
        summary: (textSummary || '已完成隔离副本修改尝试。').slice(0, 1000),
        weightedTokensUsed,
      }
    } finally {
      input.signal.removeEventListener('abort', onAbort)
      await Effect.runPromise(driver.close()).catch(() => {})
    }
  }
}

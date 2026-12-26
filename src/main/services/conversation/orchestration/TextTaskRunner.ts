import { randomUUID } from 'node:crypto'
import * as Schema from 'effect/Schema'
import { DaemonError } from '@main/platform/errors'
import { aiChat } from '@main/services/ai'
import type {
  ConversationDriverDescriptor,
  ConversationDriverRegistration,
  ConversationDriverSession,
} from '@main/services/conversation/providers/registry'
import { ownedDirectory } from '@main/services/private-conversations/files'
import { getSettings } from '@main/services/store'
import { ModelSelection } from '@shared/conversation/contracts'
import type { ProviderOptionSelections } from '@shared/conversation/model'
import { runBounded } from './EffectWorker'
import { driverSlotKey, TEXT_TASK_SCOPE, type ProviderSessionManager } from './ProviderSessionManager'

const decodeModelSelection = Schema.decodeUnknownSync(ModelSelection)

const TURN_TIMEOUT_MS = 80_000
const LIGHT_MODEL = /(?:^|[^a-z])(?:haiku|mini|nano|flash|lite)(?:[^a-z]|$)/i

export interface TextTask {
  /** 错误与超时提示里的动作名，例如“翻译”。 */
  readonly label: string
  readonly prompt: string
  /** 产生这份材料的回合所用模型；内容不会交给别的供应商。 */
  readonly selection: string
}

export interface TextTaskResult {
  readonly text: string
  readonly model: string
}

export interface TextTaskPorts {
  readonly sessions: ProviderSessionManager
  readonly directory: string
  readonly deadlines: { readonly thread: number }
  readonly shutdownSignal: AbortSignal
  getDriver(instanceId: string): ConversationDriverRegistration | undefined
}

/** 同一供应来源内的轻量模型优先，避免把内容交给原对话没有用过的供应商。 */
function pickModel(descriptor: ConversationDriverDescriptor, current: string): string {
  const own = descriptor.models.find(model => model.id === current)
  const vendor = (id: string): string => id.includes('/') ? id.slice(0, id.indexOf('/')) : ''
  const light = descriptor.models.find(model =>
    LIGHT_MODEL.test(model.id) && model.providerId === own?.providerId && vendor(model.id) === vendor(current))
  return light?.id ?? current
}

function lowEffort(descriptor: ConversationDriverDescriptor, model: string): ProviderOptionSelections | undefined {
  const option = descriptor.options.find(entry =>
    entry.category === 'reasoning' && entry.modelId === model && entry.choices.some(choice => choice.value === 'low'))
  return option && [{ id: option.id, value: 'low' }]
}

/** 单次文字任务：在禁用工具、不保存会话的引擎进程中逐个完成，优先使用原对话的引擎与同源轻量模型。 */
export class TextTaskRunner {
  private tail: Promise<unknown> = Promise.resolve()
  private waiting = 0

  constructor(private readonly ports: TextTaskPorts) {}

  /** 连续请求共用一个进程，最后一个结束后关闭。 */
  run(task: TextTask, assertCurrent: () => void): Promise<TextTaskResult> {
    this.waiting += 1
    const result = this.tail.then(async () => {
      try {
        assertCurrent()
        const selection = decodeModelSelection(JSON.parse(task.selection))
        const registration = this.ports.getDriver(selection.instanceId)
        return registration?.textTasks
          ? await this.withEngine(registration, selection.model, task, assertCurrent)
          : await this.withAppModel(task)
      } finally { this.waiting -= 1 }
    })
    this.tail = result.catch(() => undefined)
    return result
  }

  private async withAppModel(task: TextTask): Promise<TextTaskResult> {
    const { ai } = getSettings()
    if (!ai.enabled || !ai.model) throw new DaemonError('E_UNAVAILABLE', `当前引擎不能${task.label}，也没有可用的应用模型。`)
    const result = await aiChat(ai, [{ role: 'user', content: task.prompt }], { maxTokens: 16_384, signal: this.ports.shutdownSignal })
    if (!result.ok || !result.content?.trim()) throw new DaemonError('E_UNAVAILABLE', result.error?.slice(0, 200) || '模型没有返回内容。')
    return { text: result.content.trim(), model: result.model ?? ai.model }
  }

  private async withEngine(
    registration: ConversationDriverRegistration,
    currentModel: string,
    task: TextTask,
    assertCurrent: () => void,
  ): Promise<TextTaskResult> {
    const { sessions, deadlines, shutdownSignal } = this.ports
    const cwd = ownedDirectory(this.ports.directory, 'text-tasks')
    const { driver, unpin } = await sessions.ensureDriver(cwd, TEXT_TASK_SCOPE, registration, assertCurrent, true, TEXT_TASK_SCOPE)
    let reusable = false
    try {
      const outcome = await sessions.driverFence.run(assertCurrent, () =>
        this.runTurn(driver, cwd, currentModel, task, assertCurrent, deadlines.thread, shutdownSignal))
      reusable = true
      return outcome
    } finally {
      unpin()
      const key = driverSlotKey(registration.instanceId, cwd, TEXT_TASK_SCOPE)
      const owned = sessions.processes.get(key)
      if (owned && (!reusable || this.waiting === 1)) {
        await sessions.closeOwned(key, owned).catch(() => {
          process.emitWarning('A text task engine did not confirm exit.', { code: 'CRUX_TEXT_TASK_CLOSE' })
        })
      }
    }
  }

  private async runTurn(
    driver: ConversationDriverSession,
    cwd: string,
    currentModel: string,
    task: TextTask,
    assertCurrent: () => void,
    stepDeadline: number,
    signal: AbortSignal,
  ): Promise<TextTaskResult> {
    if (!driver.describe) throw new DaemonError('E_UNAVAILABLE', '当前引擎没有可用的模型目录。')
    const descriptor = await runBounded(driver.describe(), stepDeadline, '读取可用模型', signal)
    const model = pickModel(descriptor, currentModel)
    const nativeThreadId = await runBounded(driver.startThread(model, cwd), stepDeadline, `准备${task.label}`, signal)
    // 增量与定稿的条目编号不保证一致，有定稿时只取定稿。
    const finals = new Map<string, string>()
    let streamed = ''
    let status: string | undefined
    let failure: string | undefined
    await runBounded(driver.startTurn(nativeThreadId, cwd, task.prompt, model, event => {
      if (event.type === 'text-delta') streamed += event.text
      else if (event.type === 'text-final') finals.set(event.itemId, event.text)
      else if (event.type === 'turn-completed') { status = event.status; failure = event.error }
    }, { requestId: randomUUID(), modelOptions: lowEffort(descriptor, model), assertCurrent }), TURN_TIMEOUT_MS, task.label, signal)
    if (status !== 'completed') throw new DaemonError('E_UNAVAILABLE', failure?.slice(0, 200) || `引擎没有完成${task.label}。`)
    const text = (finals.size > 0 ? [...finals.values()].join('\n\n') : streamed).trim()
    if (!text) throw new DaemonError('E_UNAVAILABLE', '模型没有返回内容。')
    return { text, model: descriptor.models.find(entry => entry.id === model)?.displayName ?? model }
  }
}

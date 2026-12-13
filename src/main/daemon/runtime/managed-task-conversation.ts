import { createHash } from 'node:crypto'
import type { ConversationAuthority } from '../../../shared/conversation/desktop'
import type { ProviderOptionSelections } from '../../../shared/conversation/model'
import type { NativeTaskStart } from '../../../shared/native-task-execution'
import type { ConversationThreadCommandState } from '../../../shared/conversation/command-runtime'
import { teamRelativePathSchema } from '../../../shared/team-platform'
import { DaemonError } from '../../platform/errors'
import { directoryIdentity, pathKey } from '../../services/private-conversations/files'
import type { ConversationDriverRegistry } from '../../services/conversation/providers/registry'
import type { ConversationRuntime } from './conversation'

export interface ManagedTaskConversationAuthority extends ConversationAuthority {
  readonly binding: {
    readonly kind: 'task'
    readonly mode: 'execution'
    readonly taskId: string
    readonly taskCreatedAt: string
    readonly executionId: string
    readonly generation: number
    readonly nodeId: string
    readonly attempt: number
    readonly assigneeGeneration: number
    readonly materialRevision: string
    readonly codeRevision: string | null
  }
  assertCurrent(): Promise<void>
  assertSpawnCurrent(): void
  beforeManagedSend?(input: { runId: string; nativeThreadId: string; promptDigest: string }): void
}

export interface ManagedTaskConversationRoute {
  readonly digest: string
  readonly adapterVersion: string
  readonly capabilities: readonly string[]
  assertRouteCurrent(): void
}

export interface ManagedTaskConversationRun {
  readonly threadId: string
  readonly runId: string
  readonly nativeThreadId?: string
  readonly nativeTurnId?: string
  readonly engineAccepted: boolean
  readonly dispatch: ConversationThreadCommandState['dispatch']
  readonly promptDigest?: string
  readonly userTextDigest?: string
  readonly changedFiles: readonly string[]
  readonly terminal?: 'completed' | 'failed' | 'cancelled'
  readonly outputSettled: boolean
  readonly finalText?: string
}

export interface ManagedTaskConversationPort {
  plan(cwd: string, engine: NativeTaskStart['engine']): Promise<ManagedTaskConversationRoute>
  launch(input: {
    authority: ManagedTaskConversationAuthority
    commandId: string
    instanceId: string
    model: string
    options?: ProviderOptionSelections
    text: string
  }): Promise<Pick<ManagedTaskConversationRun, 'threadId' | 'runId'>>
  read(authority: ConversationAuthority, commandId: string): ManagedTaskConversationRun | null
  /** Queue one durable correction on the original managed thread. The same commandId never sends twice. */
  correct(input: {
    authority: ManagedTaskConversationAuthority
    threadId: string
    commandId: string
    instanceId: string
    model: string
    options?: ProviderOptionSelections
    text: string
  }): Promise<{ threadId: string; runId: string }>
  close(authority: ConversationAuthority, commandId: string, instanceId: string, correctionIds?: readonly string[]): Promise<void>
}

export function managedTaskConversationPort(input: {
  readonly kernel: ConversationRuntime
  readonly drivers: ConversationDriverRegistry
  assertOwner(): void
}): ManagedTaskConversationPort {
  const { kernel, drivers } = input
  const receipt = (authority: ConversationAuthority, commandId: string) =>
    kernel.readCommand(commandId, authority.ownerId, authority.spaceId, authority.projectId)
  return {
    async plan(cwd, engine) {
      input.assertOwner()
      const selection = engine.conversation
      if (!selection || engine.profileId) throw new DaemonError('E_UNAVAILABLE', '正式执行需要原生实例及其真实模型。')
      const registration = drivers.require(selection.instanceId)
      const adapterVersion = registration.executionAdapterVersion
      if (registration.driverKind !== engine.agentId || !registration.executionAccess || !adapterVersion ||
        selection.options?.length && !registration.turnModelOptions) {
        throw new DaemonError('E_UNAVAILABLE', '所选实例没有原工作副本的托管执行能力。')
      }
      const identity = directoryIdentity(cwd)
      const configuration = registration.bindingKey?.() ?? registration.configurationKey?.()
      const assertRouteCurrent = (): void => {
        input.assertOwner()
        const current = drivers.get(selection.instanceId)
        if (directoryIdentity(cwd) !== identity || !current?.executionAccess || current.driverKind !== registration.driverKind
          || current.executionAdapterVersion !== adapterVersion || selection.options?.length && !current.turnModelOptions
          || (current.bindingKey?.() ?? current.configurationKey?.()) !== configuration) {
          throw new DaemonError('E_CONFLICT', '原工作副本或引擎配置已变化。')
        }
      }
      return {
        digest: createHash('sha256').update(JSON.stringify([pathKey(cwd), identity, engine, configuration, adapterVersion])).digest('hex'),
        adapterVersion, capabilities: ['embeddedContext'], assertRouteCurrent,
      }
    },
    async launch({ authority, commandId, instanceId, model, options, text }) {
      await authority.assertCurrent()
      authority.assertSpawnCurrent()
      const result = kernel.createThread({
        ...authority, commandId, instanceId, model, options, text, title: '任务执行',
        assertCurrent: authority.assertSpawnCurrent, assertAuthorityCurrent: authority.assertCurrent,
      })
      return { threadId: result.threadId, runId: result.runId }
    },
    read(authority, commandId) {
      const evidence = kernel.readManagedTaskRun(authority, commandId)
      if (!evidence) return null
      const { receipt: original, run, messages, turnItems, promptDigest } = evidence
      const terminal = original.dispatch === 'completed' && run.status === 'completed' && !run.outcomeUnknown ? 'completed'
        : run.status === 'cancelled' || run.status === 'interrupted' ? 'cancelled'
          : original.dispatch === 'failed' ? 'failed' : undefined
      const finalMessages = messages.filter(item => item.role === 'assistant' && item.nodeId === null)
      const outputSettled = Boolean(terminal && !run.lifecycle?.backgroundRunning && !finalMessages.some(item => item.streaming))
      const text = messages.find(item => item.role === 'user' && item.id === run.userMessageId)?.text
      const changedFiles = new Set<string>()
      if (terminal === 'completed' && outputSettled) {
        for (const item of turnItems) {
          if (item.type !== 'file_change' || !item.diffStr) continue
          for (const change of item.changes ?? []) {
            if (['add', 'update'].includes(change.operation) && teamRelativePathSchema.safeParse(change.path).success) changedFiles.add(change.path)
          }
        }
      }
      return {
        threadId: original.threadId, runId: run.id, nativeThreadId: run.providerThreadId ?? undefined, nativeTurnId: run.nativeTurnId,
        dispatch: original.dispatch, promptDigest,
        userTextDigest: text === undefined ? undefined : createHash('sha256').update(text, 'utf8').digest('hex'),
        changedFiles: changedFiles.size > 64 ? [] : [...changedFiles].sort(),
        engineAccepted: Boolean(run.engineAcceptedAt), terminal, outputSettled,
        ...(terminal === 'completed' && outputSettled && { finalText: finalMessages.at(-1)?.text }),
      }
    },
    async correct({ authority, threadId, commandId, instanceId, model, options, text }) {
      await authority.assertCurrent()
      authority.assertSpawnCurrent()
      const result = await kernel.command({ type: 'message.dispatch', commandId, threadId,
        messageId: createHash('sha256').update(`correction:${commandId}`, 'utf8').digest('hex').slice(0, 32),
        text, model, instanceId, ...(options?.length ? { options: options.map(option => ({ id: option.id, value: option.value })) } : {}) },
      { ...authority, assertCurrent: authority.assertCurrent })
      if (!result.runId) throw new DaemonError('E_UNKNOWN', '原纠偏尚未取得回合编号，请沿原命令核对。', 'unknown')
      return { threadId: result.threadId, runId: result.runId }
    },
    async close(authority, commandId, instanceId, correctionIds = []) {
      const identity = directoryIdentity(authority.cwd)
      const assertCurrent = (): void => {
        input.assertOwner()
        if (directoryIdentity(authority.cwd) !== identity) throw new DaemonError('E_CONFLICT', '原任务工作副本的物理身份已变化。')
      }
      const original = receipt(authority, commandId)
      const cleanupAuthority = { ...authority, assertCurrent, assertSpawnCurrent: assertCurrent }
      for (const correctionId of correctionIds) {
        const pending = kernel.readManagedTaskRun(authority, correctionId)?.receipt
        if (!pending?.runId || pending.threadId !== original?.threadId || ['completed', 'failed', 'cancelled'].includes(pending.dispatch)) continue
        await kernel.command({ type: 'run.interrupt', threadId: pending.threadId, runId: pending.runId, commandId: `execution-stop:${correctionId}` }, cleanupAuthority).catch(error => {
          if (!(error instanceof DaemonError) || error.code !== 'E_CONFLICT') throw error
        })
      }
      const stopId = `execution-stop:${commandId}`
      const confirmed = await kernel.cleanupTaskConversation({ receipt: original, instanceId, commandId: stopId },
        cleanupAuthority)
      if (!confirmed) throw new DaemonError('E_UNKNOWN', '原任务引擎尚未确认关闭，保留工作副本租约。', 'unknown')
    },
  }
}

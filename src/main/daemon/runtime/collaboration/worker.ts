import type { ConversationRuntime } from '@main/daemon/runtime/conversation'
import { DaemonError } from '@main/platform/errors'
import { commandPayloadDigest } from '@main/services/conversation/persistence/event-store'
import type { ConversationDriverRegistry } from '@main/services/conversation/providers/registry'
import { directoryIdentity, pathKey } from '@main/services/private-conversations/files'
import type { WorkcopyUseRegistry } from '@main/services/workcopy-use/registry'
import type { ConversationAuthority } from '@shared/conversation/desktop'
import { sumRequests } from '@shared/conversation/model-requests'
import { collaborationTargetSchema, type CollaborationAttempt, type CollaborationTarget } from '@shared/model-collaboration'
import { targetConfiguration, targetSource } from './worker-target'
import { collaborationWorkspace, reconcileWriter } from './worker-workspace'
import type { CollaborationWorkspace } from './workspaces'

export type WorkerScope = {
  ownerId: string
  projectId: string
  spaceId: string
  runId: string
  stepId: string
  attempt: number
  commandId: string
  cwd: string
  root: string
  kind: 'plan' | 'implement' | 'review'
  target: CollaborationTarget
  workspace?: CollaborationWorkspace
  assertCurrent(): Promise<void>
  assertSpawnCurrent(): void
}

type WorkerPorts = {
  kernel: ConversationRuntime
  drivers: ConversationDriverRegistry
  directory: string
  registry: WorkcopyUseRegistry
}

type WorkerObservation = {
  state: 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'unknown'
  threadId?: string
  runId?: string
  text?: string
  error?: string
  accepted?: boolean
  question?: { id: string; text: string }
  threadSelection?: CollaborationAttempt['threadSelection']
  confirmedModel?: string
  confirmedOptions?: CollaborationTarget['options']
  usage?: { input: number; output: number }
}

function authorityFor(scope: WorkerScope): ConversationAuthority {
  const { ownerId, spaceId, projectId, runId, stepId, attempt, commandId, cwd, root, kind, target, workspace } = scope
  return {
    ownerId, spaceId: 'collaboration', cwd,
    projectId: commandPayloadDigest({
      ownerId, spaceId, projectId, runId, stepId, attempt, commandId, kind, target,
      root: pathKey(root), cwd: pathKey(cwd), workspace: workspace && { ...workspace, snapshot: undefined },
    }),
    binding: { kind: 'collaboration', access: kind === 'implement' ? 'workspace-write' : 'read-only' },
  }
}

function capture(scope: WorkerScope): WorkerScope {
  const result = collaborationTargetSchema.safeParse(scope.target)
  if (!result.success || !['plan', 'implement', 'review'].includes(scope.kind) || !Number.isSafeInteger(scope.attempt) || scope.attempt < 1 ||
    ![scope.ownerId, scope.spaceId, scope.projectId, scope.runId, scope.stepId, scope.commandId].every(value => value?.trim())) {
    throw new DaemonError('E_INVALID_ARG', '协作步骤身份或指定模型参数无效。')
  }
  return {
    ...scope, target: result.data, workspace: structuredClone(scope.workspace),
    assertCurrent: () => scope.assertCurrent(), assertSpawnCurrent: () => scope.assertSpawnCurrent(),
  }
}

function controlAuthority(scope: WorkerScope) {
  const authority = authorityFor(scope)
  const identity = directoryIdentity(authority.cwd)
  const verify = (): void => {
    if (directoryIdentity(authority.cwd) !== identity) throw new DaemonError('E_CONFLICT', '原协作目录已变化。')
  }
  return { ...authority, assertCurrent: verify, assertSpawnCurrent: verify }
}

export class CollaborationWorker {
  private readonly listeners = new Set<() => void>()
  private readonly stopping = new Map<string, Promise<void>>()
  private pendingWake = false

  constructor(private readonly ports: WorkerPorts) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private readonly wake = (): void => {
    if (this.pendingWake || !this.listeners.size) return
    this.pendingWake = true
    queueMicrotask(() => {
      this.pendingWake = false
      for (const listener of this.listeners) {
        try { listener() }
        catch { process.emitWarning('协作调度通知失败。', { code: 'CRUX_COLLABORATION_ACTIVITY' }) }
      }
    })
  }

  private route(scope: WorkerScope): string {
    const registration = this.ports.drivers.require(scope.target.instanceId)
    if (registration.ordinaryTaskAccess === 'tools-disabled' && (scope.spaceId !== 'personal' || scope.workspace)) {
      throw new DaemonError('E_DENIED', '仅文字协作的引擎不能读取团队工程或独立工作副本。')
    }
    return commandPayloadDigest([
      targetConfiguration(registration, scope.target, scope.kind === 'implement', scope.cwd),
      pathKey(scope.root), directoryIdentity(scope.root),
    ])
  }

  async preflight(input: WorkerScope): Promise<string> {
    const scope = capture(input)
    await scope.assertCurrent()
    scope.assertSpawnCurrent()
    const config = this.route(scope)
    collaborationWorkspace(scope, this.ports.directory, this.ports.registry)
    const fence = (): void => {
      scope.assertSpawnCurrent()
      if (config !== this.route(scope)) throw new DaemonError('E_CONFLICT', '核对模型时原工程或引擎配置已变化。')
    }
    return this.ports.kernel.withCollaborationCatalog(authorityFor(scope), scope.target.instanceId, fence, async catalog => {
      await scope.assertCurrent()
      fence()
      const source = targetSource(this.ports.drivers.require(scope.target.instanceId), scope.target, catalog, scope.cwd)
      return `${config}.${source}`
    })
  }

  async start(input: WorkerScope, text: string, fingerprint: string): Promise<{ threadId: string; runId: string }> {
    const scope = capture(input)
    const { target, commandId } = scope
    await scope.assertCurrent()
    scope.assertSpawnCurrent()
    const config = this.route(scope)
    if (!fingerprint.startsWith(`${config}.`) || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/u.test(fingerprint)) {
      throw new DaemonError('E_CONFLICT', '原协作引擎配置、模型或工程已变化，请重新核对。')
    }
    const workspace = collaborationWorkspace(scope, this.ports.directory, this.ports.registry)
    const cwdIdentity = directoryIdentity(scope.cwd)
    const fence = (): void => {
      scope.assertSpawnCurrent()
      if (config !== this.route(scope) || directoryIdentity(scope.cwd) !== cwdIdentity) {
        throw new DaemonError('E_CONFLICT', '协作投递前原目录或引擎配置已变化。')
      }
    }
    const result = this.ports.kernel.createThread({
      ...authorityFor(scope), commandId, text, title: '协作步骤',
      messageId: commandPayloadDigest([commandId, fingerprint]),
      instanceId: target.instanceId, model: target.modelId, options: target.options,
      assertCurrent: fence, assertAuthorityCurrent: scope.assertCurrent, assertSpawnCurrent: fence,
      collaboration: {
        writer: workspace?.writer, wake: this.wake,
        verifyCatalog: (descriptor, selection) => {
          const source = targetSource(this.ports.drivers.require(target.instanceId), target, descriptor, scope.cwd,
            workspace?.writer ? 'workspace-write' : 'read-only')
          if (`${config}.${source}` !== fingerprint || selection.instanceId !== target.instanceId ||
            selection.model !== target.modelId || commandPayloadDigest(selection.options ?? []) !== commandPayloadDigest(target.options ?? [])) {
            throw new DaemonError('E_CONFLICT', '实际引擎的模型、参数或来源与原步骤不一致。')
          }
          return workspace?.verify()
        },
      },
    })
    this.wake()
    return { threadId: result.threadId, runId: result.runId }
  }

  read(scope: WorkerScope): WorkerObservation | undefined {
    const evidence = this.ports.kernel.readManagedTaskRun(authorityFor(scope), scope.commandId)
    if (!evidence) return
    const { receipt, run, messages, question } = evidence
    const used = run.requests && sumRequests(run.requests)
    const result = {
      threadId: receipt.threadId, runId: run.id,
      ...(evidence.threadSelection && { threadSelection: evidence.threadSelection }),
      ...(run.engineAcceptedAt && { accepted: true }),
      ...(used && { usage: { input: used.inputTokens, output: used.outputTokens } }),
    }
    const error = receipt.detail ?? run.failure
    if (evidence.locallyStopped) return { ...result, state: 'cancelled', error }
    if (receipt.dispatch === 'pending-reconciliation' || run.outcomeUnknown) return { ...result, state: 'unknown', error }
    if (receipt.dispatch === 'cancelled' || run.status === 'interrupted' || run.status === 'cancelled') {
      return { ...result, state: 'cancelled', error }
    }
    if (receipt.dispatch === 'failed' || run.status === 'failed') return { ...result, state: 'failed', error }
    if (evidence.hasPendingRequest || run.status === 'waiting' || receipt.dispatch === 'paused') {
      return { ...result, state: 'waiting', ...(question && { question }) }
    }
    if (receipt.dispatch !== 'completed') return { ...result, state: run.status === 'queued' ? 'queued' : 'running' }
    const output = messages.filter(item => item.role === 'assistant' && item.nodeId === null)
    if (run.status !== 'completed' || !run.completedAt || !run.engineAcceptedAt || run.lifecycle?.backgroundRunning ||
      output.some(item => item.streaming)) return { ...result, state: 'unknown', error: '原协作回合缺少受理或完整结算证据。' }
    const text = output.map(item => item.text).join('\n\n').trim()
    return text ? { ...result, state: 'completed', text } : { ...result, state: 'failed', error: '协作回合没有完整的模型答复。' }
  }

  async steer(input: WorkerScope, text: string, commandId: string, questionId?: string): Promise<void> {
    const scope = capture(input)
    if (!text.trim() || text.length > 8000 || !commandId.trim() || commandId.length > 200 || commandId === scope.commandId) {
      throw new DaemonError('E_INVALID_ARG', '请使用独立命令编号并提供不超过 8000 字的补充指令。')
    }
    await this.ports.kernel.steerCollaborationTurn({ originalId: scope.commandId, commandId, text, questionId }, {
      ...authorityFor(scope), assertCurrent: scope.assertCurrent, assertSpawnCurrent: scope.assertSpawnCurrent,
    })
    this.wake()
  }

  async stop(input: WorkerScope): Promise<void> {
    const scope = capture(input)
    const key = authorityFor(scope).projectId
    const pending = this.stopping.get(key)
    if (pending) return pending
    const stopping = this.requestStop(scope).finally(() => this.stopping.delete(key))
    this.stopping.set(key, stopping)
    return stopping
  }

  private async requestStop(scope: WorkerScope): Promise<void> {
    const current = this.read(scope)
    if (!current?.threadId || !current.runId || ['failed', 'completed', 'cancelled'].includes(current.state)) return
    try {
      await this.ports.kernel.command({
        type: 'run.interrupt', threadId: current.threadId, runId: current.runId,
        commandId: `collaboration-stop:${scope.commandId}`,
      }, controlAuthority(scope))
    } catch (error) {
      if (!(error instanceof DaemonError) || error.code !== 'E_CONFLICT' ||
        !['failed', 'completed', 'cancelled'].includes(this.read(scope)?.state ?? '')) throw error
    }
    this.wake()
  }

  async settleStopped(input: WorkerScope): Promise<boolean> {
    const scope = capture(input)
    const authority = controlAuthority(scope)
    await this.stopping.get(authority.projectId)
    const stopped = await this.ports.kernel.settleStoppedCollaboration(scope, authority)
    if (stopped) this.wake()
    return stopped
  }

  async close(input: WorkerScope): Promise<void> {
    const scope = capture(input)
    const current = this.read(scope)
    if (!current) return
    if (!current.threadId || !current.runId || !['completed', 'failed', 'cancelled'].includes(current.state)) {
      throw new DaemonError('E_UNKNOWN', '原协作回合尚未结算，保留运行登记。', 'unknown')
    }
    const confirmed = await this.ports.kernel.cleanupTaskConversation({
      receipt: { threadId: current.threadId, runId: current.runId }, instanceId: scope.target.instanceId,
      commandId: `collaboration-stop:${scope.commandId}`,
    }, controlAuthority(scope))
    if (!confirmed) throw new DaemonError('E_UNKNOWN', '原协作进程的退出尚未确认，保留工作副本登记。', 'unknown')
    if (scope.kind === 'implement') {
      const evidence = this.ports.kernel.readManagedTaskRun(authorityFor(scope), scope.commandId)
      if (!evidence?.locallyStopped) reconcileWriter(scope, this.ports.directory, this.ports.registry, evidence?.writerOwner)
    }
  }
}

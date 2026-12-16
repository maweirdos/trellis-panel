import type { CollaborationControl, CollaborationItem, CollaborationRun } from '../../../../shared/model-collaboration'
import { isCollaborationApi } from '../../../../shared/collaboration-api-models'
import { DaemonError } from '../../../platform/errors'
import { assertTeamContent } from '../../../services/model-collaboration/content'
import { hash } from '../../../services/private-conversations/files'
import { active, composeInstruction, downstream, parents, retryItems, sources, updateStatus } from './graph'
import { digest, type CollaborationRecord } from './store'
import type { CollaborationTeamRun } from './team'
import type { CollaborationWorker, WorkerScope } from './worker'
import { IntegrationNotStarted, type CollaborationWorkspaces } from './workspaces'
import type { sendCollaborationText } from './text-request'
import { filePrompt, fileSuggestion } from './text-files'
import { answerInvestigation, confirmStep, observeOutput, resolveFlow } from './dynamic'
import type { personalAuthority } from './personal'

export type ExecutionPorts = {
  worker: CollaborationWorker
  workspaces: CollaborationWorkspaces
  ownerId: string
  projectId: string
  assertCurrent(): void
  bind(item: CollaborationItem): string
  neverAdmitted(commandId: string): boolean
  sendText(input: Omit<Parameters<typeof sendCollaborationText>[0], 'key'>): ReturnType<typeof sendCollaborationText>
  team?: CollaborationTeamRun
  personal?: ReturnType<typeof personalAuthority>
  save(command?: CollaborationControl): void
  notify(): void
  dispose?(): void
  settle(status: 'completed' | 'stopped'): Promise<void>
  deliver(commandId: string, verifyWorkspace: () => Promise<void>): Promise<void | 'revoked'>
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 700) : '协作操作未完成，请核对原执行。'
}

function conflict(message: string): never {
  throw new DaemonError('E_CONFLICT', message)
}

function verifyResponse(item: CollaborationItem): void {
  if (item.confirmedModel && item.confirmedModel !== item.target?.modelId) conflict('实际模型与所选模型不符，已阻止后续派发。')
  if (item.confirmedOptions && item.target?.options?.some(option =>
    item.confirmedOptions?.some(actual => actual.id === option.id && actual.value !== option.value))) {
    conflict('引擎确认的模型参数与所选档位不符，已阻止后续派发。')
  }
}

export class CollaborationExecution {
  private readonly jobs = new Map<string, Promise<void>>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly settling = new Set<string>()
  private readonly run: CollaborationRun
  private timer?: ReturnType<typeof setTimeout>
  private fence?: Promise<void>
  private finalizing = false
  private scheduled = false
  private closed = false
  private protectedUntil = 0
  private controlling = false

  constructor(readonly record: CollaborationRecord, private readonly ports: ExecutionPorts) {
    this.run = record.run
  }

  private persist(command?: CollaborationControl): void {
    if (this.closed) return
    updateStatus(this.record)
    this.ports.save(command)
    this.ports.notify()
  }

  private check = (): void => {
    if (this.closed || this.record.stopped || this.record.released) conflict('协作已停止。')
    if (this.run.team && !this.ports.team) conflict('当前仅能核对原交付或停止原执行。')
    if (this.run.personal && !this.ports.personal) conflict('请核对本机任务的原执行。')
    this.ports.assertCurrent()
    this.ports.personal?.assertCurrent()
    this.ports.team?.assertSpawnCurrent()
  }

  private authorize = async (): Promise<void> => {
    this.check()
    this.ports.personal?.assertCurrent(true)
    if (this.ports.team) {
      this.fence ??= this.ports.team.assertCurrent().finally(() => { this.fence = undefined })
      await this.fence
    }
    this.check()
  }

  private scope(item: CollaborationItem): WorkerScope {
    if (!item.target || item.kind === 'check') conflict('缺少本次分工的模型。')
    const state = this.record.steps[this.run.items.indexOf(item)]
    const { workspace } = state
    const assertSpawnCurrent = (): void => {
      this.check()
      if (!this.run.items.includes(item) || state.stopRequested || item.status === 'stopping' || item.status === 'stopped') conflict('本次派发已撤回。')
      const authority = this.ports.team ?? this.ports.personal
      authority?.assertTarget(item.instance?.stepId ?? item.id, item.target)
      if (workspace) this.ports.workspaces.verifyIdentity(workspace)
    }
    return {
      ownerId: this.ports.ownerId, projectId: this.ports.projectId, spaceId: this.run.team?.spaceId ?? 'personal',
      runId: this.run.id, stepId: item.id, commandId: item.commandId, attempt: item.attempt,
      root: this.run.cwd, cwd: workspace?.cwd ?? this.run.cwd, workspace,
      kind: item.kind, target: item.target, assertSpawnCurrent,
      assertCurrent: async () => { await this.authorize(); assertSpawnCurrent() },
    }
  }

  private track(key: string, task: () => Promise<void>): void {
    if (this.jobs.has(key)) return
    const job = Promise.resolve().then(task).catch(error => {
      if (this.closed) return
      if (!this.record.stopped) this.record.paused = true
      this.run.error = reason(error)
      this.persist()
    }).finally(() => {
      this.jobs.delete(key)
      this.wake()
    })
    this.jobs.set(key, job)
  }

  wake = (): void => {
    if (this.closed || this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (this.closed) return
      try { this.advance() } catch (error) {
        this.run.error = reason(error)
        this.record.paused = true
        this.persist()
      }
    })
  }

  private advance(): void {
    const { run, record } = this
    clearTimeout(this.timer)
    const running = run.items.filter(active)
    if (running.length) {
      this.timer = setTimeout(this.wake, 1500)
      this.timer.unref()
      if ((this.ports.team || this.ports.personal) && !record.stopped && Date.now() >= this.protectedUntil && !this.jobs.has('authorize')) {
        this.protectedUntil = Date.now() + 5000
        this.track('authorize', async () => {
          try { await this.authorize() } catch (error) {
            if (this.closed || record.stopped || !run.items.some(active)) return
            run.error = reason(error)
            record.paused = true
            this.interrupt(run.items.filter(active))
            this.persist()
          }
        })
      }
      for (const item of running) this.observe(item)
    }
    if (this.finalizing || record.pendingAction || record.released) return
    if (record.stopped) {
      if (!run.items.some(active) && !run.items.some(item => item.status === 'unknown') && !this.jobs.size) {
        this.track('stop', async () => {
          if (run.team) {
            record.pendingAction = 'release'
            this.persist()
          }
          await this.ports.settle('stopped')
          record.released = true
          delete record.pendingAction
          delete run.syncError
          delete run.error
          this.persist()
        })
      }
      return
    }
    if (record.paused || run.items.some(item => item.status === 'unknown')) return
    if (!record.prepared) {
      if (this.jobs.has('pin')) return
      this.track('pin', async () => {
        if (run.items.some(item => item.kind === 'implement' || item.kind === 'check')) {
          const head = await this.ports.workspaces.pin(run.cwd)
          if (record.stopped) return
          if (run.base && run.base !== head) conflict('工程提交已变化，请重新核对本次基线。')
          run.base = head
        }
        record.prepared = true
        this.persist()
      })
      return
    }
    let available = run.plan.maxConcurrency - run.items.filter(active).length
    let changed = false
    for (const item of run.items) {
      if (item.status !== 'pending') continue
      const dependencies = parents(run, item)
      if (dependencies.some(parent => ['failed', 'stopped', 'blocked'].includes(parent.status))) {
        item.status = 'blocked'
        item.error = '依赖的工作尚未完成。'
        changed = true
        continue
      }
      if (!dependencies.every(parent => parent.status === 'completed')) continue
      if (resolveFlow(record, item, dependencies)) {
        changed = true
        continue
      }
      if (available <= 0) continue
      available--
      item.startedAt = Date.now()
      item.status = 'preparing'
      const state = record.steps[run.items.indexOf(item)]
      state.readyAt = item.startedAt
      this.persist()
      this.track(item.commandId, () => this.dispatch(item))
      this.wake()
    }
    if (changed) {
      this.persist()
      this.wake()
    }
    if (run.items.every(item => item.status === 'completed') && run.base && !record.combined && !this.jobs.has('combine')) {
      this.track('combine', () => this.combine())
    }
  }

  private async dispatch(item: CollaborationItem): Promise<void> {
    const { record, run, ports } = this
    const step = record.steps[run.items.indexOf(item)]
    const controller = new AbortController()
    const textOnly = isCollaborationApi(item.target?.instanceId)
    this.controllers.set(item.commandId, controller)
    const guard = (): void => {
      this.check()
      if (controller.signal.aborted || step.stopRequested || item.status === 'stopping') conflict('已撤回本次派发。')
    }
    try {
      const started = Date.now()
      item.schedulingMs = Math.max(0, started - (step.readyAt ?? started))
      guard()
      if (step.bindingError) conflict(step.bindingError)
      if (step.binding && step.binding !== ports.bind(item)) conflict('引擎或供应商的配置已变化，请重新选择并确认。')
      await this.authorize()
      const dependencies = sources(record, item)
      if (item.kind === 'check' && dependencies.length === 1) {
        step.workspace = dependencies[0]
      } else if (run.base && (item.kind === 'implement' || item.kind === 'check' || dependencies.length && !textOnly)) {
        step.workspace = await ports.workspaces.prepare({
          operationId: item.commandId, root: run.cwd, head: run.base, parents: dependencies,
          signal: controller.signal, assertCurrent: guard,
        })
        guard()
        item.worktree = step.workspace.cwd
        this.persist()
      }
      item.preparationMs = Math.max(0, Date.now() - started)
      if (item.kind === 'check') {
        if (!step.workspace) conflict('本机检查缺少已核对的工作副本。')
        item.worktree = step.workspace.cwd
        guard()
        await this.complete(item)
        return
      }
      const scope = this.scope(item)
      const authority = ports.team ?? ports.personal
      const context = authority?.contextFor(item.instance?.stepId ?? item.id) ?? ''
      let text = composeInstruction(run, item, context, step.feedback)
      const recordInput = (): void => {
        item.preparedInput = {
          promptDigest: hash(text), byteLength: Buffer.byteLength(text), contextDigest: context ? hash(context) : undefined,
          role: authority?.roleFor?.(item.instance?.stepId ?? item.id),
        }
      }
      if (authority && !textOnly) assertTeamContent(text)
      if (textOnly) {
        if (!step.binding) conflict('文字请求需要已核对的供应商。')
        if (scope.kind === 'implement') {
          if (!item.apiFiles || !step.workspace) conflict('API 开发需要独立工作副本和指定文件清单。')
          const files = await ports.workspaces.readApiFiles(step.workspace, item.apiFiles, controller.signal, guard)
          text = filePrompt(text, files)
          await scope.assertCurrent()
        }
        if (authority) assertTeamContent(text)
        if (record.paused) {
          item.status = 'pending'
          this.persist()
          return
        }
        const reply = await ports.sendText({
          target: scope.target, text, fingerprint: step.binding, signal: controller.signal,
          beforeSend: () => {
            guard()
            scope.assertSpawnCurrent()
            recordInput()
            step.sent = true
            item.dispatchMs = Math.max(0, Date.now() - (step.readyAt ?? Date.now()))
            item.status = 'running'
            this.persist()
          },
          accepted: () => {
            guard()
            item.dispatched = scope.target
            item.acceptedAt = Date.now()
            this.persist()
          },
        })
        guard()
        step.closed = true
        item.confirmedModel = reply.confirmedModel
        item.confirmedOptions = reply.confirmedOptions
        verifyResponse(item)
        if (scope.kind === 'implement') {
          if (!item.apiFiles || !step.workspace) conflict('原文件授权已失效。')
          const suggestion = fileSuggestion(reply.output, item.apiFiles)
          await scope.assertCurrent()
          guard()
          item.output = suggestion.summary
          step.apiWritePending = true
          this.persist()
          await ports.workspaces.writeApiFiles(step.workspace, suggestion.files, controller.signal, guard)
          guard()
        } else item.output = reply.output
        const missingEffort = scope.target.options?.length && !reply.confirmedOptions
        await this.complete(item, scope.kind === 'implement' || !reply.confirmedModel || Boolean(missingEffort))
        return
      }
      const fingerprint = await ports.worker.preflight(scope)
      guard()
      if (step.binding && step.binding !== ports.bind(item)) conflict('准备期间原引擎配置已变化，请重新核对。')
      if (record.paused) {
        item.status = 'pending'
        this.persist()
        return
      }
      step.fingerprint = fingerprint
      recordInput()
      step.sent = true
      item.dispatchMs = Math.max(0, Date.now() - (step.readyAt ?? Date.now()))
      this.persist()
      const identity = await ports.worker.start(scope, text, fingerprint)
      item.threadId = identity.threadId
      item.runId = identity.runId
      if (controller.signal.aborted || record.stopped) {
        item.status = 'stopping'
        await ports.worker.stop(scope)
      } else item.status = 'running'
      this.persist()
    } catch (error) {
      if (textOnly) {
        item.status = step.apiWritePending ? 'unknown' : record.stopped || controller.signal.aborted ? 'stopped'
          : step.sent && !step.closed && error instanceof DaemonError && error.outcome === 'unknown' ? 'unknown' : 'failed'
        item.finishedAt = Date.now()
      } else if (step.sent && ports.worker.read(this.scope(item))) {
        item.status = record.stopped || controller.signal.aborted ? 'stopping' : 'running'
      } else {
        item.status = step.sent && (!(error instanceof DaemonError) || error.outcome === 'unknown') ? 'unknown'
          : controller.signal.aborted || record.stopped ? 'stopped' : 'failed'
        item.finishedAt = Date.now()
      }
      item.error = step.apiWritePending ? `工作副本写入待核对，未重新请求模型。${reason(error)}` : reason(error)
      this.persist()
    } finally {
      this.controllers.delete(item.commandId)
    }
  }

  private observe(item: CollaborationItem): void {
    if (this.jobs.has(item.commandId) || this.jobs.has(`stop:${item.commandId}`) || this.settling.has(item.commandId)) return
    const step = this.record.steps[this.run.items.indexOf(item)]
    if (step.apiWritePending) {
      this.track(item.commandId, async () => {
        try {
          if (!step.workspace) conflict('缺少待核对的独立工作副本。')
          const outcome = await this.ports.workspaces.reconcileApiFiles(step.workspace)
          if (outcome === 'written') {
            await this.complete(item, true)
            return
          }
          delete step.apiWritePending
          item.status = this.record.stopped || step.stopRequested ? 'stopped' : 'failed'
          item.error = '原命令未写入文件，模型回复已保留。'
          item.finishedAt = Date.now()
        } catch (error) {
          item.status = 'unknown'
          item.error = reason(error)
        }
        this.persist()
      })
      return
    }
    if (isCollaborationApi(item.target?.instanceId) && step.sent) {
      item.status = this.record.stopped || step.stopRequested || item.status === 'stopping' ? 'stopped' : 'unknown'
      if (item.status === 'stopped') item.finishedAt = Date.now()
      item.error = '文字请求没有可查询的远端回执。请先核对供应商记录，停止此步骤后可显式重试。'
      this.persist()
      return
    }
    if (!step.sent) {
      const head = this.run.base
      if (head && !step.workspace && this.ports.workspaces.hasIntegration(item.commandId)) {
        this.track(item.commandId, async () => {
          const controller = new AbortController()
          this.controllers.set(item.commandId, controller)
          try {
            const assertUnsent = () => {
              this.ports.assertCurrent()
              if (item.threadId || item.runId || item.dispatched || step.sent || !this.ports.neverAdmitted(item.commandId)) {
                conflict('原步骤已有派发记录，请先核对原回合。')
              }
            }
            assertUnsent()
            const workspace = await this.ports.workspaces.prepare({
              root: this.run.cwd, head, operationId: item.commandId, parents: sources(this.record, item),
              existingOnly: true, signal: controller.signal, assertCurrent: this.ports.assertCurrent,
            })
            assertUnsent()
            step.workspace = workspace
            item.worktree = workspace.cwd
            if (this.record.stopped || step.stopRequested) {
              item.status = 'stopped'
              item.finishedAt = Date.now()
            } else {
              this.record.paused = true
              item.status = 'pending'
              delete item.error
            }
          } catch (error) {
            item.status = error instanceof IntegrationNotStarted ? 'stopped' : 'unknown'
            if (item.status === 'stopped') item.finishedAt = Date.now()
            item.error = reason(error)
          } finally {
            this.controllers.delete(item.commandId)
          }
          this.persist()
        })
        return
      }
      item.status = 'stopped'
      item.finishedAt = Date.now()
      item.error = '准备已中断，未向模型发送输入。'
      this.persist()
      return
    }
    const scope = this.scope(item)
    const result = this.ports.worker.read(scope)
    const state = result?.state ?? 'unknown'
    let changed = false
    if (result?.threadSelection && !item.threadSelection) {
      item.threadSelection = result.threadSelection
      changed = true
    }
    if (result?.question?.id !== item.question?.id) {
      item.question = result?.question
      changed = true
    }
    if (result?.accepted && !item.dispatched) {
      item.dispatched = item.target
      item.acceptedAt = Date.now()
      item.threadId = result.threadId
      item.runId = result.runId
      changed = true
    }
    if (state === 'unknown') {
      if (!result && !item.threadId && !item.dispatched && this.ports.neverAdmitted(item.commandId)) {
        item.status = 'stopped'
        item.error = '原会话内核没有受理这次输入。已停止该步骤，可按需重试。'
        item.finishedAt = Date.now()
        this.persist()
        this.wake()
        return
      }
      if (result && (step.stopRequested || this.record.stopped)) {
        this.track(item.commandId, async () => {
          try {
            if (!await this.ports.worker.settleStopped(scope)) conflict('原进程尚未确认停止，请稍后再次核对。')
            step.closed = true
            item.status = 'stopped'
            item.finishedAt = Date.now()
            item.error = '原执行已停止并完成清理。模型结果未知，未重复派发。'
          } catch (error) {
            item.status = 'unknown'
            item.error = reason(error)
          }
          this.persist()
        })
        return
      }
      item.status = 'unknown'
      item.error = result?.error ?? '原输入是否已送达尚未核对，未重复派发。'
      this.persist()
      return
    }
    if (state === 'queued' || state === 'running' || state === 'waiting') {
      const status = step.stopRequested || item.status === 'stopping' ? 'stopping' : state === 'waiting' ? 'waiting' : 'running'
      if (changed || item.status !== status) {
        item.status = status
        this.persist()
      }
      return
    }
    this.settling.add(item.commandId)
    this.track(item.commandId, async () => {
      try {
        await this.ports.worker.close(scope)
        step.closed = true
        item.confirmedModel = result?.confirmedModel
        item.threadSelection = result?.threadSelection
        item.confirmedOptions = result?.confirmedOptions
        item.usage = result?.usage
        item.output = result?.text
        if (this.record.stopped || step.stopRequested || state === 'cancelled' || item.status === 'stopping') item.status = 'stopped'
        else if (state === 'failed') {
          item.status = 'failed'
          item.error = result?.error ?? '模型未能完成工作。'
        } else {
          verifyResponse(item)
          await this.complete(item)
          return
        }
      } catch (error) {
        item.status = step.closed ? 'failed' : 'unknown'
        item.error = reason(error)
      } finally {
        this.settling.delete(item.commandId)
      }
      item.finishedAt = Date.now()
      this.persist()
    })
  }

  private async complete(item: CollaborationItem, needsConfirmation = false): Promise<void> {
    const step = this.record.steps[this.run.items.indexOf(item)]
    if (step.workspace) {
      const result = await this.ports.workspaces.capture(step.workspace, {
        check: item.kind === 'check', readOnly: item.kind === 'review' || item.kind === 'plan',
      })
      if (item.kind === 'check') item.output = 'git diff --check 通过。'
      step.workspace = result.workspace
      delete step.apiWritePending
      item.files = result.files
      item.diff = result.diff
    }
    item.finishedAt = Date.now()
    delete item.error
    if (!this.record.stopped && !step.stopRequested && item.status !== 'stopping') observeOutput(this.run, item)
    item.status = this.record.stopped || step.stopRequested || item.status === 'stopping' ? 'stopped' : item.confirmAfter || needsConfirmation ? 'confirm' : 'completed'
    this.persist()
  }

  private async combine(): Promise<void> {
    const { record, run, ports } = this
    if (!run.base) return
    const workspaces = sources(record)
    if (!workspaces.length) conflict('没有可核对的集成工作副本。')
    const controller = new AbortController()
    this.controllers.set('combine', controller)
    this.finalizing = true
    try {
      await this.authorize()
      const workspace = workspaces.length === 1 ? workspaces[0] : await ports.workspaces.prepare({
        root: run.cwd, head: run.base, parents: workspaces, signal: controller.signal,
        operationId: digest([run.id, 'integration', workspaces.map(parent => parent.snapshot)]), assertCurrent: this.check,
      })
      const results = await ports.workspaces.capture(workspace, { check: true })
      this.check()
      run.diff = results.diff
      run.files = results.files
      run.worktree = workspace.cwd
      record.combined = results.workspace
      delete run.error
      this.persist()
    } finally {
      this.controllers.delete('combine')
      this.finalizing = false
    }
  }

  private interrupt(items: CollaborationItem[]): void {
    for (const item of items) {
      if (active(item) || item.status === 'unknown') {
        item.status = 'stopping'
        this.controllers.get(item.commandId)?.abort()
        const state = this.record.steps[this.run.items.indexOf(item)]
        state.stopRequested = true
        if (state.sent && !state.closed && !isCollaborationApi(item.target?.instanceId)) {
          this.track(`stop:${item.commandId}`, async () => {
            try { await this.ports.worker.stop(this.scope(item)) } catch (error) {
              if (item.status === 'stopping' && this.ports.worker.read(this.scope(item))?.state !== 'unknown') {
                item.status = 'unknown'
                item.error = reason(error)
                this.persist()
              }
            }
          })
        }
      } else if (item.status === 'pending' || item.status === 'confirm' || item.status === 'input') {
        item.status = 'stopped'
        item.finishedAt = Date.now()
      }
    }
  }

  get busy(): boolean {
    return this.jobs.size > 0 || this.finalizing || this.controlling || this.run.items.some(active)
  }

  get observingTeam(): boolean {
    return Boolean(this.run.team && !this.ports.team)
  }

  async control(input: CollaborationControl): Promise<void> {
    const { run, record, ports } = this
    const { action, stepId, text, target } = input
    const item = run.items.find(candidate => candidate.id === stepId)
    if (this.closed || this.controlling || run.revision !== input.revision) conflict('协作进度已变化，请查看最新记录后操作。')
    if (record.pendingAction && (action !== 'reconcile' || this.jobs.has('stop'))) conflict('原操作尚未结束，请等待回执。')
    if (record.stopped && !['reconcile', 'stop'].includes(action)) conflict('原协作正在停止，请先核对原回执。')
    if (this.finalizing && action !== 'stop') conflict('正在集成工作副本，请稍后重试。')
    if (record.released || run.deliveredAt) conflict('本次协作已经结束。')
    if (run.items.some(candidate => candidate.status === 'unknown') && action !== 'stop' && action !== 'reconcile') {
      conflict('请先核对原步骤的执行结果。')
    }
    if (stepId && !item || target && action !== 'retry' || text && !['retry', 'message'].includes(action)) conflict('操作与所选分工不匹配。')
    if (input.answerQuestionIds && (action !== 'message' || item?.status !== 'input' || !item.instance || !item.question)) {
      conflict('请从待补充的检查对象回答当前问题。')
    }
    if (input.scopeKeys && (action !== 'confirm' || !item?.awaitingScope)) conflict('仅在确认候选范围时可以调整检查对象。')
    if (text && (run.team || run.personal || isCollaborationApi(item?.target?.instanceId) || isCollaborationApi(target?.instanceId))) assertTeamContent(text)
    this.controlling = true
    try {
      if (action !== 'stop' && action !== 'reconcile') {
        await this.authorize()
        if (run.revision !== input.revision) conflict('协作进度已变化，请重新核对。')
      }
      switch (action) {
        case 'sync':
          if (stepId || !run.team || !run.syncError || !run.executionId || !ports.team?.executionId) {
            conflict('没有可重新同步的团队执行进度。')
          }
          this.persist(input)
          return
        case 'pause':
          if (stepId || !['running', 'preparing', 'waiting'].includes(run.status)) conflict('当前无法暂停协作。')
          record.paused = true
          break
        case 'resume':
          if (stepId || !record.paused || run.status === 'unknown') conflict('请先核对原执行状态。')
          record.paused = false
          delete run.error
          break
        case 'confirm':
          if (!item || item.status !== 'confirm') conflict('该步骤不在等待确认。')
          confirmStep(run, item, input.commandId, input.scopeKeys)
          break
        case 'retry': {
          if (!item || item.expanded || item.awaitingScope || item.decision?.skipped || ['pending', 'blocked', 'input'].includes(item.status)) {
            conflict('请选择要重试的执行步骤或调查岗位。')
          }
          const authority = ports.team ?? ports.personal
          authority?.assertTarget(item.instance?.stepId ?? item.id, target ?? item.target)
          const index = run.items.indexOf(item)
          const binding = target ? ports.bind({ ...item, target }) : undefined
          retryItems(record, item, input)
          if (binding) {
            record.steps[index].binding = binding
            delete record.steps[index].bindingError
          }
          break
        }
        case 'message': {
          if (!item || !text || item.kind === 'check' || item.messages.length >= 32) conflict('请选择模型步骤并填写补充指令，每步最多 32 条。')
          if (item.expanded || item.flow && item.flow.type !== 'when') conflict('请在对应对象或前置调查中补充资料。')
          if (item.status === 'input' && item.instance && item.question) {
            answerInvestigation(run, item, input.commandId, text, input.answerQuestionIds)
            break
          }
          if (item.status !== 'pending' && !['waiting', 'running'].includes(item.status)) conflict('步骤状态已变化，请改用定向返工。')
          if (item.status !== 'pending') {
            if (isCollaborationApi(item.target?.instanceId)) conflict('文字请求已经发送，请在返工时补充指令。')
            if (item.status === 'waiting' && !item.question) conflict('当前请求不能用普通文本答复。')
            await ports.worker.steer(this.scope(item), text, input.commandId, item.question?.id)
          }
          item.messages.push({ text, at: Date.now(), attempt: item.attempt, commandId: input.commandId })
          break
        }
        case 'stop':
          if (item) {
            if (!active(item) && !['pending', 'confirm', 'input', 'unknown'].includes(item.status)) conflict('该步骤已结束。')
            this.interrupt(downstream(run, item.id).filter(step => step === item || active(step)))
          } else {
            record.stopped = true
            record.paused = false
            this.controllers.get('combine')?.abort()
            this.interrupt(run.items)
          }
          break
        case 'reconcile':
          if (stepId) conflict('请核对整次协作的回执。')
          if (record.pendingAction === 'release') {
            if (!record.stopped || run.items.some(candidate => active(candidate) || candidate.status === 'unknown')) {
              conflict('还有未确认结束的步骤，不能释放执行权。')
            }
            await ports.settle('stopped')
            record.released = true
            delete record.pendingAction
            delete run.syncError
            delete run.error
            break
          }
          if (record.pendingAction === 'apply') {
            if (!record.combined) conflict('缺少原集成工作副本，无法核对应用结果。')
            const outcome = await ports.workspaces.reconcileApply({ root: run.cwd, workspace: record.combined,
              assertCurrent: run.team ? ports.assertCurrent : this.check })
            if (outcome === 'applied') {
              run.appliedAt = Date.now()
              delete run.error
            } else run.error = '已确认上次应用没有启动，原工程未被写入。'
            delete record.pendingAction
            delete record.pendingCommand
            break
          }
          if (record.pendingAction === 'deliver' && record.pendingCommand) {
            await this.publish(record.pendingCommand)
            break
          }
          if (this.observingTeam && !record.stopped) record.paused = true
          for (const [index, candidate] of run.items.entries()) {
            if (candidate.status === 'unknown') candidate.status = record.stopped || record.steps[index].stopRequested ? 'stopping' : 'running'
          }
          break
        case 'apply':
        case 'deliver': {
          if (run.status !== 'completed' || stepId || run.items.some(active)) conflict('全部分工和集成检查完成后才能交付。')
          if (action === 'deliver' && (!run.team || !run.canDeliver || run.base && !run.diff)) conflict('当前协作没有正式交付权限或缺少代码改动，请在任务中核对方案或成果。')
          if (action === 'apply' && (!record.combined || !run.diff || run.appliedAt)) conflict('当前没有可直接应用的集成改动。')
          record.pendingAction = action
          record.pendingCommand = input.commandId
          this.persist(input)
          try {
            if (action === 'deliver') await this.publish(input.commandId)
            else if (record.combined) {
              await ports.workspaces.apply({ root: run.cwd, workspace: record.combined, assertCurrent: this.check })
              run.appliedAt = Date.now()
              delete record.pendingAction
              delete record.pendingCommand
            }
          } catch (error) {
            run.error = reason(error)
            if (error instanceof DaemonError && error.outcome === 'not-admitted') {
              delete record.pendingAction
              delete record.pendingCommand
            }
            this.persist()
            throw error
          }
          if (!record.stopped) delete run.error
          this.persist()
          return
        }
      }
      this.persist(input)
      this.wake()
    } finally {
      this.controlling = false
    }
  }

  private async publish(commandId: string): Promise<void> {
    const outcome = await this.ports.deliver(commandId, async () => {
      if (!this.record.combined) return
      const latest = await this.ports.workspaces.capture(this.record.combined)
      if (latest.workspace.snapshot !== this.record.combined.snapshot) conflict('集成工作副本已变化，请重新核对。')
    })
    if (outcome === 'revoked') {
      this.record.stopped = true
      this.record.paused = false
      this.run.error = '原执行权已结束，本次成果未交付。工作副本已保留，请按当前任务要求复查。'
    } else {
      this.run.deliveredAt = Date.now()
      delete this.run.error
    }
    delete this.run.syncError
    this.record.released = true
    delete this.record.pendingAction
    delete this.record.pendingCommand
  }

  async shutdown(): Promise<void> {
    this.closed = true
    this.ports.dispose?.()
    clearTimeout(this.timer)
    for (const controller of this.controllers.values()) controller.abort()
    await Promise.allSettled(this.jobs.values())
  }
}

/** Clean-room bounded async facade. SQLite never executes on the caller thread. */
import { randomUUID } from 'node:crypto'
import type { Worker } from 'node:worker_threads'
import type { z } from 'zod'
import type { TaskAliasRecord } from '@main/services/observability/store-core'
import { createBoundedWorker } from '@main/services/worker-limits'
import { neighborWorkerFile } from '@main/services/worker-path'
import {
  type WorkflowJournalPort, type WorkflowReportSinkPort, type JournalCommit,
  type WorkflowWriteAcknowledgement, type WorkflowEventReport, type JournalSnapshot,
  type RunRef, type WorkflowCommand
} from '@shared/workflow'
import type { CommandRecord } from './core'
import {
  CONTROL_REQUEST_TIMEOUT_MS, DEFAULT_OWNER_TTL_MS, MAX_CONTROL_PENDING_BYTES,
  MAX_CONTROL_PENDING_REQUESTS, MAX_CONTROL_REQUEST_BYTES, WorkflowControlError,
  eventPageInputSchema,
  type WorkflowCommitInput, type WorkflowControlOperation, type WorkflowControlResponse,
  type WorkflowScope, type WorkflowOwner, type WorkflowControlHealth,
  type LeaseResult, type WorkspaceLease, type WorkspaceIdentity, type WorkflowEventPage, type OperationRecord,
  type WorkflowStepRecord
} from './types'

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; bytes: number }
export type WorkflowControlServiceOptions = { workerFile?: string; requestTimeoutMs?: number; idleTtlMs?: number }
const DEFAULT_WORKER_IDLE_TTL_MS = 120_000
const IDLE_CLOSE_TIMEOUT_MS = 2_000

function scopeLeaseKey(scope: WorkflowScope): string {
  return JSON.stringify([scope.repositoryId, scope.workspaceId, scope.projectId, scope.taskRef ?? ''])
}

export class WorkflowControlService implements WorkflowJournalPort, WorkflowReportSinkPort {
  private worker: Worker | undefined
  private opening: Promise<WorkflowControlHealth> | undefined
  private drainingClose: Promise<void> | undefined
  private idleTimer: NodeJS.Timeout | undefined
  private readonly requests = new Map<number, Pending>()
  private readonly activeLeases = new Map<string, number>()
  private readonly ownerId = randomUUID()
  private pendingBytes = 0
  private nextId = 1
  private closed = false
  private readonly timeoutMs: number
  private readonly idleTtlMs: number
  constructor(private readonly runtimeDir: string, private readonly options: WorkflowControlServiceOptions = {}) {
    this.timeoutMs = options.requestTimeoutMs ?? CONTROL_REQUEST_TIMEOUT_MS
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 120_000) throw new WorkflowControlError('INVALID_ARGUMENT', 'Invalid workflow worker deadline')
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_WORKER_IDLE_TTL_MS
  }
  private clearIdleTimer(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = undefined }
  }
  private activeLeaseRemainingMs(): number {
    const now = Date.now()
    let maxRemaining = 0
    for (const [key, until] of this.activeLeases) {
      if (until <= now) this.activeLeases.delete(key)
      else if (until - now > maxRemaining) maxRemaining = until - now
    }
    return maxRemaining
  }
  private scheduleIdleClose(): void {
    this.clearIdleTimer()
    if (this.closed || !this.worker || this.requests.size > 0 || this.idleTtlMs <= 0) return
    const leaseRemaining = this.activeLeaseRemainingMs()
    const delayMs = leaseRemaining > 0 ? Math.max(leaseRemaining + 1_000, this.idleTtlMs) : this.idleTtlMs
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.closed || !this.worker || this.requests.size > 0) return
      if (this.activeLeaseRemainingMs() > 0) {
        this.scheduleIdleClose()
        return
      }
      this.retireIdleWorker()
    }, delayMs)
    this.idleTimer.unref()
  }
  private retireIdleWorker(): void {
    const stale = this.worker
    if (!stale) return
    this.worker = undefined
    this.opening = undefined
    const closeRequestId = this.nextId++
    const work = new Promise<void>((resolveClose) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        void stale.terminate().catch(() => undefined).finally(resolveClose)
      }
      const timer = setTimeout(finish, IDLE_CLOSE_TIMEOUT_MS)
      timer.unref()
      stale.on('message', (message: WorkflowControlResponse) => {
        if (message.requestId === closeRequestId) finish()
      })
      stale.once('exit', finish)
      try { stale.postMessage({ op: 'close', requestId: closeRequestId }) }
      catch { finish() }
    })
    this.drainingClose = work
    void work.finally(() => { if (this.drainingClose === work) this.drainingClose = undefined })
  }
  open(): Promise<WorkflowControlHealth> {
    if (this.closed) return Promise.reject(new WorkflowControlError('SERVICE_CLOSED', 'Workflow control service is closed'))
    if (this.opening) return this.opening
    this.clearIdleTimer()
    const start = (async (): Promise<WorkflowControlHealth> => {
      if (this.drainingClose) await this.drainingClose.catch(() => undefined)
      if (this.closed) throw new WorkflowControlError('SERVICE_CLOSED', 'Workflow control service is closed')
      const worker = createBoundedWorker(this.options.workerFile ?? neighborWorkerFile('workflow-control-worker.js', 'TRELLIS_WORKFLOW_CONTROL_WORKER_FILE'))
      this.worker = worker
      worker.on('message', (message: WorkflowControlResponse) => {
        if (this.worker !== worker) return
        const pending = this.requests.get(message.requestId)
        if (!pending) return
        this.requests.delete(message.requestId); this.pendingBytes -= pending.bytes; clearTimeout(pending.timer)
        if (message.ok) pending.resolve(message.value)
        else pending.reject(new WorkflowControlError(message.code, message.error, message.outcomeUnknown))
        if (this.requests.size === 0) this.scheduleIdleClose()
      })
      const lost = (message: string): void => {
        if (this.worker !== worker) return
        this.clearIdleTimer()
        this.worker = undefined; this.opening = undefined
        for (const pending of this.requests.values()) { clearTimeout(pending.timer); pending.reject(new WorkflowControlError('ACKNOWLEDGEMENT_UNKNOWN', message, true)) }
        this.requests.clear(); this.pendingBytes = 0
        // The main controller/native execution may still be alive. Never release
        // its lease or replay work just because this SQLite writer exited.
      }
      worker.on('error', (error) => lost(`Workflow control worker failed: ${error.message}`))
      worker.on('exit', (code) => lost(`Workflow control worker exited (${code}); check committed identities before retry`))
      worker.unref()
      try {
        return await this.request<WorkflowControlHealth>({ op: 'init', runtimeDir: this.runtimeDir })
      } catch (error) {
        if (this.worker === worker) { lost('Workflow control initialization acknowledgement unavailable'); await worker.terminate() }
        throw error
      }
    })()
    this.opening = start
    void start.catch(() => { if (this.opening === start) this.opening = undefined })
    return start
  }
  private request<T>(operation: WorkflowControlOperation): Promise<T> {
    this.clearIdleTimer()
    const worker = this.worker
    if (!worker) return Promise.reject(new WorkflowControlError('STORE_UNAVAILABLE', 'Workflow control worker is unavailable'))
    const bytes = Buffer.byteLength(JSON.stringify(operation))
    if (bytes > MAX_CONTROL_REQUEST_BYTES || this.requests.size >= MAX_CONTROL_PENDING_REQUESTS || this.pendingBytes + bytes > MAX_CONTROL_PENDING_BYTES) return Promise.reject(new WorkflowControlError('QUEUE_FULL', 'Workflow control queue is at its bounded limit; request was not sent'))
    const requestId = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.requests.get(requestId)
        if (!pending) return
        // Retain the in-flight entry/budget until an actual response or exit.
        // A deadline is not evidence that the worker discarded the request.
        reject(new WorkflowControlError('ACKNOWLEDGEMENT_UNKNOWN', 'Workflow control acknowledgement timed out; query the original identity before retry', true))
      }, this.timeoutMs)
      this.requests.set(requestId, { resolve: (value) => resolve(value as T), reject, timer, bytes }); this.pendingBytes += bytes
      try { worker.postMessage({ ...operation, requestId }) }
      catch (error) {
        this.requests.delete(requestId); this.pendingBytes -= bytes; clearTimeout(timer)
        if (this.requests.size === 0) this.scheduleIdleClose()
        reject(error)
      }
    })
  }
  private async call<T>(operation: WorkflowControlOperation): Promise<T> { await this.open(); return this.request<T>(operation) }
  health(): Promise<WorkflowControlHealth> { return this.call({ op: 'health' }) }
  workspaceOwner(input: WorkspaceIdentity): Promise<WorkspaceLease | null> { return this.call({ op: 'workspace-owner', input }) }
  async claimWorkspace(scope: WorkflowScope, ttlMs = DEFAULT_OWNER_TTL_MS): Promise<LeaseResult> {
    const result = await this.call<LeaseResult>({ op: 'claim', input: { scope, ownerId: this.ownerId, ttlMs } })
    if (result.status === 'acquired' || result.status === 'renewed') {
      this.activeLeases.set(scopeLeaseKey(scope), result.lease.leaseUntil)
    }
    return result
  }
  async renewWorkspace(scope: WorkflowScope, owner: WorkflowOwner, ttlMs = DEFAULT_OWNER_TTL_MS): Promise<WorkspaceLease> {
    const lease = await this.call<WorkspaceLease>({ op: 'renew', input: { scope, ownerId: this.ownerId, ttlMs }, owner })
    this.activeLeases.set(scopeLeaseKey(scope), lease.leaseUntil)
    return lease
  }
  async releaseWorkspace(scope: WorkflowScope, owner: WorkflowOwner): Promise<void> {
    await this.call<void>({ op: 'release', scope, owner })
    this.activeLeases.delete(scopeLeaseKey(scope))
    this.scheduleIdleClose()
  }
  async recoverProcessOwner(scope: WorkflowScope, expectedOwner: WorkflowOwner): Promise<WorkspaceLease> {
    const lease = await this.call<WorkspaceLease>({ op: 'recover-process', scope, expectedOwner })
    this.activeLeases.set(scopeLeaseKey(scope), lease.leaseUntil)
    return lease
  }
  reserveCommand(command: WorkflowCommand, owner: WorkflowOwner): Promise<WorkflowWriteAcknowledgement> { return this.call({ op: 'reserve', command, owner }) }
  cancelReservedCommand(scope: WorkflowScope, commandId: string, owner: WorkflowOwner, evidenceRefs: string[]): Promise<WorkflowWriteAcknowledgement> { return this.call({ op: 'cancel-command', scope, commandId, owner, evidenceRefs }) }
  commit(journal: JournalCommit): Promise<WorkflowWriteAcknowledgement> { return this.commitWithManifests({ journal, manifests: [] }) }
  commitWithManifests(input: WorkflowCommitInput): Promise<WorkflowWriteAcknowledgement> { return this.call({ op: 'commit', input }) }
  load(scope: WorkflowScope, run: RunRef): Promise<JournalSnapshot | null> { return this.call({ op: 'load', scope, run }) }
  head(scope: WorkflowScope): Promise<JournalSnapshot | null> { return this.call({ op: 'head', scope }) }
  append(report: WorkflowEventReport): Promise<WorkflowWriteAcknowledgement> { return this.call({ op: 'append', report }) }
  events(input: z.input<typeof eventPageInputSchema>): Promise<WorkflowEventPage> { return this.call({ op: 'events', input: eventPageInputSchema.parse(input) }) }
  getCommand(scope: WorkflowScope, commandId: string): Promise<CommandRecord | null> { return this.call({ op: 'command', scope, commandId }) }
  getOperation(scope: WorkflowScope, operationId: string): Promise<OperationRecord | null> { return this.call({ op: 'operation', scope, operationId }) }
  pendingOperations(scope: WorkflowScope, owner: WorkflowOwner, limit = 50): Promise<OperationRecord[]> { return this.call({ op: 'pending', scope, owner, limit }) }
  claimOperation(input: Parameters<import('./core').WorkflowControlCore['claimOperation']>[0]): Promise<OperationRecord> { return this.call({ op: 'dispatch', input }) }
  settleOperation(input: Parameters<import('./core').WorkflowControlCore['settleOperation']>[0]): Promise<OperationRecord> { return this.call({ op: 'settle', input }) }
  reconcileOperation(input: Parameters<import('./core').WorkflowControlCore['reconcileOperation']>[0]): Promise<OperationRecord> { return this.call({ op: 'reconcile', input }) }
  recordStep(record: WorkflowStepRecord): Promise<void> { return this.call({ op: 'step', record }) }
  steps(scope: WorkflowScope, run: RunRef): Promise<WorkflowStepRecord[]> { return this.call({ op: 'steps', scope, run }) }
  syncPage(scope: WorkflowScope, limit = 100): Promise<Array<{ deliveryId: string; eventId: string; cursor: { epoch: string; sequence: number } }>> { return this.call({ op: 'sync-page', scope, limit }) }
  confirmSync(scope: WorkflowScope, deliveryIds: string[]): Promise<void> { return this.call({ op: 'sync-confirm', scope, deliveryIds }) }
  getAlias(taskRef: string): Promise<TaskAliasRecord | null> { return this.call({ op: 'alias-read', taskRef }) }
  upsertAlias(taskRef: string, projectTaskId: string | null, dir: string): Promise<TaskAliasRecord | null> { return this.call({ op: 'alias-upsert', taskRef, projectTaskId, dir }) }
  async close(): Promise<void> {
    this.closed = true
    this.clearIdleTimer()
    this.activeLeases.clear()
    const worker = this.worker
    if (!worker) {
      if (this.drainingClose) await this.drainingClose.catch(() => undefined)
      return
    }
    try { await this.request({ op: 'close' }) }
    finally {
      if (this.worker === worker) { this.worker = undefined; this.opening = undefined }
      await worker.terminate()
      for (const pending of this.requests.values()) { clearTimeout(pending.timer); pending.reject(new WorkflowControlError('ACKNOWLEDGEMENT_UNKNOWN', 'Workflow control closed before acknowledgement', true)) }
      this.requests.clear(); this.pendingBytes = 0
      if (this.drainingClose) await this.drainingClose.catch(() => undefined)
    }
  }
}

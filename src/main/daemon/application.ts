import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { z } from 'zod'
import type { DaemonRequest, ProcessOwner, WorkspaceGrant } from '../../shared/daemon'
import { kernelPayloads, runtimeWireSchema } from '../../shared/daemon/kernel-protocol'
import { BOT_LIFECYCLE_CONTROLS, LIFECYCLE_RUNTIME_CONTROLS, LIFECYCLE_SESSION_ADMISSIONS, MOBILE_GATEWAY_LIFECYCLE_CONTROLS, type DaemonActivity } from '../../shared/daemon/lifecycle'
import {
  BOT_METHOD_SET,
  capabilityForDaemonMethod,
  CONVERSATION_METHOD_SET,
  DOMAIN_HANDLED_METHOD_SET,
  JIRA_ROLLBACK_METHOD,
  MOBILE_GATEWAY_METHOD_SET,
  RUNTIME_METHOD_SET,
  RUNTIME_MUTATING_METHOD_NAMES
} from '../../shared/daemon/method-manifest'
import { nativeStateRequests } from '../../shared/native-state'
import { isBoundedNativeTaskControl } from '../../shared/daemon/task-control-guard'
import type { ResourceTier } from '../../shared/resource-tier'
import { isBoundedWorkcopyCleanup } from '../../shared/workcopy-use'
import type { ResolveIntegrationWork } from '../services/integrations/work-ports'
import { quiesceConnectors, shutdownConnectors } from '../services/integrations/workspace-host'
import { installHostEventSink } from '../services/host-event-sink'
import { createNativeTreeWatcher, type NativeTreeWatcher } from '../services/native-tree-watcher'
import { probeWorkspaceAdmissions } from '../services/workflow-admission'
import { setWorkflowAdmissionClosed } from '../services/workflow-admission-flag'
import { installWorkcopyUse, resolveWorkcopy } from '../services/workcopy-use'
import { executeWorkcopyCleanupRequest, executeWorkcopyUseRequest, installLocalWorkcopyUseClientPort } from '../services/workcopy-use/local-port'
import type { WorkcopyUseRegistry } from '../services/workcopy-use/registry'
import { DaemonCapabilityLoader } from './capability-loader'
import { ExtensionMetrics } from '../platform/extension-metrics.mts'
import type { DaemonCapabilityKernelPorts, RuntimeCapability } from './capabilities/ports'
import type { DaemonContext } from './context'
import { nativeReleaseDrain } from './cutover'
import type { DaemonDomainPort } from './domain-port'
import { DaemonError } from '../platform/errors'
import { assertNativeGuiGrant, type NativeGuiAuthority } from './native-gui-grant'
import { DaemonNativeState } from './native-state'
import { createNativeStateActions } from './native-state-actions'
import { canonicalDirectory } from '../platform/path-utils'
import { ProviderCancellation } from './provider-cancellation'
import { ProviderDomain } from './provider-domain'
import { channelContributions, persistedProviders, workspaceContributions } from './provider-contributions'
import { activeJob, type DaemonRepository } from './repository'
import { projectDaemonActivity, sessionActivity } from './runtime/activity'
import type { RuntimeDispatchContext } from './runtime/admission'
import { RuntimeBlobs } from './runtime/blobs'
import { RuntimeCommands } from './runtime/commands'
import { RuntimeEvents } from './runtime/events'
import type { IntegrationScheduler } from './scheduler'
import type { ProtectedSettingsOwner } from './settings-owner'
import { DaemonWorkspaceScope } from './workspace-scope'

const RUNTIME_MUTATING_SET: ReadonlySet<string> = new Set(RUNTIME_MUTATING_METHOD_NAMES)
const PROFILE_SCOPED_CONVERSATION_METHODS: ReadonlySet<string> = new Set([
  'runtime.conversationTaskScope',
  'runtime.conversationListAll',
  'runtime.conversationSearchAll',
])
const GLOBAL_RUNTIME_METHODS: ReadonlySet<string> = new Set([
  'runtime.privateRead', 'runtime.privateSend', 'runtime.privateCancel', 'runtime.privateEnd',
  'runtime.privateRespond', 'runtime.privateConfigure', 'runtime.privateRecoverModel',
  'runtime.cruxProgress', ...PROFILE_SCOPED_CONVERSATION_METHODS,
  'runtime.agents', 'runtime.setup', 'runtime.setupStatus', 'runtime.probe',
  'runtime.blob.open', 'runtime.blob.append', 'runtime.blob.seal', 'runtime.blob.read', 'runtime.blob.release',
  'runtime.command'
])
const CLOSED_RUNTIME_EXEMPTIONS: ReadonlySet<string> = new Set([
  'runtime.cancel', 'runtime.end', 'runtime.privateCancel', 'runtime.privateEnd',
  'runtime.handoffCancel', 'runtime.taskPlanningStop', 'runtime.workflow.stop', 'runtime.workflow.cancelRevision'
])
const DIRECT_MUTATION_METHODS: ReadonlySet<string> = new Set([
  'runtime.workcopyUse', 'runtime.conversationCreate', 'runtime.conversationApply',
  'runtime.collaborationStart', 'runtime.collaborationControl',
  'runtime.conversationWorkTaskDraftStart', 'runtime.taskPlanningLaunch', 'runtime.taskPlanningStop',
  'runtime.conversationAttachmentStage', 'runtime.conversationAttachmentRelease'
])

export interface DaemonApplicationInput {
  context: DaemonContext
  repository: DaemonRepository
  settings: ProtectedSettingsOwner
  assertOwner(): void
  onResourceTier?(input: { tier: ResourceTier; freeBytes?: number; at?: number }): ResourceTier
  onActivity?(): void
}

/**
 * Daemon 常驻内核组合根（Kernel Composition Root）：
 * 仅常驻基础传输/租约/仓储/设置/工作副本/批量缓冲/事件与能力域按需加载器，
 * 业务能力（acp / conversation / task-execution / integrations / im-channels / team / knowledge / pi）
 * 均延迟按需加载并在空闲/后台/内存压力档通过 `quiesce(tier)` 释放运行态资源。
 */
export function createDaemonApplication(input: DaemonApplicationInput) {
  const { context, repository, settings, assertOwner } = input
  const metrics = new ExtensionMetrics(context.userData, context.identity.mode, assertOwner)
  const nativeState = new DaemonNativeState(context, settings)
  const cancellation = new ProviderCancellation()
  const stateActions = createNativeStateActions(context, settings, nativeState)

  let initialized = false
  let closed = false
  let released = false
  let compositionStarted = false
  let initializing: Promise<void> | undefined
  let scope: DaemonWorkspaceScope | undefined
  let workcopies: WorkcopyUseRegistry | undefined
  let blobs: RuntimeBlobs | undefined
  let runtimeCommands: RuntimeCommands | undefined
  let providerCommands: RuntimeCommands | undefined
  let events: RuntimeEvents | undefined
  let providers: ProviderDomain | undefined
  let scheduler: IntegrationScheduler | undefined
  let loader: DaemonCapabilityLoader | undefined
  let disposeHostEvents: (() => void) | undefined
  let disposeLocalWorkcopyPort: (() => void) | undefined
  let polling: Promise<void> | undefined
  let idleProbe: symbol | undefined
  let operations = 0
  let runtimeOperations = 0
  let sessionAdmissions = 0
  let runtimeSessionAdmissions = 0
  let stoppingRuntime: Promise<void> | undefined
  const runtimeObservers = new Set<(event: { root: string }) => void>()
  let disposeRuntimeObserver: (() => void) | undefined
  const rollbackRoots = new Set<string>()
  const changingRoots = new Set<string>()
  const watchers = new Map<string, NativeTreeWatcher>()
  const materialTimers = new Map<string, ReturnType<typeof setTimeout>>()

  const assertAdmission = (): void => {
    assertOwner()
    if (closed) throw new DaemonError('E_UNAVAILABLE', 'Native application admission is closed.')
    if (idleProbe) throw new DaemonError('E_BUSY', 'Native application is checking idle shutdown; no new work was admitted.')
  }

  const assertReady = (): void => {
    assertOwner()
    if (!initialized || settings.authority() !== 'daemon') {
      throw new DaemonError('E_UNAVAILABLE', 'Native settings/runtime cutover is not ready.')
    }
  }

  const isWorkspaceBlocked = (root: string): boolean => rollbackRoots.has(root) || changingRoots.has(root)

  const assertWorkspaceAdmission = (root: string, method: string): void => {
    assertAdmission()
    const grant = scope?.current()
    if (grant) scope?.assert(grant)
    if (
      (rollbackRoots.size || changingRoots.size)
      && !['runtime.cancel', 'runtime.end', 'runtime.handoffCancel', 'runtime.workflow.stop'].includes(method)
    ) {
      throw new DaemonError('E_BUSY', 'Native workspace ownership change has closed execution admission.')
    }
    void root
  }

  const MAX_ACTIVE_WATCHERS = 8
  function observeWorkspace(root: string, generation: number): void {
    if (root === '@profile' || closed) return
    const existing = watchers.get(root)
    if (existing) {
      watchers.delete(root)
      watchers.set(root, existing)
      return
    }
    while (watchers.size >= MAX_ACTIVE_WATCHERS) {
      const oldestEntry = watchers.entries().next().value
      if (!oldestEntry) break
      const [oldestRoot, oldestWatcher] = oldestEntry
      watchers.delete(oldestRoot)
      void oldestWatcher.close().catch(() => undefined)
    }
    const changed = (path: string, event: 'add' | 'change' | 'unlink'): void => {
      if (closed) return
      try { assertOwner(); assertReady() }
      catch { closed = true; setWorkflowAdmissionClosed(true); return }
      const acpCap = loader?.get('acp')
      if (!acpCap) return
      acpCap.routeWatcherEvent(root, path, event)
      const key = `${root}:${path}`
      const previous = materialTimers.get(key)
      if (previous) clearTimeout(previous)
      if (!previous && materialTimers.size >= 1024) return
      materialTimers.set(key, setTimeout(() => {
        materialTimers.delete(key)
        void acpCap.verifyMaterialChangeAndEmit(root, generation, path, event).catch(() => {})
      }, 800))
    }
    const watcher = createNativeTreeWatcher(join(root, '.trellis'), {
      maxDepth: 8,
      persistent: false,
      debounceMs: 50,
      awaitWriteFinishMs: 800,
      ignored: [/(^|[/\\])\.panel(?:[/\\]|$)/, /(^|[/\\])\.runtime(?:[/\\]|$)/],
      onFile: changed,
      onError: () => {}
    })
    watchers.set(root, watcher)
  }

  async function runtimeStatus() {
    const taskExec = loader?.get('task-execution')
    if (taskExec) await taskExec.processRecoveryReady
    assertOwner()
    let authority: 'legacy' | 'daemon' = 'daemon'
    let reason: string | undefined
    try {
      assertReady()
    } catch {
      authority = 'legacy'
      reason = 'Runtime/settings authority preparation has not completed.'
    }
    const acpCap = loader?.get('acp')
    const convCap = loader?.get('conversation')
    const workflows = taskExec ? await taskExec.workflowCountOwned() : 0
    return {
      authority,
      admission: closed || authority !== 'daemon' ? ('closed' as const) : ('open' as const),
      sessions: acpCap ? acpCap.listOwnedAcpSessionFacts().length : 0,
      workflows,
      operations: (runtimeCommands?.count() ?? 0) + (convCap?.activityCount() ?? 0),
      released,
      ...(reason ? { reason } : {})
    }
  }

  function runtimePorts() {
    if (!blobs || !runtimeCommands || !events || !workcopies || !loader) {
      throw new DaemonError('E_UNAVAILABLE', 'Native runtime kernel is not ready.')
    }
    return { blobs, runtimeCommands, events, workcopies, loader }
  }

  async function dispatchRuntime(method: string, payload: unknown, ctx: RuntimeDispatchContext): Promise<unknown> {
    const { blobs, runtimeCommands, events, workcopies, loader } = runtimePorts()
    const taskExecExisting = loader.get('task-execution')
    const runBody = async (): Promise<unknown> => {
      assertOwner()
      const isLifecycle = LIFECYCLE_RUNTIME_CONTROLS.includes(method) || isBoundedNativeTaskControl(method, payload)
      if (!isLifecycle) assertAdmission()
      runtimeOperations++
      const sessionAdmission = LIFECYCLE_SESSION_ADMISSIONS.includes(method)
      if (sessionAdmission) runtimeSessionAdmissions++
      try {
        if (taskExecExisting) await taskExecExisting.processRecoveryReady
        if (!isLifecycle) assertAdmission()
        if (method === 'runtime.status') {
          kernelPayloads['runtime.status'].parse(payload)
          return await runtimeStatus()
        }
        if (released) throw new DaemonError('E_UNAVAILABLE', 'Runtime authority was released.')
        assertReady()
        const taskControl = isBoundedNativeTaskControl(method, payload)
        const root = ctx.workspace?.root ?? (GLOBAL_RUNTIME_METHODS.has(method) || taskControl ? '@profile' : '')
        if (!root) throw new DaemonError('E_DENIED', 'Runtime operations require an authenticated workspace grant.')
        if (CONVERSATION_METHOD_SET.has(method)) {
          if (!ctx.native || (!ctx.workspace && !PROFILE_SCOPED_CONVERSATION_METHODS.has(method))) {
            throw new DaemonError('E_DENIED', 'Conversation access requires a protected desktop workspace.')
          }
          ctx.native.assertProduct()
        }
        if (
          ctx.workspace
          && method !== 'runtime.workflowCutover'
          && method !== 'runtime.taskPreparation'
          && method !== 'runtime.taskExecution'
          && !CONVERSATION_METHOD_SET.has(method)
        ) {
          observeWorkspace(root, ctx.workspace.revision)
        }
        switch (method) {
          case 'runtime.command': {
            const commandId = kernelPayloads['runtime.command'].parse(payload).commandId
            const activeTaskExec = loader.get('task-execution')
            if (activeTaskExec) return await activeTaskExec.inspectCommandReceipt(root, commandId, ctx)
            // 如果 task-execution 尚未加载，先检查 receipt 是否属于 task-execution 方法；若是则按需加载复核权限。
            let needsTaskExec = false
            const prelim = runtimeCommands.inspect(root, commandId, originalMethod => {
              if (['runtime.workflowCutover', 'runtime.taskPreparation', 'runtime.taskExecution'].includes(originalMethod)) {
                needsTaskExec = true
              }
            })
            if (needsTaskExec) {
              const loadedTaskExec = await loader.ensure('task-execution')
              return await loadedTaskExec.inspectCommandReceipt(root, commandId, ctx)
            }
            return prelim
          }
          case 'runtime.blob.open': return blobs.open(root, kernelPayloads['runtime.blob.open'].parse(payload))
          case 'runtime.blob.append': {
            const input = kernelPayloads['runtime.blob.append'].parse(payload)
            return blobs.append(root, input.id, input.offset, input.data)
          }
          case 'runtime.blob.seal': return blobs.seal(root, kernelPayloads['runtime.blob.seal'].parse(payload).id)
          case 'runtime.blob.read': {
            const input = kernelPayloads['runtime.blob.read'].parse(payload)
            return blobs.read(root, input.blob, input.offset)
          }
          case 'runtime.blob.release': return blobs.release(root, kernelPayloads['runtime.blob.release'].parse(payload).id)
        }

        const wire = runtimeWireSchema.parse(payload)
        const raw = blobs.unpack(root, wire)

        // 内核直管的轻量运行时方法（零能力域加载）
        if (method === 'runtime.workcopyUse') {
          if (closed) throw new DaemonError('E_UNAVAILABLE', 'Runtime admission is closed; original owners remain inspectable.')
          if (!ctx.commandId) throw new DaemonError('E_INVALID_ARG', 'Runtime mutations require a stable command ID.')
          return blobs.pack(root, executeWorkcopyUseRequest(workcopies, root, raw))
        }
        if (method === 'runtime.workcopyCleanup') {
          if (!ctx.commandId) throw new DaemonError('E_INVALID_ARG', 'Runtime mutations require a stable command ID.')
          return blobs.pack(root, executeWorkcopyCleanupRequest(workcopies, raw))
        }
        if (method === 'runtime.events') {
          const req = z.object({
            after: z.object({ epoch: z.string().uuid(), sequence: z.number().int().nonnegative().safe() }).strict().nullable(),
            limit: z.number().int().min(1).max(100).default(100)
          }).strict().parse(raw)
          const page = events.catchUp(root, req.after, req.limit)
          if (!page.resetRequired) return blobs.pack(root, { ...page, sessions: null })
          const acpCap = loader.get('acp')
          return blobs.pack(root, {
            cursor: events.cursor(),
            events: [],
            resetRequired: true,
            hasMore: false,
            sessions: acpCap ? acpCap.listAcpSessionsForReset(root, 100) : { ok: true, sessions: [] }
          })
        }

        const capId = capabilityForDaemonMethod(method)
        if (!capId) throw new DaemonError('E_INVALID_ARG', 'Unsupported runtime domain method.')
        const cap = await loader.ensure(capId)

        if (!('dispatchRuntime' in cap)) throw new DaemonError('E_INVALID_ARG', 'Unsupported runtime domain method.')
        const runtime: RuntimeCapability = cap
        const { recoverPreparation, afterCommand } = runtime.authorizeBeforeCommand
          ? await runtime.authorizeBeforeCommand(method, raw, root, ctx) : {}
        const mutation = runtime.isMutation?.(method, raw) ?? RUNTIME_MUTATING_SET.has(method)

        if (closed && mutation && !taskControl && !CLOSED_RUNTIME_EXEMPTIONS.has(method)) {
          throw new DaemonError('E_UNAVAILABLE', 'Runtime admission is closed; original owners remain inspectable.')
        }
        const action = async () => {
          try {
            return blobs.pack(root, await metrics.call(capId, method, () => runtime.dispatchRuntime(method, raw, root, ctx)))
          } catch (error) {
            loader.get('task-execution')?.recordTaskFailure(method, ctx.commandId, error)
            if (error instanceof DaemonError) throw error
            if (error instanceof z.ZodError) throw new DaemonError('E_INVALID_ARG', 'Runtime input violates the original facade contract.')
            const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : ''
            const uncertain = Boolean(error && typeof error === 'object' && 'outcomeUnknown' in error && (error as { outcomeUnknown?: unknown }).outcomeUnknown === true)
            const conflict = !uncertain && (code.startsWith('CUTOVER_') || ['E_CONFLICT', 'SCOPE_CHANGED', 'STALE_PREVIEW', 'REVISION_CONFLICT', 'COMMAND_PAYLOAD_CONFLICT', 'MATERIAL_CHANGED'].includes(code))
            throw new DaemonError(
              conflict ? 'E_CONFLICT' : code === 'INVALID_INPUT' ? 'E_INVALID_ARG' : code === 'CAPABILITY_UNAVAILABLE' ? 'E_UNAVAILABLE' : 'E_UNKNOWN',
              error instanceof Error ? error.message.slice(0, 400) : 'Runtime outcome requires inspection.',
              conflict || ['INVALID_INPUT', 'CAPABILITY_UNAVAILABLE'].includes(code) ? 'not-admitted' : 'unknown'
            )
          }
        }

        const commandId = ctx.commandId
        if (mutation && !commandId) throw new DaemonError('E_INVALID_ARG', 'Runtime mutations require a stable command ID.')
        const result = mutation && commandId && !DIRECT_MUTATION_METHODS.has(method)
          ? await runtimeCommands.run(root, commandId, method, raw, action, recoverPreparation)
          : await action()

        if (afterCommand) await afterCommand()
        return result
      } finally {
        runtimeOperations--
        if (sessionAdmission) runtimeSessionAdmissions--
      }
    }

    if (['runtime.taskPreparation', 'runtime.taskExecution'].includes(method)) {
      const taskCap = await loader.ensure('task-execution')
      return taskCap.runWithTaskReads(method, runBody)
    }
    return runBody()
  }

  function runtimeActivity(): DaemonActivity {
    const acpCap = loader?.get('acp')
    const convCap = loader?.get('conversation')
    const base = projectDaemonActivity(
      acpCap ? acpCap.listOwnedAcpSessionFacts() : [],
      runtimeOperations + (runtimeCommands?.count() ?? 0) + (convCap?.activityCount() ?? 0)
    )
    return runtimeSessionAdmissions && base.state === 'idle' ? { ...base, state: 'interruptible' } : base
  }

  const resolveWork: ResolveIntegrationWork = async (grant, source) => {
    await initialize()
    if (!loader || !scope) throw new DaemonError('E_UNAVAILABLE', 'Native composition is incomplete.')
    const assertCurrent = () => {
      assertAdmission()
      assertReady()
      if (!scope) throw new DaemonError('E_UNAVAILABLE', 'Native workspace scope is unavailable.')
      scope.assert(grant)
      if (isWorkspaceBlocked(grant.root)) {
        throw new DaemonError('E_BUSY', 'Native workspace ownership change has closed job admission.')
      }
    }
    assertCurrent()
    const cap = await loader.ensure('integrations')
    const workspace = await cap.resolveWork(source.providerId)
    assertCurrent()
    return workspace
  }

  async function initialize(): Promise<void> {
    assertAdmission()
    if (closed) throw new DaemonError('E_UNAVAILABLE', 'Native composition admission is closed.')
    if (initialized) return
    if (initializing) return initializing
    const pending = (async () => {
      assertOwner()
      if (!scheduler || settings.authority() !== 'daemon') {
        throw new DaemonError('E_UNAVAILABLE', 'Complete native settings preparation before execution admission.')
      }
      await nativeState.prepare()
      assertOwner()
      if (closed) throw new DaemonError('E_UNAVAILABLE', 'Native composition was closed during preparation.')
      nativeState.initialize()
      compositionStarted = true
      nativeState.install()
      scope = new DaemonWorkspaceScope(repository, assertOwner)
      workcopies = installWorkcopyUse(context.directory, assertOwner)
      disposeLocalWorkcopyPort = installLocalWorkcopyUseClientPort(
        { directory: context.directory, owner: context.owner },
        workcopies,
        () => { assertOwner(); assertReady() }
      )
      blobs = new RuntimeBlobs(join(context.directory, 'runtime-blobs'))
      runtimeCommands = new RuntimeCommands(join(context.directory, 'runtime-commands'), repository.epoch, assertOwner)
      providerCommands = new RuntimeCommands(join(context.directory, 'provider-commands'), repository.epoch, assertOwner)
      events = new RuntimeEvents(repository.epoch)
      disposeHostEvents = installHostEventSink((channel, value) => events?.publish(channel, value))
      disposeRuntimeObserver = events.observe(event => {
        for (const observer of runtimeObservers) {
          try { observer({ root: event.root }) } catch { /* An observer never owns execution. */ }
        }
      })
      providers = new ProviderDomain(
        {
          unpack: (root, wire) => { assertOwner(); assertReady(); return blobs!.unpack(root, wire) },
          pack: (root, value) => { assertOwner(); assertReady(); return blobs!.pack(root, value) }
        },
        providerCommands,
        cancellation
      )
      const kernelPorts: DaemonCapabilityKernelPorts = {
        metrics,
        context,
        repository,
        settings,
        nativeState,
        scheduler,
        scope,
        workcopies,
        blobs,
        runtimeCommands,
        providerCommands,
        events,
        providers,
        cancellation,
        assertOwner,
        assertReady,
        assertAdmission,
        isClosed: () => closed,
        isReleased: () => released,
        shouldContinueThreadsAfterRestart: () => {
          try { return nativeState.readSettings().desktop.continueThreadsAfterRestart ?? true } catch { return true }
        },
        isWorkspaceBlocked,
        isRollbackRoot: root => rollbackRoots.has(root),
        assertWorkspaceAdmission,
        assertWorkspaceGrant: grant => {
          if (!scope) throw new DaemonError('E_UNAVAILABLE', 'Native workspace scope is unavailable.')
          scope.assert(grant)
        },
        assertTaskRemovable: grant => {
          scope?.assert(grant)
          if (!rollbackRoots.has(grant.root)) {
            throw new DaemonError('E_DENIED', 'Task removal requires exclusive native workspace admission and a verified idle RuntimeHost.')
          }
        },
        assertNativeGui: (actor, nativeGui) => assertNativeGuiGrant(context, repository.epoch, actor, nativeGui),
        observeWorkspace,
        dispatchRuntime,
        runtimeStatus,
        ensureCapability: id => loader!.ensure(id),
        getLoadedCapability: id => loader?.get(id)
      }
      loader = new DaemonCapabilityLoader(kernelPorts)
      initialized = true
    })()
    initializing = pending
    try { await pending }
    catch (error) {
      if (!compositionStarted && initializing === pending) initializing = undefined
      throw error
    }
    finally { if (initializing === pending) initializing = undefined }
  }

  async function ownsWorkspace(root: string): Promise<boolean> {
    const target = canonicalDirectory(root)
    const within = (path: string): boolean => {
      const delta = relative(target, canonicalDirectory(path))
      return delta === '' || (!isAbsolute(delta) && delta !== '..' && !delta.startsWith('../') && !delta.startsWith('..\\'))
    }
    const taskExec = loader?.get('task-execution')
    const conv = loader?.get('conversation')
    const acpCap = loader?.get('acp')
    return Boolean(
      taskExec?.ownsWorkspace(root)
      || conv?.ownsWorkspace(within)
      || (runtimeCommands?.count() ?? 0) > 0
      || (workcopies ? workcopies.facts(resolveWorkcopy(root)).length > 0 : false)
      || acpCap?.listOwnedAcpSessionFacts().some(session => within(session.projectRoot) || (session.cwd !== null && within(session.cwd)))
      || (taskExec ? await taskExec.workflowCountOwned() > 0 : false)
    )
  }

  async function shutdownRuntimeKernel(): Promise<void> {
    if (stoppingRuntime) return stoppingRuntime
    closed = true
    setWorkflowAdmissionClosed(true)
    const stopWork = (async () => {
      const acpCap = loader?.get('acp')
      const taskExec = loader?.get('task-execution')
      if (acpCap) await acpCap.cancelActiveSessions().catch(() => {})
      const capResults = await Promise.allSettled([loader?.shutdownAll()])
      const cmdResult = await Promise.allSettled([
        Promise.resolve().then(() => runtimeCommands?.drain()),
        Promise.resolve().then(() => providerCommands?.drain())
      ])
      metrics.flush()
      for (const timer of materialTimers.values()) clearTimeout(timer)
      materialTimers.clear()
      await Promise.all([...watchers.values()].map(watcher => watcher.close().catch(() => {})))
      watchers.clear()
      if (capResults.some(r => r.status === 'rejected') || cmdResult.some(r => r.status === 'rejected')) {
        throw new DaemonError('E_UNKNOWN', '部分执行清理未确认；所有清理领域均已尝试。', 'unknown')
      }
      if ((acpCap?.listOwnedAcpSessionFacts().length ?? 0) > 0 || (taskExec ? await taskExec.workflowHasAny() : false) || (workcopies?.facts().length ?? 0) > 0) {
        throw new DaemonError('E_UNKNOWN', '原 Runtime 或本机应用仍有工作副本登记；实际清理未确认，后台所有权已保留。', 'unknown')
      }
    })().catch(error => {
      stoppingRuntime = undefined
      throw error
    })
    stoppingRuntime = stopWork
    return stopWork
  }

  const domains: DaemonDomainPort = {
    activity: () => {
      const base = initialized ? runtimeActivity() : { state: 'idle' as const, sessions: [], otherWork: operations }
      const im = loader?.get('im-channels')
      const bot = im?.activity()
      const merged = !bot ? base : {
        state: base.state === 'uncertain' || bot.state === 'uncertain'
          ? ('uncertain' as const)
          : base.state === 'interruptible' || bot.state === 'interruptible'
            ? ('interruptible' as const)
            : ('idle' as const),
        sessions: [...base.sessions, ...bot.sessions].slice(0, 100),
        otherWork: base.otherWork + bot.otherWork
      }
      return sessionAdmissions && merged.state === 'idle' ? { ...merged, state: 'interruptible' as const } : merged
    },
    admitLifecycle(interrupt) {
      assertOwner()
      if (!interrupt) {
        if (sessionAdmissions) throw new DaemonError('E_BUSY', '有正在接纳的会话请求，需要确认中断后重启。')
        if (initialized && runtimeActivity().state !== 'idle') {
          throw new DaemonError('E_BUSY', '会话已开始执行或状态不明，需要确认中断后重启。')
        }
        loader?.get('im-channels')?.assertIdleForRestart()
      }
      closed = true
      setWorkflowAdmissionClosed(true)
      scheduler?.closeAdmission()
      loader?.closeAllAdmissions()
    },
    shutdownForLifecycle(interrupt) {
      domains.admitLifecycle(interrupt)
      return domains.shutdown()
    },
    observeRuntime(listener) {
      runtimeObservers.add(listener)
      return () => { runtimeObservers.delete(listener) }
    },
    async withWorkspaceChange(grant, change) {
      assertAdmission()
      if (isWorkspaceBlocked(grant.root)) throw new DaemonError('E_BUSY', 'Another native operation owns this workspace admission.')
      changingRoots.add(grant.root)
      try {
        const im = loader?.get('im-channels')
        if (im?.hasActiveWork(grant.root) || providerCommands?.count(grant.root) || (initialized && await ownsWorkspace(grant.root))) {
          throw new DaemonError('E_CONFLICT', 'Original runtime/provider operations still own this grant; replacement or revocation is blocked.')
        }
        return change()
      } finally { changingRoots.delete(grant.root) }
    },
    ready: () => initialized && !closed,
    blockers: async () => {
      const acpCap = loader?.get('acp')
      const convCap = loader?.get('conversation')
      const teamCap = loader?.get('team')
      const taskExec = loader?.get('task-execution')
      const im = loader?.get('im-channels')
      const owned = acpCap
        ? acpCap.listOwnedAcpSessionFacts()
            .filter(session => sessionActivity(session) !== 'idle')
            .map(session => ({
              domain: 'runtime' as const,
              state: sessionActivity(session) === 'uncertain' ? ('unknown' as const) : ('active' as const),
              label: session.title?.trim().slice(0, 200) || '未命名会话',
              ownerGeneration: session.connectionGeneration ?? undefined
            }))
        : []
      const workflows = taskExec ? await taskExec.workflowCountOwned() : 0
      const runtimeBlockers = [
        ...owned,
        ...(workflows > 0 ? [{ domain: 'workflow' as const, state: 'active' as const, label: `Owned workflows (${workflows})` }] : []),
        ...(runtimeOperations > 0 ? [{ domain: 'application' as const, state: 'active' as const, label: `Runtime operations (${runtimeOperations})` }] : []),
        ...((runtimeCommands?.count() ?? 0) > 0 ? [{ domain: 'application' as const, state: 'unknown' as const, label: 'Pending runtime command receipts' }] : []),
        ...((convCap?.activityCount() ?? 0) > 0 ? [{ domain: 'runtime' as const, state: 'active' as const, label: '原生会话运行中' }] : []),
        ...(teamCap?.busy() ? [{ domain: 'application' as const, state: 'active' as const, label: 'Task progress work' }] : []),
        ...(taskExec?.busy() ? [{ domain: 'application' as const, state: 'active' as const, label: 'Native task execution' }] : []),
        ...(workcopies ? workcopies.agentLeases().map(({ token, ...use }) => ({
          domain: 'work-copy' as const,
          state: use.state === 'unknown' ? ('unknown' as const) : ('active' as const),
          label: use.owner.label,
          rootId: use.identity.id,
          ownerGeneration: use.owner.generation,
          acquiredAt: use.acquiredAt,
          leaseId: createHash('sha256').update(token).digest('hex')
        })) : [])
      ]
      const botBlockers = im ? im.blockers() : []
      return [...runtimeBlockers, ...botBlockers].slice(0, 32)
    },
    recoverWorkcopy: async recoveryInput => {
      await initialize()
      assertReady()
      const taskExec = await loader!.ensure('task-execution')
      return taskExec.recoverWorkcopy(recoveryInput)
    },
    handles: method => DOMAIN_HANDLED_METHOD_SET.has(method),
    async dispatch(request, actor, nativeGui) {
      if (BOT_LIFECYCLE_CONTROLS.includes(request.method)) {
        assertOwner()
        const im = loader?.get('im-channels')
        if (im) return metrics.call('im-channels', request.method, () => im.dispatchBot(request, actor, () => assertNativeGuiGrant(context, repository.epoch, actor, nativeGui)))
      }
      if (MOBILE_GATEWAY_LIFECYCLE_CONTROLS.includes(request.method)) {
        assertOwner()
        const mobile = loader?.get('mobile-gateway')
        if (mobile) return metrics.call('mobile-gateway', request.method, () => mobile.dispatchMobile(request, actor, () => assertNativeGuiGrant(context, repository.epoch, actor, nativeGui)))
      }
      if (initialized && scope && LIFECYCLE_RUNTIME_CONTROLS.includes(request.method)) {
        assertOwner()
        return scope.run(request.workspace ?? null, () => dispatchRuntime(request.method, request.payload, {
          ...request,
          native: { actor, assertProduct: () => assertNativeGuiGrant(context, repository.epoch, actor, nativeGui) }
        }))
      }
      if (initialized && isBoundedNativeTaskControl(request.method, request.payload)) {
        assertOwner()
        assertNativeGuiGrant(context, repository.epoch, actor, nativeGui)
        return dispatchRuntime('runtime.taskExecution', runtimeWireSchema.parse(request.payload), {
          commandId: request.commandId,
          native: { actor, assertProduct: () => assertNativeGuiGrant(context, repository.epoch, actor, nativeGui) }
        })
      }
      if (request.method === 'runtime.cruxProgress' || request.method === 'runtime.workcopyUse' || request.method === 'runtime.workcopyCleanup') {
        assertNativeGuiGrant(context, repository.epoch, actor, nativeGui)
      }
      if (initialized && scope && workcopies && isBoundedWorkcopyCleanup(request.method, request.payload)) {
        assertOwner()
        if (!request.commandId) throw new DaemonError('E_DENIED', '原工作副本清理需要原命令。')
        z.string().uuid().parse(request.commandId)
        const wire = runtimeWireSchema.parse(request.payload)
        if (!('inline' in wire)) throw new DaemonError('E_DENIED', '清理通道只接受有界原登记清理。')
        return { inline: executeWorkcopyCleanupRequest(workcopies, wire.inline) }
      }

      assertAdmission()
      input.onActivity?.()
      operations++
      const sessionAdmission = LIFECYCLE_SESSION_ADMISSIONS.includes(request.method)
      if (sessionAdmission) sessionAdmissions++
      try {
        return await (async () => {
          assertOwner()
          if (request.method === 'native.state') return stateActions.snapshot()
          if (request.method === 'native.prepare') {
            const value = nativeStateRequests['native.prepare'].parse(request.payload)
            if (!request.commandId) throw new DaemonError('E_INVALID_ARG', 'Native preparation requires the original migration command ID.')
            const drain = nativeReleaseDrain(context, actor, request.commandId, value.releaseId)
            await settings.migrate({ commandId: request.commandId, legacyOwner: drain.original.owner }, drain)
            await initialize()
            return { phase: 'daemon' as const, revision: settings.read().revision }
          }
          await initialize()
          assertReady()
          if (request.method === 'native.ready') { nativeStateRequests['native.ready'].parse(request.payload); return { ready: true as const } }
          if (request.method === 'provider.read.cancel') return cancellation.cancel(actor, request.workspace, request.payload)
          if (request.method === 'native.settings.write') return stateActions.write(nativeStateRequests['native.settings.write'].parse(request.payload), request.commandId)
          if (!scope || !providers || !loader) throw new DaemonError('E_UNAVAILABLE', 'Native composition is incomplete.')
          if (request.method === 'native.provider.command') {
            return providerCommands?.inspect(request.workspace?.root ?? '@profile', nativeStateRequests['native.provider.command'].parse(request.payload).commandId)
          }
          if (request.workspace && isWorkspaceBlocked(request.workspace.root)) {
            throw new DaemonError('E_BUSY', 'A native ownership operation owns this workspace admission; reload after it settles.')
          }
          if (request.method === 'integration.execute') {
            if (closed || !providerCommands) throw new DaemonError('E_UNAVAILABLE', 'Native integration admission is closed.')
            const integrationsCap = await loader.ensure('integrations')
            return metrics.call('integrations', request.method, () => integrationsCap.dispatchLegacyExecute(request, actor))
          }
          if (RUNTIME_METHOD_SET.has(request.method)) {
            return scope.run(request.workspace ?? null, () => dispatchRuntime(request.method, request.payload, {
              ...request,
              native: { actor, assertProduct: () => assertNativeGuiGrant(context, repository.epoch, actor, nativeGui) }
            }))
          }
          if (BOT_METHOD_SET.has(request.method)) {
            const im = await loader.ensure('im-channels')
            return metrics.call('im-channels', request.method, () => im.dispatchBot(request, actor, () => assertNativeGuiGrant(context, repository.epoch, actor, nativeGui)))
          }
          if (MOBILE_GATEWAY_METHOD_SET.has(request.method)) {
            const mobile = await loader.ensure('mobile-gateway')
            return metrics.call('mobile-gateway', request.method, () => mobile.dispatchMobile(request, actor, () => assertNativeGuiGrant(context, repository.epoch, actor, nativeGui)))
          }
          if (closed) throw new DaemonError('E_UNAVAILABLE', 'Provider admission is closed for native shutdown.')
          const capId = capabilityForDaemonMethod(request.method)
          if (capId === 'integrations' || capId === 'im-channels') {
            const capability = await loader.ensure(capId)
            await capability.ensureMethod(request.method)
            assertAdmission()
            if (request.workspace && isWorkspaceBlocked(request.workspace.root)) throw new DaemonError('E_BUSY', 'Workspace admission closed while loading the provider.')
          } else if (capId) await loader.ensure(capId)
          const domain = providers
          const dispatchProvider = () => domain.dispatch(request, actor)
          const dispatch = capId ? () => metrics.call(capId, request.method, dispatchProvider) : dispatchProvider
          if (request.method === JIRA_ROLLBACK_METHOD) {
            const grant = request.workspace
            if (!grant) throw new DaemonError('E_DENIED', 'Protected rollback requires its native workspace grant.')
            rollbackRoots.add(grant.root)
            try {
              const im = loader.get('im-channels')
              if (
                im?.hasActiveWork(grant.root)
                || providerCommands?.count(grant.root)
                || repository.jobs(grant.workspaceId).some(job => ['queued', 'dispatched', 'running', 'cancel-requested', 'unknown'].includes(job.state))
                || await ownsWorkspace(grant.root)
              ) {
                throw new DaemonError('E_CONFLICT', 'Native sessions, workflows, provider jobs or pending operations still own this workspace; rollback is blocked.')
              }
              return await scope.run(grant, dispatch)
            } finally { rollbackRoots.delete(grant.root) }
          }
          return scope.run(request.workspace ?? null, dispatch)
        })()
      } finally {
        operations--
        if (sessionAdmission) sessionAdmissions--
      }
    },
    hasPollableWork() {
      if (!initialized || closed) return false
      const im = loader?.get('im-channels')
      const integrationsCap = loader?.get('integrations')
      return Boolean(im?.hasPollableWork() || integrationsCap?.hasPollableWork())
    },
    async poll() {
      if (!initialized || closed || idleProbe || polling || !loader) return
      const im = loader.get('im-channels')
      const integrationsCap = loader.get('integrations')
      if (!im && !integrationsCap) return
      polling = (async () => {
        const tasks: Array<Promise<void>> = []
        if (im) tasks.push(im.poll())
        if (integrationsCap) tasks.push(integrationsCap.poll())
        const results = await Promise.allSettled(tasks)
        if (results.some(result => result.status === 'rejected')) {
          throw new DaemonError('E_UNAVAILABLE', 'An optional integration worker needs attention; other workers were still serviced.')
        }
      })()
      try { await polling } finally { polling = undefined }
    },
    async quiesce(tier) {
      if (!initialized || closed || !loader) return
      quiesceConnectors(tier)
      await loader.quiesceAll(tier)
    },
    async prewarmIntent(intent) {
      if (!initialized || closed || !loader) return { loaded: [], skipped: true }
      return loader.prewarmForIntent(intent)
    },
    onResourceTier: input.onResourceTier,
    async shutdownIfIdle() {
      assertAdmission()
      const probe = Symbol('idle-shutdown')
      idleProbe = probe
      const workflows = probeWorkspaceAdmissions()
      const imProbe = loader?.get('im-channels')?.probeIdle()
      let stopped = false
      try {
        const assertIdle = async (): Promise<void> => {
          assertOwner()
          const im = loader?.get('im-channels')
          const acpCap = loader?.get('acp')
          const convCap = loader?.get('conversation')
          const teamCap = loader?.get('team')
          const taskExec = loader?.get('task-execution')
          const wfCount = taskExec ? await taskExec.workflowCountOwned() : 0
          const sessions = acpCap ? acpCap.listOwnedAcpSessionFacts() : []
          if (
            closed || !initialized || !scheduler || initializing || polling || operations || runtimeOperations
            || rollbackRoots.size || changingRoots.size
            || scheduler.hasRunning() || repository.allJobs().some(activeJob)
            || providerCommands?.count() || runtimeCommands?.count()
            || im?.hasActiveWork() || imProbe?.busy() || workflows.busy()
            || wfCount > 0 || teamCap?.busy() || taskExec?.busy() || (convCap?.activityCount() ?? 0) > 0
            || (workcopies?.facts().length ?? 0) > 0
            || sessions.some(session => sessionActivity(session) !== 'idle')
          ) {
            throw new DaemonError('E_BUSY', 'Original native application work, initialization, polling or admission is still active; idle-only shutdown was refused.')
          }
        }
        await assertIdle()
        try { await domains.shutdown() }
        catch { throw new DaemonError('E_UNKNOWN', 'Idle shutdown began, but canonical native release was not confirmed. Preserve the original stop command and owner.', 'unknown') }
        stopped = true
      } finally {
        if (!closed || stopped) {
          workflows.release()
          imProbe?.release()
          if (idleProbe === probe) idleProbe = undefined
        }
      }
    },
    async shutdown() {
      closed = true
      scheduler?.closeAdmission()
      cancellation.close()
      loader?.closeAllAdmissions()
      const cleanup: Array<Promise<unknown>> = [
        shutdownRuntimeKernel(),
        polling?.catch(() => {
          process.emitWarning('An optional provider poll failed while shutdown was waiting.', { code: 'CRUX_PROVIDER_POLL_FAILED' })
        }) ?? Promise.resolve()
      ]
      cleanup.push(Promise.resolve().then(() => {
        for (const job of repository.allJobs().filter(value => value.state === 'queued')) {
          const workspace = repository.admission(job.id)
          if (!workspace) throw new DaemonError('E_UNKNOWN', 'Queued provider work lost its original admission.', 'unknown')
          const request: DaemonRequest = {
            type: 'request',
            version: 1,
            requestId: randomUUID(),
            commandId: randomUUID(),
            expectedEpoch: repository.epoch,
            method: 'jobs.cancel',
            workspace,
            payload: { id: job.id, revision: job.revision }
          }
          repository.cancel(request, job.id, job.revision, workspace)
        }
      }))
      const results = await Promise.allSettled(cleanup)
      results.push(...await Promise.allSettled([shutdownConnectors()]))
      disposeRuntimeObserver?.()
      runtimeObservers.clear()
      disposeHostEvents?.()
      disposeLocalWorkcopyPort?.()
      released = true
      if (results.some(result => result.status === 'rejected')) {
        throw new DaemonError('E_UNKNOWN', '后台部分清理未确认；原命令和实际执行结果已保留。', 'unknown')
      }
    }
  }

  return {
    resolveWork,
    domains,
    activatePersistedCapabilities() {
      if (!initialized || closed || !loader) return
      for (const [capability, contributions] of [['im-channels', channelContributions], ['integrations', workspaceContributions]] as const) {
        for (const id of persistedProviders(context.directory, contributions)) {
          void loader.ensure(capability).then(async instance => {
            if (closed) return
            await instance.activateProvider(id)
            if (!closed) input.onActivity?.()
          }).catch(() => {
            if (!closed) process.emitWarning(`Unable to restore ${id} workspace.`, { code: 'CRUX_PROVIDER_RESTORE_FAILED' })
          })
        }
      }
      const mobileStateFile = join(context.directory, 'mobile-gateway.protected.json')
      if (existsSync(mobileStateFile)) {
        try {
          const parsed = JSON.parse(readFileSync(mobileStateFile, 'utf8')) as { version?: unknown; enabled?: unknown }
          if (parsed?.version === 1 && parsed?.enabled === true) {
            void loader.ensure('mobile-gateway').then(() => {
              if (!closed) input.onActivity?.()
            }).catch(() => {
              if (!closed) process.emitWarning('Unable to restore mobile gateway capability.', { code: 'CRUX_MOBILE_GATEWAY_RESTORE_FAILED' })
            })
          }
        } catch {
          // Corrupt or unreadable state is reported when the user opens mobile gateway settings.
        }
      }
    },
    async start(value: IntegrationScheduler) {
      scheduler = value
      if (settings.authority() === 'daemon') await initialize()
    }
  }
}

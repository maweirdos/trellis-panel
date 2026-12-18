import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { NativeTaskExecutions } from '@main/daemon/runtime/task-execution'
import { NativeTaskPreparation } from '@main/daemon/runtime/task-preparation'
import { DaemonError } from '@main/platform/errors'
import { writeExclusiveAtomic } from '@main/platform/files'
import { profileData } from '@main/platform/storage-paths'
import { processIdentity } from '@main/platform/windows-native'
import { BUILTINS } from '@main/services/acp/runtime-definitions'
import type { TaskReadRecovery } from '@main/services/crux/task-progress-sender'
import { prepareAcpRecovery, recoverExactAcpWorkcopyUse } from '@main/services/workcopy-use/acp-recovery'
import { WorkflowCutoverCoordinator } from '@main/services/workflow-cutover/coordinator'
import {
  assertNativePreparationAvailable,
  checkRequirementPredecessor,
  countOwnedWorkflowApplications,
  getWorkflowApplication,
  hasWorkflowApplications,
  isManagedWorkflowOrigin,
  setWorkflowAdmissionClosed,
  shutdownWorkflowApplications,
  withManagedWorkflowAdmission,
  withOrdinaryConnectionAdmission,
  withOrdinaryWorkflowAdmission,
  workflowDesktopTemplates
} from '@main/services/workflow-desktop'
import { runtimeBodies } from '@shared/daemon-runtime'
import type { DaemonCapabilityKernelPorts, TaskExecutionCapability } from './ports'

export async function install(ports: DaemonCapabilityKernelPorts): Promise<TaskExecutionCapability> {
  const taskReads = new AsyncLocalStorage<TaskReadRecovery>()
  const teamDataDirectory = profileData(ports.context.userData ?? ports.context.directory).team

  const processRecoveryReady = prepareAcpRecovery(ports.context.directory, ports.workcopies).catch(() => {
    process.emitWarning('旧执行的 kernel 隔离见证暂不可用；原占用保留，未追认清理。', { code: 'CRUX_ACP_LEGACY_QUARANTINE' })
  })

  const convCap = await ports.ensureCapability('conversation')
  const managedConversation = convCap.managedTaskConversationPort()

  const taskPreparation = new NativeTaskPreparation({
    directory: ports.context.directory,
    teamDataDirectory,
    workcopies: ports.workcopies,
    assertOwner() { ports.assertOwner(); ports.assertReady(); ports.assertAdmission() },
    assertCurrent(grant) {
      ports.assertWorkspaceGrant(grant)
      ports.assertWorkspaceAdmission(grant.root, 'runtime.taskPreparation')
      if (ports.isClosed() || ports.isReleased()) throw new DaemonError('E_UNAVAILABLE', 'Native task preparation admission is closed.')
    },
    withTransport: async (pin, assertCurrent, action, task) => {
      const team = await ports.ensureCapability('team')
      const sender = team.createTaskProgressSender(teamDataDirectory, {
        workspaceKey: pin.workspaceKey,
        taskId: task.taskId,
        spaceId: task.spaceId,
        connectionId: pin.connectionId,
        origin: pin.origin,
        pairingId: pin.pairingId,
        ownerId: pin.actorId,
        deviceId: pin.deviceId,
        projectId: pin.projectId,
        epoch: pin.epoch,
        instanceId: pin.instanceId,
        handlerId: pin.actorId
      })
      return action(sender.executionRequest(task, assertCurrent, taskReads.getStore()))
    },
    assertLegacyAvailable: assertNativePreparationAvailable
  })

  const workflowCutover = new WorkflowCutoverCoordinator({
    dataDir: teamDataDirectory,
    accessDescriptorPath: profileData(ports.context.userData ?? ports.context.directory).endpoint,
    workcopies: ports.workcopies,
    processIdentity,
    assertCurrent(authority) {
      ports.assertOwner()
      ports.assertReady()
      ports.assertWorkspaceGrant(authority.grant)
      authority.assertProduct()
      ports.assertWorkspaceAdmission(authority.grant.root, 'runtime.workflowCutover')
      if (ports.isReleased()) throw new DaemonError('E_UNAVAILABLE', 'Native cutover authority is released')
    },
    assertLegacyAvailable: assertNativePreparationAvailable,
    withTransport: async (pin, assertCurrent, task, action) => {
      const team = await ports.ensureCapability('team')
      const sender = team.createTaskProgressSender(teamDataDirectory, {
        workspaceKey: pin.workspaceKey,
        taskId: task.taskId,
        spaceId: task.spaceId,
        connectionId: pin.connectionId,
        origin: pin.origin,
        pairingId: pin.pairingId,
        ownerId: pin.actorId,
        deviceId: pin.deviceId,
        projectId: pin.projectId,
        epoch: pin.epoch,
        instanceId: pin.instanceId,
        handlerId: pin.actorId
      })
      return action(sender.cutoverRequest(assertCurrent))
    }
  })

  const taskExecutions = new NativeTaskExecutions({
    directory: ports.context.directory,
    workcopies: ports.workcopies,
    preparation: taskPreparation,
    conversation: managedConversation,
    assertOwner() { ports.assertOwner() },
    assertCurrent(grant) {
      if (ports.isClosed() || ports.isReleased()) throw new DaemonError('E_UNAVAILABLE', 'Product execution admission is closed')
      ports.assertOwner()
      ports.assertReady()
      ports.assertWorkspaceGrant(grant)
      ports.assertWorkspaceAdmission(grant.root, 'runtime.taskExecution')
    }
  })
  taskExecutions.startBackground()

  return {
    id: 'task-execution',
    processRecoveryReady,
    isMutation(method, payload) {
      if (method === 'runtime.workflowCutover') {
        const operation = runtimeBodies['runtime.workflowCutover'].safeParse(payload)
        return operation.success && operation.data.operation !== 'inspect' && operation.data.operation !== 'propose'
      }
      if (method === 'runtime.taskExecution') {
        const operation = runtimeBodies['runtime.taskExecution'].safeParse(payload)
        return operation.success && operation.data.operation !== 'reconcile'
      }
      if (method === 'runtime.taskPreparation') {
        const operation = runtimeBodies['runtime.taskPreparation'].safeParse(payload)
        return operation.success && ['prepare', 'database-delivery'].includes(operation.data.operation)
      }
      return undefined
    },
    async authorizeBeforeCommand(method, raw, root, context) {
      await processRecoveryReady
      if (method === 'runtime.taskExecution') {
        const native = context.native
        const request = runtimeBodies['runtime.taskExecution'].parse(raw)
        if (!native) throw new DaemonError('E_DENIED', 'Product execution requires protected native authority')
        const grant = context.workspace ?? taskExecutions.retainedGrant(request.dispatchId)
        await taskExecutions.assertAuthority(root, request, { ...native, grant })
        return {}
      }
      if (method === 'runtime.workflowCutover') {
        const cutover = runtimeBodies['runtime.workflowCutover'].parse(raw)
        const cutoverAuthority = context.native && context.workspace
          ? { actor: structuredClone(context.native.actor), grant: structuredClone(context.workspace), assertProduct: context.native.assertProduct.bind(context.native) }
          : undefined
        if (!cutoverAuthority || !context.commandId) throw new DaemonError('E_DENIED', 'Native workflow cutover requires protected process, grant and original command UUID')
        workflowCutover.authorizeCommand(root, context.commandId, cutover, cutoverAuthority)
        return {
          afterCommand: async () => {
            if (context.commandId) workflowCutover.assertReceiptAuthority(root, context.commandId, cutoverAuthority)
          }
        }
      }
      if (method === 'runtime.taskPreparation') {
        const preparation = runtimeBodies['runtime.taskPreparation'].parse(raw)
        const preparationAuthority = context.native && context.workspace
          ? { actor: structuredClone(context.native.actor), grant: structuredClone(context.workspace), assertProduct: context.native.assertProduct.bind(context.native) }
          : undefined
        if (!preparationAuthority) throw new DaemonError('E_DENIED', 'Native preparation requires the authenticated process and workspace grant.')
        if (preparation.operation === 'database-delivery' && preparation.commandId !== context.commandId) throw new DaemonError('E_CONFLICT', 'Database capture must retain its original runtime command UUID.')
        if (preparation.operation === 'prepare' && preparation.preparationId !== context.commandId) throw new DaemonError('E_CONFLICT', 'Preparation must retain its original runtime command UUID.')
        await taskPreparation.authorizeAuthority(root, preparation, preparationAuthority)
        return {
          recoverPreparation: preparation.operation === 'prepare'
            ? () => taskPreparation.authorizeRecovery(root, preparation, preparationAuthority)
            : undefined,
          afterCommand: async () => {
            await taskPreparation.authorizeAuthority(root, preparation, preparationAuthority)
            if (preparation.operation === 'prepare') await taskPreparation.assertFreshCutover(root, preparation.preparationId, preparationAuthority)
          }
        }
      }
      return {}
    },
    async inspectCommandReceipt(root, commandId, context) {
      let productReceipt = false
      let preparationReceipt = false
      let value = ports.runtimeCommands.inspect(root, commandId, originalMethod => {
        if (originalMethod === 'runtime.workflowCutover') {
          workflowCutover.assertReceiptAuthority(root, commandId, context.native && context.workspace ? { ...context.native, grant: context.workspace } : undefined)
        }
        if (originalMethod === 'runtime.taskPreparation') preparationReceipt = true
        if (originalMethod === 'runtime.taskExecution') {
          if (!context.native) throw new DaemonError('E_DENIED', 'Original product command requires native authority')
          productReceipt = true
        }
      })
      if (productReceipt && context.native) {
        await taskExecutions.assertReceipt(root, commandId, context.native.assertProduct, context.native.actor)
      }
      if (preparationReceipt) {
        const authority = context.native && context.workspace ? { ...context.native, grant: context.workspace } : undefined
        await taskPreparation.authorizeReceiptAuthority(root, commandId, authority)
        ports.assertOwner()
        ports.assertReady()
        const current = ports.runtimeCommands.inspect(root, commandId, originalMethod => {
          if (originalMethod !== 'runtime.taskPreparation') throw new DaemonError('E_CONFLICT', 'Original preparation command method changed.')
          taskPreparation.assertReceiptAuthority(root, commandId, authority)
        })
        const completedDuringRead = value && typeof value === 'object' && 'state' in value
          && value.state === 'dispatching' && ['completed', 'unknown'].includes(current.state)
        if (!completedDuringRead && JSON.stringify(current) !== JSON.stringify(value)) {
          throw new DaemonError('E_CONFLICT', 'Original preparation receipt changed during authorization.')
        }
        value = current
      }
      return value
    },
    recoverWorkcopy: input => recoverExactAcpWorkcopyUse(ports.context.directory, ports.workcopies, input),
    workflowCountOwned: root => countOwnedWorkflowApplications(root),
    workflowHasAny: () => hasWorkflowApplications(),
    isManagedWorkflowOrigin: (root, sessionId, generation, associationOnly) => isManagedWorkflowOrigin(root, sessionId, generation, associationOnly),
    checkRequirementPredecessor: (root, predecessor, expectedRun) =>
      checkRequirementPredecessor(root, predecessor as Parameters<typeof checkRequirementPredecessor>[1], expectedRun as Parameters<typeof checkRequirementPredecessor>[2]),
    withOrdinaryConnectionAdmission: (root, target, action) => withOrdinaryConnectionAdmission(root, target, action),
    withOrdinaryWorkflowAdmission: (root, sessionId, expectedGeneration, action) => withOrdinaryWorkflowAdmission(root, sessionId, expectedGeneration, action),
    busy: () => taskExecutions.busy(),
    ownsWorkspace: root => taskExecutions.ownsWorkspace(root),
    recordTaskFailure(method, commandId, error) {
      if (!commandId || !['runtime.taskPreparation', 'runtime.taskExecution'].includes(method)) return
      const team = ports.getLoadedCapability('team')
      const extracted = team?.extractTaskTransportFailure(error)
      if (!extracted) return
      try {
        z.string().uuid().parse(commandId)
        const directory = join(realpathSync.native(ports.context.directory), 'runtime-task-failures')
        if (!existsSync(directory)) mkdirSync(directory)
        if (lstatSync(directory).isSymbolicLink() || realpathSync.native(directory) !== directory || readdirSync(directory).length >= 2000) return
        const file = join(directory, commandId + '.json')
        if (existsSync(file)) return
        writeExclusiveAtomic(file, JSON.stringify({
          version: 1,
          epoch: ports.repository.epoch,
          commandId,
          method,
          at: Date.now(),
          phase: extracted.phase,
          code: extracted.code,
          transport: extracted.transport
        }))
      } catch {
        process.emitWarning('Task transport diagnostics could not be retained.', { code: 'CRUX_TASK_DIAGNOSTIC_UNAVAILABLE' })
      }
    },
    runWithTaskReads(method, action) {
      if (['runtime.taskPreparation', 'runtime.taskExecution'].includes(method) && !taskReads.getStore()) {
        return taskReads.run({ retries: 0 }, action)
      }
      return action()
    },
    closeAdmission() {
      setWorkflowAdmissionClosed(true)
    },
    quiesce() {
      // Active executions/workflows must not be disrupted on idle; closed cleanly on shutdown.
    },
    async shutdown() {
      setWorkflowAdmissionClosed(true)
      const results = await Promise.allSettled([
        taskExecutions.shutdown(),
        shutdownWorkflowApplications()
      ])
      if (results.some(r => r.status === 'rejected')) {
        throw new DaemonError('E_UNKNOWN', '部分任务执行与工作流清理未确认。', 'unknown')
      }
    },
    async dispatchRuntime(method, raw, root, context) {
      if (method === 'runtime.workflowCutover') {
        if (!context.native || !context.workspace) throw new DaemonError('E_DENIED', 'Workflow cutover requires a protected native process and authenticated directory grant')
        return workflowCutover.execute(root, runtimeBodies[method].parse(raw), { ...context.native, grant: context.workspace })
      }
      if (method === 'runtime.taskExecutionPlan') {
        if (!context.native || !context.workspace) throw new DaemonError('E_DENIED', 'Product execution planning requires the native GUI and original workspace grant')
        context.native.assertProduct()
        const { engine } = runtimeBodies[method].parse(raw)
        if (engine.conversation) {
          const plan = await managedConversation.plan(root, engine)
          plan.assertRouteCurrent()
          return { digest: plan.digest, adapterVersion: plan.adapterVersion, capabilities: plan.capabilities }
        }
        const acpCap = await ports.ensureCapability('acp')
        const plan = await acpCap.preparePlatformAcpLaunch(root, engine)
        plan.assertCurrent()
        if (!plan.options.modelId) throw new DaemonError('E_UNAVAILABLE', 'Select an explicit model in the existing engine configuration before preparing')
        const adapterVersion = engine.agentId === 'pi'
          ? (await ports.ensureCapability('pi')).version
          : BUILTINS[engine.agentId].version
        return {
          digest: plan.digest,
          adapterVersion,
          ...(engine.agentId === 'codex' && { codexAcpModel: plan.options.modelId }),
          capabilities: [engine.agentId === 'pi' ? 'sdkContext' : 'embeddedContext']
        }
      }
      if (method === 'runtime.taskPreparation') {
        const input = runtimeBodies[method].parse(raw)
        if (!context.native || !context.workspace) throw new DaemonError('E_DENIED', 'Task preparation requires the authenticated native process and original workspace grant.')
        if (input.operation === 'prepare' && input.preparationId !== context.commandId) throw new DaemonError('E_CONFLICT', 'Preparation must retain its original runtime command UUID.')
        if (input.operation === 'database-delivery') return taskPreparation.captureDatabaseDelivery(root, input, { ...context.native, grant: context.workspace })
        return taskPreparation.execute(root, input, { ...context.native, grant: context.workspace })
      }
      if (method === 'runtime.taskExecution') {
        if (!context.native) throw new DaemonError('E_DENIED', 'Product execution needs authenticated native authority')
        const input = runtimeBodies[method].parse(raw)
        const grant = context.workspace ?? taskExecutions.retainedGrant(input.dispatchId)
        return taskExecutions.execute(root, input, { ...context.native, grant }, context.commandId)
      }
      if (method === 'runtime.workflow.templates') return workflowDesktopTemplates(root)
      if (method === 'runtime.workflow.requirementPredecessor') {
        const request = runtimeBodies[method].parse(raw)
        return checkRequirementPredecessor(root, request.predecessor, request.expectedRun)
      }
      if (method === 'runtime.workflow.isManagedOrigin') {
        const request = runtimeBodies[method].parse(raw)
        return isManagedWorkflowOrigin(root, request.sessionId, request.generation, request.associationOnly)
      }
      if (!method.startsWith('runtime.workflow.')) throw new DaemonError('E_INVALID_ARG', 'Unsupported task-execution method.')
      const application = await getWorkflowApplication(root)
      switch (method) {
        case 'runtime.workflow.preview': return application.preview(runtimeBodies[method].parse(raw))
        case 'runtime.workflow.start': {
          const request = runtimeBodies[method].parse(raw)
          return withManagedWorkflowAdmission(root, () => application.start(request), request)
        }
        case 'runtime.workflow.snapshot': return application.snapshot(runtimeBodies[method].parse(raw))
        case 'runtime.workflow.events': return application.events(runtimeBodies[method].parse(raw))
        case 'runtime.workflow.stop': return application.stop(runtimeBodies[method].parse(raw))
        case 'runtime.workflow.previewRevision': return application.previewRevision(runtimeBodies[method].parse(raw))
        case 'runtime.workflow.acceptRevision': return application.acceptRevision(runtimeBodies[method].parse(raw))
        case 'runtime.workflow.cancelRevision': return application.cancelRevision(runtimeBodies[method].parse(raw))
        case 'runtime.workflow.revisionStatus': return application.revisionStatus(runtimeBodies[method].parse(raw))
        case 'runtime.workflow.inspectWorkspaceRecovery': return application.inspectWorkspaceRecovery(runtimeBodies[method].parse(raw))
        case 'runtime.workflow.readArtifact': return application.readArtifact(runtimeBodies[method].parse(raw))
        case 'runtime.workflow.readRecoveryArtifact': return application.readRecoveryArtifact(runtimeBodies[method].parse(raw))
        case 'runtime.workflow.resolveMaterialOwner': return application.resolveMaterialOwner(runtimeBodies[method].parse(raw).relativePath)
        default: throw new DaemonError('E_INVALID_ARG', 'Unsupported workflow runtime method.')
      }
    }
  }
}

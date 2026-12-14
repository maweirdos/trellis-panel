import { profileData } from '../../platform/storage-paths'
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { runtimeBodies } from '../../../shared/daemon-runtime'
import type { ConversationAuthority } from '../../../shared/conversation/desktop'
import type { PersonalPreferenceSend } from '../../../shared/conversation/preferences'
import { nativeConversationTaskSchema } from '../../../shared/conversation/task-native'
import type { TaskPlanningRuntimeCatalog } from '../../../shared/conversation/task-planning-runtime'
import { isPersonalPreferenceConnectionSelected, PersonalPreferences } from '../../services/conversation/personal-preferences-core'
import { resolveProjectRole } from '../../services/conversation/project-role'
import { loadDriverFingerprintKey } from '../../services/conversation/providers/core/catalog'
import { createNativeConversationDriverRegistry, summarizeConversationDriver } from '../../services/conversation/providers/registry'
import { conversationTaskDirectoryName, resolveDaemonConversationTask } from '../../services/conversation/task-scope-daemon'
import { checkedDirectory, directoryIdentity, ownedDirectory, pathKey } from '../../services/private-conversations/files'
import { resolveTaskPlanningLaunch } from '../../services/task-planning/runtime-authority'
import { DaemonError } from '../../platform/errors'
import type { RuntimeDispatchContext } from '../runtime/admission'
import { ConversationRuntime, type PersonalConversationSend } from '../runtime/conversation'
import { managedTaskConversationPort } from '../runtime/managed-task-conversation'
import { collaborationBridge } from '../runtime/collaboration/bridge'
import { observePlanningConversation, startPlanningConversation } from '../runtime/planning-conversations'
import type { ConversationCapability, DaemonCapabilityKernelPorts } from './ports'

type ScopedConversationAuthority = ConversationAuthority & {
  readonly taskWritable?: boolean
  readonly taskContext?: string
  assertReadable?(): Promise<void>
  assertCurrent(): void | Promise<void>
  assertSpawnCurrent(): void
}

export async function install(ports: DaemonCapabilityKernelPorts): Promise<ConversationCapability> {
  const pi = await ports.ensureCapability('pi')
  const profile = ports.context.userData ?? ports.context.directory
  const conversationDrivers = createNativeConversationDriverRegistry(
    profile,
    [pi.createDriverRegistration()],
    loadDriverFingerprintKey(ports.context.directory)
  )
  const conversation = new ConversationRuntime({
    directory: ports.context.directory,
    openArtifactHomeDir: join(profile, 'open-artifact'),
    assertOwner: () => ports.assertOwner(),
    driverRegistry: conversationDrivers,
    workcopies: ports.workcopies,
    shouldContinueThreadsAfterRestart: () => ports.shouldContinueThreadsAfterRestart(),
    onWorkspaceActivity: root => ports.events.notifyActivity(root)
  })
  const collaboration = collaborationBridge({
    profile, directory: ports.context.directory, kernel: conversation, drivers: conversationDrivers,
    registry: ports.workcopies, notify: root => ports.events.notifyActivity(root),
  })
  const managedConversation = managedTaskConversationPort({
    kernel: conversation,
    drivers: conversationDrivers,
    assertOwner: () => { ports.assertOwner(); ports.assertReady() }
  })

  const isPersonalWork = (authority: ConversationAuthority): boolean =>
    authority.binding.kind === 'personal' && pathKey(authority.cwd) === pathKey(profileData(profile).workspace)

  function assertWorkTaskSource(authority: ConversationAuthority, text: string, sourceText?: string): void {
    if (sourceText !== undefined && (!isPersonalWork(authority) || !text.includes(sourceText))) {
      throw new DaemonError('E_DENIED', '任务草稿文字必须来自原 Work 消息。')
    }
  }

  function personalSend(
    source: PersonalPreferenceSend | undefined,
    authority: ConversationAuthority,
    commandId: string,
    kind: 'create' | 'dispatch'
  ): PersonalConversationSend | undefined {
    if (!source) return
    if (!isPersonalWork(authority)) {
      throw new DaemonError('E_DENIED', '个人习惯只用于原 Work 对话。')
    }
    const preferences = new PersonalPreferences(profile, async () => source.scope)
    return {
      commandId,
      async load() {
        if (!isPersonalPreferenceConnectionSelected(profile, source.connectionId)) return null
        const available = await preferences.enabledForInjection()
        return isPersonalPreferenceConnectionSelected(profile, source.connectionId) ? available : null
      },
      record: applied => preferences.recordUsage(source.scope, commandId, kind, applied)
    }
  }

  async function conversationAuthority(context: RuntimeDispatchContext, raw: unknown, method: string): Promise<ScopedConversationAuthority> {
    const { workspace, native } = context
    if (!workspace || !native) throw new DaemonError('E_DENIED', 'Conversation access requires a protected desktop workspace.')
    native.assertProduct()
    const identity = directoryIdentity(workspace.root)
    const assertCurrent = (): void => {
      ports.assertOwner()
      ports.assertReady()
      ports.assertWorkspaceGrant(workspace)
      native.assertProduct()
      if (ports.isClosed() || ports.isReleased()) throw new DaemonError('E_UNAVAILABLE', 'Conversation admission is closed.')
      ports.assertWorkspaceAdmission(workspace.root, method)
      if (directoryIdentity(workspace.root) !== identity) throw new DaemonError('E_CONFLICT', 'The conversation workspace directory changed.')
    }
    assertCurrent()
    if (raw && typeof raw === 'object' && 'task' in raw && (raw as { task?: unknown }).task !== undefined) {
      const task = await resolveDaemonConversationTask(profile, nativeConversationTaskSchema.parse((raw as { task: unknown }).task), native.actor.userId, assertCurrent, workspace.root)
      return { ...task, taskWritable: task.scope.canSend }
    }
    const taskRoot = pathKey(join(profile, conversationTaskDirectoryName))
    const fromTaskRoot = relative(taskRoot, pathKey(workspace.root))
    if (fromTaskRoot === '' || (!isAbsolute(fromTaskRoot) && fromTaskRoot !== '..' && !fromTaskRoot.startsWith(`..${sep}`))) {
      throw new DaemonError('E_DENIED', '任务工作目录需要原任务授权。')
    }
    const projectId = createHash('sha256').update(JSON.stringify([pathKey(workspace.root), identity])).digest('hex')
    return { ownerId: native.actor.userId, spaceId: 'personal', projectId, cwd: workspace.root, binding: { kind: 'personal' }, assertCurrent, assertSpawnCurrent: assertCurrent }
  }

  function planningWorkspace(context: RuntimeDispatchContext, method: string) {
    const { workspace, native } = context
    if (!workspace || !native) throw new DaemonError('E_DENIED', '任务规划需要原生桌面和原工程授权。')
    const identity = directoryIdentity(workspace.root)
    const guard = (): void => {
      ports.assertOwner()
      ports.assertReady()
      ports.assertWorkspaceGrant(workspace)
      native.assertProduct()
      if (method !== 'runtime.taskPlanningStop') {
        if (ports.isClosed() || ports.isReleased()) throw new DaemonError('E_UNAVAILABLE', '规划暂时无法受理。')
        ports.assertWorkspaceAdmission(workspace.root, method)
      }
      if (directoryIdentity(workspace.root) !== identity) throw new DaemonError('E_CONFLICT', '原规划工程的物理目录已变化。')
    }
    guard()
    return { userId: native.actor.userId, cwd: workspace.root, identity, guard }
  }

  return {
    id: 'conversation',
    botDatabase: () => conversation.databaseHandle(),
    onThreadDeleted: listener => conversation.onThreadDeleted(listener),
    botConversationPort: () => conversation.botConversationPort(),
    managedTaskConversationPort: () => managedConversation,
    activityCount: collaboration.activityCount,
    ownsWorkspace: collaboration.ownsWorkspace,
    quiesce(tier) {
      conversation.quiesce(tier)
    },
    shutdown: collaboration.shutdown,
    async dispatchRuntime(method, raw, root, context) {
      if (method === 'runtime.conversationTaskScope') {
        const native = context.native
        if (!native || context.workspace) throw new DaemonError('E_DENIED', 'Opening a task conversation requires protected desktop profile authority.')
        const current = (): void => {
          ports.assertOwner()
          ports.assertReady()
          native.assertProduct()
          if (ports.isClosed() || ports.isReleased()) throw new DaemonError('E_UNAVAILABLE', 'Conversation admission is closed.')
        }
        const { scope } = await resolveDaemonConversationTask(profile, nativeConversationTaskSchema.parse(raw), native.actor.userId, current)
        return { scope }
      }
      if (method === 'runtime.taskPlanningCatalog') {
        const { instanceId, purpose } = runtimeBodies[method].parse(raw)
        const { cwd, userId, guard } = planningWorkspace(context, method)
        if (pathKey(cwd) !== pathKey(checkedDirectory(profileData(profile).workspace))) {
          throw new DaemonError('E_DENIED', '规划模型查询需要宿主管理的查询授权。')
        }
        const drivers = conversationDrivers.list().map(summarizeConversationDriver)
          .filter(driver => driver.taskAccess?.[purpose ?? 'planning'])
        if (!instanceId) return { drivers, ...(purpose && { purpose }) } satisfies TaskPlanningRuntimeCatalog
        if (!drivers.some(driver => driver.instanceId === instanceId)) {
          throw new DaemonError('E_UNAVAILABLE', purpose === 'execution' ? '此引擎没有托管工作副本执行能力。' : '此引擎没有原工程只读规划能力。')
        }
        const catalogRoot = ownedDirectory(profile, 'conversation-planning-catalog')
        const identity = directoryIdentity(catalogRoot)
        const assertCatalog = (): void => {
          guard()
          if (directoryIdentity(catalogRoot) !== identity || readdirSync(catalogRoot).length !== 0) {
            throw new DaemonError('E_CONFLICT', '规划模型探测需要原来的空目录。')
          }
        }
        const projectId = createHash('sha256').update(JSON.stringify([userId, pathKey(catalogRoot), identity, 'planning-catalog'])).digest('hex')
        const nativeDescriptor = await conversation.describeDriver(catalogRoot, projectId, instanceId, assertCatalog, {
          ordinaryTask: true, ownerScope: 'planning-catalog', purpose: purpose ?? 'planning'
        })
        assertCatalog()
        const descriptor = purpose === 'execution' ? {
          ...nativeDescriptor,
          actions: {
            ...nativeDescriptor.actions,
            execution: {
              state: 'unknown' as const,
              source: 'host-policy' as const,
              detail: '模型可从原生目录选择。正式启动后会核对原工作副本和执行能力。'
            }
          }
        } : nativeDescriptor
        return { drivers, descriptor, ...(purpose && { purpose }) } satisfies TaskPlanningRuntimeCatalog
      }
      if (method === 'runtime.taskPlanningLaunch' || method === 'runtime.taskPlanningObserve' || method === 'runtime.taskPlanningStop') {
        const input = runtimeBodies[method].parse(raw)
        const mode = method === 'runtime.taskPlanningLaunch' ? 'launch' : method === 'runtime.taskPlanningObserve' ? 'observe' : 'stop'
        const requestedCommand = method === 'runtime.taskPlanningStop'
          ? runtimeBodies['runtime.taskPlanningStop'].parse(input).stopCommandId
          : input.commandId
        if (mode !== 'observe' && context.commandId !== requestedCommand) throw new DaemonError('E_CONFLICT', '规划操作须沿用原命令编号。')
        const { cwd, guard, userId } = planningWorkspace(context, method)
        const launch = await resolveTaskPlanningLaunch(profile, input, userId, guard, mode)
        if (pathKey(cwd) !== pathKey(launch.authority.cwd)) throw new DaemonError('E_DENIED', '规划不属于已授权的原工程。')
        guard()
        if (mode === 'observe') return observePlanningConversation(conversation, launch)
        if (mode === 'stop') {
          const { ownerId, spaceId, projectId } = launch.authority
          const receipt = conversation.readCommand(launch.commandId, ownerId, spaceId, projectId)
          const cleanupConfirmed = await conversation.cleanupTaskConversation(
            { receipt, commandId: requestedCommand, instanceId: launch.selection.instanceId },
            { ...launch.authority, assertCurrent: guard, assertSpawnCurrent: guard }
          )
          guard()
          return { threadId: null, runId: null, state: cleanupConfirmed ? 'cancelled' : 'unknown', cleanupConfirmed }
        }
        if (!conversationDrivers.require(launch.selection.instanceId).planningAccess) {
          throw new DaemonError('E_UNAVAILABLE', '此引擎没有原工程只读规划能力。')
        }
        return startPlanningConversation(conversation, launch)
      }

      const scopedConversation = (): Promise<ScopedConversationAuthority> => conversationAuthority(context, raw, method)
      switch (method) {
        case 'runtime.collaborationStart':
        case 'runtime.collaborationList':
        case 'runtime.collaborationControl':
          return collaboration.dispatch(method, raw, await scopedConversation(), context.commandId)
        case 'runtime.conversationModels': {
          const { instanceId } = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          if (authority.taskWritable === false) throw new DaemonError('E_DENIED', '任务当前不可启动引擎。')
          return conversation.listModels(root, authority.projectId, instanceId, authority.assertSpawnCurrent, authority.binding.kind === 'task')
        }
        case 'runtime.conversationDrivers': {
          runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          return conversationDrivers.list()
            .filter(driver => authority.binding.kind === 'personal' || driver.ordinaryTaskAccess)
            .map(summarizeConversationDriver)
        }
        case 'runtime.conversationDescribeDriver': {
          const { instanceId, refresh } = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          if (authority.taskWritable === false) throw new DaemonError('E_DENIED', '任务当前不可启动引擎。')
          return conversation.describeDriver(root, authority.projectId, instanceId, authority.assertSpawnCurrent, {
            ordinaryTask: authority.binding.kind === 'task', refresh
          })
        }
        case 'runtime.conversationCreate': {
          const { role, personalPreferences, ...input } = runtimeBodies[method].parse(raw)
          if (context.commandId !== input.commandId) throw new DaemonError('E_DENIED', 'The conversation command ID does not match its admitted dispatch.')
          const authority = await scopedConversation()
          if (authority.taskWritable === false) throw new DaemonError('E_DENIED', '任务当前不可发送消息。')
          assertWorkTaskSource(authority, input.text, input.workTaskSourceText)
          if (role && (authority.binding.kind !== 'personal' || pathKey(authority.cwd) === pathKey(profileData(profile).workspace))) {
            throw new DaemonError('E_DENIED', '项目角色只能从当前工程开始对话。')
          }
          return conversation.createThread({
            ...input,
            ...authority,
            knowledgePageId: input.knowledgePageId,
            ...(role && { role: { selection: role, resolve: () => resolveProjectRole(authority.cwd, role, input) } }),
            personalPreference: personalSend(personalPreferences, authority, input.commandId, 'create'),
            assertCurrent: authority.assertSpawnCurrent,
            assertAuthorityCurrent: authority.assertCurrent
          })
        }
        case 'runtime.conversationWorkTaskDraftStart':
        case 'runtime.conversationWorkTaskDraftRead': {
          const authority = await scopedConversation()
          if (!isPersonalWork(authority)) throw new DaemonError('E_DENIED', '任务草稿须从原 Work 对话打开。')
          if (method === 'runtime.conversationWorkTaskDraftRead') return conversation.readWorkTaskDraft(runtimeBodies[method].parse(raw), authority)
          const input = runtimeBodies[method].parse(raw)
          if (input.commandId !== context.commandId) throw new DaemonError('E_CONFLICT', '请沿原命令整理任务草稿。')
          return conversation.startWorkTaskDraft(input, authority)
        }
        case 'runtime.conversationList': {
          const filter = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          if (authority.binding.kind === 'personal') conversation.activateRestartContinuations(authority)
          return conversation.listThreads(authority.ownerId, authority.spaceId, authority.projectId, filter)
        }
        case 'runtime.conversationSearch': {
          const filter = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          return conversation.searchThreads(authority.ownerId, authority.spaceId, authority.projectId, filter)
        }
        case 'runtime.conversationCheckpointDiff': {
          const input = runtimeBodies[method].parse(raw)
          return conversation.readCheckpointDiff(input, await scopedConversation())
        }
        case 'runtime.conversationRead': {
          const input = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          if (authority.taskWritable !== false) {
            conversation.activateRestartContinuations(authority, { threadId: input.threadId, artifactMcp: input.artifactMcp })
          }
          return conversation.readThread(input.threadId, authority.ownerId, authority.spaceId, authority.projectId, authority.cwd)
        }
        case 'runtime.conversationCommand': {
          const input = runtimeBodies[method].parse(raw)
          const { ownerId, spaceId, projectId } = await scopedConversation()
          return conversation.readCommand(input.commandId, ownerId, spaceId, projectId)
        }
        case 'runtime.conversationEvents': {
          const input = runtimeBodies[method].parse(raw)
          return conversation.readEvents(input, await scopedConversation())
        }
        case 'runtime.conversationApply': {
          const { command, knowledgePageId, artifactMcp, personalPreferences } = runtimeBodies[method].parse(raw)
          if (context.commandId !== command.commandId) throw new DaemonError('E_DENIED', 'The conversation command ID does not match its admitted dispatch.', 'not-admitted')
          const authority = await scopedConversation()
          if (command.type === 'message.dispatch') assertWorkTaskSource(authority, command.text, command.workTaskSourceText)
          return conversation.command(
            command,
            {
              ...authority,
              knowledgePageId,
              personalPreference: command.type === 'message.dispatch' ? personalSend(personalPreferences, authority, command.commandId, 'dispatch') : undefined
            },
            artifactMcp
          )
        }
        case 'runtime.conversationThreadCommand':
          return conversation.readThreadCommand(runtimeBodies[method].parse(raw), await scopedConversation())
        case 'runtime.conversationEventDelta': {
          const input = runtimeBodies[method].parse(raw)
          const authority = await scopedConversation()
          if (input.observe) {
            authority.assertSpawnCurrent()
            return conversation.observeEventDelta(input, input.observe, authority)
          }
          if (authority.taskWritable !== false) {
            conversation.activateRestartContinuations(authority, { threadId: input.threadId, allowWithoutArtifactMcp: true })
          }
          return conversation.readEventDelta(input, authority)
        }
        case 'runtime.conversationHistory':
          return conversation.readHistory(runtimeBodies[method].parse(raw), await scopedConversation())
        case 'runtime.conversationAttachmentStage': {
          const input = runtimeBodies[method].parse(raw)
          const { draftId, threadId, requestId, generation } = input
          const authority = await scopedConversation()
          if (authority.taskWritable === false) throw new DaemonError('E_DENIED', '任务当前不可添加附件。')
          const target = { draftId, threadId, requestId, generation }
          if ('knowledge' in input) return conversation.stageKnowledgeAttachment(target, input.knowledge, authority)
          const { data, name, mimeType, source } = input
          const bytes = Buffer.from(data, 'base64')
          if (bytes.toString('base64') !== data) throw new DaemonError('E_INVALID_ARG', '附件内容编码无效。')
          return conversation.stageAttachment(target, { name, mimeType, source, bytes }, authority)
        }
        case 'runtime.conversationAttachmentList':
          return conversation.listAttachments(runtimeBodies[method].parse(raw), await scopedConversation())
        case 'runtime.conversationAttachmentRelease':
          return conversation.releaseAttachment(runtimeBodies[method].parse(raw), await scopedConversation())
        case 'runtime.conversationAttachmentRead': {
          const content = await conversation.readAttachment(runtimeBodies[method].parse(raw), await scopedConversation())
          if (!content) return null
          const { bytes, ...metadata } = content
          return { ...metadata, data: Buffer.from(bytes).toString('base64') }
        }
        default:
          throw new DaemonError('E_INVALID_ARG', 'Unsupported conversation runtime method.')
      }
    }
  }
}

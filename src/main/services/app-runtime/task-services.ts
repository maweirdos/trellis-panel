import { randomUUID as cryptoId } from 'node:crypto'
import { userInfo } from 'node:os'
import { taskDevelopmentKey } from '@main/services/crux/task-development-identity'
import { CruxWorkError } from '@main/services/crux/task-workspace-source'
import { gitWorkspace } from '@main/services/git-workspace'
import { resolveWorkcopy } from '@main/services/workcopy-use'
import type { ApplicationLaunchPreview, ApplicationSummary, ApplicationTaskServiceUse } from '@shared/app-runtime'
import {
  applicationTaskPlanRequestSchema, applicationTaskVerifyRequestSchema, applicationTaskStartRequestSchema,
  applicationTaskReuseRequestSchema, applicationTaskDetachRequestSchema, applicationTaskSleepRequestSchema,
  type ApplicationTaskPlanRequest, type ApplicationTaskScope, type ApplicationTaskPlanResult, type ApplicationTaskPlan,
  type ApplicationTaskUseResult, type ApplicationTaskVerifyRequest, type ApplicationTaskStartRequest,
  type ApplicationTaskReuseRequest, type ApplicationTaskDetachRequest, type ApplicationTaskSleepRequest,
  type ApplicationTaskSleepResult, type ApplicationSharedService,
} from '@shared/app-task-runtime'
import type { CruxWorkLocal, CruxWorkQuery } from '@shared/crux-work'
import { IpcErrorCode } from '@shared/ipc-errors'
import { taskRuntimeNodeId } from '@shared/task-runtime-group'
import type { ApplicationRuntime, MemberApplication, SharedProvider } from './lib/controller'
import type { MemberRoots } from './lib/member-applications'
import { canonicalDirectory } from './lib/persistence'
import {
  type RuntimePortAssignment,
  AppRuntimeError,
  runtimeFailure,
  type ApplicationTaskReferenceOwner,
  type ApplicationTaskLaunchGuard,
  type ApplicationLaunchInspection,
} from './types'

export type ResolvedApplicationTaskContext = {
  local: CruxWorkLocal
  spaceId: string; ownerId: string; resourceId: string | null
  authority?: string; selectionGeneration?: number; taskKey?: string
}
export type ApplicationTaskContextResolver = (query: CruxWorkQuery, expected: ApplicationTaskScope['expected']) => Promise<ResolvedApplicationTaskContext>
type NativeContext = {
  ownerId: string; root: string; workcopyId: string; owner: ApplicationTaskReferenceOwner; assertCurrent: () => Promise<void>
  member?: MemberRoots & { memberKey: string; spaceId: string; workspaceKey: string; integrationId?: string }
}
export type TaskApplicationService = ReturnType<typeof createTaskApplicationService>
export type TaskSleepPreview = { reference: ApplicationTaskServiceUse; stop: boolean }

async function memberContext(sessionId: string, memberKey: string, integrationId?: string): Promise<NativeContext> {
  const { resolveTaskMember } = await import('@main/services/task-execution/member-context')
  const resolved = await resolveTaskMember(sessionId, memberKey, integrationId === undefined ? 'task' : 'integration', integrationId).catch(error => {
    throw new AppRuntimeError(error instanceof Error ? error.message : '请重新核对任务目录', IpcErrorCode.Conflict)
  })
  const root = canonicalDirectory(resolved.root)
  const copy = resolved.copy
  if (resolved.integrationId !== integrationId || integrationId && (
    root === canonicalDirectory(resolved.originalRoot) || root === canonicalDirectory(resolved.taskRoot) ||
    resolved.session.codeDelivery?.records.some(row => row.integrationId === integrationId && row.action === 'release' &&
      (row.status === 'pending' || row.status === 'unknown'))
  )) throw new AppRuntimeError('请重新核对集成目录和回收状态', IpcErrorCode.Conflict, 'PLAN_CHANGED')
  return {
    ownerId: userInfo().username, root, workcopyId: copy.id,
    member: { root, originalRoot: canonicalDirectory(resolved.originalRoot), projectRoot: canonicalDirectory(resolved.projectRoot), copy,
      memberKey, integrationId: resolved.integrationId, spaceId: resolved.session.spaceId, workspaceKey: resolved.session.workspaceKey },
    owner: {
      taskKey: resolved.taskKey, taskLabel: `${resolved.session.taskId} · ${memberKey}${integrationId ? ' · 隔离验证' : ''}`.slice(0, 500),
      bindingId: sessionId, attemptId: sessionId, contextRevision: copy.id
    },
    assertCurrent: async () => {
      try { await resolved.assertCurrent() }
      catch { throw new AppRuntimeError('任务授权或成员目录已变化，请重新打开任务', IpcErrorCode.Conflict, 'PLAN_CHANGED') }
    }
  }
}

function sameWorkcopy(ctx: NativeContext, inspection: ApplicationLaunchInspection): boolean {
  if (inspection.workcopyId === ctx.workcopyId) return true
  // Plain directories have per-directory identities. Member path containment has already
  // been checked, and admission still leases the exact cwd, including its physical identity.
  return Boolean(ctx.member && !ctx.member.copy.repoRoot && inspection.snapshot.status === 'known')
}

async function providerContext(ctx: NativeContext, provider: SharedProvider): Promise<NativeContext> {
  const member = ctx.member
  if (!member || member.copy.head !== provider.head) throw new AppRuntimeError('请使用当前任务版本', IpcErrorCode.Conflict)
  const source = await memberContext(provider.providerBindingId, member.memberKey)
  if (!source.member || source.owner.taskKey !== provider.providerTaskKey || source.root !== provider.target.root ||
    source.member.originalRoot !== member.originalRoot || source.member.projectRoot !== member.projectRoot ||
    source.member.spaceId !== member.spaceId || source.member.workspaceKey !== member.workspaceKey ||
    !member.copy.commonId || source.member.copy.commonId !== member.copy.commonId || source.member.copy.head !== member.copy.head) {
    throw new AppRuntimeError('共享服务不属于当前授权项目或版本', IpcErrorCode.Denied)
  }
  return source
}

function sharedDetails(provider: SharedProvider): ApplicationSharedService {
  const { target, taskLabel, head, ports } = provider
  return { target, taskLabel, head, ports }
}

/** Every operation starts from the original native binding, independently of the browsing project. */
export function createTaskApplicationService({ runtime, resolveTaskContext }: { runtime: ApplicationRuntime; resolveTaskContext: ApplicationTaskContextResolver },
  assignments?: ReadonlyMap<string, RuntimePortAssignment>): {
  withPorts(ports: ReadonlyMap<string, RuntimePortAssignment>): TaskApplicationService
  plan(input: ApplicationTaskPlanRequest): Promise<ApplicationTaskPlanResult>
  verifyEnvironment(input: ApplicationTaskVerifyRequest, confirm: (inspection: ApplicationLaunchInspection) => Promise<boolean>): Promise<ApplicationTaskPlanResult>
  start(input: ApplicationTaskStartRequest, confirm: (preview: ApplicationLaunchPreview) => Promise<boolean>): Promise<ApplicationTaskUseResult>
  reuse(input: ApplicationTaskReuseRequest, confirm?: (provider: ApplicationSharedService) => Promise<boolean>): Promise<ApplicationTaskUseResult>
  detach(input: ApplicationTaskDetachRequest): Promise<ApplicationTaskUseResult>
  sleep(input: ApplicationTaskSleepRequest, confirm: (items: TaskSleepPreview[]) => Promise<boolean>, current?: () => boolean): Promise<ApplicationTaskSleepResult>
} {
  const resolve = async (input: ApplicationTaskScope): Promise<ResolvedApplicationTaskContext> => {
    try { return await resolveTaskContext(input.query, input.expected) }
    catch (error) { if (error instanceof CruxWorkError) throw new AppRuntimeError(error.message, error.code, error.code === IpcErrorCode.Conflict ? 'PLAN_CHANGED' : undefined); throw error }
  }
  const context = async (input: ApplicationTaskPlanRequest): Promise<NativeContext> => {
    if ('sessionId' in input) return memberContext(input.sessionId, input.memberKey, input.integrationId)
    const resolved = await resolve(input)
    const development = resolved.local.development
    if (!development || development.contextId !== input.expected.contextId || development.generation !== input.expected.generation || resolved.local.archived) throw new AppRuntimeError('原开发上下文已失效，请回原任务重新核对', IpcErrorCode.Conflict)
    const root = canonicalDirectory(resolved.local.projectRoot), workcopy = resolveWorkcopy(root)
    if (!resolved.taskKey && input.query.workspaceKey !== 'local') throw new AppRuntimeError('团队任务缺少可信的服务世代身份，请回原任务核对', IpcErrorCode.Conflict)
    const taskKey = resolved.taskKey ?? taskDevelopmentKey({ workspaceKey: input.query.workspaceKey, actorId: resolved.ownerId, spaceId: resolved.spaceId, taskId: input.query.taskId, taskCreatedAt: development.taskCreatedAt })
    const owner: ApplicationTaskReferenceOwner = { taskKey, taskLabel: `${input.query.taskId} (${input.query.workspaceKey} / ${resolved.spaceId})`.slice(0, 500), bindingId: development.contextId,
      attemptId: `${development.contextId}:${development.generation}`, contextRevision: `${development.generation}:${development.inputVersion}` }
    const fence = (value: ResolvedApplicationTaskContext): string => JSON.stringify([value.ownerId, value.spaceId, value.resourceId, value.authority, value.selectionGeneration, value.taskKey, canonicalDirectory(value.local.projectRoot), value.local.taskId, value.local.resourceBinding, value.local.development])
    const original = fence(resolved)
    const assertCurrent = async (): Promise<void> => {
      const current = await resolve(input)
      if (fence(current) !== original || current.local.archived) throw new AppRuntimeError('任务权限、材料或执行绑定已变化，请回原任务核对', IpcErrorCode.Conflict)
      const actual = resolveWorkcopy(root)
      if (actual.id !== workcopy.id || actual.revision !== workcopy.revision) throw new AppRuntimeError('工作副本、分支或 HEAD 已变化，请回原任务核对', IpcErrorCode.Conflict)
    }
    return { ownerId: resolved.ownerId, root, workcopyId: workcopy.id, owner, assertCurrent }
  }
  const references = async (ctx: NativeContext) => {
    if (!ctx.member) return runtime.retainedTaskReferences(ctx.owner.taskKey)
    return runtime.retainedTaskReferences(ctx.owner.taskKey, ctx)
  }
  const assignmentFor = (ctx: NativeContext, appId: string) => ctx.member && assignments?.get(taskRuntimeNodeId(ctx.member.memberKey, appId))
  const inspect = async (ctx: NativeContext): Promise<ApplicationTaskPlanResult> => {
    let items: { app: ApplicationSummary; member?: MemberApplication }[]
    if (ctx.member) {
      items = (await runtime.memberApplications(ctx.member)).map(member => ({ app: member.app, member }))
    } else {
      const listed = await runtime.list(ctx.root)
      if (!listed.ok) return listed
      items = listed.apps.map(app => ({ app }))
    }
    const git = await gitWorkspace.status(ctx.root)
    const gitFacts = git.ok ? { branch: git.snapshot.branch, head: git.snapshot.head, dirty: !git.snapshot.clean } : { branch: null, head: null, dirty: null }
    const plans: ApplicationTaskPlan[] = []
    for (const { app, member } of items) {
      const instance = member?.instance
      const sourceRoot = member?.sourceRoot
      try {
        const assignment = assignmentFor(ctx, app.definition.id)
        const inspection = member ? member.inspect(assignment) : await runtime.inspectLaunch(ctx.root, app.definition.id)
        const sameCopy = sameWorkcopy(ctx, inspection)
        const verified = inspection.environment.status === 'verified'
        const reusable = sameCopy && verified && inspection.app.processState === 'running' && inspection.app.runEnvironmentCheck
          ? await runtime.reusableTaskInstances(ctx.root, app.definition.id, {
            expectedPlanId: inspection.planId, expectedCheckId: inspection.environment.id,
            workcopyId: inspection.workcopyId, memberSourceRoot: sourceRoot, integrationId: ctx.member?.integrationId
          }) : []
        const shared: ApplicationSharedService[] = []
        if (!assignment && ctx.member && !ctx.member.integrationId && sameCopy && verified && inspection.app.canStart && gitFacts.dirty === false &&
          app.definition.workcopyAccess === 'consumer') {
          const guard = { expectedPlanId: inspection.planId, expectedCheckId: inspection.environment.id,
            workcopyId: inspection.workcopyId, memberSourceRoot: sourceRoot }
          for (const provider of runtime.sharedProviders(ctx.root, app.definition.id, guard)) {
            try {
              await providerContext(ctx, provider)
              if (await runtime.compatibleProvider(provider, ctx.root, guard)) shared.push(sharedDetails(provider))
            } catch { /* Unavailable providers grant no cross-copy capability. */ }
          }
        }
        const snapshot = inspection.snapshot
        if (snapshot.status === 'known' && snapshot.workcopy) snapshot.workcopy.dirty = gitFacts.dirty
        plans.push({ id: inspection.planId, app: inspection.app, snapshot, environment: inspection.environment, sourceRoot, instance, canVerify: sameCopy && inspection.canVerify,
          canStart: sameCopy && verified && inspection.app.canStart, reusable, shared, git: gitFacts,
          ...(!sameCopy ? { blockedReason: '实际 cwd 属于其他工作副本，请在本人副本中修正配置' }
            : !verified ? { blockedReason: inspection.environment.reason ?? '环境待核实' } : {}) })
      } catch (error) {
        plans.push({ id: '', app, sourceRoot, instance, snapshot: { status: 'unknown', reason: 'legacy-record' }, environment: {
          version: 1, id: cryptoId(), status: 'unknown', method: null, checkedBy: null, checkedAt: null, configRevision: app.definition.revision,
          workcopyId: ctx.workcopyId, selection: app.definition.environment.selection, targets: [], reason: '实际启动输入无法读取' },
          canVerify: false, canStart: false, reusable: [], git: gitFacts, blockedReason: error instanceof AppRuntimeError ? error.message : '启动目录或环境无法核验，请检查本机配置' })
      }
    }
    const retained = await references(ctx)
    await ctx.assertCurrent()
    return { ok: true, root: ctx.root, taskKey: ctx.owner.taskKey, contextRevision: ctx.owner.contextRevision,
      ...(ctx.member?.integrationId && { integrationId: ctx.member.integrationId }),
      plans, references: retained.references, referencesPartial: retained.partial }
  }
  const selected = async (ctx: NativeContext, input: ApplicationTaskVerifyRequest) => {
    const [member] = ctx.member ? await runtime.memberApplications(ctx.member, input.appId) : []
    if (ctx.member && !member) throw new AppRuntimeError('此成员的启动配置已失效，请刷新计划', IpcErrorCode.Conflict, 'PLAN_CHANGED')
    const portAssignment = assignmentFor(ctx, input.appId)
    const current = member ? member.inspect(portAssignment) : await runtime.inspectLaunch(ctx.root, input.appId)
    if (current.app.definition.revision !== input.expectedRevision || current.planId !== input.expectedPlanId) throw new AppRuntimeError('原配置或启动计划已变化，请重新读取', IpcErrorCode.Conflict, 'PLAN_CHANGED')
    if (!sameWorkcopy(ctx, current)) throw new AppRuntimeError('实际 cwd 属于其他工作副本，请修正配置', IpcErrorCode.Conflict, 'PLAN_CHANGED')
    const assertCurrent = async (): Promise<void> => {
      await ctx.assertCurrent()
      member?.assertCurrent()
    }
    if (member) {
      await assertCurrent()
      await member.bind()
    }
    return { assertCurrent, workcopyId: current.workcopyId, memberSourceRoot: member?.sourceRoot, integrationId: ctx.member?.integrationId, portAssignment }
  }
  return {
    withPorts: ports => createTaskApplicationService({ runtime, resolveTaskContext }, ports),
    async plan(input) { try { return await inspect(await context(applicationTaskPlanRequestSchema.parse(input))) } catch (error) { return runtimeFailure(error) } },
    async verifyEnvironment(input, confirm) {
      try {
        const parsed = applicationTaskVerifyRequestSchema.parse(input), ctx = await context(parsed)
        const { assertCurrent, portAssignment } = await selected(ctx, parsed)
        await runtime.verifyEnvironment(ctx.root, parsed.appId, parsed.expectedRevision, parsed.expectedPlanId, ctx.ownerId, confirm, assertCurrent, portAssignment)
        return await inspect(ctx)
      } catch (error) { return runtimeFailure(error) }
    },
    async start(input, confirm) {
      try {
        const parsed = applicationTaskStartRequestSchema.parse(input), ctx = await context(parsed)
        const { assertCurrent, ...copy } = await selected(ctx, parsed)
        const taskGuard: ApplicationTaskLaunchGuard = { ...copy, expectedPlanId: parsed.expectedPlanId, expectedCheckId: parsed.expectedCheckId }
        const result = await runtime.start(ctx.root, parsed.appId, { expectedRevision: parsed.expectedRevision, requireConfirmation: true, confirm,
          assertCurrent, taskKey: ctx.owner.taskKey, taskOwner: ctx.owner, taskGuard })
        if (!result.ok) return result
        const reference = result.app.serviceUses?.find(use => use.taskKey === ctx.owner.taskKey && use.runId === result.app.run?.id && use.contextRevision === ctx.owner.contextRevision)
        if (!reference) throw new AppRuntimeError('实例已启动，但原任务引用尚未确认；请查看本机运行并核对', IpcErrorCode.Io)
        return { ok: true, reference, app: result.app }
      } catch (error) { return runtimeFailure(error) }
    },
    async reuse(input, confirm) {
      try {
        const parsed = applicationTaskReuseRequestSchema.parse(input), ctx = await context(parsed)
        if (parsed.target.appId !== parsed.appId) throw new AppRuntimeError('原实例不属于当前应用', IpcErrorCode.Denied)
        if (ctx.member?.integrationId && parsed.target.root !== ctx.root) {
          throw new AppRuntimeError('隔离验证只能复用当前集成目录的实例', IpcErrorCode.Denied)
        }
        const { assertCurrent, ...copy } = await selected(ctx, parsed)
        const taskGuard = { ...copy, expectedPlanId: parsed.expectedPlanId, expectedCheckId: parsed.expectedCheckId }
        if (parsed.target.root !== ctx.root) {
          if (!ctx.member || !confirm) throw new AppRuntimeError('跨副本复用需要本机核对', IpcErrorCode.Denied)
          const provider = runtime.sharedProviders(ctx.root, parsed.appId, taskGuard).find(({ target }) =>
            target.handle === parsed.target.handle && target.root === parsed.target.root && target.expectedRunId === parsed.target.expectedRunId)
          if (!provider) throw new AppRuntimeError('共享实例已变化，请刷新服务', IpcErrorCode.Conflict, 'STALE_RUN')
          const source = await providerContext(ctx, provider)
          if (!await runtime.compatibleProvider(provider, ctx.root, taskGuard)) throw new AppRuntimeError('服务版本或环境不一致', IpcErrorCode.Conflict)
          const check = async (): Promise<void> => {
            await source.assertCurrent()
            await assertCurrent()
          }
          await check()
          if (!await confirm(sharedDetails(provider))) throw new AppRuntimeError('已取消共享', IpcErrorCode.Denied)
          return { ok: true, reference: await runtime.shareTaskInstance(provider, ctx.root, ctx.owner, taskGuard, check) }
        }
        return { ok: true, reference: await runtime.reuseTaskInstance(parsed.target, ctx.owner, taskGuard, assertCurrent) }
      } catch (error) { return runtimeFailure(error) }
    },
    async detach(input) {
      try {
        const parsed = applicationTaskDetachRequestSchema.parse(input), ctx = await context(parsed)
        const retained = await references(ctx)
        const original = retained.references.find(reference => reference.id === parsed.referenceId)
        if (!original) throw new AppRuntimeError('原任务服务引用不可用，请重新读取本机记录', IpcErrorCode.NotFound)
        return { ok: true, detached: true, reference: await runtime.detachTaskReference(original.root, parsed.referenceId, ctx.owner, ctx.assertCurrent) }
      } catch (error) { return runtimeFailure(error) }
    },
    async sleep(input, confirm, current) {
      try {
        const parsed = applicationTaskSleepRequestSchema.parse(input)
        const ctx = await context(parsed)
        const retained = await references(ctx)
        const chosen = parsed.referenceIds && new Set(parsed.referenceIds)
        const selected = retained.references.filter(use => !chosen || chosen.has(use.id))
        if (chosen ? chosen.size !== selected.length : retained.partial) {
          throw new AppRuntimeError('服务引用不完整，请刷新后选择要休眠的服务', IpcErrorCode.Conflict)
        }
        const preview: TaskSleepPreview[] = []
        for (const reference of selected) {
          const current = await runtime.get(reference.root, reference.appId)
          const stop = !reference.consumerRoot && reference.disposition === 'created' && current.ok &&
            current.app.run?.id === reference.runId && current.app.processState === 'running' &&
            current.app.serviceUses?.length === 1 && current.app.serviceUses[0].id === reference.id
          preview.push({ reference, stop })
        }
        const check = async (): Promise<void> => {
          await ctx.assertCurrent()
          if (current?.() === false) throw new AppRuntimeError('原任务窗口已变化，请重新核对', IpcErrorCode.Conflict)
        }
        await check()
        if (preview.length && !await confirm(preview)) throw new AppRuntimeError('已取消休眠', IpcErrorCode.Denied)
        const result: Extract<ApplicationTaskSleepResult, { ok: true }> = { ok: true, stopped: [], detached: [], retained: [] }
        for (const { reference, stop } of preview) {
          try {
            const action = await runtime.sleepTaskReference(reference, stop, check)
            result[action].push(reference.id)
          } catch (error) {
            result.retained.push({ referenceId: reference.id, reason: runtimeFailure(error).error })
          }
        }
        return result
      } catch (error) { return runtimeFailure(error) }
    }
  }
}

import { setTimeout as delay } from 'node:timers/promises'
import { taskRuntimeGroupRequestSchema, taskRuntimeNodeId, type TaskRuntimeGroupNode, type TaskRuntimeGroupRequest,
  type TaskRuntimeGroupResult, type TaskRuntimeTemplatePreview } from '../../../shared/task-runtime-group'
import { IpcErrorCode } from '../../../shared/ipc-errors'
import type { TaskApplicationService } from './task-services'
import { AppRuntimeError, runtimeFailure } from './types'
import { activeReference, changed, inspectConflicts, inspectGroup, neededPorts, portAvailability, runningState, type GroupInspection } from './task-runtime-group-inspection'
import { runtimeOrder } from './task-runtime-group-plan'
import type { RuntimeGroupStep } from './task-runtime-group-store'
import { createRouteVerifier } from './task-route'
import { allocateGroupPorts } from './task-runtime-group-ports'

export interface TaskRuntimeGroupReview {
  confirmRoute?: (preview: { entry: string; path: string; name: string; runId: string }) => Promise<boolean>
  current: () => boolean
  confirmEnvironment: Parameters<TaskApplicationService['verifyEnvironment']>[1]
  confirmStart: Parameters<TaskApplicationService['start']>[1]
  confirmTemplate?: (preview: TaskRuntimeTemplatePreview) => Promise<boolean>
}
interface Job {
  queued: boolean
  selected: string[]
  ports: Set<number>
  nodeId?: string
}

function requireCurrent(review: TaskRuntimeGroupReview): void {
  if (!review.current()) throw changed()
}
function saveStep(group: GroupInspection, step: RuntimeGroupStep): void {
  const history = group.history
  history.steps = history.steps.filter(item => item.id !== step.id && group.plans.has(item.id))
  history.steps.push(step)
  group.store.record(history)
}

async function readNode(service: TaskApplicationService, group: GroupInspection, node: TaskRuntimeGroupNode) {
  const { sessionId } = group.plan
  const original = group.plans.get(node.id)!
  const member = await service.plan({ sessionId, memberKey: node.memberKey })
  if (!member.ok) throw new AppRuntimeError(member.error, member.code)
  const plan = member.plans.find(row => row.app.definition.id === node.appId)
  if (!plan || !plan.id || member.taskKey !== group.ctx.taskKey || plan.id !== original.id ||
      member.contextRevision !== group.members.get(node.memberKey)?.contextRevision ||
      plan.app.definition.revision !== original.app.definition.revision || plan.sourceRoot !== original.sourceRoot) throw changed()
  return { plan, reference: activeReference(member, plan, sessionId) }
}

async function startNode(service: TaskApplicationService, group: GroupInspection, node: TaskRuntimeGroupNode, review: TaskRuntimeGroupReview) {
  const scope = { sessionId: group.plan.sessionId, memberKey: node.memberKey, appId: node.appId }
  const initial = await readNode(service, group, node)
  let plan = initial.plan
  let reference = initial.reference
  if (node.referenceId && reference?.id !== node.referenceId) throw changed()
  const verify = { ...scope, expectedRevision: plan.app.definition.revision, expectedPlanId: plan.id }
  const guard = async (): Promise<void> => {
    await group.ctx.assertCurrent()
    requireCurrent(review)
  }
  if (!reference && plan.environment.status !== 'verified') {
    if (!plan.canVerify) throw new AppRuntimeError(plan.blockedReason ?? '请先配置本机环境。')
    await guard()
    const checked = await service.verifyEnvironment(verify, async inspection => {
      await guard()
      const accepted = await review.confirmEnvironment(inspection)
      await guard()
      return accepted
    })
    if (!checked.ok) throw new AppRuntimeError(checked.error, checked.code)
    plan = (await readNode(service, group, node)).plan
  }
  if (!reference) {
    const start = { ...verify, expectedCheckId: plan.environment.id }
    const reuse = plan.reusable.find(target => target.root === group.members.get(node.memberKey)?.root &&
      target.expectedRunId === plan.app.run?.id && target.appId === node.appId)
    if (!reuse && !plan.canStart) throw new AppRuntimeError(plan.blockedReason ?? '已有实例，请先在运行中心核对。')
    await guard()
    saveStep(group, { id: node.id, state: 'starting' })
    const result = reuse ? await service.reuse({ ...start, target: reuse }) : await service.start(start, async preview => {
      await guard()
      const accepted = await review.confirmStart(preview)
      if (!accepted) return false
      const fresh = await inspectGroup(service, scope.sessionId)
      if (fresh.inputs !== group.inputs) throw changed()
      await guard()
      return true
    })
    if (!result.ok) throw new AppRuntimeError(result.error, result.code, result.reason)
    reference = result.reference
    saveStep(group, { id: node.id, runId: reference.runId, referenceId: reference.id, state: 'running' })
  }
  const probe = plan.app.definition.readiness
  const until = Date.now() + (probe.kind === 'none' ? 0 : probe.timeoutMs + 2000)
  for (;;) {
    await guard()
    const observation = await readNode(service, group, node)
    if (observation.reference?.id !== reference.id || observation.reference.runId !== reference.runId) throw changed()
    const state = observation.reference.consumerRoot ? 'ready' : runningState(observation.plan)
    if (state === 'ready' || state === 'running' && (probe.kind === 'none' || !plan.app.definition.ports.length)) {
      const previous = group.history.steps.find(step => step.id === node.id && step.runId === reference.runId)
      saveStep(group, { ...previous, id: node.id, runId: reference.runId, referenceId: reference.id, state })
      return { runId: reference.runId, referenceId: reference.id, state }
    }
    if (state === 'failed' || state === 'unknown' || Date.now() >= until) {
      throw new AppRuntimeError(observation.plan.app.readiness.message ?? '服务或监听端口尚未就绪，请核对原实例。')
    }
    await delay(400)
  }
}

export function createTaskRuntimeGroupService(service: TaskApplicationService) {
  const verifyRoute = createRouteVerifier()
  const jobs = new Map<string, Job>()
  const mutations = new Set<string>()
  const failures = new Map<string, { id: string; message: string }>()
  // Keep failed members on the same ports while a sibling still uses the group.
  const batches = new Map<string, { service: TaskApplicationService; ids: string[] }>()
  const reserved = () => new Set([...jobs.values()].flatMap(job => [...job.ports]))

  async function inspect(sessionId: string) {
    const batch = batches.get(sessionId)
    const group = await inspectGroup(batch?.service ?? service, sessionId)
    if (!batch || batches.get(sessionId) !== batch || jobs.has(sessionId)) return group
    if (batch.ids.some(id => {
      const app = group.plans.get(id)?.app
      return app && !app.canStart && app.run?.snapshot.status === 'known' && app.run.snapshot.groupPage !== undefined
    })) return group
    batches.delete(sessionId)
    return inspectGroup(service, sessionId)
  }

  function behindOtherGroup(job: Job): boolean {
    for (const other of jobs.values()) {
      if (other === job) break
      if ([...job.ports].some(port => other.ports.has(port))) return true
    }
    return false
  }

  async function present(group: GroupInspection) {
    await inspectConflicts(group)
    await group.ctx.assertCurrent()
    const { plan } = group
    const job = jobs.get(plan.sessionId)
    const failure = failures.get(plan.sessionId)
    plan.busy = Boolean(job && !job.queued)
    plan.queued = Boolean(job?.queued)
    if (job) plan.selected = job.selected
    for (const node of plan.nodes) {
      if (node.state === 'ready' || node.manual) continue
      if (job?.selected.includes(node.id)) node.state = job.nodeId === node.id ? 'starting' : 'waiting'
      else if (failure?.id === node.id) {
        node.state = 'failed'
        node.problem = failure.message
      }
    }
    return { ok: true as const, ...plan }
  }

  async function execute(group: GroupInspection, job: Job, review: TaskRuntimeGroupReview): Promise<void> {
    const { service } = group
    const { sessionId, nodes } = group.plan
    const completed = new Map<string, Awaited<ReturnType<typeof startNode>>>()
    for (const id of job.selected) {
      const node = nodes.find(row => row.id === id)!
      if (node.manual) continue
      job.nodeId = id
      requireCurrent(review)
      if (node.state === 'blocked') throw new AppRuntimeError(node.problem ?? '请核对应用配置。')
      for (const dep of node.dependsOn) {
        const result = completed.get(dep)
        if (!result) continue
        const parent = nodes.find(row => row.id === dep)!
        const check = await readNode(service, group, parent)
        if (check.reference?.id !== result.referenceId || check.reference.runId !== result.runId ||
            (!check.reference.consumerRoot && runningState(check.plan) !== 'ready')) {
          throw new AppRuntimeError(`${parent.name} 尚未就绪，请先核对依赖。`)
        }
      }
      completed.set(id, await startNode(service, group, node, review))
    }
  }

  async function processJob(group: GroupInspection, job: Job, review: TaskRuntimeGroupReview): Promise<void> {
    const { sessionId } = group.plan
    const ports = neededPorts(group, job.selected)
    try {
      const deadline = Date.now() + 30 * 60_000
      for (;;) {
        if (jobs.get(sessionId) !== job) return
        requireCurrent(review)
        const availability = await portAvailability(ports)
        if (jobs.get(sessionId) !== job) return
        if (availability.unknown.size) throw new AppRuntimeError('无法核对监听端口，请检查地址和权限。')
        if (!behindOtherGroup(job) && !availability.occupied.size) break
        if (!job.queued || Date.now() >= deadline) throw new AppRuntimeError('端口仍被占用，请排队或切换环境。', IpcErrorCode.Conflict, 'PORT_CONFLICT')
        await delay(2000, undefined, { ref: false })
      }
      const fresh = await inspectGroup(group.service, sessionId)
      if (jobs.get(sessionId) !== job) return
      if (fresh.plan.revision !== group.plan.revision) throw changed()
      requireCurrent(review)
      job.queued = false
      group.history.selected = job.selected
      group.history.pinned = group.settings
      group.store.record(group.history)
      await execute(group, job, review)
    } catch (error) {
      if (jobs.get(sessionId) !== job) return
      const failure = runtimeFailure(error)
      const id = job.nodeId ?? job.selected.find(key => group.plan.nodes.some(node =>
        node.id === key && !node.manual && node.state !== 'ready')) ?? job.selected[0]
      failures.set(sessionId, { id, message: failure.error })
      if (job.nodeId) {
        const previous = group.history.steps.find(step => step.id === id)
        saveStep(group, { ...previous, id, state: 'failed' })
      }
    } finally {
      if (jobs.get(sessionId) === job) jobs.delete(sessionId)
    }
  }

  async function run(raw: TaskRuntimeGroupRequest, review: TaskRuntimeGroupReview): Promise<TaskRuntimeGroupResult> {
    const parsed = taskRuntimeGroupRequestSchema.safeParse(raw)
    if (!parsed.success) return runtimeFailure(parsed.error)
    const input = parsed.data
    const { sessionId } = input
    const mutation = !['plan', 'exportTemplate', 'previewTemplate'].includes(input.action)
    if (mutation && mutations.has(sessionId)) return runtimeFailure(new AppRuntimeError('联调操作正在进行。', IpcErrorCode.Conflict))
    if (mutation) mutations.add(sessionId)
    try {
      requireCurrent(review)
      if (input.action === 'cancelQueue' && jobs.get(sessionId)?.queued) jobs.delete(sessionId)
      const observedJob = jobs.get(sessionId)
      let group = await inspect(sessionId)
      requireCurrent(review)
      if (input.action === 'plan' || input.action === 'cancelQueue') {
        const result = await present(group)
        // A completed job can have started its last member after the first repository was read.
        if (observedJob && observedJob !== jobs.get(sessionId)) return await present(await inspect(sessionId))
        return result
      }
      if (jobs.has(sessionId)) throw new AppRuntimeError('联调正在进行，请稍后重试。', IpcErrorCode.Conflict)
      if (input.revision !== group.plan.revision) throw changed()
      if (input.action === 'traceRoute') {
        const result = await verifyRoute(input, group, review, () => inspect(sessionId), saveStep)
        return { ...await present(result.group), routeChallenge: result.challenge }
      }
      if (input.action === 'exportTemplate' || input.action === 'previewTemplate' || input.action === 'adoptTemplate') {
        const { handleTemplate } = await import('./task-runtime-group-template')
        const template = await handleTemplate(input, group, review, () => inspect(sessionId))
        return { ...await present(await inspect(sessionId)), template }
      }
      if (input.action === 'save') {
        if (batches.get(sessionId)?.ids.some(id => {
          const rule = input.rules.find(item => taskRuntimeNodeId(item.memberKey, item.appId) === id)
          const existing = group.plan.nodes.find(item => item.id === id)
          return !rule || rule.manual || JSON.stringify([rule.portRewrite, rule.dependsOn]) !== JSON.stringify([existing?.portRewrite, existing?.dependsOn])
        })) throw new AppRuntimeError('请先休眠本组，再调整端口或依赖。', IpcErrorCode.Conflict)
        if (input.rules.some(rule => !group.plans.has(taskRuntimeNodeId(rule.memberKey, rule.appId)) &&
          !group.settings.rules.some(existing => JSON.stringify(existing) === JSON.stringify(rule)))) throw changed()
        const settings = { ...group.settings, rules: input.rules }
        if (group.history.pinned) {
          group.history.pinned = settings
          group.store.record(group.history)
        } else group.store.save(settings)
      } else if (input.action === 'route') {
        const node = group.plan.nodes.find(row => row.id === input.nodeId)
        if (!node || !node.referenceId || node.runId !== input.runId || !['ready', 'running'].includes(node.state)) throw changed()
        if (input.route === 'confirmed' && !group.changes.get(node.memberKey)?.revision) throw new AppRuntimeError('缺少可信的代码快照，请手动核对。')
        saveStep(group, { id: node.id, runId: node.runId, referenceId: node.referenceId, state: node.state === 'ready' ? 'ready' : 'running',
          route: input.route === 'unknown' ? undefined : { result: input.route, at: Date.now(), evidence: group.evidence } })
      } else {
        const { order, problems } = runtimeOrder(group.plan.nodes, input.selected)
        if (problems.length) throw new AppRuntimeError(problems.join('；'), IpcErrorCode.InvalidArg)
        const selected = order.filter(id => !group.plan.nodes.find(node => node.id === id)?.manual)
        if (!selected.length) throw new AppRuntimeError('请选择需要启动的应用。', IpcErrorCode.InvalidArg)
        const batch = batches.get(sessionId)
        if (batch && batch.ids.some(id => selected.includes(id)) && batch.ids.some(id => !selected.includes(id))) {
          throw new AppRuntimeError('请选中原端口组的全部服务。', IpcErrorCode.Conflict)
        }
        if (input.action === 'changePorts') {
          if (batch) throw new AppRuntimeError('请先休眠原端口组。', IpcErrorCode.Conflict)
          const original = neededPorts(group, selected)
          const availability = await portAvailability(original)
          if (!availability.occupied.size && new Set(original.map(item => item.port)).size === original.length) throw changed()
          const assignments = await allocateGroupPorts(group, order, reserved)
          const scoped = service.withPorts(assignments)
          const planned = await inspectGroup(scoped, sessionId)
          const current = await inspectGroup(service, sessionId)
          if (current.plan.revision !== group.plan.revision) throw changed()
          requireCurrent(review)
          for (const id of selected) {
            const item = planned.plans.get(id)
            if (!item?.id || !item.app.canStart || !item.canStart && !item.canVerify ||
                item.snapshot.status !== 'known' || item.snapshot.groupPage === undefined) {
              throw new AppRuntimeError(item?.blockedReason ?? '请核对整组端口和环境。', IpcErrorCode.Conflict)
            }
          }
          group = planned
        }
        const ports = neededPorts(group, selected).map(port => port.port)
        if (new Set(ports).size !== ports.length) throw new AppRuntimeError('所选应用使用相同端口，请调整组合。', IpcErrorCode.Conflict, 'PORT_CONFLICT')
        if (input.action === 'changePorts') {
          const used = reserved()
          if (ports.some(port => used.has(port))) throw changed()
          batches.set(sessionId, { service: group.service, ids: selected })
        }
        const job: Job = { selected: order, queued: input.action === 'queue', ports: new Set(ports) }
        failures.delete(sessionId)
        jobs.set(sessionId, job)
        // The UI follows the actual member plans while native reviews and readiness checks run.
        void processJob(group, job, review).catch(() =>
          failures.set(sessionId, { id: selected[0], message: '联调记录保存失败，请核对实例。' }))
        return { ok: true, ...group.plan, selected: order, queued: job.queued, busy: !job.queued }
      }
      return await present(await inspect(sessionId))
    } catch (error) { return runtimeFailure(error) }
    finally { if (mutation) mutations.delete(sessionId) }
  }
  return { run }
}
export type TaskRuntimeGroupService = ReturnType<typeof createTaskRuntimeGroupService>

import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { existsSync } from 'node:fs'
import { taskRuntimeNodeId, type TaskRuntimeGroupNode, type TaskRuntimeGroupPlan, type TaskRuntimeGroupRule } from '../../../shared/task-runtime-group'
import type { ApplicationTaskPlan, ApplicationTaskPlanResult } from '../../../shared/app-task-runtime'
import { localTaskPage } from '../../../shared/app-task-runtime'
import type { ApplicationConfig, ApplicationPort } from '../../../shared/app-runtime'
import { IpcErrorCode } from '../../../shared/ipc-errors'
import { hash, pathKey } from '../private-conversations/files'
import { checkPorts } from './lib/ports'
import type { TaskApplicationService } from './task-services'
import { AppRuntimeError } from './types'
import { recommendRuntimeNodes, runtimeOrder, type RuntimeChanges } from './task-runtime-group-plan'
import { runtimeGroupStore, type RuntimeGroupStep } from './task-runtime-group-store'
import { describePortRules } from './task-runtime-group-ports'

type Member = Extract<ApplicationTaskPlanResult, { ok: true }>
export type GroupInspection = Awaited<ReturnType<typeof inspectGroup>>
export const changed = (): AppRuntimeError => new AppRuntimeError('联调输入或实例已变化，请刷新后核对。', IpcErrorCode.Conflict, 'PLAN_CHANGED')

export function commandRevision(config: ApplicationConfig): string {
  return hash(JSON.stringify([config.cwd, config.launch, config.workcopyAccess]))
}

async function observeChanges(root: string, base: string | undefined, exclude: string[]): Promise<RuntimeChanges> {
  if (!existsSync(join(root, '.git')) && exclude.length) return { files: [] }
  try {
    const { snapshot, changedFiles } = await import('../task-execution/adoption-snapshot')
    const state = await snapshot(root, exclude)
    const files = new Set(state.localFiles)
    const validBase = base && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)
    if (validBase) {
      for (const file of await changedFiles(root, base, state.head, exclude)) files.add(file)
    }
    return { files: [...files], revision: state.revision, problem: validBase ? undefined : '缺少任务起点，仅匹配未提交改动。' }
  } catch {
    return { files: [], problem: '改动范围待核对，请手动选择。' }
  }
}

export function activeReference(member: Member, plan: ApplicationTaskPlan, sessionId: string) {
  const { app, environment } = plan
  return member.references.find(use => use.taskKey === member.taskKey && use.bindingId === sessionId &&
    use.contextRevision === member.contextRevision && use.appId === app.definition.id &&
    use.configRevision === app.definition.revision && use.coordination === 'ready' && environment.status === 'verified' &&
    (use.consumerRoot ? use.consumerRoot === member.root && use.checkId === environment.id && plan.shared?.some(provider =>
      provider.target.root === use.root && provider.target.expectedRunId === use.runId && provider.head === plan.git.head)
      : ['running', 'starting'].includes(app.processState) && use.root === member.root && use.runId === app.run?.id && use.workcopyId === environment.workcopyId &&
        app.runEnvironmentCheck?.id === environment.id))
}

export function runningState(plan: ApplicationTaskPlan): TaskRuntimeGroupNode['state'] {
  const { app } = plan
  if (app.processState === 'unknown' || app.processState === 'cleanup-required' || app.processState === 'stopping') return 'unknown'
  if (app.processState === 'starting') return 'starting'
  if (app.processState !== 'running' || app.readiness.state === 'unhealthy') return 'failed'
  const probe = app.definition.readiness
  if (app.readiness.state !== 'ready' || probe.kind === 'none') return 'running'
  const snapshot = app.run?.snapshot
  if (snapshot?.status === 'known' && snapshot.groupPage !== undefined) {
    if (plan.snapshot.status !== 'known' || plan.snapshot.groupPage !== snapshot.groupPage ||
      plan.snapshot.readiness.target !== snapshot.readiness.target ||
      JSON.stringify(plan.snapshot.ports) !== JSON.stringify(snapshot.ports)) return 'unknown'
    return snapshot.ports.length && snapshot.ports.every(item => app.ports.some(observed =>
      observed.port === item.port && observed.host === item.host && observed.state === 'owned')) ? 'ready' : 'running'
  }
  const url = probe.kind === 'http' ? new URL(probe.url) : undefined
  const port = probe.kind === 'tcp' ? probe.port : Number(url?.port || (url?.protocol === 'https:' ? 443 : 80))
  const host = probe.kind === 'tcp' ? probe.host : url?.hostname.replace(/^\[|\]$/g, '')
  const declared = app.definition.ports.some(item => item.port === port && (item.host === host ||
    host === 'localhost' && ['127.0.0.1', '::1'].includes(item.host) ||
    host === '127.0.0.1' && item.host === '0.0.0.0' || host === '::1' && item.host === '::'))
  if (declared && app.definition.ports.every(item => app.ports.some(observed =>
    observed.port === item.port && observed.host === item.host && observed.state === 'owned'))) return 'ready'
  return 'running'
}

function makeNode(rule: TaskRuntimeGroupRule, member: Member, plan: ApplicationTaskPlan, sessionId: string, step?: RuntimeGroupStep): TaskRuntimeGroupNode {
  const { app } = plan
  const reference = activeReference(member, plan, sessionId)
  const node: TaskRuntimeGroupNode = {
    ...rule, id: taskRuntimeNodeId(rule.memberKey, rule.appId), name: app.definition.name,
    recommended: false, reasons: [], ports: app.definition.ports.map(port => port.port), conflicts: [],
    readiness: app.readiness.state, state: rule.manual ? 'manual' : 'idle', route: 'unknown',
  }
  if (plan.snapshot.status === 'known' && plan.snapshot.groupPage !== undefined) {
    node.originalPorts = node.ports
    node.ports = plan.snapshot.ports.map(port => port.port)
  }
  describePortRules(node, app.definition)
  if (reference) {
    node.runId = reference.runId
    node.referenceId = reference.id
    node.state = reference.consumerRoot ? 'ready' : runningState(plan)
    if (!reference.consumerRoot && node.state === 'ready' && plan.instance) {
      node.page = localTaskPage(app, true) ?? undefined
    }
    if (reference.consumerRoot) {
      node.reasons.push('已关联共享实例')
      node.readiness = 'ready'
    }
    if (node.state === 'failed') node.problem = app.readiness.message ?? app.lastError ?? '服务未就绪。'
    if (node.state === 'running' && app.readiness.state === 'ready') node.problem = '监听端口归属待核对。'
    if (node.state === 'running' && app.readiness.state === 'not-configured') node.problem = '未配置就绪检查。'
  } else if (!rule.manual) {
    if (app.processState === 'running' && plan.reusable.length) node.reasons.push('可复用本机实例')
    else if (!plan.id || (!plan.canStart && !plan.canVerify) || !app.canStart) {
      node.state = ['running', 'unknown', 'cleanup-required', 'starting', 'stopping'].includes(app.processState) ? 'unknown' : 'blocked'
      node.problem = plan.blockedReason ?? '请核对运行实例及环境。'
    } else if (step?.state === 'failed') {
      node.state = 'failed'
      node.problem = '上次启动失败，可重试。'
    } else if (step?.state === 'starting' || step?.runId && app.run?.id !== step.runId) {
      node.state = 'unknown'
      node.problem = '上次实例待核对。'
    }
  }
  return node
}

export async function inspectGroup(service: TaskApplicationService, sessionId: string) {
  const { resolveTaskMember, memberDirectories } = await import('../task-execution/member-context')
  const { comparisonChildren } = await import('../task-execution/task-changes')
  const ctx = await resolveTaskMember(sessionId, '.')
  const { session, taskKey } = ctx
  const store = runtimeGroupStore(ctx.projectRoot, taskKey)
  const children = comparisonChildren(session.workspace)
  const keys = ['.', ...children.map(child => child.relPath)]
  const members = new Map<string, Member>()
  const changes = new Map<string, RuntimeChanges>()
  const roots = new Map<string, string>()
  const problems: string[] = []
  // Bound concurrent Git observations and retain member order for stable revisions.
  for (let index = 0; index < keys.length; index += 3) {
    const batch = await Promise.all(keys.slice(index, index + 3).map(async key => {
      const { root, originalRoot } = memberDirectories(session, key)
      const base = key === '.' ? session.delivery?.baseSha : children.find(child => child.relPath === key)?.baseSha
      const result = await service.plan({ sessionId, memberKey: key })
      if (!result.ok) return { key, problem: result.error }
      if (pathKey(result.root) !== pathKey(root) || result.taskKey !== taskKey) throw changed()
      const observation = await observeChanges(root, base, key === '.' ? keys.slice(1) : [])
      return { key, originalRoot, result, observation }
    }))
    for (const item of batch) {
      if (!item.result) { problems.push(`${item.key} · ${item.problem}`); continue }
      roots.set(item.key, item.originalRoot)
      members.set(item.key, item.result)
      changes.set(item.key, item.observation)
    }
  }
  await ctx.assertCurrent()
  const history = store.history()
  const settings = history.pinned ?? store.settings()
  const configured = new Map(settings.rules.map(rule => [taskRuntimeNodeId(rule.memberKey, rule.appId), rule]))
  const plans = new Map<string, ApplicationTaskPlan>()
  const nodes: TaskRuntimeGroupNode[] = []
  const observations = []
  for (const [key, member] of members) {
    for (const plan of member.plans) {
      const config = plan.app.definition
      const id = taskRuntimeNodeId(key, config.id)
      const custom = configured.get(id)
      const binding = settings.bindings?.find(item => item.id === id)
      if (!binding && (/^crux-tpl-[a-f0-9]{24}$/.test(config.id) || settings.bindings?.some(item => item.alias === id))) continue
      const cwd = relative(member.root, resolve(member.root, config.cwd)).split(sep).join('/')
      if (key === '.' && children.some(child => cwd === child.relPath || cwd.startsWith(`${child.relPath}/`))) continue
      const paths = cwd && !isAbsolute(cwd) && !cwd.startsWith('..') && cwd.length <= 512 ? [cwd] : []
      const rule = custom ?? { memberKey: key, appId: config.id, paths, dependsOn: [] }
      plans.set(id, plan)
      const node = makeNode(rule, member, plan, sessionId, history.steps.find(step => step.id === id))
      if (binding && binding.command !== commandRevision(config)) {
        node.state = 'blocked'
        node.problem = '本机命令已偏离固定模板，请重新核对版本。'
      }
      if (!plan.id || !plan.app.canStart || node.state === 'blocked' || node.state === 'unknown') node.canChangePorts = false
      nodes.push(node)
      observations.push([id, member.contextRevision, plan.id, config.revision, plan.sourceRoot, plan.git.head,
        plan.snapshot.status === 'known' ? plan.snapshot.entry.artifact : null])
    }
  }
  if (nodes.length > 200) throw new AppRuntimeError('联调应用超过 200 个，请缩小范围。', IpcErrorCode.InvalidArg)
  for (const id of configured.keys()) if (!plans.has(id)) problems.push(`已配置的应用缺失 · ${id}`)
  problems.push(...recommendRuntimeNodes(nodes, changes))
  const { order, problems: graphProblems } = runtimeOrder(nodes, nodes.map(node => node.id))
  problems.push(...graphProblems)
  const selected = history.selected.length ? history.selected.filter(id => plans.has(id)) : order.filter(id => nodes.find(node => node.id === id)?.recommended)
  const inputs = hash(JSON.stringify([taskKey, settings, observations, [...changes].map(([key, change]) => [key, change.revision])]))
  const revision = hash(JSON.stringify([inputs, nodes.map(node => [node.id, node.runId, node.referenceId,
    plans.get(node.id)?.app.run?.id, plans.get(node.id)?.id && plans.get(node.id)?.environment.id])]))
  const evidence = hash(JSON.stringify([revision, selected, nodes.map(node => [node.id, node.state, node.readiness])]))
  for (const node of nodes) {
    const step = history.steps.find(step => step.id === node.id)
    if (node.runId && step?.runId === node.runId && step.route?.evidence === evidence) {
      node.route = step.route.result
      node.routeAt = step.route.at
      node.routeTrace = step.route.trace
    }
  }
  const plan: TaskRuntimeGroupPlan = { sessionId, revision, rules: settings.rules, nodes, order, selected, problems,
    busy: false, queued: false, templateDigest: settings.templateDigest, delivery: settings.delivery }
  return { plan, ctx, store, history, settings, members, plans, changes, roots, inputs, evidence, service }
}

export function neededPorts(group: GroupInspection, selected: string[]): ApplicationPort[] {
  const ports: ApplicationPort[] = []
  for (const node of group.plan.nodes) {
    if (!selected.includes(node.id) || node.manual || node.runId) continue
    const plan = group.plans.get(node.id)!
    if (plan.app.processState === 'running' && plan.reusable.length) continue
    ports.push(...(plan.snapshot.status === 'known' && plan.snapshot.groupPage !== undefined ?
      plan.snapshot.ports : plan.app.definition.ports))
  }
  return ports
}

export async function portAvailability(ports: ApplicationPort[]) {
  const occupied = new Set<number>()
  const unknown = new Set<number>()
  const unique = [...new Map(ports.map(port => [`${port.host}:${port.port}`, port])).values()]
  for (let index = 0; index < unique.length; index += 16) {
    const result = await checkPorts(unique.slice(index, index + 16))
    for (const port of result) {
      if (port.state === 'unknown') unknown.add(port.port)
      else if (port.state !== 'available') occupied.add(port.port)
    }
  }
  return { occupied, unknown }
}

export async function inspectConflicts(group: GroupInspection): Promise<void> {
  const { occupied, unknown } = await portAvailability(neededPorts(group, group.plan.order))
  for (const node of group.plan.nodes) {
    if (!node.runId && !node.manual && !group.plans.get(node.id)?.reusable.length) {
      node.conflicts = node.ports.filter(port => occupied.has(port))
      if (node.ports.some(port => unknown.has(port))) {
        node.state = 'unknown'
        node.problem = '无法核对端口，请检查监听地址和权限。'
      }
    }
  }
}

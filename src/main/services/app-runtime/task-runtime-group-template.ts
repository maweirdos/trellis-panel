import { resolve } from 'node:path'
import { z } from 'zod'
import { applicationConfigSchema, type ApplicationConfig, type ApplicationDefinition, type ApplicationLaunch } from '../../../shared/app-runtime'
import { taskRuntimeGroupRuleSchema, taskRuntimeNodeId, type TaskRuntimeGroupRequest, type TaskRuntimeGroupRule,
  type TaskRuntimeTemplatePreview } from '../../../shared/task-runtime-group'
import { IpcErrorCode } from '../../../shared/ipc-errors'
import { deliveryRulesSchema, type DeliveryRules } from '../../../shared/task-release'
import { hash } from '../private-conversations/files'
import { requireMemberPath } from './lib/member-applications'
import { appRuntime } from './procedures'
import { changed, commandRevision, type GroupInspection } from './task-runtime-group-inspection'
import { runtimeOrder } from './task-runtime-group-plan'
import { vitePort } from './task-runtime-group-ports'
import type { RuntimeGroupSettings } from './task-runtime-group-store'
import type { TaskRuntimeGroupReview } from './task-runtime-group'
import { AppRuntimeError } from './types'

const invalid = (message: string) => new AppRuntimeError(message, IpcErrorCode.InvalidArg)
const segment = /^[\p{L}\p{N}_.@-]+$/u
const sensitive = /(?:^|[./_-])(?:\.?(?:env|npmrc|netrc)|password|secret|token|credentials?|private[-_]?key|api[-_]?key)(?:[./_-]|$)|^(?:gh[pousr]_|glpat-|sk-|AKIA)|[a-z0-9_-]{40,}/i
function portablePath(input: string): boolean {
  return input === '.' || input.split('/').every(part => part !== '.' && part !== '..' && segment.test(part) && !sensitive.test(part))
}

// Only the literal Vite port flag is portable. Other flags can carry local paths or secrets.
function portableVitePort(command: string[]): number | undefined {
  const [executable, ...args] = command
  const prefix = executable === 'pnpm' ? ['exec', 'vite'] :
    executable === 'node' ? ['node_modules/vite/bin/vite.js'] : []
  if (!['vite', 'node', 'pnpm'].includes(executable) || prefix.some((part, index) => args[index] !== part)) return
  const options = args.slice(prefix.length)
  if (options.at(-1) === '--strictPort') options.pop()
  if (options.length !== 2 || options[0] !== '--port') return
  return vitePort({ kind: 'argv', executable, args })
}

function portableCommand(args: string[]): boolean {
  if (portableVitePort(args)) return true
  const [tool, command, entry] = args
  const script = args.length === 3 && command === 'run' ? entry : args.length === 2 ? command : ''
  if (['npm', 'pnpm', 'yarn'].includes(tool)) {
    return (tool !== 'npm' || command === 'run') && /^(?:dev|start|serve|run|preview|watch|build|test|local)(?:[:._-][a-z0-9_-]+)*$/i.test(script) && !sensitive.test(script)
  }
  if (tool === 'java') return args.length === 3 && command === '-jar' && portablePath(entry) && entry.endsWith('.jar')
  if (args.length !== 2) return false
  if (tool === 'node') return portablePath(command) && /\.(?:[cm]?js|ts)$/.test(command)
  if (tool === 'python' || tool === 'python3') return portablePath(command) && command.endsWith('.py')
  if (tool === 'mvn' || tool === 'mvnw') return command === 'spring-boot:run'
  return (tool === 'gradle' || tool === 'gradlew') && command === 'bootRun'
}
const moduleSchema = taskRuntimeGroupRuleSchema.extend({
  cwd: z.string().min(1).max(512).refine(portablePath),
  command: z.array(z.string().min(1).max(256)).min(2).max(6).refine(portableCommand),
  ports: z.array(z.number().int().min(1).max(65535)).max(16),
  readiness: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('none') }),
    z.strictObject({ kind: z.literal('tcp'), port: z.number().int().min(1).max(65535) }),
    z.strictObject({ kind: z.literal('http'), port: z.number().int().min(1).max(65535),
      path: z.string().regex(/^\/(?:internal\/health|actuator\/health|healthz?|readyz?|status)?$/) }),
  ]),
  workcopyAccess: z.enum(['consumer', 'writer']),
}).refine(row => portablePath(row.memberKey) && !sensitive.test(row.appId) && !row.appId.startsWith('crux-tpl-') &&
  row.paths.every(path => portablePath(path.replace(/\/$/, '').replace(/[?*]/g, 'x'))) &&
  new Set(row.ports).size === row.ports.length && (row.readiness.kind === 'none' || row.ports.includes(row.readiness.port)))
const templateSchema = z.strictObject({
  version: z.literal(1), modules: z.array(moduleSchema).min(1).max(100), delivery: deliveryRulesSchema.optional(),
})
type Module = z.infer<typeof moduleSchema>
type Request = Extract<TaskRuntimeGroupRequest, { action: 'exportTemplate' | 'previewTemplate' | 'adoptTemplate' }>
const previews = new Map<string, string>()
const applying = new Set<string>()

function commandOf(launch: ApplicationLaunch): string[] {
  if (launch.kind === 'npm-script') return ['npm', 'run', launch.script]
  return launch.kind === 'script' ? launch.command.trim().split(/\s+/) : [launch.executable, ...launch.args]
}
function probeOf({ readiness }: ApplicationConfig) {
  if (readiness.kind === 'none') return { kind: 'none' }
  if (readiness.kind === 'tcp') return { kind: 'tcp', port: readiness.port }
  const url = new URL(readiness.url)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || url.username || url.password || url.search || url.hash) return null
  return { kind: 'http', port: Number(url.port || 80), path: url.pathname }
}
function toConfig(row: Module, id: string): ApplicationConfig {
  const [executable, ...args] = row.command
  const readiness = row.readiness.kind === 'http' ? { kind: 'http', url: `http://127.0.0.1:${row.readiness.port}${row.readiness.path}` } : row.readiness
  return applicationConfigSchema.parse({ id, name: row.appId, cwd: row.cwd, workcopyAccess: row.workcopyAccess,
    launch: executable === 'npm' ? { kind: 'npm-script', script: args[1] } : { kind: 'argv', executable, args },
    ports: row.ports.map(port => ({ port })), readiness })
}
function translate(rule: TaskRuntimeGroupRule, mappings: Map<string, string>): TaskRuntimeGroupRule {
  const map = (id: string) => mappings.get(id) ?? id
  const { memberKey, appId, paths, dependsOn, impacts, manual, portRewrite } = rule
  return { memberKey, appId: map(taskRuntimeNodeId(memberKey, appId)).slice(memberKey.length + 1), paths,
    dependsOn: dependsOn.map(map), impacts: impacts?.map(map), manual,
    portRewrite: portRewrite && { ...portRewrite, urls: portRewrite.urls.map(url => ({ ...url, target: map(url.target) })) } }
}
function parseTemplate(raw: unknown) {
  const result = templateSchema.safeParse(raw)
  if (!result.success) throw invalid('模板格式不支持，请检查相对目录、启动命令、端口或敏感字段。')
  const nodes = result.data.modules.map(row => ({ ...row, id: taskRuntimeNodeId(row.memberKey, row.appId), name: row.appId }))
  const ids = nodes.map(node => node.id)
  if (new Set(ids).size !== ids.length || nodes.some(node => [...node.dependsOn, ...node.impacts ?? []].some(id => !ids.includes(id)))) {
    throw invalid('模块重复或引用了缺失的应用。')
  }
  if (runtimeOrder(nodes, ids).problems.length) throw invalid('模板存在循环依赖。')
  for (const node of nodes) {
    const rule = node.portRewrite
    const vite = portableVitePort(node.command)
    if (vite && !node.ports.includes(vite)) throw invalid(`请核对 ${node.name} 的 Vite 监听端口。`)
    if (!rule) continue
    if (node.readiness.kind === 'none' || node.readiness.port !== rule.probe ||
        rule.listen.length !== node.ports.length || rule.listen.some(item => !node.ports.includes(item.port)) ||
        rule.listen.find(item => item.key === '--port')?.port !== vite || vite && rule.hostKey ||
        rule.urls.some(url => sensitive.test(url.path) || !nodes.some(target => target.id === url.target && target.ports.includes(url.port)))) {
      throw invalid(`请核对 ${node.name} 的端口、探针和代理地址。`)
    }
  }
  if (result.data.delivery?.some(rule => !portablePath(rule.memberKey) || sensitive.test(rule.environment ?? '') ||
      !nodes.some(node => node.memberKey === rule.memberKey))) throw invalid('请核对提测条件中的仓库和环境名称。')
  return result.data
}
function buildPreview(template: ReturnType<typeof parseTemplate>, changes: string[], warnings: string[], canAdopt: boolean): TaskRuntimeTemplatePreview {
  const text = JSON.stringify(template, null, 2)
  if (Buffer.byteLength(text) > 256 * 1024) throw invalid('模板超过 256 KiB，请减少模块。')
  return { text, digest: hash(text), changes, warnings, canAdopt }
}
function exportTemplate(group: GroupInspection, delivery: DeliveryRules | null | undefined = group.settings.delivery): TaskRuntimeTemplatePreview {
  const names = new Map(group.settings.bindings?.map(binding => [binding.id, binding.alias]))
  const modules: Module[] = []
  let skipped = 0
  for (const rule of group.plan.nodes) {
    const config = group.plans.get(taskRuntimeNodeId(rule.memberKey, rule.appId))!.app.definition
    try {
      const candidate = moduleSchema.safeParse({ ...translate(rule, names), cwd: config.cwd.replace(/\\/g, '/'),
        command: commandOf(config.launch), ports: config.ports.map(item => item.port), readiness: probeOf(config), workcopyAccess: config.workcopyAccess })
      if (candidate.success) modules.push(candidate.data)
      else skipped++
    } catch { skipped++ }
  }
  if (!modules.length) throw invalid('没有可分享的配置。请使用相对目录和命名脚本或项目入口文件。')
  return buildPreview(parseTemplate({ version: 1, modules, delivery: delivery ?? undefined }), [], skipped ? [`已排除 ${skipped} 项本机专用配置。`] : [], false)
}

function matchesConfig(definition: ApplicationDefinition, row: Module): boolean {
  return definition.cwd.replace(/\\/g, '/') === row.cwd && definition.workcopyAccess === row.workcopyAccess &&
    JSON.stringify(commandOf(definition.launch)) === JSON.stringify(row.command) &&
    JSON.stringify(definition.ports.map(item => item.port)) === JSON.stringify(row.ports) &&
    JSON.stringify(probeOf(definition)) === JSON.stringify(row.readiness)
}
async function prepare(group: GroupInspection, template: ReturnType<typeof parseTemplate>) {
  const { modules, delivery } = template
  const changes: string[] = []
  const warnings: string[] = []
  const mappings = new Map<string, string>()
  const additions: { root: string; config: ApplicationConfig }[] = []
  const bindings: NonNullable<RuntimeGroupSettings['bindings']> = []
  const originals = new Map<string, ApplicationDefinition[]>()
  const revisions: string[] = []
  for (const row of modules) {
    const root = group.roots.get(row.memberKey)
    const member = group.members.get(row.memberKey)
    if (!root || !member) throw invalid(`请先绑定仓库 · ${row.memberKey}`)
    requireMemberPath(root, resolve(root, row.cwd), '模板目录')
    requireMemberPath(member.root, resolve(member.root, row.cwd), '模板目录')
    if (!originals.has(root)) {
      const result = await appRuntime.list(root)
      if (!result.ok) throw new AppRuntimeError(result.error, result.code)
      originals.set(root, result.apps.map(app => app.definition))
    }
    const alias = taskRuntimeNodeId(row.memberKey, row.appId)
    const local = group.plans.get(alias)?.app.definition
    const same = local && matchesConfig(local, row)
    const appId = same ? row.appId : `crux-tpl-${hash(JSON.stringify(toConfig(row, row.appId))).slice(0, 24)}`
    const config = toConfig(row, appId)
    const original = same ? local : originals.get(root)!.find(item => item.id === appId)
    if (original && !matchesConfig(original, row)) throw invalid(`本机命令已变化，请核对 ${row.appId}。`)
    if (original) revisions.push(original.revision)
    else additions.push({ root, config })
    const id = taskRuntimeNodeId(row.memberKey, appId)
    mappings.set(alias, id)
    bindings.push({ id, alias, command: commandRevision(original ?? config) })
    const previous = group.settings.bindings?.find(binding => binding.alias === alias)
    const verb = original ? '沿用本机' : local || previous ? '另建版本' : '新增'
    changes.push(`${verb} ${alias} · ${row.cwd} · ${row.command.join(' ')} · ${row.workcopyAccess === 'writer' ? '可写' : '只读'}${row.manual ? ' · 手动' : ''}`)
    changes.push(`路径 ${row.paths.join('、') || '全仓'} · 依赖 ${row.dependsOn.join('、') || '无'} · 关联 ${row.impacts?.join('、') || '无'} · 端口 ${row.ports.join('、') || '无'} · 就绪 ${row.readiness.kind}${row.readiness.kind === 'http' ? row.readiness.path : ''}`)
    const rule = row.portRewrite
    if (rule) {
      changes.push(`允许换端口 · ${rule.hostKey ?? '地址'} ${rule.host} · ${rule.listen.map(item => `${item.key} ${item.port}`).join('、')} · 探针 ${rule.probe}`)
      if (rule.entry) changes.push(`页面入口 · ${rule.entryProtocol ?? 'http'} · ${rule.entry}`)
      if (rule.hotReload) changes.push(`热更新 · ${rule.hotReload.key} ${rule.hotReload.port}`)
      for (const url of rule.urls) changes.push(`${url.key} → ${url.protocol} · ${url.target} · ${url.port}${url.path}`)
    }
  }
  for (const rule of group.settings.rules) {
    const id = taskRuntimeNodeId(rule.memberKey, rule.appId)
    const alias = group.settings.bindings?.find(binding => binding.id === id)?.alias ?? id
    if (!mappings.has(alias)) changes.push(`移除联调规则 · ${alias}`)
  }
  if (additions.length) warnings.push('新增应用需在本机配置环境，启动时单独核对。')
  if (group.history.pinned) warnings.push('本次联调已固定，请在新尝试中采纳模板。')
  if (JSON.stringify(group.settings.delivery) !== JSON.stringify(delivery)) {
    const rules = delivery?.map(rule => `${rule.memberKey} · ${rule.mode === 'direct' ? '直接推送' : '平台审核'} · ${rule.environment ?? '预览环境'}`)
    changes.push(`新任务提测条件 · ${rules?.join('、') ?? '清除已有条件'}`)
  }
  const preview = buildPreview(template, changes, warnings, !group.history.pinned)
  const settings: RuntimeGroupSettings = { version: 1, templateDigest: preview.digest, bindings, delivery, rules: modules.map(row => translate(row, mappings)) }
  const identity = hash(JSON.stringify([group.plan.revision, settings, revisions, preview.warnings]))
  return { preview, settings, additions, identity }
}

export async function handleTemplate(input: Request, group: GroupInspection, review: TaskRuntimeGroupReview,
  refresh: () => Promise<GroupInspection>): Promise<TaskRuntimeTemplatePreview> {
  if (input.action === 'exportTemplate') return exportTemplate(group, input.delivery)
  let raw: unknown
  try { raw = JSON.parse(input.text) } catch { throw invalid('请检查模板 JSON 格式。') }
  const template = parseTemplate(raw)
  const { preview, identity } = await prepare(group, template)
  const { store, ctx } = group
  if (!review.current()) throw changed()
  if (input.action === 'previewTemplate') {
    if (previews.size >= 100) previews.delete(previews.keys().next().value!)
    previews.set(ctx.taskKey, identity)
    return preview
  }
  if (!preview.canAdopt || previews.get(ctx.taskKey) !== identity || input.digest !== preview.digest || applying.has(store.project)) throw changed()
  applying.add(store.project)
  const installed: { root: string; id: string; revision: string }[] = []
  try {
    if (!await review.confirmTemplate?.(preview)) throw new AppRuntimeError('已取消采纳。', IpcErrorCode.Denied)
    const verified = await prepare(await refresh(), template)
    if (verified.identity !== identity || !review.current()) throw changed()
    for (const { root, config } of verified.additions) {
      await ctx.assertCurrent()
      if (!review.current()) throw changed()
      const saved = await appRuntime.save(root, { config, expectedRevision: null })
      if (!saved.ok) throw new AppRuntimeError(saved.error, saved.code)
      installed.push({ root, id: config.id, revision: saved.app.definition.revision })
    }
    await ctx.assertCurrent()
    if (!review.current() || JSON.stringify(store.settings()) !== JSON.stringify(group.settings)) throw changed()
    store.save(verified.settings)
    try {
      store.record({ ...group.history, pinned: verified.settings, selected: [] })
    } catch (error) {
      store.save(group.settings)
      throw error
    }
    previews.delete(ctx.taskKey)
    return { ...preview, canAdopt: false }
  } catch (error) {
    let retained = false
    for (const item of installed.reverse()) {
      const removed = await appRuntime.remove(item.root, item.id, item.revision)
      if (!removed.ok) retained = true
    }
    if (retained) throw new AppRuntimeError('模板未生效，部分新增配置已被使用或修改，请在应用管理中核对。')
    throw error
  } finally { applying.delete(store.project) }
}

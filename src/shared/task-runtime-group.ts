import { z } from 'zod'
import { traceRouteSchema, type RouteChallenge, type RouteTrace } from './task-route'
import { deliveryRulesSchema, type DeliveryRules } from './task-release'
import { applicationIdSchema, type ApplicationFailure, type ApplicationReadinessState } from './app-runtime'

const memberKey = z.string().min(1).max(4096).refine(value => value === '.' ||
  value.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:\p{Cc}]/u.test(part)))
const id = z.string().min(1).max(8192)
const ids = z.array(id).max(200).refine(items => new Set(items).size === items.length)
const pattern = z.string().trim().min(1).max(512).refine(value => !/[\\:\p{Cc}]/u.test(value) &&
  !value.startsWith('/') && value.split('/').every(part => part !== '..' && part !== '.'))

/** Stable across sessions in the same project, even for identical app IDs in different repositories. */
export function taskRuntimeNodeId(memberKey: string, appId: string): string {
  return `${memberKey}:${appId}`
}

const port = z.number().int().min(1).max(65535)
const envName = z.string().trim().max(128).regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine(value => !/(?:secret|token|password|passwd|credential|api[_-]?key|private[_-]?key)/i.test(value))
const portKey = envName.refine(value => /(?:^|_)PORT$/i.test(value))
export const portRewriteSchema = z.strictObject({
  listen: z.array(z.strictObject({ port, key: z.union([portKey, z.literal('--port')]) })).min(1).max(16),
  host: z.enum(['127.0.0.1', '127.0.0.2', '::1']),
  hostKey: envName.refine(value => /(?:^|_)HOST$/i.test(value)).optional(),
  probe: port,
  entry: port.nullable(),
  entryProtocol: z.enum(['http', 'https']).optional(),
  hotReload: z.strictObject({ port, key: portKey }).nullable(),
  urls: z.array(z.strictObject({
    key: envName.refine(value => /(?:^|_)(?:URL|URI|ORIGIN|ENTRY|TARGET|PROXY|CALLBACK)$/i.test(value)),
    target: id, port,
    protocol: z.enum(['http', 'https', 'ws', 'wss']),
    path: z.string().max(256).regex(/^$|^\/[A-Za-z0-9_./-]*$/)
      .refine(path => !path.includes('//') && !path.split('/').some(part => part === '.' || part === '..')),
  })).max(32),
}).refine(rule => {
  const keys = [...rule.listen, ...rule.urls, ...(rule.hotReload ? [rule.hotReload] : [])].map(item => item.key.toUpperCase())
  const ports = new Set(rule.listen.map(item => item.port))
  return new Set(keys).size === keys.length && ports.size === rule.listen.length &&
    ports.has(rule.probe) && (!rule.entry || ports.has(rule.entry)) && (!rule.hotReload || ports.has(rule.hotReload.port))
})
export type PortRewrite = z.infer<typeof portRewriteSchema>

export const taskRuntimeGroupRuleSchema = z.strictObject({
  memberKey, appId: applicationIdSchema,
  /** Member-relative file/directory or glob (*, **, ?). Empty matches the entire member. */
  paths: z.array(pattern).max(100),
  /** Node IDs. A dependency starts first. A changed shared module also recommends its consumers. */
  dependsOn: ids,
  impacts: ids.optional(),
  manual: z.boolean().optional(),
  portRewrite: portRewriteSchema.optional(),
})
export type TaskRuntimeGroupRule = z.infer<typeof taskRuntimeGroupRuleSchema>
export const taskRuntimeGroupRulesSchema = z.array(taskRuntimeGroupRuleSchema).max(200).refine(rules =>
  new Set(rules.map(rule => taskRuntimeNodeId(rule.memberKey, rule.appId))).size === rules.length)

const base = { sessionId: z.string().min(1).max(256) }
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const choice = { ...base, revision, selected: ids }
const templateInput = { ...base, revision, text: z.string().min(1).max(256 * 1024) }
export const taskRuntimeGroupRequestSchema = z.discriminatedUnion('action', [
  traceRouteSchema,
  z.strictObject({ ...base, action: z.literal('plan') }),
  z.strictObject({ ...base, action: z.literal('save'), revision, rules: taskRuntimeGroupRulesSchema }),
  z.strictObject({ ...choice, action: z.enum(['start', 'retry', 'queue', 'changePorts']) }),
  z.strictObject({ ...base, action: z.literal('cancelQueue') }),
  z.strictObject({ ...base, action: z.literal('exportTemplate'), revision, delivery: deliveryRulesSchema.nullish() }),
  z.strictObject({ ...templateInput, action: z.literal('previewTemplate') }),
  z.strictObject({ ...templateInput, action: z.literal('adoptTemplate'), digest: revision }),
  z.strictObject({ ...base, action: z.literal('route'), revision, nodeId: id, runId: z.string().min(1).max(100),
    route: z.enum(['confirmed', 'mismatch', 'unknown']) }),
])
export type TaskRuntimeGroupRequest = z.infer<typeof taskRuntimeGroupRequestSchema>
export interface TaskRuntimeTemplatePreview {
  text: string
  digest: string
  changes: string[]
  warnings: string[]
  canAdopt: boolean
}
export interface TaskRuntimeGroupNode extends TaskRuntimeGroupRule {
  id: string
  name: string
  recommended: boolean
  reasons: string[]
  ports: number[]
  originalPorts?: number[]
  listenHost?: PortRewrite['host']
  vitePort?: number
  probePort?: number
  probeProtocol?: 'http' | 'https' | 'tcp'
  canChangePorts?: boolean
  conflicts: number[]
  state: 'idle' | 'manual' | 'waiting' | 'starting' | 'running' | 'ready' | 'failed' | 'blocked' | 'unknown'
  readiness: ApplicationReadinessState['state']
  problem?: string
  runId?: string
  referenceId?: string
  page?: string
  route: 'unknown' | 'confirmed' | 'mismatch'
  routeAt?: number
  routeTrace?: RouteTrace
}

export function portRuleProblem(node: TaskRuntimeGroupNode, rule: PortRewrite): string | undefined {
  const ports = node.originalPorts ?? node.ports
  if (!node.listenHost || node.probePort !== rule.probe || rule.listen.length !== ports.length ||
      !ports.every(port => rule.listen.some(item => item.port === port))) return '请核对应用的监听端口和就绪探针。'
  const vite = rule.listen.find(item => item.key === '--port')
  if (vite?.port !== node.vitePort || vite && rule.hostKey) return '请核对 Vite 的 --port 和 --host 参数。'
  if (!vite && !rule.hostKey && node.listenHost !== rule.host) return '更换监听地址需要指定主机变量。'
  if (rule.entry && !rule.entryProtocol && (node.probeProtocol === 'tcp' || rule.entry !== rule.probe)) {
    return '请指定页面入口协议。'
  }
  if (rule.entry === rule.probe && rule.entryProtocol && node.probeProtocol !== 'tcp' &&
      node.probeProtocol !== rule.entryProtocol) return '同一端口的页面和 HTTP 探针需要使用相同协议。'
}

export function canChangeGroupPorts(nodes: TaskRuntimeGroupNode[]): boolean {
  return nodes.length > 0 && nodes.every(node => {
    const rule = node.portRewrite
    return !!node.canChangePorts && !!rule && !node.manual && !node.runId && !node.originalPorts &&
      node.dependsOn.every(id => rule.urls.some(url => url.target === id)) &&
      rule.urls.every(url => nodes.some(target => target.id === url.target && target.ports.includes(url.port)))
  })
}
export interface TaskRuntimeGroupPlan {
  routeChallenge?: RouteChallenge
  sessionId: string
  revision: string
  rules: TaskRuntimeGroupRule[]
  nodes: TaskRuntimeGroupNode[]
  /** Ordered node IDs. Selection is exact, an omitted dependency needs manual verification. */
  order: string[]
  selected: string[]
  problems: string[]
  busy: boolean
  queued: boolean
  template?: TaskRuntimeTemplatePreview
  templateDigest?: string
  delivery?: DeliveryRules
}
export type TaskRuntimeGroupResult = ({ ok: true } & TaskRuntimeGroupPlan) | ApplicationFailure
export interface TaskRuntimeGroupApi {
  appRuntimeTaskGroup(input: TaskRuntimeGroupRequest): Promise<TaskRuntimeGroupResult>
}

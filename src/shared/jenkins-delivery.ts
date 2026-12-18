import { z } from 'zod'
import { externalHttpUrl } from './external-url'
import { launchMemberSchema } from './task-launch-branches'

export const JENKINS_DELIVERY_DAEMON = {
  read: 'jenkins.workspace.deliveryRead',
  trigger: 'jenkins.workspace.deliveryTrigger',
} as const

const label = z.string().min(1).max(255).regex(/^[^\p{Cc}]+$/u)
const path = label.refine(value => value.split('/').every(part =>
  part && part.trim() === part && part !== '.' && part !== '..' && !/[\\%?#:]/.test(part)))
export const jenkinsRepositorySchema = z.string().max(1024).refine(value => {
  const [authority, ...segments] = value.split('/')
  const [host, port, extra] = authority.split(':')
  if (extra !== undefined || host.length > 253 || host.split('.').some(part =>
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))) return false
  if (port !== undefined && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)) return false
  return URL.parse(`https://${host}`)?.hostname === host.toLowerCase() &&
    segments.length >= 2 && !/\.git$/i.test(value) &&
    segments.every(part => /^[\p{L}\p{N}_.-]+$/u.test(part) && part !== '.' && part !== '..')
}, '请填写 host[:port]/group/project 格式的仓库地址，去掉协议和 .git。')
const parameter = z.string().regex(/^[A-Za-z_][A-Za-z_0-9]{0,79}$/)
  .refine(name => !/^(?:__proto__|constructor|prototype|token|cause|delay|json|submit|jenkins_.*|build_number)$/i.test(name)
    && !/(password|credential|secret|token|api_?key|private_?key)/i.test(name))
const environment = z.string().regex(/^[\p{L}\p{N}_.-]{1,80}$/u)
const number = z.number().int().positive().safe()
const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
const url = z.string().max(2048).refine(value => !!externalHttpUrl(value) && !/[?#]/.test(value))

/** Project binding.scope. Job is the Jenkins fullName, e.g. team/service.
 * Omit shaParameter for read-only jobs. Omit environmentParameter only for a
 * job dedicated to one environment. Fixed parameters are public project data.
 * Honsky validation uses VALIDATION_SHA, branch, {VALIDATE_ONLY:'true', project:'service|port'}.
 * Honsky frontend uses read-only .release-reports/release-summary.json. */
export const jenkinsBindingSchema = z.strictObject({
  repository: jenkinsRepositorySchema,
  job: path,
  mode: z.enum(['build', 'deploy']),
  environment,
  shaParameter: parameter.optional(),
  environmentParameter: parameter.optional(),
  branchParameter: parameter.optional(),
  /** Optional string parameter receiving the native command UUID for queue recovery. */
  commandParameter: parameter.optional(),
  parameters: z.record(parameter, z.string().max(500).regex(/^[^\p{Cc}]*$/u)).optional(),
  receiptArtifact: path.optional(),
}).refine(binding => {
  const keys = [binding.shaParameter, binding.environmentParameter, binding.branchParameter, binding.commandParameter,
    ...Object.keys(binding.parameters ?? {})].filter(Boolean)
  return keys.length <= 32 && new Set(keys.map(key => key?.toLowerCase())).size === keys.length
}, 'Jenkins 参数名称重复或数量超过 32 个。')
export type JenkinsBinding = z.infer<typeof jenkinsBindingSchema>

export function parseJenkinsBinding(scope: string): JenkinsBinding | null {
  if (scope.length > 4000) return null
  try { return jenkinsBindingSchema.parse(JSON.parse(scope)) } catch { return null }
}

export function formatJenkinsBinding(binding: JenkinsBinding): string {
  return z.string().max(4000).parse(JSON.stringify(jenkinsBindingSchema.parse(binding)))
}

// Native-only. Resolve all parameter names and values from the pinned project binding.
const context = z.strictObject({
  expectedRoot: z.string().min(1).max(4096),
  connectionId: label, connectionRevision: number, bindingId: label, bindingRevision: number,
  instanceId: z.string().min(1).max(4096), repository: jenkinsRepositorySchema,
  branch: launchMemberSchema.shape.targetBranch.unwrap(), sha, environment,
})
export const jenkinsDeliveryReadSchema = context.extend({
  action: z.literal('read'), queueId: number.optional(), buildNumber: number.optional(),
  /** Supply the original trigger command when reconciling a pending task. */
  commandId: z.string().uuid().optional(),
})
export const jenkinsDeliveryTriggerSchema = context.extend({
  action: z.literal('trigger'), commandId: z.string().uuid(),
})
export const jenkinsDeliveryInputSchema = z.discriminatedUnion('action', [
  jenkinsDeliveryReadSchema, jenkinsDeliveryTriggerSchema,
])
export type JenkinsDeliveryInput = z.infer<typeof jenkinsDeliveryInputSchema>

const evidence = {
  id: label, head: sha, state: z.enum(['running', 'passed', 'failed', 'unknown']),
  artifact: label.optional(), url: url.optional(),
}
export const jenkinsDeliveryResultSchema = z.strictObject({
  job: path, url, mode: z.enum(['build', 'deploy']), environment, sha,
  /** Actual checkout when unambiguous, including a build of a different revision. */
  checkoutSha: sha.optional(),
  canTrigger: z.boolean(),
  status: z.enum(['idle', 'queued', 'running', 'passed', 'failed', 'unknown']),
  queueId: number.optional(), buildNumber: number.optional(),
  commandId: z.string().uuid().optional(),
  build: z.strictObject({ ...evidence, job: path }).optional(),
  deployment: z.strictObject({ ...evidence, environment, reachable: z.enum(['confirmed', 'failed', 'unknown']) }).optional(),
  warnings: z.array(z.string().max(500)).max(20),
})
export type JenkinsDeliveryResult = z.infer<typeof jenkinsDeliveryResultSchema>

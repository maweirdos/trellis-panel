import { z } from 'zod'
import { externalHttpUrl } from './external-url'
import { cruxWorkQuerySchema, cruxDevelopmentRefSchema } from './crux-work'
import { applicationIdSchema, applicationInstanceTargetSchema, type ApplicationEnvironmentCheck, type ApplicationFailure, type ApplicationInstanceTarget, type ApplicationRunSnapshot, type ApplicationSummary, type ApplicationTaskServiceUse } from './app-runtime'

export const applicationTaskContextExpectedSchema = cruxDevelopmentRefSchema

export function localTaskPage(app: ApplicationSummary, requireOwned = false): string | null {
  const snapshot = app.run?.snapshot
  if (app.processState !== 'running' || app.readiness.state !== 'ready' ||
      snapshot?.status !== 'known' || snapshot.groupPage === null ||
      (snapshot.groupPage === undefined && snapshot.readiness.kind !== 'http')) return null
  const address = externalHttpUrl(snapshot.groupPage ?? snapshot.readiness.target)
  if (!address) return null
  const url = new URL(address)
  if (!['127.0.0.1', '127.0.0.2', '[::1]', 'localhost'].includes(url.hostname)) return null
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  const host = url.hostname === '[::1]' ? '::1' : url.hostname
  const listener = app.ports.find(item => item.port === port && (host === item.host ||
    host === 'localhost' && ['127.0.0.1', '::1'].includes(item.host) ||
    host.startsWith('127.') && item.host === '0.0.0.0' || host === '::1' && item.host === '::'))
  if ((requireOwned || snapshot.groupPage) && listener?.state !== 'owned') return null
  if (listener?.state === 'external-conflict' || listener?.state === 'available') return null
  return url.origin
}
export const applicationTaskScopeSchema = z.object({ query: cruxWorkQuerySchema, expected: applicationTaskContextExpectedSchema }).strict()
const applicationMemberScopeSchema = z.object({
  sessionId: z.string().min(1).max(256),
  integrationId: z.string().uuid().optional(),
  memberKey: z.string().min(1).max(4096).refine(key => !key.includes('\0'))
}).strict()
function taskRequest<T extends z.ZodRawShape>(fields: T) {
  return z.union([applicationTaskScopeSchema.extend(fields), applicationMemberScopeSchema.extend(fields)])
}
const verification = { appId: applicationIdSchema, expectedRevision: z.string().min(1).max(100), expectedPlanId: z.string().uuid() }
const start = { ...verification, expectedCheckId: z.string().uuid() }
export const applicationTaskPlanRequestSchema = taskRequest({})
export const applicationTaskVerifyRequestSchema = taskRequest(verification)
export const applicationTaskStartRequestSchema = taskRequest(start)
export const applicationTaskReuseRequestSchema = taskRequest({ ...start, target: applicationInstanceTargetSchema })
export const applicationTaskDetachRequestSchema = taskRequest({ referenceId: z.string().uuid() })
export const applicationTaskSleepRequestSchema = applicationMemberScopeSchema.extend({
  referenceIds: z.array(z.string().uuid()).min(1).max(256).optional(),
})
export type ApplicationTaskSleepRequest = z.infer<typeof applicationTaskSleepRequestSchema>
export type ApplicationTaskSleepResult = {
  ok: true
  stopped: string[]
  detached: string[]
  retained: { referenceId: string; reason: string }[]
} | ApplicationFailure
export interface ApplicationSharedService {
  target: ApplicationInstanceTarget
  taskLabel: string
  head: string
  ports: number[]
}
export type ApplicationTaskScope = z.infer<typeof applicationTaskScopeSchema>
export type ApplicationTaskPlanRequest = z.infer<typeof applicationTaskPlanRequestSchema>
export type ApplicationTaskVerifyRequest = z.infer<typeof applicationTaskVerifyRequestSchema>
export type ApplicationTaskStartRequest = z.infer<typeof applicationTaskStartRequestSchema>
export type ApplicationTaskReuseRequest = z.infer<typeof applicationTaskReuseRequestSchema>
export type ApplicationTaskDetachRequest = z.infer<typeof applicationTaskDetachRequestSchema>
export type ApplicationTaskPlan = {
  id: string; app: ApplicationSummary; snapshot: ApplicationRunSnapshot; environment: ApplicationEnvironmentCheck
  canVerify: boolean; canStart: boolean; blockedReason?: string; reusable: ApplicationInstanceTarget[]
  sourceRoot?: string
  instance?: ApplicationInstanceTarget
  shared?: ApplicationSharedService[]
  git: { branch: string | null; head: string | null; dirty: boolean | null }
}
export type ApplicationTaskPlanResult = {
  ok: true
  root: string
  /** Present only after the main process verified the registered integration worktree. */
  integrationId?: string
  taskKey: string
  contextRevision: string
  plans: ApplicationTaskPlan[]
  references: ApplicationTaskServiceUse[]
  referencesPartial?: boolean
} | ApplicationFailure
export type ApplicationTaskUseResult = { ok: true; reference: ApplicationTaskServiceUse; detached?: boolean; app?: ApplicationSummary } | ApplicationFailure
export interface ApplicationTaskRuntimeApi {
  appRuntimeTaskPlan(input: ApplicationTaskPlanRequest): Promise<ApplicationTaskPlanResult>
  appRuntimeTaskVerify(input: ApplicationTaskVerifyRequest): Promise<ApplicationTaskPlanResult>
  appRuntimeTaskStart(input: ApplicationTaskStartRequest): Promise<ApplicationTaskUseResult>
  appRuntimeTaskReuse(input: ApplicationTaskReuseRequest): Promise<ApplicationTaskUseResult>
  appRuntimeTaskDetach(input: ApplicationTaskDetachRequest): Promise<ApplicationTaskUseResult>
  appRuntimeTaskSleep(input: ApplicationTaskSleepRequest): Promise<ApplicationTaskSleepResult>
}

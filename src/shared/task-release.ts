import { z } from 'zod'
import { externalHttpUrl } from './external-url'
import { jenkinsDeliveryResultSchema, type JenkinsBinding } from './jenkins-delivery'
import type { CodeDeliveryRecord } from './task-code-delivery'
import type { TaskExecutionSession } from './task-execution-session'

const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
const label = z.string().trim().min(1).max(255).refine(value => !/\p{Cc}/u.test(value))
const url = z.string().trim().max(2048).refine(value => !!externalHttpUrl(value) && !/[?#]/.test(value))
const state = z.enum(['running', 'passed', 'failed', 'unknown'])
export const deliveryRulesSchema = z.array(z.strictObject({
  memberKey: z.string().min(1).max(4096).refine(key => key === '.' ||
    key.split('/').every(segment => /^[\p{L}\p{N}_.@-]+$/u.test(segment) && segment !== '.' && segment !== '..')),
  mode: z.enum(['direct', 'review']),
  /** Omit for an accessible preview of the pushed revision. */
  environment: z.string().trim().regex(/^[\p{L}\p{N}_.-]{1,80}$/u).optional(),
})).min(1).max(25).refine(rows => new Set(rows.map(row => row.memberKey)).size === rows.length)
export type DeliveryRules = z.infer<typeof deliveryRulesSchema>
const binding = z.strictObject({
  bindingId: label, bindingRevision: z.number().int().positive(),
  connectionId: label, connectionRevision: z.number().int().positive(),
})
export const buildEvidenceSchema = z.strictObject({
  job: label, id: label, head: sha, state, url: url.optional(), artifact: label.optional(),
})
export const deploymentEvidenceSchema = z.strictObject({
  id: label, environment: label, head: sha, state, artifact: label.optional(),
  url: url.optional(), reachable: z.enum(['confirmed', 'failed', 'unknown']),
})
const review = z.strictObject({
  url, iid: z.number().int().positive().safe(), state: z.enum(['open', 'closed', 'merged', 'locked']), head: sha, mergedHead: sha.optional(),
  approval: z.enum(['approved', 'pending', 'unknown']), checks: state,
})
const context = { sessionId: label, pushId: z.string().uuid() }
const observed = {
  build: buildEvidenceSchema.optional(), deployment: deploymentEvidenceSchema.optional(),
}
export const taskReleaseRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...context, action: z.literal('connections') }),
  z.strictObject({ ...context, action: z.literal('record'), build: buildEvidenceSchema,
    deployment: deploymentEvidenceSchema.optional(), previousId: z.string().uuid().nullable() }),
  z.strictObject({ ...context, action: z.literal('refresh'), binding,
    environment: label.optional(), pipelineId: z.string().regex(/^[1-9]\d{0,19}$/).optional() }),
  z.strictObject({ ...context, action: z.literal('create'), binding, title: label }),
  z.strictObject({ ...context, action: z.literal('jenkinsRead'), binding,
    buildNumber: z.number().int().positive().safe().optional() }),
  z.strictObject({ ...context, action: z.literal('jenkinsTrigger'), binding, previousId: z.string().uuid() }),
])
export const taskReleaseRecordSchema = z.strictObject({
  id: z.string().uuid(), pushId: context.pushId, at: z.string().datetime(),
  source: z.enum(['manual', 'gitlab', 'jenkins']), binding: binding.optional(),
  jenkins: jenkinsDeliveryResultSchema.optional(),
  jenkinsBranch: z.string().min(1).max(1024).optional(),
  projectId: z.string().regex(/^[1-9]\d{0,19}$/).optional(), canCreate: z.boolean().optional(),
  targetHead: sha.optional(),
  review: review.optional(), ...observed,
  /** A source SHA alone cannot identify the tree that a merge queue built. */
  equivalentMerge: z.boolean().optional(),
  commandId: z.string().uuid().optional(), pending: z.boolean().optional(),
})
export type TaskReleaseRecord = z.infer<typeof taskReleaseRecordSchema>
export type TaskReleaseRequest = z.infer<typeof taskReleaseRequestSchema>
export type ReleaseBinding = z.infer<typeof binding>
export function sameBinding(a: ReleaseBinding, b?: ReleaseBinding): boolean {
  return a.bindingId === b?.bindingId && a.bindingRevision === b.bindingRevision &&
    a.connectionId === b.connectionId && a.connectionRevision === b.connectionRevision
}
export interface ReleaseConnection {
  name: string
  binding: ReleaseBinding
  label?: string
  accountName?: string
}
export interface TaskReleaseResult {
  connections?: ReleaseConnection[]
  jenkins?: (ReleaseConnection & Pick<JenkinsBinding, 'job' | 'mode' | 'environment'> & { readOnly: boolean })[]
  record?: TaskReleaseRecord
}

export function pendingPlatformRecords(history: TaskReleaseRecord[]) {
  const latest = new Map<string, TaskReleaseRecord>()
  for (const record of history) {
    if (record.source === 'manual') continue
    const binding = record.source === 'jenkins' ? record.binding?.bindingId : 'gitlab'
    latest.set(JSON.stringify([record.pushId, record.source, binding]), record)
  }
  return [...latest.values()].filter(row => row.pending)
}

export function unresolvedReleases(session: TaskExecutionSession): CodeDeliveryRecord[] {
  const pending = new Set(pendingPlatformRecords(session.releaseHistory ?? []).map(row => row.pushId))
  return session.codeDelivery?.records.filter(row => row.action === 'push' && row.status === 'succeeded' && pending.has(row.id)) ?? []
}

export function currentPush(
  session: TaskExecutionSession, key: string, target: string, versionId = session.externalRef?.selectedFixVersionId,
): CodeDeliveryRecord | undefined {
  const latest = session.codeDelivery?.records.slice().reverse().find(row => row.turnId === session.turnDelivery?.commandId &&
    (row.versionId ?? session.externalRef?.selectedFixVersionId) === versionId && row.key === key &&
    ['push', 'commit', 'integrate'].includes(row.action) && row.status !== 'failed')
  return latest?.action === 'push' && latest.status === 'succeeded' && latest.head && latest.target === target ? latest : undefined
}

export function releaseStatus(push: CodeDeliveryRecord, record?: TaskReleaseRecord, requiredEnvironment?: string) {
  const blocked = (message: string) => ({ message, ready: false })
  if (!record || record.pushId !== push.id) return blocked('待关联构建')
  const { build, deployment, review } = record
  if (record.pending) {
    if (record.jenkins?.status === 'queued') return blocked('Jenkins 排队中')
    if (record.jenkins?.status === 'running') return blocked('Jenkins 执行中')
    return blocked(record.source === 'jenkins' ? '构建请求待核对' : '审核请求待核对')
  }
  if (review && review.head !== push.head) return blocked('审核源提交已变化')
  if (review?.state === 'closed') return blocked('审核已关闭')
  const merged = review?.state === 'merged'
  if (requiredEnvironment && push.mode === 'review' && !merged) return blocked('等待平台合入')
  if (merged && !record.equivalentMerge) return blocked('合入结果待复验')
  const expected = merged ? review.mergedHead : push.head
  if (record.jenkins?.status === 'failed') return blocked('Jenkins 作业失败')
  if (!build) return blocked('待关联构建')
  if (!expected || build.head !== expected) return blocked('构建提交不一致')
  if (build.state !== 'passed') return blocked(build.state === 'failed' ? '构建失败' : '构建待核对')
  if (!deployment) return blocked('已构建，待部署')
  if (deployment.head !== expected) return blocked('部署提交不一致')
  if (deployment.state !== 'passed') return blocked(deployment.state === 'failed' ? '部署失败' : '部署待核对')
  if (!build.artifact || !deployment.artifact) return blocked('产物待核对')
  if (build.artifact !== deployment.artifact) return blocked('部署产物不一致')
  if (requiredEnvironment && deployment.environment !== requiredEnvironment) return blocked(`待部署到 ${requiredEnvironment}`)
  if (deployment.reachable === 'failed') return blocked('测试入口不可用')
  if (!deployment.url || deployment.reachable !== 'confirmed') return blocked('测试入口待核对')
  return { message: `${deployment.environment} 可访问`, ready: true }
}

export function deliveryTargets(session: TaskExecutionSession) {
  const ref = session.externalRef
  return [
    { versionId: ref?.selectedFixVersionId, branches: session.workspace.targetBranches },
    ...ref?.additionalFixTargets?.map(item => ({ versionId: item.versionId, branches: item.targetBranches })) ?? [],
  ]
}

export function requiredDeliveries(session: TaskExecutionSession) {
  const rules = session.deliveryRules ?? []
  return deliveryTargets(session).flatMap(({ versionId, branches }, index) => rules.flatMap(rule => {
    const key = rule.memberKey
    if (index && key === '.' && branches && !Object.hasOwn(branches, key)) return []
    const target = branches && Object.hasOwn(branches, key) ? branches[key] : undefined
    return [{ key, versionId, target, rule }]
  }))
}

export function deliveryRequirements(session?: TaskExecutionSession) {
  if (!session?.deliveryRules?.length) return []
  const ref = session.externalRef
  const records = session.codeDelivery?.records.slice().reverse() ?? []
  const history = session.releaseHistory?.slice().reverse() ?? []
  const unresolved = new Set(unresolvedReleases(session).map(row => row.id))
  return requiredDeliveries(session).map(({ key, versionId, target: branch, rule }) => {
    const push = records.find(item => item.action === 'push' && item.key === key &&
      (item.versionId ?? ref?.selectedFixVersionId) === versionId && item.turnId === session.turnDelivery?.commandId &&
      item.status === 'succeeded')
    const target = branch ?? push?.target
    const label = [key === '.' ? session.workspace.repoName : key, target ?? ref?.fixVersionDetails?.find(item => item.id === versionId)?.name]
      .filter(Boolean).join(' · ')
    if (!push || !target || currentPush(session, key, target, versionId)?.id !== push.id || push.mode !== rule.mode) {
      return { label, ready: false, message: rule.mode === 'review' ? '待推送审核分支' : '待推送目标分支' }
    }
    if (unresolved.has(push.id)) return { label, ready: false, message: '平台操作待核对' }
    return { label, ...releaseStatus(push, history.find(row => row.pushId === push.id), rule.environment) }
  })
}

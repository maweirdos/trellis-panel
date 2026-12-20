import { z } from 'zod'
import {
  EXTERNAL_WORK_LIMITS, type ExternalWorkAction, type ExternalWorkApi, type ExternalWorkItemDetail,
  type ExternalWorkItemRef, type ExternalWorkScope,
} from '@shared/external-work'
import { deliveryExpectation, deliveryExpectationSchema, deliveryHistorySchema } from '@shared/external-work/delivery'
import type { CodeDeliveryRecord } from '@shared/task-code-delivery'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { currentPush, deliveryRequirements, deliveryTargets, releaseStatus, requiredDeliveries, unresolvedReleases } from '@shared/task-release'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const memberKey = z.string().min(1).refine(value => value === '.' ||
  value.split('/').every(part => part && part !== '..' && part !== '.' && !/[:\\?#\p{Cc}]/u.test(part)))
const commitSchema = z.strictObject({
  key: memberKey,
  branch: z.string().min(1), target: z.string().min(1), head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  action: z.enum(['commit', 'integrate', 'push']), external: z.boolean().optional(),
}).refine(row => [row.key, row.branch, row.target].every(value => !/^[\\/]|[:\\?#\p{Cc}]/u.test(value)))
export type DeliveryCommit = z.infer<typeof commitSchema>

function chronological(session?: TaskExecutionSession): CodeDeliveryRecord[] {
  if (!session?.codeDelivery) return []
  const targets = deliveryTargets(session)
  return session.codeDelivery.records.filter(record => record.turnId === session.turnDelivery?.commandId)
    .map(record => record.versionId ? record : { ...record, versionId: session.externalRef?.selectedFixVersionId })
    .filter(record => targets.some(target => target.versionId === record.versionId))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}

function destination(row: Pick<CodeDeliveryRecord, 'key' | 'versionId'>): string {
  return JSON.stringify([row.key, row.versionId])
}

export function deliveryCommits(session?: TaskExecutionSession): DeliveryCommit[] {
  const byMember = new Map<string, DeliveryCommit>()
  for (const row of chronological(session)) {
    if (row.status !== 'succeeded') continue
    const { key, action, branch, head, target, external } = row
    const parsed = commitSchema.safeParse({ key, action, branch, head, target: target || branch, external })
    if (parsed.success) byMember.set(destination(row), parsed.data)
  }
  return Array.from(byMember.values())
}

const checkSchema = z.strictObject({
  key: memberKey, head: commitSchema.shape.head,
  target: commitSchema.shape.target.optional(),
  at: z.string().datetime(), result: z.enum(['passed', 'failed']), route: z.enum(['confirmed', 'unneeded', 'unknown']),
})
type DeliveryCheck = z.infer<typeof checkSchema>

function verificationStart(session: TaskExecutionSession, after: number): number {
  const turn = session.turnDelivery
  if (session.intent !== 'implement' || !['completed', 'awaiting_review'].includes(session.status) ||
      session.activeRunId || turn && (turn.state !== 'delivered' || turn.continuityLost)) return Infinity
  let start = Math.max(after, Date.parse(session.finishedAt ?? session.createdAt),
    session.delivery?.adoptedAt ? Date.parse(session.delivery.adoptedAt) : 0)
  for (const adoption of session.adoptionRecords ?? []) {
    if (adoption.state === 'pending') return Infinity
    if (adoption.state === 'applied') start = Math.max(start, Date.parse(adoption.at))
  }
  return start
}

/** A push can retain a check only for the same copy, code tree and destination. */
function sameRevision(check: CodeDeliveryRecord, row: CodeDeliveryRecord): boolean {
  return check.head === row.head && check.tree === row.tree && check.branch === row.branch &&
    check.location === row.location && check.integrationId === row.integrationId && check.target === row.target &&
    check.mode === row.mode && check.remoteIdentity === row.remoteIdentity && check.targetHead === row.targetHead
}

function currentChecks(session: TaskExecutionSession, records: CodeDeliveryRecord[], after: number) {
  const targets = deliveryTargets(session)
  const verified = new Map<string, CodeDeliveryRecord>()
  for (const row of records) {
    const id = destination(row)
    if (row.action === 'verify') {
      verified.delete(id)
      const branches = targets.find(target => target.versionId === row.versionId)?.branches
      const branch = branches && Object.hasOwn(branches, row.key) ? branches[row.key] : undefined
      const rule = session.deliveryRules?.find(rule => rule.memberKey === row.key)
      if (row.status === 'succeeded' && row.head && row.evidence && row.verification && Date.parse(row.at) > after &&
          (!branch || branch === row.target) && (!rule || rule.mode === row.mode)) verified.set(id, row)
      continue
    }
    const check = verified.get(id)
    if (!check || row.status === 'failed' || row.action === 'release') continue
    if (row.status !== 'succeeded' || !['push', 'review'].includes(row.action) || !sameRevision(check, row)) verified.delete(id)
  }
  return verified
}

export function deliveryChecks(session?: TaskExecutionSession, after = 0): (DeliveryCheck & { note: string })[] {
  if (!session) return []
  const verified = currentChecks(session, chronological(session), verificationStart(session, after))
  return Array.from(verified.values()).flatMap(row => {
    if (!row.verification || row.verification.result === 'passed' && row.verification.route === 'unknown') return []
    const { result, route, note } = row.verification
    const parsed = checkSchema.safeParse({ key: row.key, head: row.head, at: row.at, result, route,
      ...(session?.externalRef?.additionalFixTargets?.length && { target: row.target }) })
    return parsed.success ? [{ ...parsed.data, note }] : []
  })
}

function verificationEvidence(session: TaskExecutionSession, after: number) {
  const start = verificationStart(session, after)
  const records = chronological(session)
  const verified = currentChecks(session, records, start)
  const required = new Set(requiredDeliveries(session).map(destination))
  for (const target of session.externalRef?.additionalFixTargets ?? []) {
    for (const key of Object.keys(target.targetBranches)) required.add(destination({ key, versionId: target.versionId }))
  }
  // Command and manual checks predate per-turn IDs. Only consider observations
  // made after settlement, adoption, returns and the last change of code.
  let since = session.finishedAt ? start : Infinity
  for (const row of records) {
    if (row.action === 'release' || row.action === 'review') continue
    required.add(destination(row))
    if (row.action !== 'verify' && row.status !== 'failed') since = Math.max(since, Date.parse(row.at))
  }
  const checks = session.delivery?.checks.filter(check => Date.parse(check.ranAt) > since) ?? []
  const latest = session.verifications?.at(-1)
  const manual = latest && Date.parse(latest.observedAt) > since && Date.parse(latest.recordedAt) >= Date.parse(latest.observedAt)
    ? latest : undefined
  return { checks, manual, verified, required }
}

export function externalVerification(session: TaskExecutionSession, after = 0): 'pending' | 'failed' | 'passed' {
  const { checks, manual, verified, required } = verificationEvidence(session, after)
  if (checks.some(check => !check.passed || check.exitCode !== 0) || manual?.result === 'failed') return 'failed'
  for (const row of verified.values()) {
    if (row.verification?.result === 'failed') return 'failed'
    if (row.verification?.route !== 'unknown') required.delete(destination(row))
  }
  if (required.size || manual?.route === 'unknown' || manual && !manual.members.length) return 'pending'
  // Child checks run independently when the root has no project check command.
  // A successful check in one child cannot stand in for an unchecked sibling.
  if (checks.length && checks.every(check => check.command?.startsWith('['))) {
    const adopted = new Map(session.adoptionRecords?.map(record => [record.key, record.state]))
    const covered = new Set(manual?.members.map(member => member.key))
    for (const row of verified.values()) covered.add(row.key)
    for (const child of session.workspace.childWorktrees ?? []) {
      const key = child.relPath
      const changed = adopted.get(key) === 'applied' || session.delivery?.files?.some(file => file.path.startsWith(`${key}/`))
      if (changed && !covered.has(key) && !checks.some(check => check.command.startsWith(`[${key}] `))) return 'pending'
    }
  }
  return verified.size || checks.length || manual?.members.length ? 'passed' : 'pending'
}

export function manualVerificationRevision(session: TaskExecutionSession, after: number): string | undefined {
  return verificationEvidence(session, after).manual?.revision
}

export function isHandoff(action: ExternalWorkAction | null): boolean {
  return !!action && (action.semantic === 'deliver' || action.targetCategory === 'review' || action.targetCategory === 'done')
}

export function deliveryBlocker(action: ExternalWorkAction | null, session?: TaskExecutionSession, after = 0): string | undefined {
  if (!session || !isHandoff(action)) return
  if (externalVerification(session, after) !== 'passed') return '请先验证本轮交付版本。'
  const missing = deliveryRequirements(session).find(item => !item.ready)
  if (missing) return `${missing.label} · ${missing.message}`
}

export function describeChecks(checks: DeliveryCheck[]): string {
  const routes = { confirmed: '去向已核对', unknown: '去向待核对', unneeded: '无需核对去向' }
  return checks.map(row => `${row.key === '.' ? '主仓' : row.key} ${row.target ? `${row.target} ` : ''}${row.head.slice(0, 12)} · ${new Date(row.at).toLocaleString('zh-CN')} · ${row.result === 'passed' ? '通过' : '未通过'} · ${routes[row.route]}`).join('\n')
}

export function describeCommits(commits: DeliveryCommit[]): string {
  const labels = { commit: '提交', integrate: '合入', push: '推送' }
  return commits.map(row => `${row.key === '.' ? '主仓' : row.key} · ${row.external ? '远端已包含' : labels[row.action]} ${row.branch}${row.target !== row.branch ? ` → ${row.target}` : ''} ${row.head.slice(0, 12)}`).join('\n')
}

export function deploymentLinks(session?: TaskExecutionSession): { target: string; url: string; id: string }[] {
  if (!session?.releaseHistory?.length) return []
  const links = new Map<string, { target: string; url: string; id: string }>()
  const unresolved = new Set(unresolvedReleases(session).map(row => row.id))
  for (const record of session.releaseHistory) {
    if (unresolved.has(record.pushId)) continue
    const push = session.codeDelivery?.records.find(item => item.id === record.pushId)
    if (!push || currentPush(session, push.key, push.target, push.versionId)?.id !== record.pushId) continue
    links.delete(record.pushId)
    const rule = session.deliveryRules?.find(item => item.memberKey === push.key)
    if (record.deployment?.url && (!rule || rule.mode === push.mode) && releaseStatus(push, record, rule?.environment).ready) {
      const target = `${push.key === '.' ? '主仓' : push.key} · ${push.target} · ${record.deployment.environment}`
      links.set(record.pushId, { target, url: record.deployment.url, id: record.id })
    }
  }
  return [...links.values()]
}

export function deliveryComment(summary: string, deployment: string, verification: string): string {
  const link = deployment.trim()
  if (link) {
    let url: URL | undefined
    try { url = new URL(link) } catch { /* report below */ }
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || /\s/.test(link)) {
      throw new Error('请填写不带凭据、参数或片段的 HTTP(S) 地址。')
    }
  }
  const comment = [summary.trim(), link && `部署链接：${link}`, verification.trim() && `开发自测：${verification.trim()}`].filter(Boolean).join('\n')
  if (comment.length > EXTERNAL_WORK_LIMITS.maxCommentChars) throw new Error('评论过长，请缩短说明。')
  return comment
}

const receiptSchema = z.strictObject({
  commandId: z.string().uuid(), revision: z.number().int().positive(), actionId: z.string().min(1),
  target: z.string().min(1), delivery: z.boolean(), expected: deliveryExpectationSchema,
  at: z.number(), localTask: digest.optional(), workspace: digest, sessionId: z.string().optional(),
  commits: z.array(commitSchema), checks: z.array(checkSchema),
  formal: z.strictObject({ baselineId: z.string(), deliveryId: z.string().optional(), revision: z.number() }).optional(),
  commentDigest: digest.optional(), priorTransitions: z.array(z.string()), priorComments: z.array(z.string()),
  transitioned: z.boolean(), commented: z.boolean(), state: z.enum(['pending', 'unknown', 'sync', 'done', 'rejected']),
})
export type DeliveryReceipt = z.infer<typeof receiptSchema>

export async function fingerprint(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function deliveryKey(ref: ExternalWorkItemRef): Promise<string> {
  const identity = JSON.stringify([ref.providerId, ref.connectionId, ref.instanceId, ref.remoteId])
  return `crux.external.delivery.v1.${await fingerprint(identity)}`
}

export function readReceipts(key: string): DeliveryReceipt[] {
  try {
    const raw = localStorage.getItem(key)
    return raw === null ? [] : z.array(receiptSchema).parse(JSON.parse(raw))
  } catch {
    throw new Error('无法读取本机提测记录，请先核对原工单。')
  }
}

export function needsRecovery(row?: DeliveryReceipt): boolean {
  return Boolean(row && row.state !== 'done' && row.state !== 'rejected')
}

function save(key: string, receipt: DeliveryReceipt): void {
  const rows = readReceipts(key)
  const last = rows.at(-1)
  if (last?.commandId === receipt.commandId && needsRecovery(last)) rows.pop()
  else if (needsRecovery(last) || receipt.state !== 'pending') throw new Error('本机记录已变化，请重新核对。')
  try {
    rows.push(receiptSchema.parse(receipt))
    localStorage.setItem(key, JSON.stringify(rows))
  } catch {
    throw new Error('无法保存本机回执，请先核对原工单。')
  }
}

interface DeliveryOperation {
  client: Pick<ExternalWorkApi, 'getItem' | 'executeAction'>
  scope: ExternalWorkScope
  detail: ExternalWorkItemDetail
  workspace: string
  localTask?: string
  formal?: DeliveryReceipt['formal']
  current: () => boolean
  sync: (detail: ExternalWorkItemDetail, receipt: DeliveryReceipt) => Promise<void>
  submit?: { action: ExternalWorkAction; comment: string; session?: TaskExecutionSession; after?: number; authorize: () => Promise<void> }
}

async function readIssue({ client, scope, detail }: DeliveryOperation): Promise<ExternalWorkItemDetail> {
  const { remoteId, displayKey } = detail.item.ref
  const result = await client.getItem({ ...scope, remoteId, displayKey, deliveryHistory: true })
  if (!result.ok) throw new Error(result.error)
  const ref = result.data.item.ref
  if (ref.remoteId !== remoteId || ref.displayKey !== displayKey || ref.providerId !== scope.providerId ||
      ref.connectionId !== scope.connectionId || ref.instanceId !== scope.instanceId ||
      ref.connectionRevision !== scope.connectionRevision || result.data.item.projectId !== detail.item.projectId) {
    throw new Error('工单来源已变化，请重新打开。')
  }
  return result.data
}

async function send(key: string, operation: DeliveryOperation, submit: NonNullable<DeliveryOperation['submit']>): Promise<DeliveryReceipt> {
  const { detail, scope, client, localTask, workspace, formal } = operation
  const { action, comment, session } = submit
  const { remoteId, displayKey } = detail.item.ref
  const expected = deliveryExpectation(detail.item)
  const before = await readIssue(operation)
  const selected = before.actions.find(row => row.id === action.id)
  if (!action.targetStatusName || selected?.targetStatusName !== action.targetStatusName || selected.name !== action.name || selected.requiredFields.length ||
      selected.semantic !== action.semantic || selected.targetCategory !== action.targetCategory ||
      selected.requiresComment !== action.requiresComment || JSON.stringify(deliveryExpectation(before.item)) !== JSON.stringify(expected)) {
    throw new Error('工单或修复版本已变化，请刷新后核对。')
  }
  if (action.requiresComment && !comment) throw new Error('请填写评论。')
  const delivery = selected.semantic === 'deliver' || selected.targetCategory === 'review'
  const history = deliveryHistorySchema.parse(before.providerDetail.deliveryHistory)
  const after = Math.max(submit.after ?? 0, ...history.transitions.filter(row => row.returned).map(row => row.at))
  const blocker = deliveryBlocker(selected, session, after)
  if (blocker) throw new Error(blocker)
  if (isHandoff(selected) && session?.externalRef) {
    const saved = session.externalRef
    if (saved.connectionRevision !== scope.connectionRevision || saved.connectionId !== scope.connectionId ||
        saved.providerId !== scope.providerId || saved.instanceId !== scope.instanceId || saved.remoteId !== remoteId ||
        (saved.projectId ?? '') !== expected.projectId) throw new Error('开发会话来源已变化，请重新选择。')
    for (const { versionId } of deliveryTargets(session)) {
      if (!versionId) continue
      const original = saved.fixVersionDetails?.find(version => version.id === versionId)
      const live = expected.versions.filter(version => version.id === versionId)
      if (live.length !== 1 || live[0].archived || original && original.name !== live[0].name) {
        throw new Error('会话的修复版本已变化，请核对原工单。')
      }
    }
  }
  const commandId = crypto.randomUUID()
  const receipt: DeliveryReceipt = {
    commandId, workspace, localTask, formal, sessionId: session?.id, revision: scope.connectionRevision, expected,
    actionId: action.id, target: action.targetStatusName, delivery,
    commits: deliveryCommits(session),
    checks: deliveryChecks(session, after).map(({ key, head, at, result, route, target }) => ({ key, head, at, result, route, target })),
    commentDigest: comment ? await fingerprint(comment.trim().replace(/\r\n?/g, '\n')) : undefined,
    priorTransitions: history.transitions.map(row => row.id), priorComments: history.comments.map(row => row.id),
    at: Date.now(), transitioned: false, commented: false, state: 'pending',
  }
  await submit.authorize()
  if (!operation.current()) throw new Error('任务已变化，请重新打开。')
  save(key, receipt)
  const result = await client.executeAction({ ...scope, remoteId, displayKey, actionId: action.id,
    expectedStatusName: receipt.target, expectedIssue: expected, comment: comment || undefined, commandId }).catch(() => null)
  if (result && !result.ok && ['E_INVALID_ARG', 'E_DENIED', 'E_CONFLICT'].includes(result.code)) {
    save(key, { ...receipt, state: 'rejected' })
    throw new Error(result.error)
  }
  if (result?.ok) {
    receipt.transitioned = result.data.verified === 're-read' && result.data.currentStatusName === receipt.target
    receipt.commented = result.data.commentPosted
  }
  receipt.state = receipt.transitioned && (!comment || receipt.commented) ? 'sync' : 'unknown'
  save(key, receipt)
  return receipt
}

/** A recovery only reads the remote issue. Never replay a transition or comment on a lost response. */
export async function runDelivery(operation: DeliveryOperation): Promise<void> {
  const key = await deliveryKey(operation.detail.item.ref)
  const run = async (): Promise<void> => {
    const last = readReceipts(key).at(-1)
    if (operation.submit && needsRecovery(last)) throw new Error('请先核对上次回写。')
    const row = operation.submit ? await send(key, operation, operation.submit) : last
    if (!row || !needsRecovery(row)) throw new Error('本次回写已处理。')
    if (operation.scope.connectionRevision !== row.revision || row.workspace !== operation.workspace ||
        row.expected.projectId !== operation.detail.item.projectId) throw new Error('请在原工作区和连接中核对。')
    const fresh = await readIssue(operation)
    if (row.state !== 'sync') {
      const history = deliveryHistorySchema.parse(fresh.providerDetail.deliveryHistory)
      const since = row.expected.updatedAt ?? row.at
      row.transitioned ||= history.transitions.some(event => event.at >= since && !row.priorTransitions.includes(event.id) &&
        event.from === row.expected.statusId && event.to === row.target)
      row.commented ||= history.comments.some(event => event.at >= since && !row.priorComments.includes(event.id) && event.digest === row.commentDigest)
      row.state = row.transitioned && (!row.commentDigest || row.commented) ? 'sync' : 'unknown'
      save(key, row)
      if (row.state === 'unknown') throw new Error(row.transitioned ? '已流转，评论待核对。' : row.commented ? '评论已写入，流转待核对。' : '远端结果待核对。')
    }
    if (!operation.current() || (row.localTask && row.localTask !== operation.localTask)) throw new Error('请回原任务同步。')
    await operation.sync(fresh, row)
    save(key, { ...row, state: 'done', priorComments: [], priorTransitions: [] })
  }
  if (navigator.locks) return navigator.locks.request(key, { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('此工单正在回写。')
    await run()
  })
  return run()
}

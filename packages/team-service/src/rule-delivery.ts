import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  teamRuleDeliveryHistoryReadSchema, teamRuleDeliveryReceiptSchema, teamRuleDeliveryReviewCommandSchema,
  teamRuleDeliverySyncCommandSchema, teamRuleDeliveryHistorySchema, teamRuleDeliveryReviewSchema,
  type TeamRuleDeliveryHistory, type TeamRuleDeliveryReceipt, type TeamRuleDeliveryReview,
} from '../../../src/shared/team-rule-delivery-history'
import { taskInputCanonical } from '../../../src/shared/team-canonical'
import { teamIdSchema } from '../../../src/shared/team-platform'
import { teamTaskRefSchema, teamTaskIdentity, type TeamExecutionRecord, type TeamTaskRef } from '../../../src/shared/team-task-execution'
import { executionInputDigestText, executionInputSchema, type ExecutionInput, type ExecutionInputResource } from '../../../src/shared/team-execution-input'
import { governanceFail, governanceHash, governanceStored, type GovernanceHost, type TeamGovernance } from './governance'
import { TeamServiceError } from './errors'
import { taskInputBundleDigestText, taskInputBundleSchema } from '../../../src/shared/team-task-inputs'
import { cruxSnapshotSchema } from '../../../src/shared/crux-schema'
import type { StoreActor, StorePrincipal } from './store-types'
import type { TeamTaskExecutions } from './task-executions'

const MAX_DELIVERY_ROWS = 2000
const MAX_REVIEWS_PER_TASK = 1000
const historyHash = (value: unknown): string => createHash('sha256').update(taskInputCanonical(value), 'utf8').digest('hex')
const stored = <T>(schema: z.ZodType<T>, value: string): T => governanceStored(schema, value)
type Attempt = Pick<TeamRuleDeliveryHistory, 'executionId' | 'generation' | 'nodeId' | 'attempt'>
const ruleScope = (item: Attempt & Pick<TeamRuleDeliveryHistory, 'packageId' | 'versionId'>): unknown[] =>
  [item.executionId, item.generation, item.nodeId, item.attempt, item.packageId, item.versionId]
const deliveryId = (item: TeamRuleDeliveryHistory): string => historyHash(ruleScope(item))
const sameTask = (left: TeamTaskRef, right: TeamTaskRef): boolean => teamTaskIdentity(left) === teamTaskIdentity(right)
const evidenceRank = { selected: 0, prepared: 1, admitted: 2, 'not-sent': 3, 'send-entered': 4, unknown: 5, written: 6 } satisfies Record<TeamRuleDeliveryHistory['packet'], number>

function verifySource(host: GovernanceHost, receipt: NonNullable<TeamRuleDeliveryHistory['sourceReceipt']>, resource: ExecutionInputResource): void {
  const { selection, bodyDigest, byteLength } = resource
  const full = receipt.status === 'full', partial = receipt.status === 'partial'
  if (receipt.selectionId !== selection.id || receipt.sourceDigest !== bodyDigest || receipt.sourceBytes !== byteLength
    || selection.required && !full || receipt.deliveredChars > receipt.deliveredBytes
    || full && (receipt.deliveredDigest !== bodyDigest || receipt.deliveredBytes !== byteLength || receipt.reason !== 'selected'
      || selection.delivery === 'omitted' || selection.delivery === 'index-only')
    || partial && (selection.delivery !== 'partial' || !receipt.deliveredDigest || receipt.deliveredBytes === 0
      || receipt.deliveredBytes >= byteLength || receipt.reason !== 'context-budget')
    || !full && !partial && (receipt.deliveredDigest !== null || receipt.deliveredBytes !== 0 || receipt.deliveredChars !== 0)
    || receipt.status === 'omitted' && (selection.delivery !== 'omitted' || receipt.reason !== 'selected')
    || receipt.status === 'index-only' && (selection.delivery === 'omitted'
      || receipt.reason !== (selection.delivery === 'index-only' ? 'selected' : 'context-budget'))
    || receipt.status === 'unavailable' && !['withdrawn', 'unavailable'].includes(receipt.reason)) {
    governanceFail('RULE_DELIVERY_INPUT_CONFLICT', '送达的字节数、摘要或省略原因与原始选择不一致。')
  }
  if (full || partial) {
    const original = host.body(bodyDigest)
    const included = original.subarray(0, receipt.deliveredBytes)
    const text = included.toString('utf8')
    if (original.length !== byteLength || governanceHash(included) !== receipt.deliveredDigest
      || text.length !== receipt.deliveredChars || !Buffer.from(text, 'utf8').equals(included)) {
      governanceFail('RULE_DELIVERY_INPUT_CONFLICT', '送达正文的摘要或字符数与原始版本不一致。')
    }
  }
}

function verifyRoles(host: GovernanceHost, input: ExecutionInput, record: TeamRuleDeliveryHistory): void {
  if (!record.roleReceipts) return
  const node = input.definition.nodes.find(item => item.id === record.nodeId)
  const roles = input.resources.filter(({ selection }) => selection.nodeId === record.nodeId
    && (selection.source.kind === 'agent-instructions' || selection.source.kind === 'skill'))
    .sort((left, right) => left.selection.order - right.selection.order)
  if (node?.kind !== 'agent' || roles.length !== record.roleReceipts.length) {
    governanceFail('RULE_DELIVERY_SCOPE_CONFLICT', '原岗位的指令或技能回执不完整。')
  }
  for (const [index, receipt] of record.roleReceipts.entries()) {
    const resource = roles[index], source = resource.selection.source
    if (!('roleId' in source) || source.roleId !== node.roleId) governanceFail('RULE_DELIVERY_SCOPE_CONFLICT', '技能回执属于其他岗位。')
    verifySource(host, receipt, resource)
  }
}

function packetOf(evidence: TeamRuleDeliveryHistory['evidence']): TeamRuleDeliveryHistory['packet'] {
  return evidence.reduce<TeamRuleDeliveryHistory['packet']>((current, item) =>
    evidenceRank[item.state] > evidenceRank[current] ? item.state : current, 'selected')
}

function sameAttempt(execution: TeamExecutionRecord, item: Attempt): boolean {
  return execution.executionId === item.executionId && execution.generation === item.generation
    && (execution.nodeId === item.nodeId && execution.attempt === item.attempt
      || Boolean(execution.nodeAttempts?.some(node => node.nodeId === item.nodeId && item.attempt <= node.maxAttempt)))
}

function assertSameNativeSend(past: TeamRuleDeliveryHistory['evidence'], incoming: TeamRuleDeliveryHistory['evidence']): void {
  for (const { native } of incoming) {
    if (past.some(({ native: original }) => original.sessionId !== native.sessionId
      || (['connectionGeneration', 'turnId', 'promptDigest'] as const).some(field =>
        original[field] !== null && native[field] !== null && original[field] !== native[field]))) {
      governanceFail('RULE_DELIVERY_CONFLICT', '送达证据来自不同的会话、连接或原生回合。', 409)
    }
  }
}

function mergeEvidence(record: TeamRuleDeliveryHistory, incoming: TeamRuleDeliveryHistory): TeamRuleDeliveryHistory {
  for (const field of ['sourceReceipt', 'roleReceipts'] as const) {
    if (record[field] && incoming[field] && taskInputCanonical(record[field]) !== taskInputCanonical(incoming[field])) {
      governanceFail('RULE_DELIVERY_INPUT_CONFLICT', '同一份发送包的原始材料回执已变化。')
    }
  }
  const evidence = [...record.evidence]
  const seen = new Set(evidence.map(item => item.evidenceId))
  for (const item of incoming.evidence) {
    if (seen.has(item.evidenceId)) {
      const previous = evidence.find(existing => existing.evidenceId === item.evidenceId)
      if (taskInputCanonical(previous) !== taskInputCanonical(item)) {
        governanceFail('RULE_DELIVERY_CONFLICT', 'Delivery evidence is immutable', 409)
      }
      continue
    }
    assertSameNativeSend(evidence, [item])
    evidence.push(item); seen.add(item.evidenceId)
  }
  if (evidence.length > 200) governanceFail('CAPACITY_EXCEEDED', 'Original delivery evidence is retained at its capacity', 413)
  return { ...incoming, ...record, evidence, packet: packetOf(evidence) }
}

export class TeamRuleDelivery {
  constructor(private readonly host: GovernanceHost,
    private readonly executions: Pick<TeamTaskExecutions, 'historyForPrincipal'>,
    private readonly governance: Pick<TeamGovernance, 'context' | 'version' | 'withdrawn' | 'manager'>) {}

  read(principal: StorePrincipal, raw: Record<string, unknown>): ReturnType<typeof teamRuleDeliveryHistoryReadSchema.parse> {
    const task = this.task(principal, raw)
    const executionId = teamIdSchema.parse(raw.executionId)
    const execution = this.executions.historyForPrincipal(principal, task, executionId)
    const deliveries = this.host.all(
      'SELECT recordJson FROM team_rule_delivery_history WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=? AND executionId=? ORDER BY generation DESC,attempt DESC,nodeId,packageId,versionId LIMIT 201',
      task.projectId, task.taskId, task.spaceId, task.taskCreatedAt, executionId,
    ).map(row => stored(teamRuleDeliveryHistorySchema, String(row.recordJson)))
    const reviews = this.host.all(
      "SELECT recordJson FROM team_rule_delivery_reviews WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=? AND json_extract(recordJson,'$.executionId')=? ORDER BY json_extract(recordJson,'$.updatedAt') DESC,reviewId LIMIT 201",
      task.projectId, task.taskId, task.spaceId, task.taskCreatedAt, executionId,
    ).map(row => stored(teamRuleDeliveryReviewSchema, String(row.recordJson)))
    const context = this.governance.context(principal, task.projectId, task.spaceId)
    const original = deliveries.some(item => item.roleReceipts?.length)
      ? this.host.get('SELECT recordJson FROM team_task_execution_inputs WHERE executionId=?', executionId) : null
    const captured = original ? governanceStored(executionInputSchema, original.recordJson) : null
    if (captured && (!sameTask(task, captured.task) || captured.executionId !== executionId || captured.generation !== execution.generation
      || governanceHash(executionInputDigestText(captured)) !== captured.digest)) governanceFail('CORRUPT_STORE', '原始岗位信息与任务不一致。', 503)
    const roles = captured?.resources.flatMap(({ selection, title }) => {
      const { source } = selection
      if (source.kind !== 'agent-instructions' && source.kind !== 'skill') return []
      return [{ selectionId: selection.id, nodeId: selection.nodeId, roleId: source.roleId, kind: source.kind, title }]
    })
    const versions = [...new Map(deliveries.slice(0, 200).map(item => [item.versionId, item])).values()].flatMap(item => {
      try {
        const version = this.governance.version(context, item.packageId, item.versionId, true)
        return [{ packageId: item.packageId, versionId: item.versionId, version: version.number,
          title: version.title, withdrawn: this.governance.withdrawn(item.packageId, item.versionId) }]
      } catch (error) {
        if (error instanceof TeamServiceError && [403, 404, 409].includes(error.statusCode)) return []
        throw error
      }
    })
    return teamRuleDeliveryHistoryReadSchema.parse({
      contractVersion: 1, task, executionId,
      deliveries: deliveries.slice(0, 200), reviews: reviews.slice(0, 200), serverTime: Date.now(),
      readableVersionIds: versions.filter(item => !item.withdrawn).map(item => item.versionId),
      ...(roles?.length ? { roles } : {}),
      versions, canReview: this.reviewAccess(principal, task, execution), ...(deliveries.length > 200 || reviews.length > 200 ? { truncated: true } : {}),
    })
  }

  sync(actor: StoreActor, raw: Record<string, unknown>): { status: 'committed' | 'duplicate'; commandId: string; result: TeamRuleDeliveryReceipt } {
    const input = teamRuleDeliverySyncCommandSchema.parse(raw.body)
    return this.host.mutation(actor, input.commandId, 'ruleDeliverySyncCommand', input,
      principal => {
        const task = this.task(principal, raw, input.task)
        const execution = this.executions.historyForPrincipal(principal, task, teamIdSchema.parse(raw.executionId))
        if (!principal.deviceId || execution.actorId !== principal.person.userId || execution.deviceId !== principal.deviceId) {
          governanceFail('RULE_DELIVERY_FORBIDDEN', 'The original execution device is required', 403)
        }
        if (input.expectedEpoch !== this.host.identity().epoch) governanceFail('WORKSPACE_EPOCH_CHANGED', 'The original service epoch changed')
      },
      principal => {
        const task = this.task(principal, raw, input.task)
        const execution = this.executions.historyForPrincipal(principal, task, teamIdSchema.parse(raw.executionId))
        const row = this.host.get('SELECT recordJson FROM team_task_execution_inputs WHERE executionId=?', execution.executionId)
        if (!row || !execution.inputBundle) governanceFail('RULE_DELIVERY_SCOPE_CONFLICT', 'Delivery evidence has no exact fixed input')
        const captured = governanceStored(executionInputSchema, row.recordJson)
        const bundle = this.host.get('SELECT recordJson FROM task_input_bundles WHERE bundleId=?', execution.inputBundle.bundleId)
        if (!bundle) governanceFail('CORRUPT_STORE', 'Original fixed input bundle is unavailable', 503)
        const inputBundle = governanceStored(taskInputBundleSchema, bundle.recordJson)
        if (!sameTask(captured.task, task) || captured.generation !== execution.generation || captured.executionId !== execution.executionId
          || governanceHash(executionInputDigestText(captured)) !== captured.digest || governanceHash(taskInputBundleDigestText(inputBundle)) !== inputBundle.digest
          || taskInputCanonical(captured.inputBundle) !== taskInputCanonical(execution.inputBundle)
          || captured.inputBundle.digest !== inputBundle.digest || captured.inputBundle.bundleId !== inputBundle.bundleId || captured.inputBundle.revision !== inputBundle.revision
          || inputBundle.instanceId !== task.instanceId || inputBundle.projectId !== task.projectId || inputBundle.taskId !== task.taskId
          || inputBundle.spaceId !== task.spaceId || inputBundle.taskCreatedAt !== task.taskCreatedAt
          || captured.actorId !== execution.actorId || captured.deviceId !== execution.deviceId) {
          governanceFail('CORRUPT_STORE', 'Original captured input scope differs', 503)
        }
        for (const supplied of input.deliveries) {
          const record = teamRuleDeliveryHistorySchema.parse({ ...supplied, syncedAt: Date.now() })
          if (!sameAttempt(execution, record) || captured.digest !== record.inputDigest) {
            governanceFail('RULE_DELIVERY_SCOPE_CONFLICT', 'Delivery evidence belongs to another execution attempt or input')
          }
          const rule = inputBundle.rules.find(item => item.packageId === record.packageId && item.versionId === record.versionId)
          const resource = captured.resources.find(({ selection }) => selection.nodeId === record.nodeId && selection.source.kind === 'governance'
            && selection.source.packageId === record.packageId && selection.source.versionId === record.versionId)
          if (!rule || !resource || rule.bodyDigest !== resource.bodyDigest || rule.byteLength !== resource.byteLength
            || resource.selection.required && record.content !== 'full' || record.sourceReceipt && record.sourceReceipt.status !== record.content) {
            governanceFail('RULE_DELIVERY_SCOPE_CONFLICT', 'Delivery evidence names a rule outside its fixed input')
          }
          if (record.sourceReceipt) verifySource(this.host, record.sourceReceipt, resource)
          verifyRoles(this.host, captured, record)
          const siblings = this.host.all(
            'SELECT recordJson FROM team_rule_delivery_history WHERE executionId=? AND generation=? AND nodeId=? AND attempt=? AND deliveryId<>? LIMIT 25',
            execution.executionId, record.generation, record.nodeId, record.attempt, deliveryId(record))
          for (const sibling of siblings) {
            const prior = stored(teamRuleDeliveryHistorySchema, String(sibling.recordJson))
            if (prior.inputDigest !== record.inputDigest || prior.packetDigest !== record.packetDigest) {
              governanceFail('RULE_DELIVERY_INPUT_CONFLICT', '同一次执行尝试的规则来自不同的发送包。')
            }
            assertSameNativeSend(prior.evidence, record.evidence)
          }
          if (packetOf(record.evidence) !== record.packet) governanceFail('RULE_DELIVERY_SCOPE_CONFLICT', 'Delivery state differs from its native evidence')
          const id = deliveryId(record)
          const existing = this.host.get(
            'SELECT recordJson FROM team_rule_delivery_history WHERE deliveryId=? AND projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=?',
            id, task.projectId, task.taskId, task.spaceId, task.taskCreatedAt,
          )
          const previous = existing ? stored(teamRuleDeliveryHistorySchema, String(existing.recordJson)) : { ...record, evidence: [] }
          if (previous.inputDigest !== record.inputDigest || previous.packetDigest !== record.packetDigest || previous.content !== record.content) {
            governanceFail('RULE_DELIVERY_INPUT_CONFLICT', 'Delivery evidence names another fixed packet for this attempt', 409)
          }
          const merged = teamRuleDeliveryHistorySchema.parse({ ...mergeEvidence(previous, record), syncedAt: record.syncedAt })
          if (existing) {
            this.host.run('UPDATE team_rule_delivery_history SET recordJson=? WHERE deliveryId=?', JSON.stringify(merged), id)
            continue
          }
          const capacity = this.host.get('SELECT COUNT(*) AS n FROM team_rule_delivery_history WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=?',
            task.projectId, task.taskId, task.spaceId, task.taskCreatedAt)
          if (Number(capacity?.n ?? 0) >= MAX_DELIVERY_ROWS) {
            governanceFail('CAPACITY_EXCEEDED', 'Task rule delivery history capacity reached', 413)
          }
          this.host.run(
            'INSERT INTO team_rule_delivery_history(deliveryId,projectId,taskId,spaceId,taskCreatedAt,executionId,generation,nodeId,attempt,packageId,versionId,recordJson) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
            id, task.projectId, task.taskId, task.spaceId, task.taskCreatedAt, record.executionId, record.generation, record.nodeId, record.attempt, record.packageId, record.versionId, JSON.stringify(merged),
          )
        }
        return this.buildReceipt(input.commandId, task, execution.executionId, principal, 'sync', input.deliveries.length)
      },
      (principal, result) => this.authorizeReceipt(principal, result))
  }

  review(actor: StoreActor, raw: Record<string, unknown>): { status: 'committed' | 'duplicate'; commandId: string; result: TeamRuleDeliveryReceipt } {
    const input = teamRuleDeliveryReviewCommandSchema.parse(raw.body)
    return this.host.mutation(actor, input.commandId, 'ruleDeliveryReviewCommand', input,
      principal => {
        const task = this.task(principal, raw, input.task)
        if (input.executionId !== raw.executionId) governanceFail('RULE_DELIVERY_SCOPE_CONFLICT', '验收与原执行不一致。')
        this.governance.context(principal, task.projectId, task.spaceId, true)
        if (input.expectedEpoch !== this.host.identity().epoch) governanceFail('WORKSPACE_EPOCH_CHANGED', 'The original service epoch changed')
      },
      principal => {
        const task = this.task(principal, raw, input.task)
        const existing = this.host.get(
          `SELECT recordJson FROM team_rule_delivery_reviews WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=? AND actorId=? AND kind=?
            AND json_extract(recordJson,'$.executionId')=? AND json_extract(recordJson,'$.generation')=?
            AND json_extract(recordJson,'$.nodeId')=? AND json_extract(recordJson,'$.attempt')=?
            AND json_extract(recordJson,'$.packageId')=? AND json_extract(recordJson,'$.versionId')=?`,
          task.projectId, task.taskId, task.spaceId, task.taskCreatedAt, principal.person.userId, input.kind,
          input.executionId, input.generation, input.nodeId, input.attempt, input.packageId, input.versionId,
        )
        this.validateReviewTask(principal, task, input)
        const record = this.applyReview(principal, task, input, existing ? stored(teamRuleDeliveryReviewSchema, String(existing.recordJson)) : null)
        const receipt = this.buildReceipt(input.commandId, task, input.executionId, principal, 'review', undefined, record.revision)
        if (existing) {
          this.host.run('UPDATE team_rule_delivery_reviews SET revision=?,recordJson=? WHERE reviewId=?',
            record.revision, JSON.stringify(record), record.reviewId)
        } else {
          this.host.run('INSERT INTO team_rule_delivery_reviews(reviewId,projectId,taskId,spaceId,taskCreatedAt,actorId,kind,revision,recordJson) VALUES(?,?,?,?,?,?,?,?,?)',
            record.reviewId, task.projectId, task.taskId, task.spaceId, task.taskCreatedAt, record.actorId, record.kind, record.revision, JSON.stringify(record))
        }
        return receipt
      },
      (principal, result) => this.authorizeReceipt(principal, result))
  }

  receipt(principal: StorePrincipal, raw: Record<string, unknown>): TeamRuleDeliveryReceipt | null {
    const task = this.task(principal, raw)
    const row = this.host.get('SELECT kind,resultJson FROM commands WHERE userId=? AND commandId=?', principal.person.userId, String(raw.commandId))
    if (!row) return null
    if (row.kind !== 'ruleDeliverySyncCommand' && row.kind !== 'ruleDeliveryReviewCommand') {
      governanceFail('RULE_DELIVERY_UNAVAILABLE', 'Receipt belongs to another operation', 404)
    }
    const result = this.authorizeReceipt(principal, String(row.resultJson))
    if (!sameTask(result.task, task) || result.executionId !== raw.executionId) governanceFail('RULE_DELIVERY_UNAVAILABLE', 'Receipt belongs to another task execution', 404)
    return result
  }

  authorizeReceipt(principal: StorePrincipal, raw: unknown): TeamRuleDeliveryReceipt {
    const receipt = stored(teamRuleDeliveryReceiptSchema, typeof raw === 'string' ? raw : JSON.stringify(raw))
    if (receipt.actorId !== principal.person.userId || receipt.deviceId !== principal.deviceId) {
      governanceFail('RULE_DELIVERY_FORBIDDEN', 'Receipt belongs to its original account and device', 403)
    }
    this.executions.historyForPrincipal(principal, receipt.task, receipt.executionId)
    return receipt
  }

  private applyReview(principal: StorePrincipal, task: TeamTaskRef, input: ReturnType<typeof teamRuleDeliveryReviewCommandSchema.parse>, existing: TeamRuleDeliveryReview | null): TeamRuleDeliveryReview {
    const actorId = principal.person.userId
    if (existing) {
      if (existing.reviewId !== input.reviewId) governanceFail('RULE_DELIVERY_REVISION_CONFLICT', 'An original review already exists for this attempt and version')
      governanceCas(existing.revision, input.expectedRevision ?? 0)
      if (existing.actorId !== actorId || existing.kind !== input.kind) governanceFail('RULE_DELIVERY_FORBIDDEN', 'Only the original reviewer may revise this conclusion', 403)
      if (taskInputCanonical(ruleScope(existing)) !== taskInputCanonical(ruleScope(input)) || existing.taskIdentity !== teamTaskIdentity(task)) {
        governanceFail('RULE_DELIVERY_CONFLICT', 'Review target cannot change', 409)
      }
      return teamRuleDeliveryReviewSchema.parse({
        ...existing, revision: existing.revision + 1, outcome: input.outcome, reason: input.reason,
        codeRevision: input.codeRevision, evidence: input.evidence, updatedAt: Date.now(),
      })
    }
    if (input.expectedRevision !== null) governanceFail('RULE_DELIVERY_REVISION_CONFLICT', 'Expected review does not exist')
    const count = this.host.get('SELECT COUNT(*) AS n FROM team_rule_delivery_reviews WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=?',
      task.projectId, task.taskId, task.spaceId, task.taskCreatedAt)
    if (Number(count?.n ?? 0) >= MAX_REVIEWS_PER_TASK) governanceFail('CAPACITY_EXCEEDED', 'Task rule review capacity reached', 413)
    return teamRuleDeliveryReviewSchema.parse({
      reviewId: input.reviewId, revision: 1, kind: input.kind, outcome: input.outcome, reason: input.reason,
      actorId, deviceId: principal.deviceId, executionId: input.executionId, generation: input.generation,
      nodeId: input.nodeId, attempt: input.attempt, packageId: input.packageId, versionId: input.versionId,
      codeRevision: input.codeRevision, evidence: input.evidence, taskIdentity: teamTaskIdentity(task), updatedAt: Date.now(),
    })
  }

  private validateReviewTask(principal: StorePrincipal, task: TeamTaskRef, input: ReturnType<typeof teamRuleDeliveryReviewCommandSchema.parse>): void {
    const execution = this.executions.historyForPrincipal(principal, task, input.executionId)
    if (!sameAttempt(execution, input)) {
      governanceFail('RULE_DELIVERY_SCOPE_CONFLICT', 'Review targets another execution attempt')
    }
    if (!this.reviewAccess(principal, task, execution)[input.kind]) {
      governanceFail('RULE_DELIVERY_FORBIDDEN', 'The original task requires a different, authorized reviewer', 403)
    }
    const delivery = this.host.get(
      'SELECT recordJson FROM team_rule_delivery_history WHERE executionId=? AND generation=? AND nodeId=? AND attempt=? AND packageId=? AND versionId=?',
      input.executionId, input.generation, input.nodeId, input.attempt, input.packageId, input.versionId,
    )
    if (!delivery) governanceFail('RULE_DELIVERY_UNAVAILABLE', 'Review the exact synced rule version first', 404)
    for (const reference of input.evidence) {
      const artifact = execution.artifacts?.find(item => item.versionId === reference.versionId && item.bodyDigest === reference.digest)
      if (!artifact || artifact.disposition !== 'confirmed' || artifact.kind !== 'check-report'
        || artifact.executionId !== execution.executionId || artifact.generation !== execution.generation
        || artifact.nodeId !== input.nodeId || artifact.attempt !== input.attempt) {
        governanceFail('RULE_DELIVERY_EVIDENCE_CONFLICT', 'Review evidence is outside the original attempt')
      }
    }
    if (input.codeRevision && !execution.checkpoints?.some(checkpoint => sameAttempt(execution, checkpoint)
      && checkpoint.nodeId === input.nodeId && checkpoint.attempt === input.attempt
      && checkpoint.source.kind === 'git-commit' && checkpoint.source.commit === input.codeRevision)) {
      governanceFail('RULE_DELIVERY_EVIDENCE_CONFLICT', 'Review code revision does not belong to the original attempt')
    }
  }

  private task(principal: StorePrincipal, raw: Record<string, unknown>, command?: TeamTaskRef): TeamTaskRef {
    const task = teamTaskRefSchema.parse({
      instanceId: command?.instanceId ?? raw.instanceId,
      projectId: raw.projectId, taskId: raw.taskId, spaceId: command?.spaceId ?? raw.spaceId,
      taskCreatedAt: command?.taskCreatedAt ?? raw.taskCreatedAt,
    })
    if (command && !sameTask(task, command)) governanceFail('RULE_DELIVERY_SCOPE_CONFLICT', 'Route and command target differ')
    this.executions.historyForPrincipal(principal, task, teamIdSchema.parse(raw.executionId))
    return task
  }

  private reviewAccess(principal: StorePrincipal, task: TeamTaskRef, execution: TeamExecutionRecord): { acceptance: boolean; effect: boolean } {
    const context = this.governance.context(principal, task.projectId, task.spaceId)
    const actor = principal.person.userId
    const effect = !context.space.archived && context.space.memberIds.includes(actor)
    if (!effect || execution.actorId === actor) return { acceptance: false, effect }
    const source = this.host.get(
      "SELECT t.value AS body FROM crux_workspaces w,json_each(w.snapshotJson,'$.tasks') t WHERE w.projectId=? AND json_extract(t.value,'$.id')=?",
      task.projectId, task.taskId,
    )
    if (!source) governanceFail('RULE_DELIVERY_UNAVAILABLE', 'Original task is unavailable', 404)
    const current = governanceStored(cruxSnapshotSchema.shape.tasks.element, source.body)
    if (current.createdAt !== task.taskCreatedAt || current.spaceId !== task.spaceId) governanceFail('RULE_DELIVERY_SCOPE_CONFLICT', 'Original task identity changed')
    const roles = current.workflow?.deliveryState?.roles
    const designated = current.workKind === 'general' ? roles?.acceptanceOwnerId : roles?.testOwnerId
    return { acceptance: designated ? designated === actor : current.creatorId === actor || this.governance.manager(context), effect }
  }

  private buildReceipt(commandId: string, task: TeamTaskRef, executionId: string, principal: StorePrincipal, action: 'sync' | 'review', deliveryCount?: number, reviewRevision?: number): TeamRuleDeliveryReceipt {
    return teamRuleDeliveryReceiptSchema.parse({
      contractVersion: 1, commandId, task, executionId, action, actorId: principal.person.userId, deviceId: principal.deviceId,
      committedAt: Date.now(), ...(deliveryCount !== undefined ? { deliveryCount } : {}), ...(reviewRevision !== undefined ? { reviewRevision } : {}),
    })
  }
}

function governanceCas(expected: number, supplied: number): void {
  if (expected !== supplied) governanceFail('RULE_DELIVERY_REVISION_CONFLICT', 'Review changed; reload its current revision')
}


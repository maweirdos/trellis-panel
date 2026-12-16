import type { NativeTaskExecutionResult } from '../../../../shared/native-task-execution'
import type { GovernanceVersion } from '../../../../shared/team-governance'
import { teamTaskIdentity, type TeamExecutionRecord } from '../../../../shared/team-task-execution'
import type { TeamRuleDelivery } from '../../../../shared/team-rule-delivery'
import type { TeamRuleDeliveryHistory } from '../../../../shared/team-rule-delivery-history'
import type { NativeTaskBinding } from '../../../../shared/native-task-preparation'
import type { ExecutionContextManifest } from '../../../../shared/team-execution-input'
import { taskInputCanonical } from '../../../../shared/team-canonical'

type DeliveryInput = {
  execution: TeamExecutionRecord; inputDigest: string | null; native: NativeTaskExecutionResult | null; rules: readonly GovernanceVersion[]
}

export function projectRuleDelivery({ execution, inputDigest, native, rules }: DeliveryInput): TeamRuleDelivery[] {
  const { executionId, generation, nodeId, attempt, epoch, task } = execution
  const matchesScope = (scope: NonNullable<NativeTaskExecutionResult['scope']>): boolean => scope.executionId === executionId
    && scope.nodeId === nodeId && scope.attempt === attempt && scope.generation === generation && scope.inputDigest === inputDigest
  const nativeScope = native?.scope
  const manifest = native && nativeScope && matchesScope(nativeScope) && native.context?.nodeId === nodeId && native.context.inputDigest === inputDigest
    ? native.context : null
  const receipt = manifest ? native?.referenceDelivery : undefined
  let packet: TeamRuleDelivery['packet'] = manifest ? 'prepared' : 'selected'
  if (manifest && (native?.state === 'unknown' || native?.native.promptWritten || receipt?.state === 'unknown')) packet = 'unknown'
  if (manifest && receipt && matchesScope(receipt.scope) && receipt.scope.epoch === epoch && teamTaskIdentity(receipt.scope.task) === teamTaskIdentity(task)
    && receipt.controlPacketDigest === manifest.packetDigest && receipt.controlInstructionDigest === manifest.instructionDigest) {
    const identity = receipt.native
    const originalTurn = identity && identity.sessionId === native?.native.sessionId && identity.turnId === native?.native.turnId
      && identity.connectionGeneration === native?.native.connectionGeneration
    if (receipt.state === 'written' && originalTurn && native?.native.promptWritten && ruleDeliveryEvidence(manifest, native)?.state === 'written') packet = 'written'
    else if (receipt.state === 'not-sent' && !native?.native.promptWritten && (!identity || originalTurn)) packet = 'not-sent'
    else if (receipt.state === 'admitted' && originalTurn && packet !== 'unknown') packet = 'admitted'
  }
  return rules.filter(rule => rule.settings.kind === 'rule').map(rule => {
    const entry = manifest?.entries.find(({ selection }) => selection.source.kind === 'governance'
      && selection.source.packageId === rule.packageId && selection.source.versionId === rule.versionId && selection.nodeId === nodeId)
    let content: TeamRuleDelivery['content'] = 'unmeasured'
    if (entry && entry.sourceDigest === rule.bodyDigest && entry.sourceBytes === rule.byteLength) {
      if (entry.status !== 'full' || entry.deliveredDigest === rule.bodyDigest && entry.deliveredBytes === rule.byteLength) content = entry.status
    }
    return { executionId, generation, nodeId, attempt, inputDigest, packetDigest: manifest?.packetDigest ?? null, packageId: rule.packageId,
      versionId: rule.versionId, version: rule.number, title: rule.title, content, packet }
  })
}

/** Shared history carries compact evidence from the original runtime only. */
export function ruleDeliveryEvidence(context: ExecutionContextManifest, native: NativeTaskExecutionResult) {
  const scope = native.scope
  if (!scope || scope.inputDigest !== context.inputDigest || scope.nodeId !== context.nodeId) return undefined
  const reference = native.referenceDelivery
  const original = native.native
  if (reference && (reference.scope.inputDigest !== scope.inputDigest || reference.scope.executionId !== scope.executionId
    || reference.scope.generation !== scope.generation || reference.scope.nodeId !== scope.nodeId || reference.scope.attempt !== scope.attempt
    || reference.controlPacketDigest !== context.packetDigest || reference.controlInstructionDigest !== context.instructionDigest ||
    reference.native && (reference.native.sessionId !== original.sessionId
      || reference.native.connectionGeneration !== original.connectionGeneration || reference.native.turnId !== original.turnId))) return undefined

  const promptDigest = native.conversation ? (native.managedSendEntered ? original.promptDigest : null)
    : native.legacyPlatformPromptDigest ?? null
  let state: TeamRuleDeliveryHistory['evidence'][number]['state'] = reference?.state ?? 'prepared'
  if (state === 'written' && (!promptDigest || !original.promptWritten)) state = 'unknown'
  if (state === 'prepared' && (native.managedSendEntered || original.promptWritten) && original.connectionGeneration) state = 'unknown'
  const entered = state !== 'prepared'
  return { scope, reference, state, native: { sessionId: original.sessionId,
    connectionGeneration: entered ? original.connectionGeneration : null,
    turnId: entered ? original.turnId : null, promptDigest: entered ? promptDigest : null } }
}

export function projectSharedRuleDelivery(context: ExecutionContextManifest, native: NativeTaskExecutionResult, binding: NativeTaskBinding,
  ruleVersions: readonly Pick<TeamRuleDeliveryHistory, 'packageId' | 'versionId'>[], evidenceId: string): Omit<TeamRuleDeliveryHistory, 'syncedAt'>[] {
  const projected = ruleDeliveryEvidence(context, native)
  if (!projected) return []
  const { scope, reference, state } = projected
  const expected = binding.request.expected
  if (scope.executionId !== expected.executionId || scope.generation !== expected.generation || scope.nodeId !== expected.nodeId
    || scope.attempt !== expected.attempt || scope.inputDigest !== expected.inputDigest
    || binding.input.digest !== scope.inputDigest || binding.input.executionId !== scope.executionId
    || teamTaskIdentity(binding.input.task) !== teamTaskIdentity(binding.request.task)
    || reference && (reference.scope.epoch !== binding.request.pin.epoch
      || teamTaskIdentity(reference.scope.task) !== teamTaskIdentity(binding.request.task))) return []
  const resources = new Map(binding.input.resources.map(resource => [resource.selection.id, resource]))
  const rules = new Set(ruleVersions.map(rule => `${rule.packageId}:${rule.versionId}`))
  const deliveries = new Map<string, Omit<TeamRuleDeliveryHistory, 'syncedAt'>>()
  const roleReceipts: NonNullable<TeamRuleDeliveryHistory['roleReceipts']> = []
  for (const entry of context.entries) {
    const { source } = entry.selection
    if (source.kind !== 'governance' && source.kind !== 'skill' && source.kind !== 'agent-instructions') continue
    const captured = resources.get(entry.selection.id)
    if (!captured || entry.selection.nodeId !== scope.nodeId || taskInputCanonical(captured.selection) !== taskInputCanonical(entry.selection)
      || captured.bodyDigest !== entry.sourceDigest || captured.byteLength !== entry.sourceBytes
      || entry.selection.required && entry.status !== 'full'
      || entry.status === 'full' && (entry.deliveredDigest !== captured.bodyDigest || entry.deliveredBytes !== captured.byteLength)) return []
    const { selection, ...metrics } = entry
    const sourceReceipt = { ...metrics, selectionId: selection.id }
    if (source.kind !== 'governance') {
      roleReceipts.push(sourceReceipt)
      continue
    }
    const key = `${source.packageId}:${source.versionId}`
    if (!rules.has(key)) continue
    const previous = deliveries.get(key)
    if (previous && previous.content !== entry.status) return []
    deliveries.set(key, { ...scope, packageId: source.packageId, versionId: source.versionId, packetDigest: context.packetDigest,
      content: entry.status, sourceReceipt, packet: state, evidence: [{ evidenceId, state, native: projected.native }] })
  }
  const rows = [...deliveries.values()]
  if (rows.length && roleReceipts.length) rows[0].roleReceipts = roleReceipts
  return rows
}

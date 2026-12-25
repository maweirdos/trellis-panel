import { z } from 'zod'
import type { CollaborationItem, CollaborationRun } from '@shared/model-collaboration'
import { taskInputCanonical } from '@shared/team-canonical'
import { evaluateFlow, readObservation, workflowSelectionSchema, workObjectSchema, type WorkflowStep } from './dynamic'

const uuid = z.string().uuid()
const stepResult = z.object({
  id: z.string().min(1).max(100), kind: z.enum(['plan', 'implement', 'review', 'check']),
  commandId: uuid, status: z.literal('completed'), attempt: z.number().int().min(1).max(9),
  confirmedByCommand: uuid.optional(), scopeApproval: uuid.optional(),
  scopeKeys: workflowSelectionSchema.optional(),
  supplementCommands: z.array(uuid).max(32).optional(),
  observation: z.unknown().optional(),
  decision: z.strictObject({ sourceCommand: uuid, reason: z.string(), skipped: z.boolean().optional() }).optional(),
  instance: z.strictObject({ stepId: z.string(), object: workObjectSchema, sourceCommand: uuid }).optional(),
  result: z.string().refine(text => Boolean(text.trim())).optional(), outputDigest: z.string().regex(/^[0-9a-f]{64}$/),
})
const evidence = z.object({
  inputDigest: z.string(), planDigest: z.string(), steps: z.array(stepResult).min(1).max(80),
})

export function workflowObjectId(stepId: string, objectKey: string, hash: (text: string) => string): string {
  return `item.${hash(taskInputCanonical([stepId, objectKey]))}`
}

export function workflowReport(items: readonly { name: string; attempt: number; output?: string }[]): string {
  return items.map(item => `${item.name} · 第 ${item.attempt} 次\n${item.output}`).join('\n\n')
}

/** Only pre-dispatch requests from the same investigation and recipient may share an answer. */
export function matchingQuestions(run: CollaborationRun, item: CollaborationItem): CollaborationItem[] {
  if (!item.instance || item.status !== 'input' || !item.question || !item.target) return []
  const { stepId, sourceCommand } = item.instance
  const recipient = taskInputCanonical(item.target)
  return run.items.filter(other => other.status === 'input' && other.question?.text === item.question?.text &&
    other.instance?.stepId === stepId && other.instance.sourceCommand === sourceCommand &&
    other.agentId === item.agentId && other.target && taskInputCanonical(other.target) === recipient)
}

export function pendingInvestigations(run: CollaborationRun): Map<string, string> {
  const needs = new Map<string, string>()
  for (const item of run.items) {
    if (item.status !== 'blocked' || !item.flow || item.expanded || !item.decision) continue
    const source = run.items.find(parent => parent.id === item.flow?.source)
    if (source?.status === 'completed' && evaluateFlow(item.flow, source.observation).kind === 'wait') {
      needs.set(source.id, item.decision.reason)
    }
  }
  return needs
}

/** Classify only the explicit verdict of a completed review. Preserve the original result as evidence. */
export function reviewVerdict(item: CollaborationItem): 'issue' | 'uncertain' | 'clear' | undefined {
  if (!item.instance || item.status !== 'completed' || !item.output) return
  const header = item.output.trim().match(/^(?:「(发现问题|需要核实|未发现问题)」|(发现问题|需要核实|未发现问题))[ \t]*\r?\n\s*\S/)
  const verdict = header?.[1] ?? header?.[2]
  if (verdict === '发现问题') return 'issue'
  if (verdict === '需要核实') return 'uncertain'
  if (verdict === '未发现问题') return 'clear'
}

export function dynamicProgress(run: CollaborationRun): string {
  const objects = run.items.filter(item => item.instance)
  const visible = objects.length ? objects : run.items
  const done = visible.filter(item => item.status === 'completed').length
  const waiting = visible.filter(item => item.status === 'input' || item.status === 'waiting').length
  const failed = visible.filter(item => item.status === 'failed').length
  const findings = objects.filter(item => reviewVerdict(item) === 'issue').length
  const uncertain = objects.filter(item => reviewVerdict(item) === 'uncertain').length
  const unresolved = pendingInvestigations(run).size
  const progress = objects.length ? `已检查 ${done}/${objects.length} 项` : `协作已完成 ${done}/${visible.length} 步`
  return [progress, findings && `模型标出 ${findings} 项问题`, uncertain && `${uncertain} 项需核实`,
    waiting && `${waiting} 项待补充`, failed && `${failed} 项失败`,
    unresolved && `${unresolved} 处调查待补充`,
    run.items.some(item => item.status === 'confirm') && '待确认'].filter(Boolean).join(' · ')
}

/** Reconstruct the required set from the fixed policy and the original scan on both delivery boundaries. */
export function verifyDynamicEvidence(
  policy: { steps: WorkflowStep[]; maxRetries: number }, raw: unknown, inputDigest: string, planDigest: string,
  hash: (text: string) => string,
): boolean {
  const parsed = evidence.safeParse(raw)
  if (!parsed.success || parsed.data.inputDigest !== inputDigest || parsed.data.planDigest !== planDigest) return false
  const { steps } = parsed.data
  const ids = new Set(steps.map(item => item.id))
  const commands = steps.flatMap(step => [
    step.commandId, step.confirmedByCommand, step.scopeApproval, ...(step.supplementCommands ?? []),
  ].filter(Boolean))
  if (ids.size !== steps.length || new Set(commands).size !== commands.length) return false
  if (steps.some(item => item.attempt > policy.maxRetries + 1 || item.kind !== 'check' && !item.result ||
    hash(item.kind === 'check' ? 'git diff --check 通过。' : item.result ?? '') !== item.outputDigest)) return false
  for (const step of policy.steps) {
    const item = steps.find(entry => entry.id === step.id)
    if (!item || item.instance || item.kind !== step.kind || step.confirmAfter && !item.confirmedByCommand) return false
    ids.delete(step.id)
    if (step.flow?.type !== 'proposal' && (item.scopeApproval || item.scopeKeys)) return false
    if (!step.flow) continue
    const source = steps.find(entry => entry.id === step.flow?.source)
    if (!source?.observation || !item.decision || item.decision.sourceCommand !== source.commandId) return false
    let observation
    try {
      observation = readObservation(taskInputCanonical(source.observation), source.commandId)
    } catch { return false }
    if (observation.report !== source.result) return false
    const decision = evaluateFlow(step.flow, observation, item.scopeKeys)
    if (decision.kind === 'wait' || decision.reason !== item.decision.reason ||
      Boolean(item.decision.skipped) !== (decision.kind === 'skip')) return false
    if (decision.kind === 'skip' && step.flow.type !== 'when' && step.flow.empty === 'confirm' && !item.confirmedByCommand) return false
    if (decision.kind !== 'expand') continue
    if (step.flow.type === 'proposal' && !item.scopeApproval) return false
    const rows: { name: string; attempt: number; output: string }[] = []
    for (const object of decision.objects) {
      const child = steps.find(entry => entry.instance?.stepId === step.id && entry.instance.object.key === object.key)
      if (!child?.instance || child.kind !== 'review' || child.scopeApproval || child.scopeKeys || child.instance.sourceCommand !== source.commandId ||
        child.id !== workflowObjectId(step.id, object.key, hash) || object.missing && !child.supplementCommands?.length ||
        taskInputCanonical(child.instance.object) !== taskInputCanonical(object) || !child.result || !ids.delete(child.id)) return false
      rows.push({ name: object.label, attempt: child.attempt, output: child.result })
    }
    if (workflowReport(rows) !== item.result) return false
  }
  return ids.size === 0
}

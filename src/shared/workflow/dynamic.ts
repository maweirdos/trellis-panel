import { z } from 'zod'
import { taskInputCanonical } from '@shared/team-canonical'
import { containsPrivateLessonData } from '@shared/team-rule-safety'

const source = z.string().max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/)
export const workflowExclusion = z.string().trim().min(1).max(60)
  .regex(/^[\p{L}\p{N}_][\p{L}\p{N}_ .-]*$/u)
  .refine(value => !containsPrivateLessonData(value))
const batch = {
  version: z.literal(1), source,
  scope: z.enum(['affected', 'list']),
  limit: z.number().int().min(1).max(32),
  empty: z.enum(['skip', 'confirm']),
  exclude: z.array(workflowExclusion).max(16).refine(names => new Set(names).size === names.length).optional(),
}
export const stepFlowSchema = z.discriminatedUnion('type', [
  z.strictObject({ version: z.literal(1), type: z.literal('when'), source, equals: z.enum(['needs-api', 'existing-api', 'known-api']) }),
  z.strictObject({ ...batch, type: z.literal('each') }),
  z.strictObject({ ...batch, type: z.literal('proposal') }),
])
export type StepFlowRule = z.infer<typeof stepFlowSchema>
export type WorkflowStep = {
  id: string
  name: string
  dependsOn: string[]
  kind: 'plan' | 'review' | 'implement' | 'check'
  confirmAfter?: boolean
  flow?: StepFlowRule
}

const shortText = z.string().trim().min(1).max(160).regex(/^[^\p{Cc}]+$/u)
export const workObjectSchema = z.strictObject({
  key: z.string().min(1).max(96).regex(/^[\p{L}\p{N}][\p{L}\p{N}_.:/-]*$/u),
  label: shortText,
  category: z.enum(['list', 'other']),
  detail: z.string().trim().min(1).max(1000),
  missing: shortText.optional(),
})
export type WorkObject = z.infer<typeof workObjectSchema>
export const workflowSelectionSchema = z.array(workObjectSchema.shape.key).min(1).max(32)
  .refine(keys => new Set(keys).size === keys.length)
const observationSchema = z.strictObject({
  evidence: z.string().uuid(),
  report: z.string().trim().min(1).max(8000),
  decision: z.enum(['needs-api', 'existing-api', 'unknown']).optional(),
  items: z.array(workObjectSchema).max(128).optional(),
})
export type WorkflowObservation = z.infer<typeof observationSchema>

export function dependencyIssue(steps: readonly WorkflowStep[]): { index: number; message: string } | undefined {
  const byId = new Map(steps.map((step, index) => [step.id, index]))
  const checked = new Set<string>()
  const visiting = new Set<string>()
  function inspect(step: WorkflowStep): { index: number; message: string } | undefined {
    if (checked.has(step.id)) return
    const index = byId.get(step.id)!
    const invalid = (message: string) => ({ index, message: `“${step.name}”${message}` })
    if (visiting.has(step.id)) return invalid('存在循环依赖，请调整前置岗位。')
    visiting.add(step.id)
    if (new Set(step.dependsOn).size !== step.dependsOn.length) return invalid('重复选择了同一个前置岗位。')
    for (const id of step.dependsOn) {
      const parent = byId.get(id)
      if (parent === undefined) return invalid(`依赖的岗位 ${id} 已移除，请重新选择。`)
      const issue = inspect(steps[parent])
      if (issue) return issue
    }
    visiting.delete(step.id)
    checked.add(step.id)
  }
  for (const [index, step] of steps.entries()) {
    if (byId.get(step.id) !== index) return { index, message: `“${step.name}”的岗位编号重复。` }
    const issue = inspect(step)
    if (issue) return issue
  }
}

export function flowIssue(steps: readonly WorkflowStep[]): { index: number; message: string } | undefined {
  const issue = dependencyIssue(steps)
  if (issue) return issue
  let budget = 0
  for (const [index, step] of steps.entries()) {
    const flow = step.flow
    if (!flow) continue
    const invalid = (message: string) => ({ index, message: `“${step.name}”${message}` })
    const origin = steps.find(parent => parent.id === flow.source)
    if (!origin || !step.dependsOn.includes(flow.source) || origin === step) return invalid('需要选择直接依赖的前置岗位作为结果来源。')
    if (origin.flow || origin.kind !== 'review' && origin.kind !== 'plan') return invalid('只能使用固定的只读规划或审查结果，不能递归展开。')
    if (step.kind === 'check') return invalid('是必做的本机检查，请在前置岗位设置条件。')
    if (flow.type !== 'when') {
      if (step.kind !== 'review') return invalid('按项处理仅允许只读审查。')
      budget += flow.limit
      if (budget > 64) return invalid('超出每次最多 64 个展开对象的范围。')
    }
  }
}

export function workflowPlanText<T extends { steps: WorkflowStep[]; maxConcurrency: number; maxRetries: number }>(plan: T): string {
  const steps = plan.steps.map(step => ({ ...step, dependsOn: [...step.dependsOn].sort() }))
  steps.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  return taskInputCanonical({ ...plan, steps })
}

export function observationPrompt(steps: readonly WorkflowStep[], stepId: string, commandId: string): string {
  const consumers = steps.flatMap(step => step.flow?.source === stepId ? [step.flow] : [])
  if (!consumers.length) return ''
  const decisions = consumers.some(rule => rule.type === 'when')
  const objects = consumers.some(rule => rule.type !== 'when')
  return [
    `请只返回一个 JSON 对象。evidence 填 "${commandId}"，report 填可核对的中文结论与依据。`,
    decisions && 'decision 必填。接口需要补充填 needs-api，已有接口足够填 existing-api，资料不足填 unknown 并在 report 中写清缺项。',
    objects && 'items 必填。列出每个受影响对象的 key（稳定业务标识）、label（名称）、category（列表填 list，其余填 other）、detail（检查内容及来源），缺少资料时附 missing。只有成功扫描并确认没有对象时才返回空数组。无法扫描时请说明原因并省略 items。',
    '只返回以上字段。不要提交命令、工具、角色或权限设置。',
  ].filter(Boolean).join('\n')
}

export function readObservation(output: string, commandId: string): WorkflowObservation {
  const body = output.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
  let candidate: unknown
  try { candidate = JSON.parse(body) } catch { throw Error('未取得结构化扫描结果，请重试扫描并补充依据。') }
  const parsed = observationSchema.safeParse(candidate)
  if (!parsed.success) {
    const location = parsed.error.issues[0].path.join('.') || '结果字段'
    throw Error(`扫描结果的 ${location} 无效，请核对后重试。`)
  }
  const data = parsed.data
  if (data.evidence !== commandId) throw Error('扫描结果属于另一次尝试，请重试当前扫描。')
  if (!data.items) return data
  const unique = new Map<string, WorkObject>()
  for (const item of data.items) {
    const previous = unique.get(item.key)
    if (previous && taskInputCanonical(previous) !== taskInputCanonical(item)) throw Error(`对象 ${item.key} 有两份不同的依据，请核对后重试扫描。`)
    unique.set(item.key, item)
  }
  data.items = [...unique.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  return data
}

export type FlowDecision =
  | { kind: 'wait' | 'skip' | 'run'; reason: string }
  | { kind: 'expand'; reason: string; objects: WorkObject[] }

export function evaluateFlow(flow: StepFlowRule, observation?: WorkflowObservation, selection?: readonly string[]): FlowDecision {
  if (!observation) return { kind: 'wait', reason: '等待前置调查结果' }
  if (selection && flow.type !== 'proposal') return { kind: 'wait', reason: '固定检查范围不能临时调整' }
  if (flow.type === 'when') {
    const value = observation.decision
    if (!value || value === 'unknown') return { kind: 'wait', reason: `需补充接口依据。${observation.report}` }
    const reason = value === 'needs-api' ? '需要补充接口' : '已有接口足够'
    return { kind: value === flow.equals || flow.equals === 'known-api' ? 'run' : 'skip', reason }
  }
  if (!observation.items) return { kind: 'wait', reason: `缺少成功扫描的对象清单。${observation.report}` }
  const eligible = observation.items.filter(item => flow.scope === 'affected' || item.category === 'list')
  const objects = eligible.filter(item => !flow.exclude?.includes(item.key) && !flow.exclude?.includes(item.label))
  const excluded = eligible.length - objects.length
  if (objects.length > flow.limit) return { kind: 'wait', reason: `查到 ${objects.length} 项，超过允许的 ${flow.limit} 项。请缩小范围或修订流程。` }
  if (selection) {
    const selected = objects.filter(item => selection.includes(item.key))
    if (!selected.length || selected.length !== selection.length) return { kind: 'wait', reason: '所选对象与本次调查不符，请重新确认范围。' }
    return { kind: 'expand', objects: selected,
      reason: `本轮选中 ${selected.length}/${objects.length} 项，${selected.filter(item => item.missing).length} 项需补充资料` }
  }
  if (!objects.length && excluded) return { kind: 'skip', reason: `已扫描，${excluded} 项均在排除范围内` }
  if (!objects.length) return { kind: 'skip', reason: flow.scope === 'list' ? '已扫描，没有受影响的列表' : '已扫描，没有受影响的对象' }
  const extra = excluded ? `，另排除 ${excluded} 项` : ''
  return { kind: 'expand', objects, reason: `共 ${objects.length} 项，${objects.filter(item => item.missing).length} 项需补充资料${extra}` }
}

export function describeFlow(rule: StepFlowRule): string {
  if (rule.type === 'when' && rule.equals === 'known-api') return '接口调查有结论后执行'
  if (rule.type === 'when') return rule.equals === 'needs-api' ? '需要补充接口时执行' : '已有接口足够时执行'
  const scope = rule.scope === 'list' ? '受影响的列表' : '受影响的模块'
  const except = rule.exclude?.length ? `，排除名称或标识为「${rule.exclude.join('、')}」的对象` : ''
  return `${rule.type === 'proposal' ? '先确认范围，再' : ''}逐项检查${scope}${except}，最多 ${rule.limit} 项，空清单${rule.empty === 'confirm' ? '需确认' : '跳过'}`
}

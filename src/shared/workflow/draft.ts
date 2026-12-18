import { taskInputCanonical } from '@shared/team-canonical'
import { describeFlow, evaluateFlow, flowIssue, workflowExclusion, type StepFlowRule, type WorkflowObservation, type WorkflowStep } from './dynamic'

export type DraftStep = WorkflowStep & { instruction: string; agentId?: string }
export type WorkflowDraft = { maxConcurrency: number; maxRetries: number; steps: DraftStep[] }

export type WorkflowFields = { title: string; text: string }

/** A shared template body goes to every role. Keep individual instructions in their own steps. */
export function workflowDraftFields(draft: WorkflowFields & { generated?: WorkflowFields }, next?: WorkflowDraft) {
  const generated = next && {
    title: next.steps.filter(step => step.kind !== 'check').at(-1)?.name || '协作流程',
    text: [`最多同时 ${next.maxConcurrency} 项，每项最多重试 ${next.maxRetries} 次。`,
      ...next.steps.map(step => `- ${step.name}${step.confirmAfter ? ' · 完成后需确认' : ''}`)].join('\n'),
  }
  const field = (key: keyof WorkflowFields) => {
    const automatic = draft.generated ? draft[key] === draft.generated[key] : !draft[key].trim()
    return automatic ? generated?.[key] ?? '' : draft[key]
  }
  return { title: field('title'), text: field('text'), generated }
}

export function previewWorkflow(plan: WorkflowDraft, decision: WorkflowObservation['decision']) {
  const remaining = new Set(plan.steps)
  const waiting = new Set<string>()
  const layers: { step: DraftStep; status: 'run' | 'skip' | 'wait' | 'blocked' }[][] = []
  const observation = { evidence: '', report: '', decision }
  while (remaining.size) {
    const ready = [...remaining].filter(step => step.dependsOn.every(id => ![...remaining].some(parent => parent.id === id)))
    if (!ready.length) throw Error('请先解除循环依赖。')
    layers.push(ready.map(step => {
      remaining.delete(step)
      if (step.dependsOn.some(id => waiting.has(id))) {
        waiting.add(step.id)
        return { step, status: 'blocked' }
      }
      const outcome = step.flow?.type === 'when' ? evaluateFlow(step.flow, observation) : undefined
      if (outcome?.kind === 'wait') waiting.add(step.id)
      return { step, status: outcome?.kind === 'skip' || outcome?.kind === 'wait' ? outcome.kind : 'run' }
    }))
  }
  return layers
}

const numerals: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8 }

function requestedConcurrency(text: string): number | undefined {
  const match = text.match(/(?:同时|并行|并发|一起|最多)(?:同时|检查|上限|处理|查|为|到|跑|执行|\s)*([零一二两三四五六七八九十百\d]+)/)
  if (!match) return
  const count = numerals[match[1]] ?? Number(match[1])
  if (!Number.isInteger(count) || count < 1 || count > 8) throw Error('同时可以安排 1 至 8 项，请调整并发数。')
  return count
}

function uniqueId(steps: DraftStep[], name: string): string {
  let id = name
  let suffix = 1
  while (steps.some(step => step.id === id)) id = `${name}-${++suffix}`
  return id
}

export function suggestWorkflow(text: string, previous?: WorkflowDraft): WorkflowDraft {
  const request = text.trim()
  if (!request || /(?:自动|跳过|绕过|免除|取消)(?:所有|人工|流程|发布|最终)?(?:审批|确认|审核)|(?:执行|运行)(?:任意|外部|自定义)?(?:命令|脚本)/.test(request)) {
    throw Error('请描述检查范围、并发数和确认方式。审批与工具授权由项目管理。')
  }
  const count = requestedConcurrency(request)
  const retry = request.match(/(?:重试|返工)(?:上限|最多|改成|为|到|\s)*([零一二两三四五六七八九十百\d]+)/)
  const maxRetries = retry ? numerals[retry[1]] ?? Number(retry[1]) : previous?.maxRetries ?? 2
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 8) throw Error('每项可重试 0 至 8 次，请调整上限。')
  const omit = request.match(/(?:^|[，。；,])\s*(?:排除\s*([^，。；,]+)|([^，。；,]+?)除外)(?:[，。；,]|$)/)
  const exclusions = (omit?.[1] ?? omit?.[2])?.split('、').map(item => item.trim())
  if (exclusions?.some(item => !workflowExclusion.safeParse(item).success)) throw Error('请用模块名称或标识指定排除项，多项用顿号分隔。')
  const steps = [...(previous?.steps ?? [])]
  const scopeRequest = omit ? request.replace(omit[0], '') : request
  const lists = /列表/.test(scopeRequest) && !/导出|详情|全部模块/.test(scopeRequest)
  const batch = !!exclusions || /逐[一项个]|每[个份]|每一[项个份]|分别|批量|按项|只查列表|(?:查|审|核).{0,12}(?:模块|列表)|(?:模块|列表).{0,8}(?:查|审|核)/.test(request)
  const conditional = /接口/.test(request) && /如果|按需|不足|不够|需要|才|判断|是否/.test(request)
  const coding = /开发|实现|编码|修改代码|改造|(?:不足|不够|需要时|再|就)补充?接口/.test(scopeRequest) &&
    !/只(?:读|查|检查|审查|评审)|(?:不用|不要|不需要|禁止|无需|不)(?:开发|实现|编码|修改|改造|补)/.test(scopeRequest)
  const confirm = /确认|人工|我来定|我来决定|让我看/.test(request)
  const proposal = /先.{0,10}(?:确认|给我看|审批).{0,10}再|建议范围|先列.{0,8}确认/.test(request)
  const batches = steps.filter(step => step.flow && step.flow.type !== 'when')
  const named = batches.filter(step => request.includes(step.name))
  if (batch && batches.length > 1 && named.length !== 1) throw Error('有多个逐项检查步骤，请在描述中指定一个岗位名称，或在对应岗位里调整检查范围。')
  const existingBatch = steps.indexOf(named[0] ?? batches[0])
  const existingCondition = steps.some(step => step.flow?.type === 'when')
  const existingImplementation = steps.some(step => step.kind === 'implement')
  const planning = /技术规划|制定方案|先规划|先做方案|先出方案|编写方案/.test(request)
  const add = (key: string, step: Omit<DraftStep, 'id'>): string => {
    const id = uniqueId(steps, key)
    steps.push({ ...step, id })
    return id
  }
  const leaves = () => steps.filter(step => !steps.some(other => other.dependsOn.includes(step.id))).map(step => step.id)
  if (planning && !steps.some(step => step.kind === 'plan')) {
    if (existingImplementation) throw Error('请在开发步骤前安排技术规划，并明确需要确认的方案。')
    add('plan', { name: '技术规划', kind: 'plan', dependsOn: leaves(), confirmAfter: true,
      instruction: '核对需求、受影响范围和验收项，列明尚未确认的问题与可复验的实施方案。' })
  }
  if (conditional && !existingCondition) {
    const scan = add('inspect-api', { name: '核对接口', kind: 'review', dependsOn: leaves(),
      instruction: '对照需求和当前接口，说明已有字段是否足够，列出依据。' })
    const client = add('client', { name: coding ? '实现前端' : '检查前端', kind: coding ? 'implement' : 'review', dependsOn: [scan],
      instruction: '根据已确认的业务口径处理前端范围，记录接口依赖。', flow: { version: 1, type: 'when', source: scan, equals: 'known-api' } })
    const server = add('server', { name: coding ? '补充接口' : '检查接口缺口', kind: coding ? 'implement' : 'review', dependsOn: [scan],
      instruction: '只处理调查中有依据的接口缺口。', flow: { version: 1, type: 'when', source: scan, equals: 'needs-api' } })
    add('join', { name: '联合核对', kind: 'review', dependsOn: [client, server], instruction: '根据实际选中的分支核对接口、展示和验收条件。' })
  } else if (coding && !existingImplementation) {
    if (existingBatch >= 0) throw Error('请先在原检查步骤前添加开发岗位并指定依赖，避免把开发安排到检查之后。')
    add('implement', { name: '编码实现', kind: 'implement', dependsOn: leaves(), instruction: '按本轮确认的需求和方案实施，记录改动与验证结果。' })
  }
  if (steps.some(step => step.kind === 'implement') && !existingImplementation) {
    add('check', { name: '本机检查', kind: 'check', dependsOn: leaves(), instruction: '' })
  }
  if (batch && existingBatch < 0) {
    const scan = add('scan', { name: '查找影响范围', kind: 'review', dependsOn: leaves(),
      instruction: '依据当前任务、资料和实际改动找出受影响的模块，标出列表和缺少的样例。' })
    add('inspect', { name: '逐项检查', kind: 'review', dependsOn: [scan],
      instruction: '只检查分配的这一项，对照验收条件给出结论、依据、问题位置和复验方法。',
      flow: { version: 1, type: proposal ? 'proposal' : 'each', source: scan, scope: lists ? 'list' : 'affected',
        limit: 16, empty: 'skip', ...(exclusions && { exclude: [...new Set(exclusions)] }) } })
  } else if (batch && existingBatch >= 0) {
    const step = steps[existingBatch]
    if (step.flow && step.flow.type !== 'when') {
      steps[existingBatch] = { ...step, flow: { ...step.flow, type: proposal ? 'proposal' : step.flow.type,
        ...(exclusions && { exclude: [...new Set([...(step.flow.exclude ?? []), ...exclusions])] }),
        scope: lists ? 'list' : /全部|所有|模块/.test(scopeRequest) ? 'affected' : step.flow.scope } }
    }
  }
  if (!batch && !conditional && /检查|审查|评审|复核/.test(request) && !/仅本机检查|只做本机检查/.test(request)) {
    add('review', { name: '独立审查', kind: 'review', dependsOn: leaves(), instruction: request })
  }
  if (!steps.length) throw Error('请补充要检查的对象，或说明需要根据什么条件分工。')
  if (confirm && (!proposal || /最后|完成后/.test(request))) {
    for (const id of leaves()) {
      const index = steps.findIndex(step => step.id === id)
      steps[index] = { ...steps[index], confirmAfter: true }
    }
  }
  if (steps.length > 16) throw Error('新增后超过 16 个岗位，请先合并相近的步骤。')
  if (steps.some(step => step.flow && step.flow.type !== 'when' && (step.flow.exclude?.length ?? 0) > 16)) {
    throw Error('每个岗位最多排除 16 个对象，请合并范围。')
  }
  const issue = flowIssue(steps)
  if (issue) throw Error(issue.message)
  const next = { maxConcurrency: count ?? previous?.maxConcurrency ?? (batch ? 4 : 2), maxRetries, steps }
  if (previous && !workflowChanges(previous, next).length) throw Error('当前步骤已包含这些设置。可以指定检查范围、并发数或人工确认点。')
  return next
}

export function workflowChanges(previous: WorkflowDraft | undefined, next: WorkflowDraft): string[] {
  const before = previous?.steps ?? []
  const changes: string[] = []
  if (previous?.maxConcurrency !== next.maxConcurrency) changes.push(`最多同时 ${next.maxConcurrency} 项`)
  if (previous?.maxRetries !== next.maxRetries) changes.push(`每项最多重试 ${next.maxRetries} 次`)
  const affected = new Set<string>()
  const existingOrder = before.filter(old => next.steps.some(step => step.id === old.id)).map(old => old.id)
  const nextOrder = next.steps.filter(step => existingOrder.includes(step.id))
  if (nextOrder.some((step, index) => step.id !== existingOrder[index])) {
    changes.push(`调整岗位顺序为 ${nextOrder.map(step => step.name).join(' → ')}`)
  }
  for (const step of next.steps) {
    const old = before.find(entry => entry.id === step.id)
    if (old && taskInputCanonical(old) === taskInputCanonical(step)) continue
    affected.add(step.id)
    changes.push([old ? `调整${step.name}` : `新增${step.name}`, step.flow && describeFlow(step.flow), step.confirmAfter && '完成后由你确认'].filter(Boolean).join(' · '))
  }
  for (const old of before) if (!next.steps.some(step => step.id === old.id)) changes.push(`移除${old.name}`)
  for (let pass = 0; pass < next.steps.length; pass++) {
    const prior = affected.size
    for (const step of next.steps) {
      if (affected.has(step.id) || !step.dependsOn.some(id => affected.has(id))) continue
      changes.push(`需重验${step.name}`)
      affected.add(step.id)
    }
    if (prior === affected.size) break
  }
  const retained = next.steps.filter(step => !affected.has(step.id))
  if (changes.length && previous && retained.length) changes.push(`沿用分工 ${retained.map(step => step.name).join('、')}`)
  return changes
}

/** Carry only the graph and its limits across runs. Task text, paths and credentials stay in the original result. */
export function reuseWorkflow(plan: WorkflowDraft): WorkflowDraft {
  const names = { plan: '规划', implement: '开发', review: '审查', check: '本机检查' }
  const ids = new Map(plan.steps.map((step, index) => [step.id, `step-${index + 1}`]))
  function copyCondition(flow: StepFlowRule): StepFlowRule {
    const source = ids.get(flow.source)!
    if (flow.type === 'when') return { ...flow, source }
    return { version: flow.version, type: flow.exclude?.length ? 'proposal' : flow.type, scope: flow.scope,
      limit: flow.limit, empty: flow.empty, source }
  }
  return {
    maxConcurrency: plan.maxConcurrency, maxRetries: plan.maxRetries,
    steps: plan.steps.map(({ id, kind, dependsOn, confirmAfter, flow }, index) => ({
      id: ids.get(id)!, name: `${names[kind]} ${index + 1}`, kind, dependsOn: dependsOn.map(parent => ids.get(parent)!),
      instruction: '', confirmAfter, ...(flow && { flow: copyCondition(flow) }),
    })),
  }
}

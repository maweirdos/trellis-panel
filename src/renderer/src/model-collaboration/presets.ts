import type { CollaborationPlan, CollaborationStep, CollaborationTarget } from '@shared/model-collaboration'

export const presetNames = {
  relay: '方案与执行',
  parallel: '并行分工',
  review: '开发与审查',
  compare: '多方评审',
  custom: '自定义'
} as const

export type PlanPreset = keyof typeof presetNames

export function createCollaborationPlan(kind: PlanPreset, initialModel?: CollaborationTarget): CollaborationPlan {
  const planning: CollaborationStep = {
    id: 'plan', name: '制定方案', kind: 'plan', dependsOn: [], confirmAfter: true,
    instruction: '明确改动范围、实现步骤和验收条件，列出需要确认的取舍。'
  }
  const development: CollaborationStep = {
    id: 'implement', name: '开发', kind: 'implement', dependsOn: [],
    instruction: '按需求实施改动并验证，交代改动范围、验证结果和遗留问题。'
  }
  const review: CollaborationStep = {
    id: 'review', name: '审查改动', kind: 'review', dependsOn: ['implement'],
    instruction: '对照验收条件检查改动，给出问题位置、影响和可复现的验证方法。'
  }
  const plan: CollaborationPlan = { name: presetNames[kind], steps: [], maxConcurrency: 1, maxRetries: 1 }
  switch (kind) {
    case 'relay':
      plan.steps = [planning, { ...development, name: '执行方案', dependsOn: ['plan'] }]
      break
    case 'parallel':
      plan.maxConcurrency = 2
      plan.steps = [
        { ...planning, name: '拆分任务', instruction: '把工作拆成甲、乙两组，明确每组负责的文件、共享接口和验收条件，避免改动重叠。' },
        { ...development, id: 'part-a', name: '开发甲组', dependsOn: ['plan'], instruction: '只实施方案中甲组的工作，遵守约定接口，验证并列出改动。' },
        { ...development, id: 'part-b', name: '开发乙组', dependsOn: ['plan'], instruction: '只实施方案中乙组的工作，遵守约定接口，验证并列出改动。' },
        { ...review, name: '联合审查', dependsOn: ['part-a', 'part-b'] }
      ]
      break
    case 'review':
      plan.steps = [development, review]
      break
    case 'compare':
      plan.maxConcurrency = 2
      plan.steps = [
        { id: 'coverage', name: '需求评审', kind: 'review', dependsOn: [], instruction: '独立核对需求覆盖、用户路径和验收条件，指出遗漏并给出依据。' },
        { id: 'risk', name: '风险评审', kind: 'review', dependsOn: [], instruction: '独立分析实现风险、边界条件和回归影响，给出验证建议。' },
        { id: 'summary', name: '汇总意见', kind: 'review', dependsOn: ['coverage', 'risk'], instruction: '合并重复意见，保留分歧及依据，按影响排序并列出待决定的问题。' }
      ]
      break
    case 'custom':
      plan.steps = [{ id: 'first', name: '步骤 1', kind: 'plan', dependsOn: [], instruction: '' }]
      break
  }
  if (initialModel) plan.steps[0].target = initialModel
  return plan
}

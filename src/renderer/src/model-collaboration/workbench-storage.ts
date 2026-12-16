import { BoundedMap } from '@shared/collections/bounded-map'
import type { CollaborationPlan, CollaborationStep, CollaborationTarget } from '@shared/model-collaboration'
import { flowIssue, stepFlowSchema } from '@shared/workflow/dynamic'
import { normalizeFeedbackDiagnostic } from '../my/FeedbackNotice'

export interface WorkbenchDraft {
  cwd: string
  goal: string
  plan: CollaborationPlan
  selected?: string
}

export function withoutApiFiles(plan: CollaborationPlan): CollaborationPlan {
  if (!plan.steps.some(step => step.apiFiles !== undefined)) return plan
  return { ...plan, steps: plan.steps.map(({ apiFiles, ...step }) => step) }
}

export const workbenchDrafts = new BoundedMap<string, WorkbenchDraft & { projectRevision: number }>({
  maxEntries: 24,
  maxBytes: 8 * 1024 * 1024,
  sizeOf: (draft, key) => (JSON.stringify(draft).length + key.length) * 2
})

export const stepDrafts = new BoundedMap<string, { text: string; target?: CollaborationTarget; submittedAtCount?: number }>({
  maxEntries: 64,
  maxBytes: 4 * 1024 * 1024,
  sizeOf: (draft, key) => (JSON.stringify(draft).length + key.length) * 2
})

const maxPresets = 32
const maxStoredLength = 512 * 1024
const invalid = '本机组合的格式有误，原记录已保留。'

function checkedText(value: string, limit: number, optional = false): string {
  if (typeof value !== 'string' || (!optional && !value.trim()) || value.length > limit) throw new Error(invalid)
  if (normalizeFeedbackDiagnostic(value) !== value || /-----BEGIN [\w ]*PRIVATE KEY-----|(?:gh[opusr]|xox[abp]|github_pat)[_-][\w.+/=-]{12,}/i.test(value)) {
    throw new Error('组合含有疑似凭据，请移除后再保存。')
  }
  return value
}

function storedTarget(target: CollaborationTarget): CollaborationTarget {
  const { instanceId, modelId, providerId, options } = target
  if (options !== undefined && (!Array.isArray(options) || options.length > 32)) throw new Error(invalid)
  return {
    instanceId: checkedText(instanceId, 64),
    modelId: checkedText(modelId, 8192),
    providerId: providerId === undefined ? undefined : checkedText(providerId, 256),
    options: options?.map(({ id, value }) => {
      if (/password|passwd|secret|authorization|cookie|credential|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|^token$/i.test(id)) {
        throw new Error('组合不能保存凭据选项。')
      }
      return { id: checkedText(id, 256), value: typeof value === 'boolean' ? value : checkedText(value, 256) }
    })
  }
}

function storedStep(step: CollaborationStep): CollaborationStep {
  if (!['plan', 'implement', 'review', 'check'].includes(step.kind) ||
      !Array.isArray(step.dependsOn) || step.dependsOn.length > 15 ||
      (step.confirmAfter !== undefined && typeof step.confirmAfter !== 'boolean')) throw new Error(invalid)
  return {
    id: checkedText(step.id, 100),
    name: checkedText(step.name, 100),
    kind: step.kind,
    instruction: checkedText(step.instruction, 8000, true),
    dependsOn: step.dependsOn.map(parent => checkedText(parent, 100)),
    agentId: step.agentId === undefined ? undefined : checkedText(step.agentId, 256),
    confirmAfter: step.confirmAfter,
    ...(step.flow !== undefined && { flow: stepFlowSchema.parse(step.flow) }),
    target: step.target === undefined ? undefined : storedTarget(step.target)
  }
}

function storedPlan(plan: CollaborationPlan, crewId?: string): CollaborationPlan {
  if (!plan || plan.crewId !== crewId || !Array.isArray(plan.steps) || !plan.steps.length || plan.steps.length > 16 ||
      !Number.isInteger(plan.maxConcurrency) || plan.maxConcurrency < 1 || plan.maxConcurrency > 8 ||
      !Number.isInteger(plan.maxRetries) || plan.maxRetries < 0 || plan.maxRetries > 8) throw new Error(invalid)
  const steps = plan.steps.map(storedStep)
  const issue = flowIssue(steps)
  if (issue) throw Error(issue.message)
  return {
    name: checkedText(plan.name, 100).trim(),
    maxConcurrency: plan.maxConcurrency,
    maxRetries: plan.maxRetries,
    crewId: crewId === undefined ? undefined : checkedText(crewId, 256),
    steps
  }
}

export function readPresets(owner: string, crewId?: string): CollaborationPlan[] {
  const raw = localStorage.getItem(`crux.model-collaboration.v1:${owner}`)
  if (raw === null) return []
  try {
    if (raw.length > maxStoredLength) throw new Error(invalid)
    const entries: unknown = JSON.parse(raw)
    if (!Array.isArray(entries) || entries.length > maxPresets) throw new Error(invalid)
    return entries.map(entry => storedPlan(entry, crewId))
  } catch {
    throw new Error(invalid)
  }
}

export function savePreset(owner: string, plan: CollaborationPlan, previous?: CollaborationPlan): CollaborationPlan[] {
  const entry = storedPlan(plan, plan.crewId)
  const entries = readPresets(owner, plan.crewId)
  const existing = entries.find(item => item.name === entry.name)
  if (JSON.stringify(existing) !== JSON.stringify(previous)) throw new Error('同名组合已更改，请重新打开后核对。')
  const next = [entry, ...entries.filter(item => item.name !== entry.name)]
  const raw = JSON.stringify(next)
  if (next.length > maxPresets || raw.length > maxStoredLength) throw new Error('本机组合已满，请更新已有组合或缩短步骤说明。')
  localStorage.setItem(`crux.model-collaboration.v1:${owner}`, raw)
  return next
}

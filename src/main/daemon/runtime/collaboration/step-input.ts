import type { CruxTaskStage } from '../../../../shared/crux'
import { requiresApprovedPlan, type CollaborationMaterial } from '../../../../shared/collaboration-materials'
import type { CollaborationStep } from '../../../../shared/model-collaboration'
import { matchesCollaborationApproval } from '../../../../shared/team-collaboration-policy'
import type { TaskInputBundle } from '../../../../shared/team-task-inputs'
import { DaemonError } from '../../../platform/errors'
import { assertTeamContent } from '../../../services/model-collaboration/content'
import { selectedMaterials } from '../../../services/model-collaboration/materials'
import { hash } from '../../../services/private-conversations/files'

export type PreparedRole = { agentId: string; name?: string; skills: string[] }
type PreparedStep = { text: string; role?: PreparedRole }

export function stepContexts(entries: ReadonlyMap<string, PreparedStep>): {
  contextFor(stepId: string): string
  roleFor(stepId: string): PreparedRole | undefined
} {
  for (const [id, { text }] of entries) {
    if (text.length > 120_000) throw new DaemonError('E_INVALID_ARG', `岗位“${id}”的输入超过 120000 字符，请缩小可选材料范围。`)
    assertTeamContent(text)
  }
  return {
    contextFor(stepId: string): string {
      const entry = entries.get(stepId)
      if (!entry) throw new DaemonError('E_DENIED', '本轮任务未授权此岗位的模型输入。')
      return entry.text
    },
    roleFor(stepId: string): PreparedRole | undefined {
      const role = entries.get(stepId)?.role
      return role && { ...role, skills: [...role.skills] }
    },
  }
}

type Agent = {
  agentId: string
  name?: string
  instructions: string
  skills: { skillId: string; name: string; description?: string | null; content: string }[]
}
type Approval = { id: string; body?: string; at: string }
type BodyRef = { sameBodyAs: string; bodyDigest: string }
type MaterialBody = Pick<CollaborationMaterial, 'title' | 'versionId' | 'bodyDigest'> &
  ({ documentId: string; kind: string } | { packageId: string; kind: string; number: number }) &
  ({ text: string } | { sameBodyAs: string })
type StepContent = {
  materials: MaterialBody[]
  approvedPlan?: Omit<Approval, 'body'> & { body?: string | BodyRef; versionId?: string; bodyDigest?: string }
  instructions?: {
    instructions: string | BodyRef
    skills: { description?: string | null; content: string | BodyRef }[]
  }
  role?: PreparedRole
}
type StepInput = {
  step: CollaborationStep
  bundle: TaskInputBundle | null
  stage?: CruxTaskStage
  bodies: ReadonlyMap<string, string>
  description: string
  approval?: Approval
  agent?: Agent
}

/** Each invocation builds one isolated prompt. Local display metadata never enters the model projection. */
export function prepareStepInput({ step, bundle, stage, bodies, description, approval, agent }: StepInput): StepContent {
  const { references, includeApproval } = selectedMaterials(bundle, stage, step)
  const seen = new Map<string, string>([[hash(description), 'requirement.description']])
  function once(text: string, source: string, bodyDigest = hash(text)): string | BodyRef {
    const previous = seen.get(bodyDigest)
    if (previous) return { sameBodyAs: previous, bodyDigest }
    seen.set(bodyDigest, source)
    return text
  }
  const materials = references.map(reference => {
    const { versionId, title, bodyDigest } = reference
    const text = bodies.get(versionId)
    if (text === undefined || hash(text) !== bodyDigest || Buffer.byteLength(text) !== reference.byteLength) {
      throw new DaemonError('E_CONFLICT', `“${step.name}”的材料“${title}”与采用版本不一致。`)
    }
    const origin = 'documentId' in reference
      ? { documentId: reference.documentId, kind: reference.kind }
      : { packageId: reference.packageId, kind: reference.settings.kind, number: reference.number }
    const body = once(text, versionId, bodyDigest)
    return { ...origin, versionId, title, ...(typeof body === 'string' ? { text: body, bodyDigest } : body) }
  })
  const plans = materials.filter(item => item.kind === 'implement')
  const plan = includeApproval && approval && plans.find(item =>
    matchesCollaborationApproval(bodies.get(item.versionId) ?? '', approval.body))
  if (requiresApprovedPlan(stage, step) && (!approval?.body?.trim() || plans.length > 1 || plans.length && !plan)) {
    throw new DaemonError('E_CONFLICT', `请核对“${step.name}”的批准方案和本轮采用的实施计划。`)
  }
  const approvedPlan = includeApproval && approval ? {
    id: approval.id, at: approval.at,
    ...(plan ? { versionId: plan.versionId, bodyDigest: plan.bodyDigest }
      : { body: approval.body && once(approval.body, 'approvedPlan.body') }),
  } : undefined
  const role: PreparedRole | undefined = agent && {
    agentId: agent.agentId, name: agent.name,
    skills: agent.skills.map(({ name, skillId }) => name && name !== skillId ? `${name}（${skillId}）` : skillId),
  }
  const instructions = agent && {
    instructions: once(agent.instructions, 'instructions'),
    skills: agent.skills.map(({ content, description }, index) => ({
      description, content: once(content, `skills[${index}].content`),
    })),
  }
  return { materials, approvedPlan, instructions, role }
}

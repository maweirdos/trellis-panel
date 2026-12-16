import type { CruxClarification, CruxTask } from '@shared/crux'
import { taskInputCanonical } from '@shared/team-canonical'
import type { TaskInputRead } from '@shared/team-task-inputs'
import type { TeamTaskMaterialKind } from '@shared/team-task-materials'

export function documentSource(read: TaskInputRead | null | undefined, task: CruxTask): string | undefined {
  const fence = read?.adoption?.fence
  if (!read || !fence || read.taskId !== task.id || read.taskCreatedAt !== task.createdAt || read.spaceId !== task.spaceId ||
    fence.sourceDigest !== read.adoption?.brief.sourceDigest) return
  return JSON.stringify([read.instanceId, read.projectId, read.epoch, read.authorizationRevision, read.revision,
    read.current?.digest, fence.taskUpdatedAt, fence.sourceDigest, read.admission.status])
}

export function taskBriefChanged(read: TaskInputRead): boolean {
  const preview = read.adoption?.brief
  if (!preview) return false
  const fixed = read.current?.requirement?.brief
  if (fixed) return fixed.sourceDigest !== preview.sourceDigest
  if (read.adoption?.fixedPostChanged) return true
  const legacy = read.legacySummary
  return Boolean(legacy && (legacy.title !== preview.title || legacy.description !== preview.description ||
    legacy.acceptanceCriteria && taskInputCanonical(legacy.acceptanceCriteria) !== taskInputCanonical(preview.acceptanceCriteria)))
}

export function planBasis(read: TaskInputRead | null | undefined) {
  if (!read?.adoption || read.admission.status !== 'ready' || taskBriefChanged(read)) return
  const current = read.current
  const brief = current?.requirement?.brief ?? (!current && read.legacySummary ? read.adoption.brief : undefined)
  if (!brief) return
  const prd = current?.documents.find(item => item.kind === 'prd')
  const label = [current && `本轮依据第 ${current.revision} 版`, prd && `${prd.title} · ${prd.bodyDigest.slice(0, 10)}`]
    .filter(Boolean).join(' · ')
  return { brief, label }
}

export function initialPlan(title: string, basis: NonNullable<ReturnType<typeof planBasis>>): string {
  const { brief, label } = basis
  return [`# ${title}`, label, '## 实施范围', brief.description, '## 实施步骤', '## 验证方式',
    brief.acceptanceCriteria.map(item => `- ${item}`).join('\n'), '## 风险与依赖'].filter(Boolean).join('\n\n')
}

/** Suggestions only append missing lines to the draft the user is reading. */
export function suggestedAddition(kind: TeamTaskMaterialKind, text: string, read: TaskInputRead, confirmed: CruxClarification[]): string {
  const plan = kind === 'implement' ? planBasis(read) : undefined
  if (!read.adoption || kind !== 'prd' && !plan) return ''
  const criteria = plan?.brief.acceptanceCriteria ?? read.adoption.brief.acceptanceCriteria
  const existing = new Set(text.split(/\r?\n/).map(line => line.trim().replace(/^(?:[-*•]|\d+\.)\s+/, '')))
  const missing = (value: string): boolean => !existing.has(value.trim()) &&
    (!value.includes('\n') || !text.includes(value.trim()))
  const checks = [...new Set(criteria.map(item => item.trim()).filter(missing))]
  const notes = [...new Set(confirmed.map(note => note.body.trim()).filter(missing))].filter(note => !checks.includes(note))
  const additions = [
    notes.length ? `## 已确认补充\n\n${notes.map(note => `- ${note}`).join('\n')}` : '',
    checks.length ? `## ${plan ? '验证方式' : '验收标准'}\n\n${checks.map(item => `- ${item}`).join('\n')}` : ''
  ].filter(Boolean)
  if (additions.length && plan?.label && !text.includes(plan.label)) additions.unshift(plan.label)
  return additions.join('\n\n')
}

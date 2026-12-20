import type { CruxClarification, CruxTask } from '@shared/crux'
import { taskInputCanonical } from '@shared/team-canonical'
import type { TaskBrief, TaskInputRead } from '@shared/team-task-inputs'
import type { TeamTaskMaterialKind } from '@shared/team-task-materials'

const acceptanceHeading = /^(?:验收(?:标准|条件|要求|项)|预期(?:结果|行为|效果)|acceptance criteria|expected (?:result|behavior)s?)(?:\s*[:：]\s*(.*))?$/i
const listMarker = /^(?:[-*•]\s+|\d+[.、)](?!\d)\s*)(?:\[[ xX]\]\s+)?/
const uncertain = /[?？]|待(?:定|确认|补充|澄清)|是否|^(?:无|暂无|待办|tbd|todo|n\/a|\.{3}|…+)$/i
const explicitOutcome = /^(?:请)?(?:将|把).{1,100}(?:改为|改成|替换为|更名为).+|^.{1,80}(?:应当|必须|应显示|应返回|保留[一二三四五六七八九十\d]+位).+/

/** Keep the author's exact words. Jira may supply only a link, a symptom or a reproduction. */
export function criteriaFromDescription(description: string, limit: number): string[] {
  const lines = description.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (lines.length === 1 && lines[0].length <= Math.min(240, limit) && !uncertain.test(lines[0]) &&
    !/[:：]|例如|比如|可能|建议|或者|目前|当前|原来|此前/.test(lines[0]) && explicitOutcome.test(lines[0])) {
    return lines
  }
  const items = new Set<string>()
  const checklist = new Set<string>()
  let section: 'start' | 'list' | undefined
  let code = false
  for (const line of lines) {
    if (/^(```|~~~|\{code\b)/.test(line)) {
      code = !code
      section = undefined
      continue
    }
    if (code) continue
    const todo = line.match(/^[-*•]?\s*\[ ?\]\s*(.+)$/)?.[1]?.trim()
    if (todo && !uncertain.test(todo) && todo.length <= limit) checklist.add(todo)
    const headingText = line.replace(/^(?:#{1,6}|h[1-6]\.)\s*/i, '')
      .replace(/^(?:\*{1,2}|【)([^*】]+?)(?:\*{1,2}|】)/, '$1')
    const heading = acceptanceHeading.exec(headingText)
    if (heading) section = 'start'
    if (!section) continue
    if (heading && !heading[1]) continue
    const listItem = listMarker.test(line)
    if (!heading && !listItem && (section === 'list' || /^(?:#|h[1-6]\.|已确认补充|[^:：]{1,16}[:：])/.test(line))) {
      section = undefined
      continue
    }
    const value = (heading?.[1] ?? line).replace(listMarker, '').trim()
    if (!value || uncertain.test(value) || value.length > limit) return []
    items.add(value)
    if (items.size > 100) return []
    section = listItem ? 'list' : undefined
  }
  // The Jira sidebar preview truncates rows. Use only complete lines from the original text.
  return items.size || checklist.size > 100 ? [...items] : [...checklist]
}

export function initialRequirement({ title, description, acceptanceCriteria }: TaskBrief): string {
  const existing = new Set(criteriaFromDescription(description, 10000))
  const missing = acceptanceCriteria.filter(item => !existing.has(item.trim()))
  const heading = existing.size ? '## 本轮验收项' : '## 验收标准'
  return [`# ${title}`, description, missing.length || !existing.size ? heading : '',
    missing.map(item => `- ${item}`).join('\n')].filter(Boolean).join('\n\n')
}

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

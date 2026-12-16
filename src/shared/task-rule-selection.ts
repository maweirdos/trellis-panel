import type { CruxTask } from './crux'
import type { GovernanceVersion } from './team-governance'
import type { TaskInputCandidates } from './team-task-inputs'

export function ruleAppliesToTask(version: GovernanceVersion, task: CruxTask): boolean {
  const settings = version.settings
  return settings.kind === 'rule' && (!settings.applicability.taskTypeIds.length || settings.applicability.taskTypeIds.includes(task.typeId ?? ''))
}

export function requiredRulesConflict(rule: GovernanceVersion, other: GovernanceVersion): boolean {
  const a = rule.settings
  const b = other.settings
  return a.kind === 'rule' && b.kind === 'rule' && a.obligation === 'required' && b.obligation === 'required' &&
    !!a.conflictKey && a.conflictKey === b.conflictKey && a.priority === b.priority &&
    rule.packageId !== other.packageId && rule.bodyDigest !== other.bodyDigest
}

type Recommendation = TaskInputCandidates['ruleRecommendations'][number]
const words = new Intl.Segmenter('zh', { granularity: 'word' })

function matchesAction(expected: string, text: string): boolean {
  const normalized = expected.normalize('NFKC').trim().toLowerCase()
  if (normalized.length < 2) return false
  if (text.includes(normalized)) return true
  const terms = new Set<string>()
  let fragment = ''
  for (const { segment, isWordLike } of words.segment(normalized)) {
    if (isWordLike && /^\p{Script=Han}$/u.test(segment) && !/^[和与及或的]$/.test(segment)) {
      fragment += segment
      continue
    }
    if (fragment.length > 1) terms.add(fragment)
    fragment = ''
    if (isWordLike && segment.length > 1) terms.add(segment)
  }
  if (fragment.length > 1) terms.add(fragment)
  return terms.size > 1 && [...terms].every(term => text.includes(term))
}

function matchesExclusion(expected: string, text: string): boolean {
  if (matchesAction(expected, text)) return true
  if (!/^患者(?:端)?(?:收费|实付)(?:金额)?(?:展示|显示)$/.test(expected.trim())) return false
  return text.split(/[\n。；;！？]+/).some(clause => /患者/.test(clause) && /收费|实付/.test(clause) && /展示|显示/.test(clause))
}

/** Scope hints affect suggestions. They cannot silently remove a mandatory input. */
export function taskRuleRecommendations(
  task: CruxTask, rules: GovernanceVersion[], resourceId: string | null, matchesGlob: (path: string, pattern: string) => boolean
): Recommendation[] {
  const text = [task.title, task.description ?? '', ...(task.acceptanceCriteria ?? [])].join('\n')
  const actionText = text.normalize('NFKC').toLowerCase()
  const paths = new Set<string>()
  for (const match of text.matchAll(/(?<![\p{L}\p{N}_./\\:-])(?:[\p{L}\p{N}_@.-]+[/\\])+[\p{L}\p{N}_@.-]*/gu)) {
    const path = match[0].replaceAll('\\', '/').replace(/\/$/, '')
    if (!path.split('/').some(part => part === '.' || part === '..')) paths.add(path)
    if (paths.size === 64) break
  }
  return rules.map(({ settings, packageId, versionId }) => {
    if (settings.kind !== 'rule') throw new Error('请先选择规则。')
    const scope = settings.applicability
    const reasons: Recommendation['reasons'] = []
    const skip = (reason: Recommendation['reasons'][number]): Recommendation =>
      ({ packageId, versionId, recommended: false, reasons: [...reasons, reason] })
    if (scope.repos?.length) {
      if (!resourceId) return skip('unknown-scope')
      if (!scope.repos.includes(resourceId)) return skip('unmatched-repository')
      reasons.push('repository')
    }
    const matchedExclusion = scope.exclusions?.find(value => matchesExclusion(value, actionText))
    if (matchedExclusion) return { ...skip('excluded'), matchedExclusion }
    if (scope.stages.length) {
      if (!task.workflow?.stage) return skip('unknown-scope')
      if (!scope.stages.includes(task.workflow.stage)) return skip('unmatched-stage')
    }
    if (scope.paths.length) {
      if (!paths.size) return skip('unknown-scope')
      const included = [...paths].every(path => scope.paths.some(pattern => {
        const relative = pattern.replaceAll('\\', '/')
        return matchesGlob(path, relative) || matchesGlob(`${path}/`, relative)
      }))
      if (!included) return skip('unmatched-path')
      reasons.push('path')
    }
    const matchedAction = scope.actions?.find(value => matchesAction(value, actionText))
    if (scope.actions?.length && !matchedAction) return skip('unmatched-action')
    if (matchedAction) reasons.push('action')
    return { packageId, versionId, recommended: true, reasons, ...(matchedAction ? { matchedAction } : {}) }
  })
}

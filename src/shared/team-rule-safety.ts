import type { GovernanceVersion } from './team-governance'
import type { PortableWorkflowDefinition } from './workflow/portable-definition'

/** Lessons may be shared with the team without publishing their bodies into a workcopy. */
export function privateRuleBody(version: GovernanceVersion): boolean {
  return version.settings.kind === 'rule' && Boolean(
    version.settings.storage === 'private/v1' || version.correctionLessonId || version.lessonOrigin
  )
}

/** The public workflow and its Markdown entry both contain these definition fields. */
export function workflowBodyDigests(definition: PortableWorkflowDefinition, digest: (text: string) => string): Set<string> {
  const texts = [definition.name, ...definition.roles.map(role => role.instructions)]
  for (const node of definition.nodes) {
    texts.push(node.name)
    if (node.kind === 'agent') texts.push(node.instruction)
    else if (node.kind === 'tool') texts.push(...Object.values(node.args))
    else texts.push(node.check.contains ?? '', node.check.notContains ?? '')
  }
  return new Set(texts.filter(Boolean).map(text => digest(text)))
}

const credential = /-----BEGIN\s+[A-Z ]*PRIVATE KEY-----|(?<![\p{L}\p{N}_])(?:sk|pk)_(?:live|test|proj)?[A-Za-z0-9_-]{12,}|(?<![\p{L}\p{N}_])sk-[A-Za-z0-9_-]{16,}|(?<![\p{L}\p{N}_])ghp_[A-Za-z0-9]{20,}|(?<![\p{L}\p{N}_])glpat-[A-Za-z0-9_-]{16,}|\bBearer\s+[A-Za-z0-9._~-]{12,}|(?:password|passwd|secret|api[_-]?key|access[_-]?token|密码|密钥|令牌)["']?\s*[:=]\s*['"]?[A-Za-z0-9._!@#$%^&*+-]{6,}|\b(?:https?|ssh):\/\/[^/\s:@]+:[^/\s@]+@/iu
const personalDetails = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)\d{17}[\dXx](?!\d)/iu

export function containsRuleCredential(value: string): boolean {
  return credential.test(value.normalize('NFKC'))
}

export function containsPrivateLessonData(value: string): boolean {
  return containsRuleCredential(value) || personalDetails.test(value.normalize('NFKC'))
}

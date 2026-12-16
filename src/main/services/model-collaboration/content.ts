import { DaemonError } from '../../platform/errors'
import type { CruxAgent, CruxSkill } from '../../../shared/crux'
import { containsRuleCredential } from '../../../shared/team-rule-safety'

function hasCredential(text: string): boolean {
  const credential = /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:td|ts|ti)_[\w-]{43}|\b(?:bearer\s+|(?:sk|gh[opusr]|github_pat|xox[abp])[_-])[\w.+/=-]{12,}|https?:\/\/[^/\s"]+:[^/\s"]+@|(?:api[_-]?key|password|access[_-]?token|secret)["'\\ ]*\s*[:=]\s*["'\\ ]*[\w+./=-]{8,}/i
  return credential.test(text) || containsRuleCredential(text)
}

export function assertTeamContent(text: string): void {
  // JSON-escaped line breaks can turn a token at the start of a line into a word continuation.
  const separated = text.replace(/\\(?:[bfnrt]|u00[01][0-9a-f])/gu, ' ')
  if (hasCredential(text) || separated !== text && hasCredential(separated)) {
    throw new DaemonError('E_DENIED', '协作内容可能包含密钥或凭据，请先检查原材料和成果。')
  }
}

// saveSkill assigns nextId('sk'). Only the bound record's ID can use this exception.
const generatedSkillId = /^sk-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

export function boundCollaborationSkills(agent: CruxAgent, skills: readonly CruxSkill[], stepName: string): CruxSkill[] {
  if (new Set(agent.skillIds).size !== agent.skillIds.length) {
    throw new DaemonError('E_DENIED', `“${stepName}”的技能重复，请先核对。`)
  }
  assertTeamContent(agent.id)
  assertTeamContent(agent.name)
  assertTeamContent(agent.instructions)
  return agent.skillIds.map(id => {
    const skill = skills.find(item => item.id === id && (!item.spaceId || item.spaceId === agent.spaceId))
    if (!skill?.content.trim()) throw new DaemonError('E_DENIED', `“${stepName}”绑定的技能已不可用。`)
    if (!generatedSkillId.test(skill.id)) assertTeamContent(skill.id)
    assertTeamContent(skill.name)
    if (skill.description) assertTeamContent(skill.description)
    assertTeamContent(skill.content)
    return skill
  })
}

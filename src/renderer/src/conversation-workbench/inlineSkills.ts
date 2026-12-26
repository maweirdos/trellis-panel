import {
  CONVERSATION_AGENT_WIRE_PREFIX_HEADER,
  CONVERSATION_AGENT_WIRE_USER_MARKER,
} from '@shared/conversation/agent-binding'
import type { ConversationDriverSkill } from '@shared/conversation/driverCatalog'
import type { CruxSnapshot } from '@shared/crux'

/** 匹配行内 $skill 引用，兼容 CLI 原生英文 slug 与空间技能中文名称。 */
export const INLINE_SKILL_TOKEN_RE = /(?<!\S)\$([\p{L}\p{N}][\p{L}\p{N}:_-]{0,127})(?=\s|$)/gu

export interface ComposerSkillOption extends ConversationDriverSkill {
  readonly sourceLabel?: string
  readonly spaceSkillId?: string
  readonly spaceSkillContent?: string
}

export function formatProviderSkillDisplayName(skill: ConversationDriverSkill): string {
  return skill.displayName?.trim() || skill.name
}

export function isCurrencyAmountQuery(query: string): boolean {
  return /^\.?[0-9][0-9,._]*(?:[kKmMbBtT]|[eE][0-9]+)?[.,;:!?)]*$/.test(query)
}

export function toSpaceSkillToken(name: string): string {
  const cleaned = name
    .normalize('NFC')
    .trim()
    .replace(/\s+/gu, '-')
    .replace(/[^\p{L}\p{N}:_-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^[^(\p{L}\p{N})]+|[-_:]+$/gu, '')
    .slice(0, 110)
  return cleaned || 'skill'
}

export function buildSpaceComposerSkills(
  snapshot: CruxSnapshot | null,
  activeSpaceId: string | null,
): readonly ComposerSkillOption[] {
  if (!snapshot || snapshot.skills.length === 0) return []
  const spaceNameById = new Map(snapshot.spaces.map((space) => [space.id, space.name]))
  const visible = snapshot.skills.filter((skill) => !skill.spaceId || (activeSpaceId && skill.spaceId === activeSpaceId))
  return visible.map((skill) => ({
    name: toSpaceSkillToken(skill.name),
    displayName: skill.name,
    description: skill.description?.trim() || undefined,
    source: 'app',
    sourceLabel: skill.spaceId ? (spaceNameById.get(skill.spaceId) ?? '空间') : '组织共享',
    spaceSkillId: skill.id,
    spaceSkillContent: skill.content,
  }))
}

export function mergeComposerSkills(
  nativeSkills: readonly ConversationDriverSkill[],
  spaceSkills?: readonly ComposerSkillOption[],
): readonly ComposerSkillOption[] {
  if (!spaceSkills?.length) return nativeSkills
  const usedNames = new Set(nativeSkills.map((skill) => skill.name))
  const merged: ComposerSkillOption[] = [...nativeSkills]
  for (const skill of spaceSkills) {
    let token = skill.name
    if (usedNames.has(token)) {
      const prefixed = `space:${token}`.slice(0, 128)
      if (!usedNames.has(prefixed)) {
        token = prefixed
      } else {
        let index = 2
        while (usedNames.has(`${prefixed}-${index}`)) index += 1
        token = `${prefixed}-${index}`.slice(0, 128)
      }
    }
    usedNames.add(token)
    merged.push(token === skill.name ? skill : { ...skill, name: token })
  }
  return merged
}

const WIRE_USER_MARKER_TRIMMED = CONVERSATION_AGENT_WIRE_USER_MARKER.trim()

/** 清洗不可信 SKILL.md 中的协议边界标记，防止破坏 stripConversationAgentWirePrefix 导致技能正文泄漏到用户气泡。 */
function sanitizeSkillWireText(text: string): string {
  return text
    .replaceAll(CONVERSATION_AGENT_WIRE_USER_MARKER, '\n[已转义技能分隔标记]\n')
    .replaceAll(WIRE_USER_MARKER_TRIMMED, '[已转义技能分隔标记]')
    .replaceAll(CONVERSATION_AGENT_WIRE_PREFIX_HEADER, '【Agent 岗位上下文】')
}

/**
 * 仅在消息中引用了空间技能（具备 spaceSkillContent）时注入正文上下文；
 * 若仅引用原生 CLI $skill 或普通文本，原样透传零改动。
 */
export function injectSpaceSkillsIntoWireText(
  wireText: string,
  skills: readonly ComposerSkillOption[] | undefined,
  maxLength: number,
): string {
  if (!wireText || !skills?.length) return wireText
  const spaceByToken = new Map<string, ComposerSkillOption>()
  for (const skill of skills) {
    if (skill.spaceSkillContent?.trim()) spaceByToken.set(skill.name, skill)
  }
  if (spaceByToken.size === 0) return wireText

  const matched: ComposerSkillOption[] = []
  const seen = new Set<string>()
  for (const match of wireText.matchAll(INLINE_SKILL_TOKEN_RE)) {
    const token = match[1]
    if (seen.has(token)) continue
    const found = spaceByToken.get(token)
    if (found) {
      seen.add(token)
      matched.push(found)
    }
  }
  if (matched.length === 0) return wireText

  const header = `${CONVERSATION_AGENT_WIRE_PREFIX_HEADER}\n[本轮启用空间技能]\n`
  const overhead = header.length + CONVERSATION_AGENT_WIRE_USER_MARKER.length + wireText.length
  const remaining = maxLength - overhead
  if (remaining < 80) return wireText

  const perSkillBudget = Math.max(120, Math.min(4000, Math.floor(remaining / matched.length) - 48))
  const blocks: string[] = []
  let used = 0
  for (const skill of matched) {
    const label = sanitizeSkillWireText(formatProviderSkillDisplayName(skill))
    const sourceTag = skill.sourceLabel ? `（${sanitizeSkillWireText(skill.sourceLabel)}）` : ''
    const body = sanitizeSkillWireText(skill.spaceSkillContent!.trim()).slice(0, perSkillBudget)
    const block = `- 技能「${label}」${sourceTag}:\n${body}`
    if (used + block.length + 1 > remaining) break
    blocks.push(block)
    used += block.length + 1
  }
  if (blocks.length === 0) return wireText
  return `${header}${blocks.join('\n\n')}${CONVERSATION_AGENT_WIRE_USER_MARKER}${wireText}`
}

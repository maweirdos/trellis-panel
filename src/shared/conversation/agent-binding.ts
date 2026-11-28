import type { CruxAgentAvatarId } from '../crux'
import type { OrchestrationV2AppThread } from './contracts'
import { parseLeadingSlashCommand } from './slashCommands'

export const CONVERSATION_AGENT_ID_TAG_PREFIX = 'crux-agent:'
export const CONVERSATION_AGENT_NAME_TAG_PREFIX = 'crux-agent-name:'
export const CONVERSATION_AGENT_SPACE_TAG_PREFIX = 'crux-agent-space:'

const MAX_TAG_LENGTH = 64
const CONTROL_CHARS = /[\p{Cc}]/gu
const LEGACY_TITLE_PREFIX = /^\[([^\[\]]{1,40})\]\s+(.+)$/u

export interface ConversationKnownAgent {
  readonly id: string
  readonly name: string
  readonly spaceId?: string
  readonly spaceName?: string
  readonly avatarId?: CruxAgentAvatarId
}

export interface ConversationThreadAgentBinding {
  readonly id: string
  readonly name: string
  readonly spaceName?: string
  readonly avatarId?: CruxAgentAvatarId
  readonly legacy?: boolean
}

export interface ConversationAggregatedThread {
  readonly thread: OrchestrationV2AppThread
  readonly cwd: string
  readonly source: 'work' | 'code'
  readonly projectName: string
}

function sanitizeTagValue(prefix: string, raw: string): string | null {
  const cleaned = raw.replace(CONTROL_CHARS, '').trim()
  if (!cleaned) return null
  const budget = Math.max(1, MAX_TAG_LENGTH - prefix.length)
  const truncated = Array.from(cleaned).slice(0, budget).join('').trim()
  return truncated ? `${prefix}${truncated}` : null
}

/** 构造持久化到线程 tags 中的结构化 Agent 归属标签。 */
export function encodeConversationAgentTags(agent: {
  readonly id: string
  readonly name: string
  readonly spaceName?: string
}): string[] {
  const tags: string[] = []
  const idTag = sanitizeTagValue(CONVERSATION_AGENT_ID_TAG_PREFIX, agent.id)
  if (!idTag) return tags
  tags.push(idTag)
  const nameTag = sanitizeTagValue(CONVERSATION_AGENT_NAME_TAG_PREFIX, agent.name)
  if (nameTag) tags.push(nameTag)
  if (agent.spaceName) {
    const spaceTag = sanitizeTagValue(CONVERSATION_AGENT_SPACE_TAG_PREFIX, agent.spaceName)
    if (spaceTag) tags.push(spaceTag)
  }
  return tags
}

/** 从线程 tags（优先）或历史 `[Agent名] 标题` 兼容前缀中解析绑定的 Agent 身份。 */
export function resolveConversationThreadAgent(
  thread: Pick<OrchestrationV2AppThread, 'title' | 'tags'>,
  knownAgents: readonly ConversationKnownAgent[] = [],
): ConversationThreadAgentBinding | null {
  const tags = thread.tags ?? []
  let tagAgentId: string | undefined
  let tagAgentName: string | undefined
  let tagSpaceName: string | undefined
  for (const tag of tags) {
    if (tag.startsWith(CONVERSATION_AGENT_ID_TAG_PREFIX)) {
      const value = tag.slice(CONVERSATION_AGENT_ID_TAG_PREFIX.length).trim()
      if (value) tagAgentId = value
    } else if (tag.startsWith(CONVERSATION_AGENT_NAME_TAG_PREFIX)) {
      const value = tag.slice(CONVERSATION_AGENT_NAME_TAG_PREFIX.length).trim()
      if (value) tagAgentName = value
    } else if (tag.startsWith(CONVERSATION_AGENT_SPACE_TAG_PREFIX)) {
      const value = tag.slice(CONVERSATION_AGENT_SPACE_TAG_PREFIX.length).trim()
      if (value) tagSpaceName = value
    }
  }
  if (tagAgentId) {
    const matched = knownAgents.find((agent) => agent.id === tagAgentId)
    return {
      id: tagAgentId,
      name: matched?.name ?? tagAgentName ?? tagAgentId,
      spaceName: matched?.spaceName ?? tagSpaceName,
      avatarId: matched?.avatarId,
    }
  }

  // 向后兼容此前通过 `[Agent名] 原问题` 拼接标题创建的旧会话
  const legacyMatch = LEGACY_TITLE_PREFIX.exec(thread.title.trim())
  if (!legacyMatch) return null
  const prefixName = legacyMatch[1]?.trim()
  if (!prefixName) return null
  const matchedByName = knownAgents.find((agent) => agent.name.trim() === prefixName)
  if (!matchedByName) return null
  return {
    id: matchedByName.id,
    name: matchedByName.name,
    spaceName: matchedByName.spaceName,
    avatarId: matchedByName.avatarId,
    legacy: true,
  }
}

/** 展示会话标题时，剥离历史兼容数据中重复的 `[Agent名] ` 前缀及前导斜杠指令（如 `/artifacts design `）。 */
export function displayConversationThreadTitle(
  thread: Pick<OrchestrationV2AppThread, 'title' | 'tags'>,
  binding: ConversationThreadAgentBinding | null,
): string {
  let title = thread.title.trim()
  if (binding) {
    const prefix = `[${binding.name}]`
    if (title.startsWith(prefix)) {
      const rest = title.slice(prefix.length).trim()
      if (rest) title = rest
    }
  }
  const slash = parseLeadingSlashCommand(title, { allowSideChat: true })
  if (slash) {
    const cleaned = slash.body.trim()
    if (cleaned) return cleaned
    if (slash.description) return slash.description
    if (slash.badgeLabel) return slash.badgeLabel
  }
  return title || thread.title
}

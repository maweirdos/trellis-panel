import type { CruxAgentAvatarId } from '@shared/crux'
import type { OrchestrationV2AppThread } from './contracts'
import { parseLeadingSlashCommand } from './slashCommands'

export const CONVERSATION_AGENT_ID_TAG_PREFIX = 'crux-agent:'
export const CONVERSATION_AGENT_NAME_TAG_PREFIX = 'crux-agent-name:'
export const CONVERSATION_AGENT_SPACE_TAG_PREFIX = 'crux-agent-space:'
export const CONVERSATION_ORIGIN_KIND_TAG_PREFIX = 'crux-origin-kind:'
export const CONVERSATION_ORIGIN_ID_TAG_PREFIX = 'crux-origin-id:'
export const CONVERSATION_ORIGIN_PROVIDER_TAG_PREFIX = 'crux-origin-provider:'
export const CONVERSATION_ORIGIN_TITLE_TAG_PREFIX = 'crux-origin-title:'
export const CONVERSATION_ORIGIN_SCOPE_TAG_PREFIX = 'crux-origin-scope:'
export const CONVERSATION_BOT_OWNER_TAG_PREFIX = 'crux-bot-owner:'
export const CONVERSATION_TASK_EXECUTION_TAG = 'crux-task-execution'
export const CONVERSATION_TASK_ID_TAG_PREFIX = 'task:'
export const CONVERSATION_AGENT_WIRE_PREFIX_HEADER = '[Agent 岗位上下文]'
export const CONVERSATION_AGENT_WIRE_USER_MARKER = '\n---\n以下是用户本轮请求，请严格按上述岗位指令和技能规范执行与回复：\n'

/** 判断标签是否属于系统保留标签（不应作为用户自定义标签展示或误删）。 */
export function isSystemConversationTag(tag: string): boolean {
  return tag === CONVERSATION_TASK_EXECUTION_TAG
    || tag.startsWith('crux:')
    || tag.startsWith(CONVERSATION_TASK_ID_TAG_PREFIX)
    || tag.startsWith(CONVERSATION_AGENT_ID_TAG_PREFIX)
    || tag.startsWith(CONVERSATION_AGENT_NAME_TAG_PREFIX)
    || tag.startsWith(CONVERSATION_AGENT_SPACE_TAG_PREFIX)
    || tag.startsWith(CONVERSATION_ORIGIN_KIND_TAG_PREFIX)
    || tag.startsWith(CONVERSATION_ORIGIN_ID_TAG_PREFIX)
    || tag.startsWith(CONVERSATION_ORIGIN_PROVIDER_TAG_PREFIX)
    || tag.startsWith(CONVERSATION_ORIGIN_TITLE_TAG_PREFIX)
    || tag.startsWith(CONVERSATION_ORIGIN_SCOPE_TAG_PREFIX)
    || tag.startsWith(CONVERSATION_BOT_OWNER_TAG_PREFIX)
}

/** 识别并剥离首轮发往 Runtime 的 Agent 岗位上下文前缀，返回正文与起始偏移。 */
export function stripConversationAgentWirePrefix(text: string): { readonly body: string; readonly offset: number } {
  if (!text.startsWith(CONVERSATION_AGENT_WIRE_PREFIX_HEADER)) {
    return { body: text, offset: 0 }
  }
  const markerIndex = text.indexOf(CONVERSATION_AGENT_WIRE_USER_MARKER)
  if (markerIndex < 0) return { body: text, offset: 0 }
  const offset = markerIndex + CONVERSATION_AGENT_WIRE_USER_MARKER.length
  return { body: text.slice(offset), offset }
}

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

export type ConversationThreadSummary = OrchestrationV2AppThread & {
  readonly pendingApprovalCount?: number
}

export interface ConversationAggregatedThread {
  readonly thread: ConversationThreadSummary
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

export type ConversationOriginKind = 'space-task' | 'external-work' | 'direct'

export interface ConversationThreadOrigin {
  readonly kind: ConversationOriginKind
  readonly id: string
  readonly providerId: string
  readonly title?: string
  readonly scope?: string
}

/** 构造持久化到线程 tags 中的任务/工单来源标签。 */
export function encodeConversationOriginTags(origin: {
  readonly kind: ConversationOriginKind
  readonly id?: string
  readonly providerId?: string
  readonly title?: string
  readonly scope?: string
}): string[] {
  const tags: string[] = []
  const kindTag = sanitizeTagValue(CONVERSATION_ORIGIN_KIND_TAG_PREFIX, origin.kind)
  if (kindTag) tags.push(kindTag)
  if (origin.id) {
    const idTag = sanitizeTagValue(CONVERSATION_ORIGIN_ID_TAG_PREFIX, origin.id)
    if (idTag) tags.push(idTag)
  }
  if (origin.providerId) {
    const providerTag = sanitizeTagValue(CONVERSATION_ORIGIN_PROVIDER_TAG_PREFIX, origin.providerId)
    if (providerTag) tags.push(providerTag)
  }
  if (origin.title) {
    const titleTag = sanitizeTagValue(CONVERSATION_ORIGIN_TITLE_TAG_PREFIX, origin.title)
    if (titleTag) tags.push(titleTag)
  }
  if (origin.scope) {
    const scopeTag = sanitizeTagValue(CONVERSATION_ORIGIN_SCOPE_TAG_PREFIX, origin.scope)
    if (scopeTag) tags.push(scopeTag)
  }
  return tags
}

/** 从线程 tags 解析来源归属（空间任务 / 外部工作项 / 私聊）。 */
export function resolveConversationThreadOrigin(
  thread: Pick<OrchestrationV2AppThread, 'tags'>,
): ConversationThreadOrigin | null {
  const tags = thread.tags ?? []
  let kind: ConversationOriginKind | undefined
  let id = ''
  let providerId = ''
  let title: string | undefined
  let scope: string | undefined
  for (const tag of tags) {
    if (tag.startsWith(CONVERSATION_ORIGIN_KIND_TAG_PREFIX)) {
      const value = tag.slice(CONVERSATION_ORIGIN_KIND_TAG_PREFIX.length).trim()
      if (value === 'space-task' || value === 'external-work' || value === 'direct') {
        kind = value
      }
    } else if (tag.startsWith(CONVERSATION_ORIGIN_ID_TAG_PREFIX)) {
      const value = tag.slice(CONVERSATION_ORIGIN_ID_TAG_PREFIX.length).trim()
      if (value) id = value
    } else if (tag.startsWith(CONVERSATION_ORIGIN_PROVIDER_TAG_PREFIX)) {
      const value = tag.slice(CONVERSATION_ORIGIN_PROVIDER_TAG_PREFIX.length).trim()
      if (value) providerId = value
    } else if (tag.startsWith(CONVERSATION_ORIGIN_TITLE_TAG_PREFIX)) {
      const value = tag.slice(CONVERSATION_ORIGIN_TITLE_TAG_PREFIX.length).trim()
      if (value) title = value
    } else if (tag.startsWith(CONVERSATION_ORIGIN_SCOPE_TAG_PREFIX)) {
      const value = tag.slice(CONVERSATION_ORIGIN_SCOPE_TAG_PREFIX.length).trim()
      if (value) scope = value
    } else if (!id && tag.startsWith('task:')) {
      const value = tag.slice('task:'.length).trim()
      if (value) id = value
    }
  }
  if (!kind) {
    if (!id) return null
    kind = 'space-task'
  }
  if (kind === 'direct') {
    return { kind: 'direct', id: id || 'direct', providerId: providerId || 'crux', title, scope }
  }
  if (!id) return null
  return {
    kind,
    id,
    providerId: providerId || (kind === 'space-task' ? 'crux' : 'external'),
    title,
    scope,
  }
}

/** 构造 CruxBot 派发/关注来源标签（不吞并一线 Agent 归属）。 */
export function encodeConversationBotOwnerTags(botName = 'CruxBot'): string[] {
  const tag = sanitizeTagValue(CONVERSATION_BOT_OWNER_TAG_PREFIX, botName || 'CruxBot')
  return tag ? [tag] : []
}

/** 解析线程是否由 CruxBot 发起或关注。 */
export function resolveConversationBotOwner(
  thread: Pick<OrchestrationV2AppThread, 'tags'>,
): { readonly botId: string; readonly botName: string } | null {
  for (const tag of thread.tags ?? []) {
    if (tag.startsWith(CONVERSATION_BOT_OWNER_TAG_PREFIX)) {
      const value = tag.slice(CONVERSATION_BOT_OWNER_TAG_PREFIX.length).trim()
      if (value) return { botId: 'cruxbot', botName: value }
    }
  }
  return null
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

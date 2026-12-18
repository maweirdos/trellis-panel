import {
  findOpenArtifactTypeMeta,
  parseArtifactsSlashCommand,
  type OpenArtifactBuiltinTypeId,
} from '@shared/open-artifact'

export type SlashCommandIconKind =
  | 'artifacts'
  | OpenArtifactBuiltinTypeId
  | 'side'

export interface LeadingSlashCommand {
  readonly kind: 'artifacts' | 'side'
  readonly icon: SlashCommandIconKind
  readonly raw: string
  readonly commandText: string
  readonly subcommandText?: string
  readonly artifactType?: OpenArtifactBuiltinTypeId
  readonly badgeLabel: string
  readonly description: string
  readonly start: number
  readonly end: number
  readonly commandStart: number
  readonly commandEnd: number
  readonly subcommandStart?: number
  readonly subcommandEnd?: number
  readonly body: string
}

const SIDE_CHAT_SLASH_RE = /^(\s*)(\/(?:side|btw))(?=$|\s)([\s\S]*)$/i

export interface ParseLeadingSlashCommandOptions {
  /** Whether /side and /btw are active in this host surface. Defaults to true. */
  readonly allowSideChat?: boolean
}

/**
 * Parses a recognized leading slash command from a user prompt or sent message.
 * Only matches commands at the start of the message (ignoring leading whitespace),
 * staying aligned with runtime command dispatch rules.
 */
export function parseLeadingSlashCommand(
  text: string,
  options?: ParseLeadingSlashCommandOptions,
): LeadingSlashCommand | null {
  const artifacts = parseArtifactsSlashCommand(text)
  if (artifacts) {
    const meta = findOpenArtifactTypeMeta(artifacts.type)
    const icon: SlashCommandIconKind = artifacts.type ?? 'artifacts'
    const badgeLabel = meta?.shortLabel ?? '产物'
    const description = meta
      ? `交互产物 · ${meta.label}`
      : '交互产物（文档 / PPT / 白板 / 网页设计）'
    return {
      kind: 'artifacts',
      icon,
      raw: text.slice(artifacts.start, artifacts.end),
      commandText: artifacts.commandText,
      subcommandText: artifacts.subcommandText,
      artifactType: artifacts.type,
      badgeLabel,
      description,
      start: artifacts.start,
      end: artifacts.end,
      commandStart: artifacts.commandStart,
      commandEnd: artifacts.commandEnd,
      subcommandStart: artifacts.subcommandStart,
      subcommandEnd: artifacts.subcommandEnd,
      body: artifacts.body,
    }
  }

  if (options?.allowSideChat !== false) {
    const side = SIDE_CHAT_SLASH_RE.exec(text)
    if (side) {
      const leading = side[1] ?? ''
      const commandText = side[2] ?? '/side'
      const tail = side[3] ?? ''
      const start = leading.length
      const end = start + commandText.length
      return {
        kind: 'side',
        icon: 'side',
        raw: commandText,
        commandText,
        badgeLabel: '侧聊',
        description: '在新的侧聊里问一个旁支问题',
        start,
        end,
        commandStart: start,
        commandEnd: end,
        body: tail.trim(),
      }
    }
  }

  return null
}

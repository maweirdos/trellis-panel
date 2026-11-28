import {
  BarChart3,
  Clapperboard,
  Component,
  FileText,
  Globe,
  Layers,
  MessagesSquare,
  Palette,
  PanelsTopLeft,
  PenTool,
  Presentation,
  SlidersHorizontal,
  Table2,
  type LucideIcon,
} from 'lucide-react'
import {
  parseLeadingSlashCommand,
  type LeadingSlashCommand,
  type SlashCommandIconKind,
} from '../../../shared/conversation/slashCommands'

export const SLASH_COMMAND_ICONS: Record<SlashCommandIconKind, LucideIcon> = {
  artifacts: Layers,
  design: PanelsTopLeft,
  slides: Presentation,
  whiteboard: PenTool,
  docs: FileText,
  'design-system': Palette,
  sheets: Table2,
  data: BarChart3,
  motion: Clapperboard,
  page: Globe,
  side: MessagesSquare,
}

export function resolveSlashMenuCommandIcon(
  type: 'model' | 'side' | 'artifacts' | 'skill',
  commandText?: string,
): LucideIcon {
  if (type === 'model') return SlidersHorizontal
  if (type === 'side') return MessagesSquare
  if (type === 'skill') return Component
  const parsed = commandText ? parseLeadingSlashCommand(commandText) : null
  return SLASH_COMMAND_ICONS[parsed?.icon ?? 'artifacts']
}

export function SlashCommandChip({
  command,
  variant = 'sent',
}: {
  readonly command: LeadingSlashCommand
  readonly variant?: 'sent' | 'queued'
}) {
  const Icon = SLASH_COMMAND_ICONS[command.icon]
  return (
    <span
      className={variant === 'queued'
        ? 'conversation-slash-chip conversation-slash-chip-queued'
        : 'conversation-slash-chip'}
      data-command-kind={command.kind}
      data-command-icon={command.icon}
      title={command.description}
    >
      <Icon size={12} strokeWidth={1.9} aria-hidden="true" />
      <span className="conversation-slash-chip-cmd">{command.commandText}</span>
      {command.subcommandText && (
        <span className="conversation-slash-chip-arg">{command.subcommandText}</span>
      )}
    </span>
  )
}

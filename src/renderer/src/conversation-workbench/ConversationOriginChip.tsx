import type { JSX } from 'react'
import { ArrowUpRight, Sparkles } from 'lucide-react'
import type { BotAdoptedThreadView } from '../../../shared/bot-domain'
import type { OrchestrationV2AppThread } from '../../../shared/conversation/contracts'
import {
  resolveConversationBotOwner,
  resolveConversationThreadOrigin,
  type ConversationThreadOrigin,
} from '../../../shared/conversation/agent-binding'
import type { TaskExecutionSession } from '../../../shared/task-execution-session'
import { openExternalWorkItemInMyTasks } from '../external-work/store'
import { useApp } from '../store'
import { useCrux } from '../crux/store'

export function resolveThreadOriginMeta(
  thread: Pick<OrchestrationV2AppThread, 'tags'> | null | undefined,
  session?: TaskExecutionSession | null,
): ConversationThreadOrigin | null {
  return resolveOriginFallback(thread, session)
}

function resolveOriginFallback(
  thread: Pick<OrchestrationV2AppThread, 'tags'> | null | undefined,
  session?: TaskExecutionSession | null,
): ConversationThreadOrigin | null {
  const fromTags = thread ? resolveConversationThreadOrigin(thread) : null
  if (fromTags) return fromTags
  if (session?.externalRef) {
    return {
      kind: 'external-work',
      id: session.externalRef.displayKey,
      providerId: session.externalRef.providerId,
      title: session.brief.taskTitle,
      scope: `${session.externalRef.connectionId}:${session.externalRef.remoteId}`,
    }
  }
  if (session?.taskId) {
    return {
      kind: 'space-task',
      id: session.taskId,
      providerId: 'crux',
      title: session.brief.taskTitle,
      scope: session.spaceId,
    }
  }
  return null
}

function formatOriginLabel(origin: ConversationThreadOrigin): { short: string; tooltip: string } | null {
  if (origin.kind === 'external-work') {
    const providerLabel = origin.providerId === 'jira' ? 'Jira' : origin.providerId.toUpperCase()
    return {
      short: `↳ ${providerLabel} · ${origin.id}`,
      tooltip: `打开 ${providerLabel} 工单 ${origin.id}${origin.title ? `：${origin.title}` : ''}`,
    }
  }
  if (origin.kind === 'space-task') {
    return {
      short: `↳ 任务 · ${origin.id}`,
      tooltip: `打开空间任务 ${origin.id}${origin.title ? `：${origin.title}` : ''}`,
    }
  }
  return null
}

/** 仅在用户主动点击溯源芯片时，跳转到原任务详情或外部工单抽屉。 */
export function openWorkOrigin(
  origin: ConversationThreadOrigin,
  fallbackSession?: TaskExecutionSession | null,
): void {
  if (origin.kind === 'space-task') {
    const crux = useCrux.getState()
    const task = crux.snapshot?.tasks.find((item) => item.id === origin.id)
    crux.setModule(task ? 'tasks' : 'my-tasks')
    useApp.getState().setPage('crux')
    // setModule / setCurrentSpace 会重置 openTaskId，openTask 必须在最后调用并自动切换所属空间
    useCrux.getState().openTask(origin.id)
    return
  }
  if (origin.kind === 'external-work') {
    if (fallbackSession?.externalRef) {
      openExternalWorkItemInMyTasks({
        providerId: fallbackSession.externalRef.providerId,
        connectionId: fallbackSession.externalRef.connectionId,
        instanceId: fallbackSession.externalRef.instanceId,
        remoteId: fallbackSession.externalRef.remoteId,
        displayKey: fallbackSession.externalRef.displayKey,
      })
      return
    }
    const colonIndex = origin.scope?.indexOf(':') ?? -1
    const connectionId = colonIndex > 0 ? origin.scope!.slice(0, colonIndex) : undefined
    const remoteId = colonIndex > 0 ? origin.scope!.slice(colonIndex + 1) : undefined
    openExternalWorkItemInMyTasks({
      providerId: origin.providerId,
      connectionId,
      remoteId,
      displayKey: origin.id,
    })
  }
}

export function ConversationOriginChip({
  thread,
  session,
  compact = false,
}: {
  thread?: Pick<OrchestrationV2AppThread, 'tags'> | null
  session?: TaskExecutionSession | null
  compact?: boolean
}): JSX.Element | null {
  const origin = resolveOriginFallback(thread, session)
  if (!origin) return null
  const label = formatOriginLabel(origin)
  if (!label) return null

  return (
    <button
      type="button"
      onClick={() => openWorkOrigin(origin, session)}
      title={label.tooltip}
      className={
        compact
          ? 'inline-flex max-w-[180px] shrink-0 items-center gap-1 rounded-full border border-my-line bg-my-layer-1 px-2 py-0.5 text-my-2xs font-medium text-my-secondary transition-colors hover:border-my-line-strong hover:bg-my-hover hover:text-my-primary'
          : 'inline-flex max-w-[220px] shrink-0 items-center gap-1 rounded-full border border-my-line bg-my-layer-1 px-2.5 py-0.5 text-my-2xs font-medium text-my-secondary transition-colors hover:border-my-line-strong hover:bg-my-hover hover:text-my-primary'
      }
    >
      <span className="truncate font-mono">{label.short}</span>
      <ArrowUpRight size={11} className="shrink-0 text-my-tertiary" aria-hidden="true" />
    </button>
  )
}

export function ConversationBotOwnerChip({
  thread,
  route,
  session,
  onOpenBot,
}: {
  thread?: Pick<OrchestrationV2AppThread, 'tags'> | null
  route?: BotAdoptedThreadView | null
  session?: TaskExecutionSession | null
  onOpenBot?: () => void
}): JSX.Element | null {
  const botOwner = thread ? resolveConversationBotOwner(thread) : null
  const activeAdopted = route && route.adoptedState && route.adoptedState !== 'released' ? route : null
  const label = activeAdopted
    ? activeAdopted.adoptedState === 'paused_needs_you'
      ? 'CruxBot 待你拍板'
      : 'CruxBot 托管中'
    : botOwner || session?.delegatedByBot
      ? '由 CruxBot 派发'
      : null
  if (!label) return null

  const tooltip = activeAdopted
    ? `${label}：点击查看 CruxBot 托管进展`
    : `${label}，一线执行归属保持当前 Agent；点击打开 CruxBot`

  return (
    <button
      type="button"
      onClick={() => onOpenBot?.()}
      title={tooltip}
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-my-line bg-my-layer-1 px-2 py-0.5 text-my-2xs text-my-secondary transition-colors hover:border-my-line-strong hover:bg-my-hover hover:text-my-primary"
    >
      <Sparkles size={11} className="shrink-0 text-my-icon-accent" aria-hidden="true" />
      <span>{label}</span>
    </button>
  )
}

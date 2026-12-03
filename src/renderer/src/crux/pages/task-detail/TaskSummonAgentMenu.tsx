import { useMemo, type JSX } from 'react'
import { Bot, ChevronDown, MessageSquare, Play, Sparkles, Wand2 } from 'lucide-react'
import type { CruxRuntimeKind, CruxSnapshot, CruxTask } from '@shared/crux'
import { Button, Dropdown, DropdownDivider, DropdownHeader, DropdownItem } from '../../../my/ui'
import { AgentAvatar } from '../../AgentAvatar'
import { listChatEligibleAgents, useAgentChatBridge } from '../../agent-chat-bridge'
import { useCollaborationPlatform } from '../../collaboration-platform-store'
import type { CompanionHostBridge } from '../../companion/types'

export interface TaskSummonAgentMenuProps {
  snapshot: CruxSnapshot
  task: CruxTask
  variant: 'rail' | 'inline'
  desktop: boolean
  disabled?: boolean
  companion?: CompanionHostBridge
  workSources: ReadonlyArray<{ id: string; title: string }>
  canResumeOrdinaryChat?: boolean
  canOpenLegacyResearch?: boolean
  onOpenWorkThread?: (conversationId: string) => void
  onOpenOrdinaryChat?: () => void
  onOpenLegacyResearch?: () => void
  onOpenRuns?: () => void
}

function buildTaskContextSeed(task: CruxTask): string {
  const snippet = (task.description ?? '').trim().slice(0, 260)
  return `围绕任务 ${task.id}「${task.title}」协同处理：${snippet ? `\n> ${snippet}` : ''}`
}

export function TaskSummonAgentMenu({
  snapshot,
  task,
  variant,
  desktop,
  disabled = false,
  companion,
  workSources,
  canResumeOrdinaryChat = false,
  canOpenLegacyResearch = false,
  onOpenWorkThread,
  onOpenOrdinaryChat,
  onOpenLegacyResearch,
  onOpenRuns
}: TaskSummonAgentMenuProps): JSX.Element {
  const aiTaskActions = useCollaborationPlatform((state) => state.aiTaskActions)

  const eligibleAgents = useMemo(() => {
    const all = listChatEligibleAgents(snapshot)
    const inSpace = all.filter((entry) => entry.agent.spaceId === task.spaceId)
    const others = all.filter((entry) => entry.agent.spaceId !== task.spaceId)
    return [...inSpace, ...others].slice(0, 8)
  }, [snapshot, task.spaceId])

  const quickActions = useMemo(() => (
    aiTaskActions
      .filter((action) => action.spaceId === null || action.spaceId === task.spaceId)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.order - b.order)
      .slice(0, 4)
  ), [aiTaskActions, task.spaceId])

  const launchAgent = (
    agent: { id: string; name: string; runtimeKind: CruxRuntimeKind; workingDirectory: 'repo' | 'temp' } | null,
    prompt?: string
  ): void => {
    if (companion && desktop) {
      companion.openAgentChat({
        agentId: agent?.id ?? null,
        agentName: agent?.name ?? '小助手',
        runtimeKind: agent?.runtimeKind,
        workingDirectory: agent?.workingDirectory,
        draftText: prompt ?? buildTaskContextSeed(task),
        draftMode: prompt ? 'replace' : 'append',
        freshThread: false
      })
      return
    }
    if (desktop) {
      useAgentChatBridge.getState().startAgentChat(
        agent?.id ?? null,
        agent ? { runtimeKind: agent.runtimeKind, workingDirectory: agent.workingDirectory } : undefined
      )
      return
    }
    onOpenLegacyResearch?.()
  }

  return (
    <Dropdown
      align={variant === 'rail' ? 'right' : 'left'}
      width={256}
      trigger={({ toggle, open }) => (
        variant === 'rail' ? (
          <Button
            variant="soft"
            className="w-full justify-between"
            disabled={disabled}
            aria-expanded={open}
            aria-haspopup="true"
            onClick={toggle}
          >
            <span className="inline-flex min-w-0 items-center gap-2">
              <Sparkles size={14} className="shrink-0 text-my-icon-primary" aria-hidden="true" />
              <span className="truncate font-medium">召唤 Agent</span>
            </span>
            <ChevronDown size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          </Button>
        ) : (
          <Button
            size="sm"
            variant="soft"
            disabled={disabled}
            aria-expanded={open}
            aria-haspopup="true"
            onClick={toggle}
          >
            <Sparkles size={13} className="shrink-0 text-my-icon-primary" aria-hidden="true" />
            <span>召唤 Agent</span>
            <ChevronDown size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          </Button>
        )
      )}
    >
      {(close) => (
        <div className="my-scrollbar max-h-96 overflow-y-auto">
          {desktop && (
            <>
              <DropdownHeader>右侧并肩对话与调研</DropdownHeader>
              <DropdownItem
                icon={<Sparkles size={14} />}
                onClick={() => {
                  close()
                  launchAgent(null)
                }}
              >
                默认小助手
              </DropdownItem>
              {eligibleAgents.map(({ agent, spaceName }) => (
                <DropdownItem
                  key={agent.id}
                  icon={<AgentAvatar avatarId={agent.avatarId} size={18} />}
                  trailing={agent.spaceId !== task.spaceId ? <span className="text-my-2xs text-my-tertiary">{spaceName}</span> : undefined}
                  onClick={() => {
                    close()
                    launchAgent(agent)
                  }}
                >
                  {agent.name}
                </DropdownItem>
              ))}
            </>
          )}

          {!desktop && canOpenLegacyResearch && onOpenLegacyResearch && (
            <>
              <DropdownHeader>智能调研</DropdownHeader>
              <DropdownItem
                icon={<Sparkles size={14} />}
                onClick={() => {
                  close()
                  onOpenLegacyResearch()
                }}
              >
                Agent 调研摘要
              </DropdownItem>
            </>
          )}

          {(workSources.length > 0 || (desktop && canResumeOrdinaryChat)) && (
            <>
              <DropdownDivider />
              <DropdownHeader>本任务已关联对话</DropdownHeader>
              {desktop && canResumeOrdinaryChat && onOpenOrdinaryChat && (
                <DropdownItem
                  icon={<MessageSquare size={14} />}
                  onClick={() => {
                    close()
                    onOpenOrdinaryChat()
                  }}
                >
                  打开原任务专属对话
                </DropdownItem>
              )}
              {workSources.map((link) => (
                <DropdownItem
                  key={link.id}
                  icon={<MessageSquare size={14} />}
                  onClick={() => {
                    close()
                    onOpenWorkThread?.(link.id)
                  }}
                >
                  {link.title}
                </DropdownItem>
              ))}
            </>
          )}

          {desktop && quickActions.length > 0 && (
            <>
              <DropdownDivider />
              <DropdownHeader>快捷 AI 指令</DropdownHeader>
              {quickActions.map((action) => (
                <DropdownItem
                  key={action.id}
                  icon={<Wand2 size={14} />}
                  onClick={() => {
                    close()
                    launchAgent(
                      eligibleAgents[0]?.agent ?? null,
                      `${action.prompt}\n\n任务：${task.id} · ${task.title}`
                    )
                  }}
                >
                  {action.title}
                </DropdownItem>
              ))}
            </>
          )}

          {onOpenRuns && (
            <>
              <DropdownDivider />
              <DropdownItem
                icon={<Play size={14} />}
                onClick={() => {
                  close()
                  onOpenRuns()
                }}
              >
                派发后台执行 / 查看记录
              </DropdownItem>
            </>
          )}

          {desktop && canOpenLegacyResearch && onOpenLegacyResearch && (
            <DropdownItem
              icon={<Bot size={14} />}
              onClick={() => {
                close()
                onOpenLegacyResearch()
              }}
            >
              快速只读调研摘要
            </DropdownItem>
          )}
        </div>
      )}
    </Dropdown>
  )
}

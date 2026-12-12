import { useMemo, useState, type JSX, type MouseEvent, type ReactNode } from 'react'
import { Loader2, Plus, Settings2, SlidersHorizontal, Users } from 'lucide-react'
import type { CruxAgent, CruxCrew, CruxSnapshot, CruxTask } from '@shared/crux'
import type {
  TaskExecutionIsolation,
  TaskExecutionLaunchRequest,
  TaskExecutionSession,
} from '@shared/task-execution-session'
import { getRuntimeInventorySnapshot } from '../../acp/useRuntimeInventoryRefresh'
import {
  Button,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  SearchInput,
  Tooltip,
} from '../../my/ui'
import { AgentAvatar } from '../AgentAvatar'
import { useCollaborationPlatform } from '../collaboration-platform-store'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import { useLocalExecutionSlot } from '../local-execution-slot'
import { CreateAgentModal } from '../pages/AgentModals'
import { useCrux } from '../store'
import { projectRepoMemoryKey, resolveAgentRuntimeMode } from '@workspace/collaboration/execution/agent-config'
import {
  buildExecutorPayload,
  compactBasename,
  countActiveForChoice,
  fetchApprovedRuleTitles,
  hasLaunchExecutors,
  listLaunchExecutors,
  resolveCandidateRepo,
  resolveLaunchSubject,
  resolvePolicyAgent,
  type ExecutorChoice,
} from './launch-helpers'
import type { TaskLaunchSubject } from '@workspace/collaboration/execution/subjects'
import { TaskLaunchModal } from './TaskLaunchModal'
import { useTaskExecutions } from './useTaskExecutions'
import './task-execution.css'

export { hasLaunchExecutors } from './launch-helpers'

interface ModalLaunchState {
  open: boolean
  choiceKey?: string
  error?: string | null
  autoPickRepo?: boolean
}

export function useInlineAgentCreator(
  onCreatedCallback?: (agentId: string) => void,
): {
  newlyCreatedAgentId: string | null
  openCreateAgent: (opts: { spaceId: string; initialRepoPath?: string }) => void
  createModalNode: ReactNode
} {
  const workspaceContext = useCrux((state) => state.workspaceContext)
  const snapshot = useCrux((state) => state.snapshot)
  const currentSpaceId = useCrux((state) => state.currentSpaceId)
  const [modalOpts, setModalOpts] = useState<{ spaceId: string; initialRepoPath?: string } | null>(null)
  const [newlyCreatedAgentId, setNewlyCreatedAgentId] = useState<string | null>(null)

  const fallbackSpaceId =
    currentSpaceId || snapshot?.spaces.find((item) => !item.archived)?.id || 'default'
  const machineName =
    workspaceContext.state === 'local'
      ? '本机工作台'
      : workspaceContext.projectName ?? '团队机器'

  const createModalNode = modalOpts ? (
    <CreateAgentModal
      open={Boolean(modalOpts)}
      defaultSpaceId={modalOpts.spaceId || fallbackSpaceId}
      initialRepoPath={modalOpts.initialRepoPath}
      detectedRuntimes={getRuntimeInventorySnapshot()}
      machineName={machineName}
      onClose={() => setModalOpts(null)}
      onCreated={(agentId) => {
        setNewlyCreatedAgentId(agentId)
        setModalOpts(null)
        onCreatedCallback?.(agentId)
      }}
    />
  ) : null

  return {
    newlyCreatedAgentId,
    openCreateAgent: (opts) => setModalOpts(opts),
    createModalNode,
  }
}

export interface TaskLaunchPopoverProps {
  subject?: TaskLaunchSubject
  snapshot?: CruxSnapshot
  task?: CruxTask
  companion?: CompanionHostBridge
  onOpenSession?: (session: TaskExecutionSession) => void
  onSessionLaunched?: (session: TaskExecutionSession) => void
  disabled?: boolean
  align?: 'left' | 'right'
  placement?: 'auto' | 'top' | 'bottom'
  className?: string
  trigger: (ctx: { open: boolean; toggle: () => void; hasExecutors: boolean }) => JSX.Element
}

function choiceDisplayName(choice: ExecutorChoice): string {
  return choice.kind === 'defined_agent' ? choice.agent.name : choice.crew.name
}

function matchesSearch(choice: ExecutorChoice, query: string): boolean {
  if (!query) return true
  const q = query.toLowerCase()
  if (choiceDisplayName(choice).toLowerCase().includes(q)) return true
  const desc = choice.kind === 'defined_agent' ? choice.agent.description : choice.crew.description
  return (desc ?? '').toLowerCase().includes(q)
}

export function TaskLaunchPopover({
  subject: subjectProp,
  snapshot: snapshotProp,
  task: taskProp,
  companion,
  onOpenSession,
  onSessionLaunched,
  disabled = false,
  align = 'right',
  placement = 'auto',
  className,
  trigger,
}: TaskLaunchPopoverProps): JSX.Element {
  const workspaceContext = useCrux((state) => state.workspaceContext)
  const storeSnapshot = useCrux((state) => state.snapshot)
  const currentSpaceId = useCrux((state) => state.currentSpaceId)
  const setModule = useCrux((state) => state.setModule)

  const sessions = useTaskExecutions((state) => state.sessions)
  const launch = useTaskExecutions((state) => state.launch)

  const resolveAgentSlot = useLocalExecutionSlot((state) => state.resolveAgentSlot)
  const getAgentMeta = useCollaborationPlatform((state) => state.getAgentMeta)
  const getProjectRepo = useCollaborationPlatform((state) => state.getProjectRepo)
  const rememberProjectRepo = useCollaborationPlatform((state) => state.rememberProjectRepo)
  const runtimeLaunchConfigs = useCollaborationPlatform((state) => state.runtimeLaunchConfigs)

  const resolvedSnapshot = snapshotProp ?? storeSnapshot
  const subject = useMemo(
    () => resolveLaunchSubject(subjectProp, taskProp, resolvedSnapshot, workspaceContext.key),
    [resolvedSnapshot, subjectProp, taskProp, workspaceContext.key],
  )
  const isExternalSubject = subject.spaceId.startsWith('external:')
  const hasExecutors = useMemo(
    () => hasLaunchExecutors(resolvedSnapshot, subjectProp, taskProp),
    [resolvedSnapshot, subjectProp, taskProp],
  )

  const { allAgents, definedCrews } = useMemo(
    () => listLaunchExecutors(resolvedSnapshot, subject),
    [resolvedSnapshot, subject],
  )

  const allChoices = useMemo<ExecutorChoice[]>(() => {
    const agentChoices: ExecutorChoice[] = allAgents.map((agent: CruxAgent) => ({
      key: `agent:${agent.id}`,
      kind: 'defined_agent',
      agent,
    }))
    const crewChoices: ExecutorChoice[] = definedCrews.map((crew: CruxCrew) => ({
      key: `crew:${crew.id}`,
      kind: 'crew',
      crew,
    }))
    return [...agentChoices, ...crewChoices]
  }, [allAgents, definedCrews])

  const [search, setSearch] = useState('')
  const [launchingKey, setLaunchingKey] = useState<string | null>(null)
  const [modalState, setModalState] = useState<ModalLaunchState>({ open: false })

  const { openCreateAgent, createModalNode } = useInlineAgentCreator((agentId) => {
    setModalState({
      open: true,
      choiceKey: `agent:${agentId}`,
      error: null,
      autoPickRepo: false,
    })
  })

  const createSpaceId = useMemo(() => {
    if (!isExternalSubject && subject.spaceId) return subject.spaceId
    if (currentSpaceId) return currentSpaceId
    return resolvedSnapshot?.spaces.find((item) => !item.archived)?.id ?? ''
  }, [currentSpaceId, isExternalSubject, resolvedSnapshot?.spaces, subject.spaceId])

  const filteredChoices = useMemo(() => {
    const keyword = search.trim()
    return allChoices.filter((choice) => matchesSearch(choice, keyword))
  }, [allChoices, search])

  const describeChoiceRow = (choice: ExecutorChoice): string => {
    const policyAgent = resolvePolicyAgent(choice, resolvedSnapshot)
    const slot = policyAgent
      ? resolveAgentSlot(policyAgent.id, {
          runtimeKind: policyAgent.runtimeKind,
          workingDirectory: policyAgent.workingDirectory,
        }).slot
      : undefined
    const meta = policyAgent ? getAgentMeta(policyAgent.id) : undefined
    const candidateRepo = resolveCandidateRepo(sessions, subject, policyAgent, slot, getProjectRepo)
    const active = countActiveForChoice(sessions, choice)
    const parts: string[] = []
    if (candidateRepo) {
      parts.push(compactBasename(candidateRepo))
    } else if (choice.kind === 'crew') {
      parts.push(`${choice.crew.members.length} 名成员 · 待选目录`)
    } else {
      parts.push('待选目录')
    }
    if (active > 0) {
      parts.push(`工作中 ${active}/${meta?.concurrency ?? 2}`)
    }
    return parts.join(' · ')
  }

  const openConfigModal = (
    choiceKey?: string,
    options?: { error?: string | null; autoPickRepo?: boolean },
  ): void => {
    setModalState({
      open: true,
      choiceKey,
      error: options?.error ?? null,
      autoPickRepo: Boolean(options?.autoPickRepo),
    })
  }

  const handleQuickLaunch = async (choice: ExecutorChoice, closeMenu: () => void): Promise<void> => {
    if (launchingKey) return
    const policyAgent = resolvePolicyAgent(choice, resolvedSnapshot)
    const slot = policyAgent
      ? resolveAgentSlot(policyAgent.id, {
          runtimeKind: policyAgent.runtimeKind,
          workingDirectory: policyAgent.workingDirectory,
        }).slot
      : undefined
    const agentMeta = policyAgent ? getAgentMeta(policyAgent.id) : undefined
    const intent = subject.defaultIntent
    const isReadonly = intent === 'plan' || intent === 'review'
    const candidateRepo = resolveCandidateRepo(sessions, subject, policyAgent, slot, getProjectRepo)

    if (!candidateRepo && !isReadonly) {
      closeMenu()
      openConfigModal(choice.key, { autoPickRepo: true })
      return
    }

    const payloadExecutor = buildExecutorPayload(choice, resolvedSnapshot)
    if (!payloadExecutor) return

    setLaunchingKey(choice.key)
    // 秒开架构：不再在下拉菜单里同步阻塞等 inspectRepo + listEngines！
    // 直接根据 Agent 预设槽位与 Runtime 默认配置组装请求，立即切入执行舞台，由后台并行准备工作树与单引擎探测。
    const runtimeKey = slot?.runtimeKind ?? payloadExecutor.preferredRuntimeKind ?? 'codex'
    const preferredInstanceId =
      runtimeKey === 'claude-code' ? 'claude' : runtimeKey === 'custom' ? 'pi' : 'codex'
    const runtimeCfg =
      runtimeLaunchConfigs[preferredInstanceId]
      ?? runtimeLaunchConfigs[runtimeKey]
      ?? (preferredInstanceId === 'claude' ? runtimeLaunchConfigs['claude-code'] : undefined)
    const presetModel =
      slot?.model && slot.model !== 'follow-runtime' ? slot.model : undefined
    const presetEffort =
      (presetModel ? runtimeCfg?.reasoningEffortByModel?.[presetModel] : undefined)
      ?? runtimeCfg?.defaultReasoningEffort
    const modelOptions =
      presetEffort && preferredInstanceId === 'codex'
        ? [{ id: 'reasoningEffort', value: presetEffort }]
        : undefined

    const ruleTitles = isExternalSubject
      ? []
      : await fetchApprovedRuleTitles(isExternalSubject, subject.spaceId, workspaceContext).catch(() => [])
    const isolation: TaskExecutionIsolation = isReadonly
      ? 'readonly'
      : agentMeta?.isolationMode === 'in_place'
        ? 'direct'
        : 'worktree'
    const runtimeMode =
      agentMeta && slot ? resolveAgentRuntimeMode(agentMeta, slot) : ('full-access' as const)
    const spaceName = resolvedSnapshot?.spaces.find((item) => item.id === subject.spaceId)?.name

    if (candidateRepo) {
      rememberProjectRepo(projectRepoMemoryKey(subject), candidateRepo)
    }

    const request: TaskExecutionLaunchRequest = {
      workspaceKey: subject.workspaceKey ?? workspaceContext.key,
      spaceId: subject.spaceId,
      ...(spaceName ? { spaceName } : {}),
      taskId: subject.taskId,
      ...(subject.taskCreatedAt ? { taskCreatedAt: subject.taskCreatedAt } : {}),
      taskTitle: subject.taskTitle,
      ...(subject.taskDescription ? { taskDescription: subject.taskDescription } : {}),
      ...(subject.acceptanceCriteria.length > 0 ? { acceptanceCriteria: subject.acceptanceCriteria } : {}),
      ...(subject.confirmedNotes.length > 0 ? { confirmedNotes: subject.confirmedNotes } : {}),
      ...(subject.pinnedMaterials.length > 0 ? { pinnedMaterials: subject.pinnedMaterials } : {}),
      ...(ruleTitles.length > 0 ? { matchedRuleTitles: ruleTitles } : {}),
      ...payloadExecutor,
      intent,
      isolation,
      ...(candidateRepo ? { repoRoot: candidateRepo } : {}),
      instanceId: preferredInstanceId,
      ...(presetModel ? { model: presetModel } : {}),
      ...(modelOptions?.length ? { modelOptions } : {}),
      runtimeMode,
      maxConcurrency: agentMeta?.concurrency ?? (isolation === 'worktree' ? 2 : 1),
      ...(subject.externalRef ? { externalRef: subject.externalRef } : {}),
    }

    const result = await launch(request)
    setLaunchingKey(null)
    closeMenu()
    if (!result.ok) {
      openConfigModal(choice.key, { error: result.error })
      return
    }
    companion?.openTaskExecution({
      sessionId: result.data.id,
      taskId: subject.taskId,
      title: `${subject.taskId} · ${subject.taskTitle}`,
    })
    onSessionLaunched?.(result.data)
    onOpenSession?.(result.data)
  }

  return (
    <>
      <Dropdown
        align={align}
        placement={placement}
        gap={6}
        width={272}
        layoutKey={filteredChoices.length}
        disabled={disabled}
        className={className}
        onOpenChange={(open) => {
          if (!open) setSearch('')
        }}
        trigger={({ open, toggle }) => trigger({ open, toggle, hasExecutors })}
      >
        {(close) =>
          allChoices.length === 0 ? (
            <div className="te-quick-empty">
              <div className="te-quick-empty-title">请先创建执行 Agent</div>
              <p className="te-quick-empty-desc">
                先为当前空间配置一个专属 Agent，之后即可一键派发并自动打开右侧执行台。
              </p>
              <div className="te-quick-empty-actions">
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => {
                    close()
                    openCreateAgent({ spaceId: createSpaceId })
                  }}
                >
                  <Plus size={12} aria-hidden="true" />
                  <span>创建专属 Agent…</span>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    close()
                    setModule('all-agents')
                  }}
                >
                  <span>前往全部 Agent</span>
                </Button>
              </div>
            </div>
          ) : (
            <div className="te-quick-menu">
              {allChoices.length >= 5 ? (
                <div className="te-quick-search">
                  <SearchInput
                    size="sm"
                    autoFocus
                    value={search}
                    onChange={setSearch}
                    placeholder="搜索 Agent 或小队…"
                    ariaLabel="搜索 Agent 或小队"
                  />
                </div>
              ) : null}

              <DropdownHeader>指派并立即启动</DropdownHeader>

              {filteredChoices.length > 0 ? (
                <div className="te-quick-list">
                  {filteredChoices.map((choice) => {
                    const isLaunching = launchingKey === choice.key
                    const subText = describeChoiceRow(choice)
                    return (
                      <div key={choice.key} className="te-quick-row">
                        <button
                          type="button"
                          className="te-quick-row-main"
                          disabled={Boolean(launchingKey)}
                          aria-busy={isLaunching}
                          onClick={() => {
                            void handleQuickLaunch(choice, close)
                          }}
                        >
                          <span className="te-quick-row-avatar" aria-hidden="true">
                            {choice.kind === 'defined_agent' ? (
                              <AgentAvatar avatarId={choice.agent.avatarId} size={20} />
                            ) : (
                              <span className="te-quick-crew-icon">
                                <Users size={12} />
                              </span>
                            )}
                          </span>
                          <span className="te-quick-row-text">
                            <span className="te-quick-row-name">{choiceDisplayName(choice)}</span>
                            <span className="te-quick-row-sub">{subText}</span>
                          </span>
                          {isLaunching ? (
                            <Loader2 size={13} className="animate-spin te-quick-spinner" aria-hidden="true" />
                          ) : null}
                        </button>
                        <Tooltip label="配置仓库、模型或模式…">
                          <button
                            type="button"
                            className="my-icon-control te-quick-row-gear"
                            aria-label={`配置 ${choiceDisplayName(choice)} 的工作区参数`}
                            disabled={Boolean(launchingKey)}
                            onClick={(event: MouseEvent<HTMLButtonElement>) => {
                              event.stopPropagation()
                              close()
                              openConfigModal(choice.key)
                            }}
                          >
                            <Settings2 size={13} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <div className="te-quick-no-match">未找到匹配的 Agent 或小队</div>
              )}

              <DropdownDivider />

              <DropdownItem
                icon={<SlidersHorizontal size={13} aria-hidden="true" />}
                onClick={() => {
                  close()
                  openConfigModal(allChoices[0]?.key)
                }}
              >
                自定义工作区参数…
              </DropdownItem>
              <DropdownItem
                icon={<Plus size={13} aria-hidden="true" />}
                onClick={() => {
                  close()
                  openCreateAgent({ spaceId: createSpaceId })
                }}
              >
                新建专属 Agent…
              </DropdownItem>
            </div>
          )
        }
      </Dropdown>

      <TaskLaunchModal
        open={modalState.open}
        onClose={() => setModalState((prev) => ({ ...prev, open: false, error: null, autoPickRepo: false }))}
        subject={subjectProp}
        snapshot={snapshotProp}
        task={taskProp}
        initialChoiceKey={modalState.choiceKey}
        initialError={modalState.error}
        autoPickRepoOnMissing={modalState.autoPickRepo}
        companion={companion}
        onOpenSession={onOpenSession}
        onSessionLaunched={onSessionLaunched}
        onOpenCreateAgent={(opts) => {
          setModalState((prev) => ({ ...prev, open: false }))
          openCreateAgent(opts)
        }}
      />

      {createModalNode}
    </>
  )
}

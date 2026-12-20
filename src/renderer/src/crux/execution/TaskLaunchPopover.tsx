import './task-execution.css'
import { clsx } from 'clsx'
import { ChevronDown, FolderGit2, Loader2, Plus, Settings2, SlidersHorizontal, Users } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX, type MouseEvent, type ReactNode } from 'react'
import { ensureRuntimeInventoryLoaded, getRuntimeInventorySnapshot, subscribeRuntimeInventory } from '@/acp/useRuntimeInventoryRefresh'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { resolveRuntimeDisplayName, useLocalExecutionSlot } from '@/crux/local-execution-slot'
import { CreateAgentModal } from '@/crux/pages/AgentModals'
import { useCrux } from '@/crux/store'
import {
  Button,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  SearchInput,
  Tooltip,
} from '@/my/ui'
import type { CruxAgent, CruxCrew, CruxSnapshot, CruxTask } from '@shared/crux'
import { personalCollaborationId } from '@shared/personal-workflow'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { selectedFixVersion } from '@shared/task-launch-branches'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import type { TaskLaunchSubject } from '@workspace/collaboration/execution/subjects'
import { useTaskCollaboration } from './TaskCollaboration'
import { TaskLaunchModal } from './TaskLaunchModal'
import { useInteractionGuard } from '@/utils/interaction-scope'
import {
  compactBasename,
  countActiveForChoice,
  hasLaunchExecutors,
  launchQuickPanel,
  listLaunchExecutors,
  matchesPanelTask,
  panelPermissionLabel,
  panelRuntimeMode,
  panelScopeError,
  recommendLaunchChoice,
  resolveCandidateRepo,
  resolveLaunchSubject,
  resolvePolicyAgent,
  type ExecutorChoice,
} from './launch-helpers'
import { useTaskExecutions } from './useTaskExecutions'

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
  /** 有可用首选 Agent 时直接开始。高级配置仍保留在右侧菜单。 */
  smartStart?: boolean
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

export function TaskLaunchPopover(props: TaskLaunchPopoverProps): JSX.Element {
  const local = useCrux(state => state.workspaceContext.state === 'local')
  const target = local && props.task && !props.subject && personalCollaborationId(props.task)
  if (!target) return <ExecutorPopover {...props} />
  return <Button size="sm" variant="soft" className={props.className} disabled={props.disabled} onClick={() => {
    const panel = document.getElementById(target)
    panel?.scrollIntoView({ block: 'center' })
    panel?.focus({ preventScroll: true })
  }}>查看协作流程</Button>
}

function ExecutorPopover({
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
  smartStart = false,
  trigger,
}: TaskLaunchPopoverProps): JSX.Element {
  const workspaceContext = useCrux((state) => state.workspaceContext)
  const storeSnapshot = useCrux((state) => state.snapshot)
  const currentSpaceId = useCrux((state) => state.currentSpaceId)
  const setModule = useCrux((state) => state.setModule)

  const sessions = useTaskExecutions((state) => state.sessions)
  const inventory = useSyncExternalStore(subscribeRuntimeInventory, getRuntimeInventorySnapshot)
  const defaults = useLocalExecutionSlot(state => state.defaultSlot)
  const overrides = useLocalExecutionSlot(state => state.agentOverrides)
  const agentMeta = useCollaborationPlatform(state => state.agentMeta)
  const repoMemory = useCollaborationPlatform(state => state.projectRepoMemory)
  const resolveAgentSlot = useLocalExecutionSlot((state) => state.resolveAgentSlot)
  const getAgentMeta = useCollaborationPlatform((state) => state.getAgentMeta)
  const getProjectRepo = useCollaborationPlatform((state) => state.getProjectRepo)

  const resolvedSnapshot = snapshotProp ?? storeSnapshot
  const subject = useMemo(
    () => resolveLaunchSubject(subjectProp, taskProp, resolvedSnapshot, workspaceContext.key),
    [resolvedSnapshot, subjectProp, taskProp, workspaceContext.key],
  )
  const isExternalSubject = subject.spaceId.startsWith('external:')
  const scopeError = panelScopeError(subject)
  const previous = sessions.find(session => !session.worktreeReclamation && session.threadId && session.workspace.worktreePath && matchesPanelTask(session, subject))
  const previousTargets = [...new Set(Object.values(previous?.workspace.targetBranches ?? {}))]
  const previousTarget = selectedFixVersion(previous?.externalRef)?.name ??
    (previousTargets.length > 1 ? `${previousTargets.length} 个目标` : previousTargets[0])
  const version = selectedFixVersion(subject.externalRef)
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

  useEffect(() => {
    if (hasExecutors && !scopeError) void ensureRuntimeInventoryLoaded()
  }, [hasExecutors, scopeError])

  const recommendation = useMemo(
    () => recommendLaunchChoice(subject, resolvedSnapshot, allAgents, definedCrews, sessions),
    [subject, resolvedSnapshot, allAgents, definedCrews, sessions, inventory, defaults, overrides, agentMeta, repoMemory],
  )
  const preferredChoice = allChoices.find(choice => choice.key === recommendation.key)
  const quickChoice = smartStart && !scopeError ? preferredChoice : undefined
  const recommendationLabel = recommendation.reason ? `推荐 · ${recommendation.reason}` : '推荐'

  const [search, setSearch] = useState('')
  const [launchingKey, setLaunchingKey] = useState<string | null>(null)
  const launchingRef = useRef<string | null>(null)
  const collaboration = useTaskCollaboration(taskProp, undefined, disabled || Boolean(launchingKey))
  const canInteract = useInteractionGuard()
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

  const buildChoiceMeta = (choice: ExecutorChoice): {
    engineBadge: string
    repoLabel: string
    repoReady: boolean
    activeText: string | null
    isolationTag: string | null
    permissionTag: { label: string; tone: 'neutral' | 'warning' } | null
    fullTooltip: string
  } => {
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

    const engineName = slot?.runtimeId ? resolveRuntimeDisplayName(slot, inventory) : '待选引擎'
    const customModel = slot?.runtimeId && slot.model && slot.model !== 'follow-runtime' ? slot.model : null
    const engineBadge = customModel ? `${engineName} · ${customModel}` : engineName

    const repoReady = Boolean(candidateRepo)
    const repoLabel = candidateRepo
      ? compactBasename(candidateRepo)
      : choice.kind === 'crew'
        ? `${choice.crew.members.length} 名成员 · 待选目录`
        : '待选代码目录'

    const activeText = active > 0 ? `${active}/${meta?.concurrency ?? 2}` : null

    const showExecDetails = subject.defaultIntent === 'implement' && Boolean(candidateRepo) && Boolean(slot?.runtimeId)
    const isolationTag = showExecDetails
      ? (meta?.isolationMode === 'in_place' ? '原地' : '工作树')
      : null
    const runtimeMode = showExecDetails ? panelRuntimeMode(policyAgent?.id, slot) : null
    const permissionTag = runtimeMode
      ? runtimeMode === 'full-access'
        ? { label: '完全访问', tone: 'warning' as const }
        : runtimeMode === 'approval-required'
          ? { label: '审批执行', tone: 'neutral' as const }
          : { label: '自动修改', tone: 'neutral' as const }
      : null

    const tooltipParts: string[] = [engineName]
    if (slot?.runtimeId) tooltipParts.push(customModel ?? '默认模型')
    tooltipParts.push(candidateRepo ? `仓库 ${compactBasename(candidateRepo)}` : '待选目录')
    if (activeText) tooltipParts.push(`工作中 ${activeText}`)
    if (showExecDetails && runtimeMode) {
      tooltipParts.push(meta?.isolationMode === 'in_place' ? '原地执行' : '独立工作树')
      tooltipParts.push(panelPermissionLabel(runtimeMode))
    }

    return {
      engineBadge,
      repoLabel,
      repoReady,
      activeText,
      isolationTag,
      permissionTag,
      fullTooltip: tooltipParts.join(' · '),
    }
  }

  const openConfigModal = (
    choiceKey?: string,
    options?: { error?: string | null; autoPickRepo?: boolean },
  ): void => {
    setModalState({
      open: true,
      choiceKey: choiceKey ?? preferredChoice?.key,
      error: options?.error ?? null,
      autoPickRepo: Boolean(options?.autoPickRepo),
    })
  }

  const handleQuickLaunch = async (choice: ExecutorChoice, closeMenu: () => void): Promise<void> => {
    if (launchingRef.current) return
    launchingRef.current = choice.key
    setLaunchingKey(choice.key)
    try {
      const result = await launchQuickPanel(subject, resolvedSnapshot, choice, canInteract)
      closeMenu()
      if (!result.ok) {
        openConfigModal(choice.key, { error: result.error, autoPickRepo: result.code === 'REPO_REQUIRED' })
        return
      }
      companion?.openTaskExecution({
        sessionId: result.data.id,
        taskId: subject.taskId,
        title: `${subject.taskId} · ${subject.taskTitle}`,
      })
      onSessionLaunched?.(result.data)
      onOpenSession?.(result.data)
    } finally {
      launchingRef.current = null
      setLaunchingKey(null)
    }
  }

  const renderMenu = (close: () => void): ReactNode => (
    collaboration.visible ? collaboration.menuItems(close) :
    scopeError ? <p role="status" className="te-modal-hint px-2 py-1">{scopeError}</p> : allChoices.length === 0 ? (
      <div className="te-quick-empty">
        <div className="te-quick-empty-title">暂无执行 Agent</div>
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
        {previous && (companion || onOpenSession) && (
          <>
            <DropdownItem icon={<FolderGit2 size={13} aria-hidden="true" />}
              description={[previous.workspace.repoName, previousTarget].filter(Boolean).join(' · ')}
              onClick={() => {
                close()
                if (onOpenSession) onOpenSession(previous)
                else companion?.openTaskExecution({ sessionId: previous.id, taskId: subject.taskId, title: subject.taskTitle })
              }}>
              继续原工作树
            </DropdownItem>
            <DropdownDivider />
          </>
        )}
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

        <DropdownHeader>{subject.defaultIntent === 'implement' ? '本地开始' : '选择工作区 Agent'}{version ? ` · ${version.name}` : ''}</DropdownHeader>

        {filteredChoices.length > 0 ? (
          <div className="te-quick-list">
            {filteredChoices.map((choice) => {
              const isLaunching = launchingKey === choice.key
              const meta = buildChoiceMeta(choice)
              return (
                <div key={choice.key} className="te-quick-row">
                  <button
                    type="button"
                    className="te-quick-row-main"
                    disabled={Boolean(launchingKey)}
                    aria-busy={isLaunching}
                    title={`${choiceDisplayName(choice)} · ${meta.fullTooltip}`}
                    onClick={() => {
                      void handleQuickLaunch(choice, close)
                    }}
                  >
                    <span className="te-quick-row-avatar" aria-hidden="true">
                      {choice.kind === 'defined_agent' ? (
                        <AgentAvatar avatarId={choice.agent.avatarId} size={24} />
                      ) : (
                        <span className="te-quick-crew-icon">
                          <Users size={12} />
                        </span>
                      )}
                    </span>
                    <span className="te-quick-row-text">
                      <span className="te-quick-row-head">
                        <span className="te-quick-row-name">{choiceDisplayName(choice)}</span>
                        {choice === preferredChoice ? (
                          <span className="shrink-0 whitespace-nowrap text-my-2xs text-my-secondary">{recommendationLabel}</span>
                        ) : (
                          <span className="te-quick-engine-tag">{meta.engineBadge}</span>
                        )}
                        {meta.activeText && (
                          <span className="te-quick-active-tag">工作中 {meta.activeText}</span>
                        )}
                      </span>
                      <span className="te-quick-row-meta">
                        <FolderGit2 size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                        <span className={clsx('min-w-0 truncate', !meta.repoReady && 'text-my-warning-text')}>
                          {meta.repoLabel}
                        </span>
                        {meta.isolationTag && (
                          <>
                            <span className="te-quick-dot" aria-hidden="true">·</span>
                            <span className="shrink-0">{meta.isolationTag}</span>
                          </>
                        )}
                        {meta.permissionTag && (
                          <>
                            <span className="te-quick-dot" aria-hidden="true">·</span>
                            <span className={clsx('shrink-0', meta.permissionTag.tone === 'warning' && 'text-my-warning-text')}>
                              {meta.permissionTag.label}
                            </span>
                          </>
                        )}
                      </span>
                    </span>
                    {isLaunching ? (
                      <Loader2 size={13} className="animate-spin te-quick-spinner" aria-hidden="true" />
                    ) : null}
                  </button>
                  <Tooltip label="配置仓库、模型或权限…">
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
            openConfigModal()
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
  )

  const menu = (
    <Dropdown
      align={align}
      placement={placement}
      gap={6}
      width={288}
      layoutKey={filteredChoices.length}
      disabled={disabled}
      className={quickChoice ? undefined : className}
      onOpenChange={(open) => {
        if (!open) setSearch('')
      }}
      trigger={({ open, toggle }) => quickChoice ? (
        <button
          type="button"
          className="my-icon-control te-launch-trigger te-smart-launch-more"
          aria-label="选择 Agent 或小队"
          disabled={disabled}
          aria-expanded={open}
          aria-haspopup="menu"
          onClick={toggle}
        >
          <ChevronDown size={15} className={clsx('te-trigger-chevron', open && 'is-open')} aria-hidden="true" />
        </button>
      ) : trigger({ open, toggle, hasExecutors })}
    >
      {renderMenu}
    </Dropdown>
  )

  return (
    <>
      {quickChoice ? (
        <div className="te-smart-launch min-w-0">
          <Button
            size="sm"
            variant="soft"
            className={className}
            disabled={disabled || Boolean(launchingKey)}
            aria-label={`启动工作区，${choiceDisplayName(quickChoice)}，${recommendationLabel}`}
            onClick={() => void handleQuickLaunch(quickChoice, () => undefined)}
          >
            {launchingKey === quickChoice.key ? (
              <Loader2 size={13} className="animate-spin motion-reduce:animate-none" />
            ) : quickChoice.kind === 'defined_agent' ? (
              <AgentAvatar avatarId={quickChoice.agent.avatarId} size={16} />
            ) : (
              <span className="te-smart-launch-dot" aria-hidden="true" />
            )}
            <span>启动工作区</span>
          </Button>
          {menu}
        </div>
      ) : menu}

      {collaboration.dialog}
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

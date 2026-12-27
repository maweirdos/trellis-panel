import './task-execution.css'
import { clsx } from 'clsx'
import { ChevronDown, FolderGit2, Layers, Loader2, Plus, SlidersHorizontal, Users } from 'lucide-react'
import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX, type ReactNode } from 'react'
import { ensureRuntimeInventoryLoaded, getRuntimeInventorySnapshot, subscribeRuntimeInventory } from '@/acp/useRuntimeInventoryRefresh'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { fetchSpaceRepoState } from '@/crux/git/space-git-repos'
import { resolveRuntimeDisplayName, useLocalExecutionSlot } from '@/crux/local-execution-slot'
import { useCrux } from '@/crux/store'
import { MOTION_LOADING_DELAY_MS } from '@/my/motion'
import {
  Button,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  ModalPresence,
  SearchInput,
  useGlideHighlight,
} from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionGuard } from '@/utils/interaction-scope'
import type { CruxAgent, CruxCrew, CruxSnapshot, CruxTask } from '@shared/crux'
import { personalCollaborationId } from '@shared/personal-workflow'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { selectedFixVersion } from '@shared/task-launch-branches'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import type { TaskLaunchSubject } from '@workspace/collaboration/execution/subjects'
import { useTaskCollaboration } from './TaskCollaboration'
import type { LaunchFocusMode } from './TaskLaunchModal'
import {
  compactBasename,
  countActiveForChoice,
  effectiveLaunchSpaceId,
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
  type LaunchBlockerCode,
  type TaskLaunchPrepareHandler,
} from './launch-helpers'
import { useTaskExecutions } from './useTaskExecutions'

export { hasLaunchExecutors } from './launch-helpers'

const CreateAgentModal = lazy(() =>
  import('@/crux/pages/AgentModals').then((m) => ({ default: m.CreateAgentModal })),
)
const TaskLaunchModal = lazy(() =>
  import('./TaskLaunchModal').then((m) => ({ default: m.TaskLaunchModal })),
)

interface ModalLaunchState {
  open: boolean
  choiceKey?: string
  error?: string | null
  focusMode?: LaunchFocusMode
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

  const createModalNode = (
    <ModalPresence value={modalOpts}>
      {(retained) => (
        <Suspense fallback={null}>
          <CreateAgentModal
            open={Boolean(modalOpts)}
            defaultSpaceId={retained.spaceId || fallbackSpaceId}
            initialRepoPath={retained.initialRepoPath}
            detectedRuntimes={getRuntimeInventorySnapshot()}
            machineName={machineName}
            onClose={() => setModalOpts(null)}
            onCreated={(agentId) => {
              setNewlyCreatedAgentId(agentId)
              setModalOpts(null)
              onCreatedCallback?.(agentId)
            }}
          />
        </Suspense>
      )}
    </ModalPresence>
  )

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
  prepareBeforeLaunch?: TaskLaunchPrepareHandler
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
  prepareBeforeLaunch,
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
  const targetSpaceId = effectiveLaunchSpaceId(subject)
  const targetSpaceName = subject.targetSpaceName
    ?? (targetSpaceId ? resolvedSnapshot?.spaces.find(item => item.id === targetSpaceId)?.name : undefined)
  const needsSpaceSelection = Boolean(subject.needsSpaceSelection && isExternalSubject)
  const activeSpaceCount = useMemo(
    () => (resolvedSnapshot?.spaces ?? []).filter(space => !space.archived).length,
    [resolvedSnapshot?.spaces],
  )
  const canSwitchSpace = Boolean(isExternalSubject && !subject.spaceLocked && activeSpaceCount > 1)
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

  useEffect(() => {
    if (targetSpaceId && workspaceContext.key) {
      void fetchSpaceRepoState(workspaceContext.key, targetSpaceId)
    }
  }, [targetSpaceId, workspaceContext.key])

  const recommendation = useMemo(
    () => recommendLaunchChoice(subject, resolvedSnapshot, allAgents, definedCrews, sessions),
    [subject, resolvedSnapshot, allAgents, definedCrews, sessions, inventory, defaults, overrides, agentMeta, repoMemory],
  )
  const preferredChoice = allChoices.find(choice => choice.key === recommendation.key)
  const quickChoice = smartStart && !scopeError && !needsSpaceSelection ? preferredChoice : undefined
  const recommendationLabel = recommendation.reason ? `推荐 · ${recommendation.reason}` : '推荐'

  const [search, setSearch] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [launchingKey, setLaunchingKey] = useState<string | null>(null)
  const [showLaunchingSpinner, setShowLaunchingSpinner] = useState(false)
  const launchingRef = useRef<string | null>(null)
  const quickListRef = useRef<HTMLDivElement | null>(null)
  const activeRowRef = useRef<HTMLDivElement | null>(null)
  const [hoveredChoiceKey, setHoveredChoiceKey] = useState<string | null>(null)
  const collaboration = useTaskCollaboration(taskProp, undefined, disabled || Boolean(launchingKey))
  const canInteract = useInteractionGuard()
  const [modalState, setModalState] = useState<ModalLaunchState>({ open: false })

  useEffect(() => {
    if (!launchingKey) {
      setShowLaunchingSpinner(false)
      return
    }
    const timer = window.setTimeout(() => setShowLaunchingSpinner(true), MOTION_LOADING_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [launchingKey])

  const glide = useGlideHighlight(quickListRef, activeRowRef, hoveredChoiceKey, { insetX: 0 })

  const { openCreateAgent, createModalNode } = useInlineAgentCreator((agentId) => {
    setModalState({
      open: true,
      choiceKey: `agent:${agentId}`,
      error: null,
      autoPickRepo: false,
    })
  })

  const createSpaceId = useMemo(() => {
    if (targetSpaceId) return targetSpaceId
    if (!isExternalSubject && subject.spaceId) return subject.spaceId
    if (currentSpaceId) return currentSpaceId
    return resolvedSnapshot?.spaces.find((item) => !item.archived)?.id ?? ''
  }, [currentSpaceId, isExternalSubject, resolvedSnapshot?.spaces, subject.spaceId, targetSpaceId])

  const filteredChoices = useMemo(() => {
    const keyword = search.trim()
    return allChoices.filter((choice) => matchesSearch(choice, keyword))
  }, [allChoices, search])

  const buildChoiceMeta = (choice: ExecutorChoice): {
    engineBadge: string
    repoLabel: string
    repoReady: boolean
    activeText: string | null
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
      tooltipParts.push(meta?.isolationMode === 'in_place' ? '当前目录' : '隔离副本')
      tooltipParts.push(panelPermissionLabel(runtimeMode))
    }

    return {
      engineBadge,
      repoLabel,
      repoReady,
      activeText,
      permissionTag,
      fullTooltip: tooltipParts.join(' · '),
    }
  }

  const openConfigModal = (
    choiceKey?: string,
    options?: { error?: string | null; focusMode?: LaunchFocusMode; autoPickRepo?: boolean },
  ): void => {
    setModalState({
      open: true,
      choiceKey: choiceKey ?? preferredChoice?.key,
      error: options?.error ?? null,
      focusMode: options?.focusMode ?? (options?.autoPickRepo ? 'repo' : 'full'),
      autoPickRepo: Boolean(options?.autoPickRepo),
    })
  }

  const handleQuickLaunch = async (choice: ExecutorChoice, closeMenu: () => void): Promise<void> => {
    if (launchingRef.current) return
    if (needsSpaceSelection) {
      closeMenu()
      openConfigModal(choice.key, { focusMode: 'space' })
      return
    }
    launchingRef.current = choice.key
    setLaunchingKey(choice.key)
    try {
      const result = await launchQuickPanel(subject, resolvedSnapshot, choice, canInteract, prepareBeforeLaunch)
      if (!canInteract()) return
      closeMenu()
      if (!result.ok) {
        const code = result.code as LaunchBlockerCode | undefined
        if (code === 'SPACE_REQUIRED') {
          openConfigModal(choice.key, { error: result.error, focusMode: 'space' })
        } else if (code === 'REPO_REQUIRED') {
          openConfigModal(choice.key, { error: result.error, focusMode: 'repo', autoPickRepo: true })
        } else if (code === 'BRANCH_DECISION') {
          openConfigModal(choice.key, { error: result.error, focusMode: 'branch' })
        } else if (code === 'ENGINE_REQUIRED') {
          openConfigModal(choice.key, { error: result.error, focusMode: 'engine' })
        } else if (code === 'WORKTREE_UNSAFE') {
          openConfigModal(choice.key, { error: result.error, focusMode: 'worktree' })
        } else {
          useApp.getState().pushToast({
            kind: 'error',
            title: '未能启动工作区',
            body: result.error,
          })
        }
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
        <div className="te-quick-empty-title">
          {targetSpaceName ? `${targetSpaceName} 暂无可用 Agent` : '暂无执行 Agent'}
        </div>
        <div className="te-quick-empty-actions">
          <Button
            size="sm"
            variant="soft"
            onClick={() => {
              close()
              openCreateAgent({ spaceId: createSpaceId })
            }}
          >
            <Plus size={12} aria-hidden="true" />
            <span>创建专属 Agent…</span>
          </Button>
          {canSwitchSpace ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                close()
                openConfigModal(undefined, { focusMode: 'space' })
              }}
            >
              <span>切换空间…</span>
            </Button>
          ) : (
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
          )}
        </div>
      </div>
    ) : (
      <div className="te-quick-menu">
        {smartStart && previous && (companion || onOpenSession) && (
          <>
            <DropdownItem icon={<FolderGit2 size={13} aria-hidden="true" />}
              description={[previous.workspace.repoName, previousTarget].filter(Boolean).join(' · ')}
              onClick={() => {
                close()
                if (onOpenSession) onOpenSession(previous)
                else companion?.openTaskExecution({ sessionId: previous.id, taskId: subject.taskId, title: subject.taskTitle })
              }}>
              继续上次会话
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

        <DropdownHeader>
          <span className="flex items-center justify-between gap-2">
            <span>选择 Agent</span>
            {(targetSpaceName || version) ? (
              <span className="truncate font-mono text-my-2xs text-my-tertiary">
                {[targetSpaceName, version?.name].filter(Boolean).join(' · ')}
              </span>
            ) : null}
          </span>
        </DropdownHeader>

        {filteredChoices.length > 0 ? (
          <div
            ref={quickListRef}
            className="te-quick-list relative"
            onMouseLeave={() => setHoveredChoiceKey(null)}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setHoveredChoiceKey(null)
              }
            }}
          >
            <div
              className="my-glide-pill"
              data-visible={glide.visible ? 'true' : undefined}
              data-instant={glide.instant ? 'true' : undefined}
              style={glide.style}
              aria-hidden="true"
            />
            {filteredChoices.map((choice) => {
              const isLaunching = launchingKey === choice.key
              const isHighlighted = hoveredChoiceKey === choice.key
              const meta = buildChoiceMeta(choice)
              return (
                <div
                  key={choice.key}
                  ref={isHighlighted ? activeRowRef : undefined}
                  className="te-quick-row te-quick-row--glide"
                  onMouseEnter={() => setHoveredChoiceKey(choice.key)}
                  onFocus={() => setHoveredChoiceKey(choice.key)}
                >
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
                      <span className="te-quick-row-head overflow-hidden">
                        <span className="te-quick-row-name min-w-0 flex-1">{choiceDisplayName(choice)}</span>
                        {choice === preferredChoice ? (
                          <span className="shrink-0 whitespace-nowrap text-my-2xs text-my-tertiary" title={recommendationLabel}>推荐</span>
                        ) : null}
                        {meta.activeText && (
                          <span className="te-quick-active-tag">{meta.activeText}</span>
                        )}
                      </span>
                      <span className="te-quick-row-meta">
                        <FolderGit2 size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                        <span className={clsx('min-w-0 truncate', !meta.repoReady && 'text-my-warning-text')}>
                          {meta.repoLabel}
                        </span>
                        <span className="te-quick-dot" aria-hidden="true">·</span>
                        <span className="max-w-[116px] shrink-0 truncate">{meta.engineBadge}</span>
                        {meta.permissionTag && meta.permissionTag.tone === 'warning' && (
                          <>
                            <span className="te-quick-dot" aria-hidden="true">·</span>
                            <span className="shrink-0 text-my-warning-text">
                              {meta.permissionTag.label}
                            </span>
                          </>
                        )}
                      </span>
                    </span>
                    {isLaunching && showLaunchingSpinner ? (
                      <Loader2 size={13} className="motion-safe:animate-spin te-quick-spinner" aria-hidden="true" />
                    ) : null}
                  </button>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="te-quick-no-match">未找到匹配的 Agent 或小队</div>
        )}

        <DropdownDivider />

        {canSwitchSpace && (
          <DropdownItem
            icon={<Layers size={13} aria-hidden="true" />}
            trailing={targetSpaceName ? <span className="text-my-2xs text-my-tertiary">{targetSpaceName}</span> : undefined}
            onClick={() => {
              close()
              openConfigModal(undefined, { focusMode: 'space' })
            }}
          >
            切换归属空间…
          </DropdownItem>
        )}
        <DropdownItem
          icon={<SlidersHorizontal size={13} aria-hidden="true" />}
          onClick={() => {
            close()
            openConfigModal()
          }}
        >
          自定义启动参数…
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
      width={328}
      layoutKey={filteredChoices.length}
      disabled={disabled}
      className={quickChoice ? 'flex shrink-0 items-stretch' : className}
      onOpenChange={(open) => {
        setMenuOpen(open)
        if (!open) {
          setSearch('')
          setHoveredChoiceKey(null)
        }
      }}
      trigger={({ open, toggle }) => quickChoice ? (
        <button
          type="button"
          className="te-split-launch-caret te-launch-trigger h-full"
          aria-label="选择 Agent 或小队"
          disabled={disabled}
          aria-expanded={open}
          aria-haspopup="menu"
          onClick={toggle}
        >
          <ChevronDown size={14} className={clsx('te-trigger-chevron', open && 'is-open')} aria-hidden="true" />
        </button>
      ) : trigger({ open, toggle, hasExecutors })}
    >
      {renderMenu}
    </Dropdown>
  )

  return (
    <>
      {needsSpaceSelection ? (
        trigger({
          open: modalState.open,
          toggle: () => {
            if (!disabled) openConfigModal(undefined, { focusMode: 'space' })
          },
          hasExecutors,
        })
      ) : quickChoice ? (
        <div
          className={clsx('te-split-launch min-w-0', className)}
          data-open={menuOpen ? 'true' : undefined}
          data-disabled={disabled ? 'true' : undefined}
        >
          <button
            type="button"
            className="te-split-launch-main"
            disabled={disabled || Boolean(launchingKey)}
            aria-label={`启动工作区，${choiceDisplayName(quickChoice)}，${recommendationLabel}`}
            onClick={() => void handleQuickLaunch(quickChoice, () => undefined)}
          >
            {launchingKey === quickChoice.key && showLaunchingSpinner ? (
              <Loader2 size={13} className="motion-safe:animate-spin shrink-0" aria-hidden="true" />
            ) : quickChoice.kind === 'defined_agent' ? (
              <AgentAvatar avatarId={quickChoice.agent.avatarId} size={18} />
            ) : (
              <span className="te-smart-launch-dot" aria-hidden="true" />
            )}
            <span className="truncate">启动工作区</span>
          </button>
          <span className="te-split-launch-divider" aria-hidden="true" />
          {menu}
        </div>
      ) : menu}

      {collaboration.dialog}
      <ModalPresence value={modalState.open}>
        {() => (
          <Suspense fallback={null}>
            <TaskLaunchModal
              open={modalState.open}
              onClose={() => setModalState((prev) => ({ ...prev, open: false, error: null, focusMode: 'full', autoPickRepo: false }))}
              subject={subjectProp}
              snapshot={snapshotProp}
              task={taskProp}
              initialChoiceKey={modalState.choiceKey}
              initialError={modalState.error}
              focusMode={modalState.focusMode}
              autoPickRepoOnMissing={modalState.autoPickRepo}
              companion={companion}
              onOpenSession={onOpenSession}
              onSessionLaunched={onSessionLaunched}
              prepareBeforeLaunch={prepareBeforeLaunch}
              onOpenCreateAgent={(opts) => {
                setModalState((prev) => ({ ...prev, open: false }))
                openCreateAgent(opts)
              }}
            />
          </Suspense>
        )}
      </ModalPresence>

      {createModalNode}
    </>
  )
}

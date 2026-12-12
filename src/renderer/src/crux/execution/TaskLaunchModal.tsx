import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from 'react'
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Cpu,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Layers,
  Loader2,
  Plus,
  Users,
  X,
} from 'lucide-react'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import type {
  TaskExecutionEngineChoice,
  TaskExecutionIntent,
  TaskExecutionIsolation,
  TaskExecutionLaunchRequest,
  TaskExecutionRepoInspection,
  TaskExecutionSession,
} from '@shared/task-execution-session'
import { Select } from '../../components/Select'
import {
  Button,
  Checkbox,
  DisclosureGrid,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  Modal,
  Segmented,
  Switch,
  Tooltip,
} from '../../my/ui'
import { AgentAvatar } from '../AgentAvatar'
import { useCollaborationPlatform } from '../collaboration-platform-store'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import { useLocalExecutionSlot } from '../local-execution-slot'
import { useCrux } from '../store'
import { projectRepoMemoryKey, resolveAgentBoundRepo, resolveAgentRuntimeMode } from '@workspace/collaboration/execution/agent-config'
import {
  INTENT_OPTIONS,
  buildExecutorPayload,
  countActiveForChoice,
  fetchApprovedRuleTitles,
  listLaunchExecutors,
  localizeEffortLabel,
  pickPreferredEngineAndModel,
  resolveCandidateRepo,
  resolveDefaultModelForEngine,
  resolveInitialChoiceKey,
  resolveLaunchSubject,
  resolvePolicyAgent,
  resolvePresetReasoningEffort,
  resolveReasoningOptionForModel,
  type ExecutorChoice,
} from './launch-helpers'
import type { TaskLaunchSubject } from '@workspace/collaboration/execution/subjects'
import { useTaskExecutions } from './useTaskExecutions'
import './task-execution.css'

export interface TaskLaunchModalProps {
  open: boolean
  onClose: () => void
  subject?: TaskLaunchSubject
  snapshot?: CruxSnapshot
  task?: CruxTask
  initialChoiceKey?: string
  initialError?: string | null
  autoPickRepoOnMissing?: boolean
  companion?: CompanionHostBridge
  onOpenSession?: (session: TaskExecutionSession) => void
  onSessionLaunched?: (session: TaskExecutionSession) => void
  onOpenCreateAgent?: (opts: { spaceId: string; initialRepoPath?: string }) => void
}

export function TaskLaunchModal({
  open,
  onClose,
  subject: subjectProp,
  snapshot: snapshotProp,
  task: taskProp,
  initialChoiceKey,
  initialError = null,
  autoPickRepoOnMissing = false,
  companion,
  onOpenSession,
  onSessionLaunched,
  onOpenCreateAgent,
}: TaskLaunchModalProps): JSX.Element {
  return (
    <Modal open={open} onClose={onClose} placement="center" width={460} ariaLabel="启动工作区">
      <TaskLaunchModalBody
        open={open}
        onClose={onClose}
        subject={subjectProp}
        snapshot={snapshotProp}
        task={taskProp}
        initialChoiceKey={initialChoiceKey}
        initialError={initialError}
        autoPickRepoOnMissing={autoPickRepoOnMissing}
        companion={companion}
        onOpenSession={onOpenSession}
        onSessionLaunched={onSessionLaunched}
        onOpenCreateAgent={onOpenCreateAgent}
      />
    </Modal>
  )
}

function TaskLaunchModalBody({
  open,
  onClose,
  subject: subjectProp,
  snapshot: snapshotProp,
  task: taskProp,
  initialChoiceKey,
  initialError,
  autoPickRepoOnMissing,
  companion,
  onOpenSession,
  onSessionLaunched,
  onOpenCreateAgent,
}: TaskLaunchModalProps): JSX.Element {
  const workspaceContext = useCrux((state) => state.workspaceContext)
  const storeSnapshot = useCrux((state) => state.snapshot)
  const currentSpaceId = useCrux((state) => state.currentSpaceId)
  const setModule = useCrux((state) => state.setModule)
  const sessions = useTaskExecutions((state) => state.sessions)
  const inspectRepo = useTaskExecutions((state) => state.inspectRepo)
  const listEngines = useTaskExecutions((state) => state.listEngines)
  const pickRepo = useTaskExecutions((state) => state.pickRepo)
  const launch = useTaskExecutions((state) => state.launch)

  const resolveAgentSlot = useLocalExecutionSlot((state) => state.resolveAgentSlot)
  const setAgentSlotOverride = useLocalExecutionSlot((state) => state.setAgentOverride)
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
  const repoMemKey = projectRepoMemoryKey(subject)

  const { spaceAgents, otherAgents, allAgents, definedCrews } = useMemo(
    () => listLaunchExecutors(resolvedSnapshot, subject),
    [resolvedSnapshot, subject],
  )

  const defaultChoiceKey = useMemo(
    () => resolveInitialChoiceKey(allAgents, spaceAgents, definedCrews, undefined, subject),
    [allAgents, definedCrews, spaceAgents, subject],
  )

  const [choiceKey, setChoiceKey] = useState<string>(() => initialChoiceKey || defaultChoiceKey)
  const [intent, setIntent] = useState<TaskExecutionIntent>(subject.defaultIntent)
  const [repoInfo, setRepoInfo] = useState<TaskExecutionRepoInspection | null>(null)
  const [parentUmbrellaRepo, setParentUmbrellaRepo] = useState<TaskExecutionRepoInspection | null>(null)
  const [repoLoading, setRepoLoading] = useState(false)
  const [selectedBranch, setSelectedBranch] = useState('')
  const [useWorktree, setUseWorktree] = useState(true)
  const [syncRepoToAgent, setSyncRepoToAgent] = useState(true)
  const [repoManuallyPicked, setRepoManuallyPicked] = useState(false)
  const [engines, setEngines] = useState<TaskExecutionEngineChoice[]>([])
  const [enginesLoading, setEnginesLoading] = useState(false)
  const [selectedInstanceId, setSelectedInstanceId] = useState('')
  const [selectedModel, setSelectedModel] = useState('')
  const [selectedEffort, setSelectedEffort] = useState('')
  const [delegateToBot, setDelegateToBot] = useState(false)
  const [userNote, setUserNote] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [ruleTitles, setRuleTitles] = useState<string[]>([])
  const [launching, setLaunching] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(initialError ?? null)
  const autoPickedRef = useRef(false)
  const noteInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!open) {
      autoPickedRef.current = false
      return
    }
    setChoiceKey(initialChoiceKey || defaultChoiceKey)
    setIntent(subject.defaultIntent)
    setSelectedInstanceId('')
    setSelectedModel('')
    setSelectedEffort('')
    setErrorText(initialError ?? null)
    setUserNote('')
    setDelegateToBot(false)
    setAdvancedOpen(false)
    setParentUmbrellaRepo(null)
  }, [defaultChoiceKey, initialChoiceKey, initialError, open, subject.defaultIntent, subject.taskId])

  const selectedChoice: ExecutorChoice | null = useMemo(() => {
    if (choiceKey.startsWith('agent:')) {
      const id = choiceKey.slice('agent:'.length)
      const agent = allAgents.find((a) => a.id === id)
      if (agent) return { key: choiceKey, kind: 'defined_agent', agent }
    }
    if (choiceKey.startsWith('crew:')) {
      const id = choiceKey.slice('crew:'.length)
      const crew = definedCrews.find((c) => c.id === id)
      if (crew) return { key: choiceKey, kind: 'crew', crew }
    }
    return null
  }, [allAgents, choiceKey, definedCrews])

  const policyAgent = useMemo(
    () => resolvePolicyAgent(selectedChoice, resolvedSnapshot),
    [resolvedSnapshot, selectedChoice],
  )
  const agentSlot = useMemo(() => {
    if (!policyAgent) return undefined
    return resolveAgentSlot(policyAgent.id, {
      runtimeKind: policyAgent.runtimeKind,
      workingDirectory: policyAgent.workingDirectory,
    }).slot
  }, [policyAgent, resolveAgentSlot])
  const agentMeta = useMemo(
    () => (policyAgent ? getAgentMeta(policyAgent.id) : undefined),
    [getAgentMeta, policyAgent],
  )
  const boundRepoPath = useMemo(
    () => resolveAgentBoundRepo(policyAgent, agentSlot),
    [agentSlot, policyAgent],
  )

  useEffect(() => {
    if (agentMeta) {
      setUseWorktree(agentMeta.isolationMode !== 'in_place')
    }
  }, [agentMeta?.isolationMode, policyAgent?.id])

  const refreshEngines = useCallback(async (repoRoot?: string): Promise<void> => {
    setEnginesLoading(true)
    const result = await listEngines(repoRoot)
    setEnginesLoading(false)
    if (!result.ok) return
    setEngines(result.data)
    const picked = pickPreferredEngineAndModel(
      result.data,
      selectedInstanceId,
      agentSlot,
      policyAgent?.runtimeKind,
      runtimeLaunchConfigs,
    )
    setSelectedInstanceId(picked.instanceId)
    setSelectedModel(picked.model)
    setSelectedEffort(picked.effortValue)
  }, [agentSlot, listEngines, policyAgent?.runtimeKind, runtimeLaunchConfigs, selectedInstanceId])

  const handlePickRepo = useCallback(async (): Promise<void> => {
    setErrorText(null)
    const result = await pickRepo()
    if (!result.ok) {
      setErrorText(result.error)
      return
    }
    if (result.data) {
      setRepoInfo(result.data)
      setParentUmbrellaRepo(null)
      setSelectedBranch(result.data.currentBranch ?? result.data.branches[0] ?? '')
      setUseWorktree(Boolean(result.data.safeForWorktree) && agentMeta?.isolationMode !== 'in_place')
      setRepoManuallyPicked(true)
      setSyncRepoToAgent(true)
      rememberProjectRepo(repoMemKey, result.data.repoRoot)
      void refreshEngines(result.data.repoRoot)
    }
  }, [agentMeta?.isolationMode, pickRepo, refreshEngines, rememberProjectRepo, repoMemKey])

  const handleFocusSubRepo = useCallback(async (childRepoRoot: string): Promise<void> => {
    if (!repoInfo) return
    setErrorText(null)
    setRepoLoading(true)
    const umbrella = parentUmbrellaRepo ?? repoInfo
    const result = await inspectRepo(childRepoRoot)
    setRepoLoading(false)
    if (!result.ok) {
      setErrorText(result.error)
      return
    }
    setParentUmbrellaRepo(umbrella)
    setRepoInfo(result.data)
    setSelectedBranch(result.data.currentBranch ?? result.data.branches[0] ?? '')
    setUseWorktree(Boolean(result.data.safeForWorktree) && agentMeta?.isolationMode !== 'in_place')
    void refreshEngines(result.data.repoRoot)
  }, [agentMeta?.isolationMode, inspectRepo, parentUmbrellaRepo, refreshEngines, repoInfo])

  const handleRestoreUmbrellaRepo = useCallback((): void => {
    if (!parentUmbrellaRepo) return
    setErrorText(null)
    setRepoInfo(parentUmbrellaRepo)
    setParentUmbrellaRepo(null)
    setSelectedBranch(parentUmbrellaRepo.currentBranch ?? parentUmbrellaRepo.branches[0] ?? '')
    setUseWorktree(Boolean(parentUmbrellaRepo.safeForWorktree) && agentMeta?.isolationMode !== 'in_place')
    void refreshEngines(parentUmbrellaRepo.repoRoot)
  }, [agentMeta?.isolationMode, parentUmbrellaRepo, refreshEngines])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    const candidate = resolveCandidateRepo(sessions, subject, policyAgent, agentSlot, getProjectRepo)

    if (!candidate) {
      setRepoInfo(null)
      setSelectedBranch('')
      setRepoLoading(false)
      void refreshEngines()
      if (autoPickRepoOnMissing && !autoPickedRef.current) {
        autoPickedRef.current = true
        void handlePickRepo()
      }
      return
    }

    setRepoLoading(true)
    void inspectRepo(candidate).then((result) => {
      if (cancelled) return
      setRepoLoading(false)
      if (result.ok) {
        setRepoInfo(result.data)
        setSelectedBranch(result.data.currentBranch ?? result.data.branches[0] ?? '')
        setUseWorktree(Boolean(result.data.safeForWorktree) && agentMeta?.isolationMode !== 'in_place')
        setSyncRepoToAgent(!boundRepoPath)
        setRepoManuallyPicked(false)
        void refreshEngines(result.data.repoRoot)
      } else {
        setRepoInfo(null)
        void refreshEngines()
        if (autoPickRepoOnMissing && !autoPickedRef.current) {
          autoPickedRef.current = true
          void handlePickRepo()
        }
      }
    })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, boundRepoPath, policyAgent?.id, repoMemKey])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void fetchApprovedRuleTitles(isExternalSubject, subject.spaceId, workspaceContext).then((titles) => {
      if (!cancelled) setRuleTitles(titles)
    })
    return () => {
      cancelled = true
    }
  }, [isExternalSubject, open, subject.spaceId, workspaceContext])

  const selectedEngine = useMemo(
    () => engines.find((item) => item.instanceId === selectedInstanceId) ?? engines[0] ?? null,
    [engines, selectedInstanceId],
  )
  const engineOptions = useMemo(
    () =>
      engines.map((item) => ({
        value: item.instanceId,
        label: item.displayName,
        disabled: Boolean(item.unavailableReason) && item.models.length === 0,
      })),
    [engines],
  )
  const modelOptions = useMemo(() => {
    const base = (selectedEngine?.models ?? []).map((item) => ({ value: item.id, label: item.displayName }))
    if (selectedModel && !base.some((item) => item.value === selectedModel)) {
      return [{ value: selectedModel, label: selectedModel }, ...base]
    }
    return base
  }, [selectedEngine?.models, selectedModel])

  const reasoningOption = useMemo(
    () => resolveReasoningOptionForModel(selectedEngine, selectedModel),
    [selectedEngine, selectedModel],
  )
  const effortOptions = useMemo(
    () =>
      (reasoningOption?.choices ?? []).map((choice) => ({
        value: choice.value,
        label: localizeEffortLabel(choice.value, choice.label),
      })),
    [reasoningOption],
  )

  const branchOptions = useMemo(
    () =>
      (repoInfo?.branches ?? []).map((branch) => ({
        value: branch,
        label: branch,
        icon: <GitBranch size={12} aria-hidden="true" />,
      })),
    [repoInfo?.branches],
  )

  const handleEngineChange = (instanceId: string): void => {
    setSelectedInstanceId(instanceId)
    const nextEngine = engines.find((item) => item.instanceId === instanceId)
    if (nextEngine) {
      const nextModel = resolveDefaultModelForEngine(nextEngine)
      setSelectedModel(nextModel)
      setSelectedEffort(resolvePresetReasoningEffort(nextEngine, nextModel, runtimeLaunchConfigs).value)
    } else {
      setSelectedEffort('')
    }
  }

  const handleModelChange = (nextModel: string): void => {
    setSelectedModel(nextModel)
    setSelectedEffort(resolvePresetReasoningEffort(selectedEngine, nextModel, runtimeLaunchConfigs).value)
  }

  const isReadonlyIntent = intent === 'plan' || intent === 'review'
  const canUseWorktree = Boolean(repoInfo?.safeForWorktree)
  const effectiveIsolation: TaskExecutionIsolation = isReadonlyIntent
    ? 'readonly'
    : useWorktree && canUseWorktree
      ? 'worktree'
      : 'direct'

  const resolvedRuntimeMode = useMemo(() => {
    if (agentMeta && agentSlot) return resolveAgentRuntimeMode(agentMeta, agentSlot)
    return 'full-access' as const
  }, [agentMeta, agentSlot])

  const maxConcurrency = agentMeta?.concurrency ?? (effectiveIsolation === 'worktree' ? 2 : 1)
  const activeCount = useMemo(
    () => countActiveForChoice(sessions, selectedChoice),
    [selectedChoice, sessions],
  )

  const createSpaceId = useMemo(() => {
    if (!isExternalSubject && subject.spaceId) return subject.spaceId
    if (currentSpaceId) return currentSpaceId
    return resolvedSnapshot?.spaces.find((s) => !s.archived)?.id ?? ''
  }, [currentSpaceId, isExternalSubject, resolvedSnapshot?.spaces, subject.spaceId])

  const handleSubmit = async (): Promise<void> => {
    if (launching || !selectedChoice) return
    if (!repoInfo?.repoRoot && !isReadonlyIntent) {
      setErrorText('需先选择本地代码仓库才能编码实现。')
      return
    }
    const payloadExecutor = buildExecutorPayload(selectedChoice, resolvedSnapshot)
    if (!payloadExecutor) return

    setErrorText(null)
    setLaunching(true)

    if (repoInfo?.repoRoot) {
      rememberProjectRepo(repoMemKey, repoInfo.repoRoot)
      if (policyAgent && syncRepoToAgent && (repoManuallyPicked || !boundRepoPath)) {
        setAgentSlotOverride(policyAgent.id, {
          workingDirectory: 'repo',
          localWorkdirPath: repoInfo.repoRoot,
        })
      }
    }

    const trimmedNote = userNote.trim()
    const spaceName = resolvedSnapshot?.spaces.find((s) => s.id === subject.spaceId)?.name
    const activeEffortOption = reasoningOption && selectedEffort
      ? [{ id: reasoningOption.id, value: selectedEffort }]
      : undefined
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
      isolation: effectiveIsolation,
      ...(repoInfo?.repoRoot ? { repoRoot: repoInfo.repoRoot } : {}),
      ...(selectedBranch ? { baseBranch: selectedBranch } : {}),
      ...(selectedEngine?.instanceId ? { instanceId: selectedEngine.instanceId } : {}),
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(activeEffortOption ? { modelOptions: activeEffortOption } : {}),
      runtimeMode: resolvedRuntimeMode,
      maxConcurrency,
      ...(trimmedNote ? { userNote: trimmedNote } : {}),
      ...(delegateToBot ? { delegatedByBot: { botId: 'cruxbot', botName: 'CruxBot' } } : {}),
      ...(subject.externalRef ? { externalRef: subject.externalRef } : {}),
    }

    const result = await launch(request)
    setLaunching(false)
    if (!result.ok) {
      setErrorText(result.error)
      return
    }

    onClose()
    companion?.openTaskExecution({
      sessionId: result.data.id,
      taskId: subject.taskId,
      title: `${subject.taskId} · ${subject.taskTitle}`,
    })
    onSessionLaunched?.(result.data)
    onOpenSession?.(result.data)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      void handleSubmit()
    }
  }

  const isolationSummary = effectiveIsolation === 'worktree'
    ? '独立 Worktree'
    : effectiveIsolation === 'readonly'
      ? '只读模式'
      : '当前目录'
  const advancedSummary = [
    isolationSummary,
    delegateToBot ? 'CruxBot 关注' : null,
    trimmedCountNote(userNote, subject.pinnedMaterials.length),
  ].filter(Boolean).join(' · ')

  return (
    <div className="te-launch-modal" onKeyDown={handleKeyDown}>
      <header className="te-modal-header">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="te-popover-title">启动工作区</h2>
        </div>
        <button
          type="button"
          className="my-icon-control"
          aria-label="关闭弹窗"
          onClick={onClose}
        >
          <X size={15} aria-hidden="true" />
        </button>
      </header>

      <div className="te-modal-body">
        <div className="te-modal-source-pill" title={`${subject.taskId} · ${subject.taskTitle}`}>
          <span className="shrink-0 font-mono text-my-tertiary">{subject.taskId}</span>
          <span className="min-w-0 flex-1 truncate text-my-primary">{subject.taskTitle}</span>
        </div>

        {/* 1. 执行者 */}
        <div className="te-popover-field">
          <span className="te-field-label">执行者</span>
          <Dropdown
            align="left"
            width={412}
            gap={4}
            className="w-full"
            trigger={({ open: menuOpen, toggle }) => (
              <button
                type="button"
                className="my-select-trigger w-full"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={toggle}
              >
                <span className="my-select-value flex-1">
                  {selectedChoice?.kind === 'defined_agent' ? (
                    <AgentAvatar avatarId={selectedChoice.agent.avatarId} size={18} />
                  ) : selectedChoice?.kind === 'crew' ? (
                    <Users size={14} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  ) : null}
                  <span className="truncate font-medium">
                    {selectedChoice?.kind === 'defined_agent'
                      ? selectedChoice.agent.name
                      : selectedChoice?.kind === 'crew'
                        ? selectedChoice.crew.name
                        : '选择执行者'}
                  </span>
                </span>
                {selectedChoice && (
                  <span className="shrink-0 text-my-2xs tabular-nums text-my-tertiary">
                    {activeCount}/{maxConcurrency}
                  </span>
                )}
                <ChevronDown
                  size={13}
                  className={menuOpen ? 'my-select-chevron rotate-180 transition-transform' : 'my-select-chevron transition-transform'}
                  aria-hidden="true"
                />
              </button>
            )}
          >
            {(closeMenu) => (
              <div className="te-menu-with-avatars py-0.5">
                {spaceAgents.length > 0 && (
                  <>
                    <DropdownHeader>{isExternalSubject ? '可用 Agent' : '空间 Agent'}</DropdownHeader>
                    {spaceAgents.map((agent) => (
                      <DropdownItem
                        key={agent.id}
                        selected={choiceKey === `agent:${agent.id}`}
                        icon={<AgentAvatar avatarId={agent.avatarId} size={20} />}
                        onClick={() => {
                          setSelectedInstanceId('')
                          setSelectedModel('')
                          setSelectedEffort('')
                          setChoiceKey(`agent:${agent.id}`)
                          closeMenu()
                        }}
                      >
                        {agent.name}
                      </DropdownItem>
                    ))}
                  </>
                )}

                {otherAgents.length > 0 && (
                  <>
                    {spaceAgents.length > 0 && <DropdownDivider />}
                    <DropdownHeader>其他空间 Agent</DropdownHeader>
                    {otherAgents.map((agent) => (
                      <DropdownItem
                        key={agent.id}
                        selected={choiceKey === `agent:${agent.id}`}
                        icon={<AgentAvatar avatarId={agent.avatarId} size={20} />}
                        onClick={() => {
                          setSelectedInstanceId('')
                          setSelectedModel('')
                          setSelectedEffort('')
                          setChoiceKey(`agent:${agent.id}`)
                          closeMenu()
                        }}
                      >
                        {agent.name}
                      </DropdownItem>
                    ))}
                  </>
                )}

                {definedCrews.length > 0 && (
                  <>
                    {(spaceAgents.length > 0 || otherAgents.length > 0) && <DropdownDivider />}
                    <DropdownHeader>小队</DropdownHeader>
                    {definedCrews.map((crew) => (
                      <DropdownItem
                        key={crew.id}
                        selected={choiceKey === `crew:${crew.id}`}
                        icon={<Users size={14} aria-hidden="true" />}
                        onClick={() => {
                          setSelectedInstanceId('')
                          setSelectedModel('')
                          setSelectedEffort('')
                          setChoiceKey(`crew:${crew.id}`)
                          closeMenu()
                        }}
                      >
                        {crew.name}
                      </DropdownItem>
                    ))}
                  </>
                )}

                <DropdownDivider />
                <DropdownItem
                  icon={<Plus size={14} aria-hidden="true" />}
                  onClick={() => {
                    closeMenu()
                    if (!createSpaceId) {
                      setModule('all-agents')
                      onClose()
                      return
                    }
                    onClose()
                    onOpenCreateAgent?.({
                      spaceId: createSpaceId,
                      initialRepoPath: repoInfo?.repoRoot,
                    })
                  }}
                >
                  新建专属 Agent…
                </DropdownItem>
              </div>
            )}
          </Dropdown>
        </div>

        {/* 2. 代码仓库与基线分支（2 列并排） */}
        <div className="te-modal-grid-repo">
          <div className="te-popover-field min-w-0">
            <span className="te-field-label">
              <span>代码仓库</span>
              {repoInfo && (
                <button
                  type="button"
                  className="te-inline-action"
                  onClick={() => void handlePickRepo()}
                >
                  更换
                </button>
              )}
            </span>
            <button
              type="button"
              className="te-modal-repo-btn"
              disabled={repoLoading}
              title={repoInfo?.repoRoot}
              onClick={() => void handlePickRepo()}
            >
              {repoLoading ? (
                <>
                  <Loader2 size={13} className="shrink-0 animate-spin text-my-icon-tertiary" aria-hidden="true" />
                  <span className="truncate text-my-tertiary">检测目录…</span>
                </>
              ) : repoInfo ? (
                <>
                  <FolderGit2 size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                  <span className="truncate text-my-primary">{repoInfo.repoName}</span>
                </>
              ) : (
                <>
                  <FolderOpen size={14} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  <span className="truncate text-my-tertiary">选择代码仓库…</span>
                </>
              )}
            </button>
          </div>

          <div className="te-popover-field min-w-0">
            <span className="te-field-label">基线分支</span>
            {branchOptions.length > 0 ? (
              <Select
                size="sm"
                value={selectedBranch}
                options={branchOptions}
                onChange={setSelectedBranch}
                ariaLabel="基线分支"
                className="w-full"
              />
            ) : (
              <div className="te-modal-readonly-box">
                <GitBranch size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                <span className="truncate text-my-tertiary">{repoInfo ? '复合工作区' : '未选仓库'}</span>
              </div>
            )}
          </div>
        </div>

        {/* 复合多仓视觉芯片：探测到子仓库时允许一键整仓联动或聚焦单子仓 */}
        {((repoInfo?.childRepos && repoInfo.childRepos.length > 0) || parentUmbrellaRepo) && (
          <div className="te-modal-subrepos" role="group" aria-label="子仓库范围">
            {parentUmbrellaRepo ? (
              <Tooltip label={`回到复合工作区 ${parentUmbrellaRepo.repoName}`}>
                <button
                  type="button"
                  className="te-subrepo-choice"
                  onClick={handleRestoreUmbrellaRepo}
                >
                  <ArrowLeft size={11} aria-hidden="true" />
                  <span className="truncate font-mono">{parentUmbrellaRepo.repoName}</span>
                </button>
              </Tooltip>
            ) : (
              <Tooltip label="自动为父仓库与全部子仓库同步创建独立隔离 Worktree 副本">
                <span className="te-subrepo-choice" data-selected="true">
                  <Layers size={11} aria-hidden="true" />
                  <span>整仓联动 (+{repoInfo?.childRepos?.length ?? 0})</span>
                </span>
              </Tooltip>
            )}
            {(parentUmbrellaRepo?.childRepos ?? repoInfo?.childRepos ?? []).map((child) => {
              const isFocusedChild = Boolean(parentUmbrellaRepo && repoInfo?.repoRoot === child.repoRoot)
              return (
                <Tooltip
                  key={child.relPath}
                  label={isFocusedChild
                    ? `当前仅针对 ${child.relPath} 创建工作区`
                    : `点击仅针对 ${child.relPath} 独立建仓${child.currentBranch ? ` (${child.currentBranch})` : ''}`}
                >
                  <button
                    type="button"
                    className="te-subrepo-choice font-mono"
                    data-selected={isFocusedChild ? 'true' : undefined}
                    onClick={() => {
                      if (isFocusedChild) handleRestoreUmbrellaRepo()
                      else void handleFocusSubRepo(child.repoRoot)
                    }}
                  >
                    <GitBranch size={11} aria-hidden="true" />
                    <span className="truncate">{child.relPath}</span>
                  </button>
                </Tooltip>
              )
            })}
          </div>
        )}

        {/* 3. Runtime、模型与思考程度（同排紧凑对齐，按预设自动填好） */}
        <div className={effortOptions.length > 0 ? 'te-modal-grid-engine te-modal-grid-engine--with-effort' : 'te-modal-grid-engine'}>
          <div className="te-popover-field min-w-0">
            <span className="te-field-label">Runtime</span>
            {engines.length > 1 ? (
              <Select
                size="sm"
                value={selectedEngine?.instanceId ?? ''}
                options={engineOptions}
                onChange={handleEngineChange}
                ariaLabel="选择 Runtime"
                className="w-full"
              />
            ) : (
              <div className="te-modal-readonly-box">
                <Cpu size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                <span className="truncate text-my-primary">
                  {enginesLoading && engines.length === 0
                    ? '探测中…'
                    : selectedEngine?.displayName ?? '自动选用'}
                </span>
              </div>
            )}
          </div>

          <div className="te-popover-field min-w-0">
            <span className="te-field-label">模型</span>
            {modelOptions.length > 0 ? (
              <Select
                size="sm"
                value={selectedModel}
                options={modelOptions}
                onChange={handleModelChange}
                ariaLabel="选择可用模型"
                className="w-full"
              />
            ) : (
              <div className="te-modal-readonly-box">
                <span className="truncate text-my-tertiary">
                  {enginesLoading && engines.length === 0
                    ? '探测中…'
                    : selectedEngine?.unavailableReason ?? '默认模型'}
                </span>
              </div>
            )}
          </div>

          {effortOptions.length > 0 ? (
            <div className="te-popover-field min-w-0">
              <span className="te-field-label">思考程度</span>
              <Select
                size="sm"
                value={selectedEffort}
                options={effortOptions}
                onChange={setSelectedEffort}
                ariaLabel="选择思考程度"
                className="w-full"
              />
            </div>
          ) : null}
        </div>

        {/* 4. 执行模式（纯 3 选 1，去掉长说明） */}
        <div className="te-popover-field">
          <span className="te-field-label">执行模式</span>
          <Segmented value={intent} size="sm" ariaLabel="执行模式" className="w-full">
            {INTENT_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                title={option.hint}
                className="my-segment my-segment-label flex-1"
                aria-pressed={intent === option.value}
                onClick={() => setIntent(option.value)}
              >
                {option.label}
              </button>
            ))}
          </Segmented>
        </div>

        {/* 仅阻塞提示 */}
        {!repoInfo && !repoLoading && !isReadonlyIntent && (
          <p className="te-modal-hint" role="status">
            需先选定本地代码仓库才能编码实现。
          </p>
        )}
        {selectedChoice && activeCount >= maxConcurrency && (
          <p className="te-modal-hint" role="status">
            并发已满（{activeCount}/{maxConcurrency}），将自动排队。
          </p>
        )}

        {/* 5. 默认收起的高级选项 */}
        <div className="te-modal-advanced">
          <button
            type="button"
            className="te-modal-advanced-toggle"
            aria-expanded={advancedOpen}
            onClick={() => {
              const next = !advancedOpen
              setAdvancedOpen(next)
              if (next) {
                requestAnimationFrame(() => noteInputRef.current?.focus())
              }
            }}
          >
            <span className="inline-flex items-center gap-1.5 font-medium text-my-secondary">
              <ChevronRight
                size={12}
                className="my-disclosure-chevron shrink-0"
                data-open={advancedOpen || undefined}
                aria-hidden="true"
              />
              <span>高级</span>
            </span>
            <span className="truncate text-my-2xs text-my-tertiary">{advancedSummary}</span>
          </button>

          <DisclosureGrid open={advancedOpen}>
            <div className="te-modal-advanced-panel">
              {!isReadonlyIntent && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-my-xs text-my-secondary">启用独立 Worktree 隔离</span>
                  <Switch
                    checked={useWorktree && canUseWorktree}
                    disabled={!canUseWorktree}
                    label="启用独立 Worktree 隔离"
                    onChange={setUseWorktree}
                  />
                </div>
              )}

              {repoInfo && policyAgent && (!boundRepoPath || repoManuallyPicked) && (
                <label className="te-check-inline">
                  <Checkbox
                    checked={syncRepoToAgent}
                    onChange={setSyncRepoToAgent}
                    ariaLabel={`记住「${repoInfo.repoName}」为 ${policyAgent.name} 默认目录`}
                  />
                  <span className="te-check-inline-label">
                    记住「{repoInfo.repoName}」为 {policyAgent.name} 默认目录
                  </span>
                </label>
              )}

              <label className="te-check-inline">
                <Checkbox
                  checked={delegateToBot}
                  onChange={setDelegateToBot}
                  ariaLabel="由 CruxBot 关注并汇报进展"
                />
                <span className="te-check-inline-label">由 CruxBot 关注并汇报进展</span>
              </label>

              <div className="te-popover-field">
                <label className="te-field-label" htmlFor={`te-modal-note-${subject.taskId}`}>
                  补充要求
                </label>
                <input
                  ref={noteInputRef}
                  id={`te-modal-note-${subject.taskId}`}
                  type="text"
                  className="my-input w-full"
                  placeholder="可选，留空直接按任务开工…"
                  value={userNote}
                  onChange={(event) => setUserNote(event.target.value)}
                />
              </div>
            </div>
          </DisclosureGrid>
        </div>

        {errorText && (
          <div className="te-alert-inline" role="alert">
            {errorText}
          </div>
        )}
      </div>

      <footer className="te-modal-footer">
        <span className="te-shortcut-hint" aria-label="快捷键 Ctrl+Enter">
          <kbd className="my-kbd">Ctrl</kbd>
          <span aria-hidden="true">+</span>
          <kbd className="my-kbd">Enter</kbd>
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="sm" variant="ghost" disabled={launching} onClick={onClose}>
            取消
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={launching || !selectedChoice || (!repoInfo?.repoRoot && !isReadonlyIntent)}
            onClick={() => void handleSubmit()}
          >
            {launching
              ? '启动中…'
              : activeCount >= maxConcurrency
                ? '加入排队'
                : '启动'}
          </Button>
        </div>
      </footer>
    </div>
  )
}

function trimmedCountNote(userNote: string, materialCount: number): string | null {
  const parts: string[] = []
  if (userNote.trim()) parts.push('含补充说明')
  if (materialCount > 0) parts.push(`附件 ${materialCount}`)
  return parts.length > 0 ? parts.join(' · ') : null
}

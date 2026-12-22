import './task-execution.css'
import './task-development.css'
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
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from 'react'
import { Select } from '@/components/Select'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { useLocalExecutionSlot } from '@/crux/local-execution-slot'
import { useCrux } from '@/crux/store'
import { BranchTree, type BranchTreeLeaf, type BranchTreeSection } from '@/my/git/BranchTree'
import { projectRootKey } from '@/my/navigation'
import {
  Button,
  Checkbox,
  DisclosureGrid,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  Modal,
  SearchInput,
  Segmented,
  Switch,
  Tooltip,
} from '@/my/ui'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import {
  type TaskExecutionEngineChoice,
  type TaskExecutionIsolation,
  type TaskExecutionRepoInspection,
  type TaskExecutionRuntimeMode,
  type TaskExecutionSession,
  panelSelectionError,
} from '@shared/task-execution-session'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import { projectRepoMemoryKey, resolveAgentBoundRepo } from '@workspace/collaboration/execution/agent-config'
import type { TaskLaunchSubject } from '@workspace/collaboration/execution/subjects'
import { TaskLaunchBranches } from './TaskLaunchBranches'
import { planLaunchBranches, rememberBranches, type BranchDraft } from './launch-branches'
import {
  RUNTIME_MODE_OPTIONS,
  buildPanelLaunch,
  countActiveForChoice,
  getPreferredSkipInitialTurn,
  listLaunchExecutors,
  localizeEffortLabel,
  panelRuntimeMode,
  panelScopeError,
  persistAgentRuntimeMode,
  pickPreferredEngineAndModel,
  resolveCandidateRepo,
  resolveInitialChoiceKey,
  resolveLaunchSubject,
  resolvePolicyAgent,
  resolvePresetReasoningEffort,
  resolveReasoningOptionForModel,
  setPreferredSkipInitialTurn,
  type ExecutorChoice,
} from './launch-helpers'
import { useTaskExecutions } from './useTaskExecutions'

/** 轻量内存缓存：重复打开启动弹窗时首帧即有仓库/引擎数据，避免加载前后高度突跳，同时后台静默保鲜。 */
const repoInspectionCache = new Map<string, TaskExecutionRepoInspection>()
const engineCatalogCache = new Map<string, TaskExecutionEngineChoice[]>()

export type LaunchFocusMode = 'full' | 'repo' | 'branch' | 'engine' | 'worktree'

export interface TaskLaunchModalProps {
  open: boolean
  onClose: () => void
  subject?: TaskLaunchSubject
  snapshot?: CruxSnapshot
  task?: CruxTask
  initialChoiceKey?: string
  initialError?: string | null
  focusMode?: LaunchFocusMode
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
  focusMode,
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
        focusMode={focusMode}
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
  focusMode,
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
  const [repoInfo, setRepoInfo] = useState<TaskExecutionRepoInspection | null>(null)
  const [parentUmbrellaRepo, setParentUmbrellaRepo] = useState<TaskExecutionRepoInspection | null>(null)
  const [repoLoading, setRepoLoading] = useState(false)
  const [branchDraft, setBranchDraft] = useState<BranchDraft>({})
  const [branchSearch, setBranchSearch] = useState('')
  const [useWorktree, setUseWorktree] = useState(true)
  const [syncRepoToAgent, setSyncRepoToAgent] = useState(true)
  const [repoManuallyPicked, setRepoManuallyPicked] = useState(false)
  const [selectedInstanceId, setSelectedInstanceId] = useState('')
  const [selectedModel, setSelectedModel] = useState('')
  const [selectedEffort, setSelectedEffort] = useState('')
  const [runtimeModeOverride, setRuntimeModeOverride] = useState<TaskExecutionRuntimeMode | null>(null)
  const [skipInitialTurn, setSkipInitialTurn] = useState<boolean>(() => getPreferredSkipInitialTurn())
  const [delegateToBot, setDelegateToBot] = useState(false)
  const [userNote, setUserNote] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const initialFocusMode: LaunchFocusMode = focusMode ?? (autoPickRepoOnMissing ? 'repo' : 'full')
  const [activeFocusMode, setActiveFocusMode] = useState<LaunchFocusMode>(initialFocusMode)
  const [launching, setLaunching] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(initialError ?? null)
  const openRef = useRef(open)
  openRef.current = open
  const modalEpochRef = useRef(0)
  const submittingRef = useRef(false)
  const autoPickedRef = useRef(false)
  const autoLaunchArmedRef = useRef(false)
  const autoLaunchScopeRef = useRef('')
  const repoRequest = useRef(0)
  const noteInputRef = useRef<HTMLInputElement | null>(null)

  const disarmAutoLaunch = useCallback((): void => {
    autoLaunchArmedRef.current = false
    autoLaunchScopeRef.current = ''
  }, [])

  const subjectIdentityKey = JSON.stringify([
    subject.workspaceKey,
    subject.spaceId,
    subject.taskId,
    subject.taskCreatedAt ?? '',
    subject.externalRef?.providerId ?? '',
    subject.externalRef?.connectionId ?? '',
    subject.externalRef?.connectionRevision ?? '',
    subject.externalRef?.instanceId ?? '',
    subject.externalRef?.remoteId ?? '',
    subject.externalRef?.projectId ?? '',
  ])

  const defaultChoiceKeyRef = useRef(defaultChoiceKey)
  defaultChoiceKeyRef.current = defaultChoiceKey

  useEffect(() => {
    modalEpochRef.current += 1
    disarmAutoLaunch()
    if (!open) {
      autoPickedRef.current = false
      submittingRef.current = false
      setLaunching(false)
      return
    }
    setChoiceKey(initialChoiceKey || defaultChoiceKeyRef.current)
    setSelectedInstanceId('')
    setSelectedModel('')
    setSelectedEffort('')
    setRuntimeModeOverride(null)
    setSkipInitialTurn(getPreferredSkipInitialTurn())
    setErrorText(initialError ?? null)
    setUserNote('')
    setDelegateToBot(false)
    setAdvancedOpen(false)
    setActiveFocusMode(focusMode ?? (autoPickRepoOnMissing ? 'repo' : 'full'))
    setBranchSearch('')
    setParentUmbrellaRepo(null)
  }, [autoPickRepoOnMissing, disarmAutoLaunch, focusMode, initialChoiceKey, initialError, open, subjectIdentityKey])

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
  const defaults = useLocalExecutionSlot(state => state.defaultSlot)
  const override = useLocalExecutionSlot(state => policyAgent && state.agentOverrides[policyAgent.id])
  const agentSettings = useCollaborationPlatform(state => policyAgent && state.agentMeta[policyAgent.id])
  const agentSlot = useMemo(() => {
    if (!policyAgent) return undefined
    return resolveAgentSlot(policyAgent.id, {
      runtimeKind: policyAgent.runtimeKind,
      workingDirectory: policyAgent.workingDirectory,
    }).slot
  }, [policyAgent, resolveAgentSlot, defaults, override, agentSettings])
  const agentMeta = useMemo(
    () => (policyAgent ? getAgentMeta(policyAgent.id) : undefined),
    [getAgentMeta, policyAgent, agentSettings],
  )
  const boundRepoPath = useMemo(
    () => resolveAgentBoundRepo(policyAgent, agentSlot),
    [agentSlot, policyAgent],
  )

  useEffect(() => {
    setUseWorktree(agentMeta?.isolationMode !== 'in_place')
  }, [agentMeta?.isolationMode, choiceKey, open])

  const scopeError = panelScopeError(subject)
  const requestedId = selectedInstanceId || agentSlot?.runtimeId
  const catalogOwner = useMemo(() => open && !scopeError && repoInfo && !repoLoading
    ? { repoRoot: repoInfo.repoRoot, instanceId: requestedId }
    : null, [open, scopeError, repoInfo, repoLoading, requestedId, choiceKey, subject.workspaceKey])
  const catalogCacheKey = catalogOwner ? `${catalogOwner.repoRoot}::${catalogOwner.instanceId ?? ''}` : ''
  const cachedEngines = catalogCacheKey ? engineCatalogCache.get(catalogCacheKey) : undefined
  const [catalog, setCatalog] = useState<{
    owner: typeof catalogOwner
    engines: TaskExecutionEngineChoice[]
    error?: string
  }>()
  const enginesLoading = Boolean(catalogOwner && catalog?.owner !== catalogOwner)
  const engines = useMemo(
    () => (catalog?.owner === catalogOwner ? catalog.engines : (cachedEngines ?? [])),
    [cachedEngines, catalog, catalogOwner],
  )
  const catalogError = catalog?.owner === catalogOwner ? catalog.error : undefined
  useEffect(() => {
    if (!catalogOwner) return
    let cancelled = false
    const key = `${catalogOwner.repoRoot}::${catalogOwner.instanceId ?? ''}`
    void listEngines(catalogOwner).then(result => {
      if (cancelled) return
      if (result.ok) {
        const target = catalogOwner.instanceId
          ? result.data.find(item => item.instanceId === catalogOwner.instanceId)
          : undefined
        if (!target || !target.unavailableReason) engineCatalogCache.set(key, result.data)
        else engineCatalogCache.delete(key)
        setCatalog({ owner: catalogOwner, engines: result.data })
      } else {
        engineCatalogCache.delete(key)
        setCatalog({ owner: catalogOwner, engines: [], error: result.error })
      }
    })
    return () => { cancelled = true }
  }, [catalogOwner, listEngines])

  const handlePickRepo = useCallback(async (source: 'auto' | 'manual' = 'manual'): Promise<void> => {
    const request = ++repoRequest.current
    const epoch = modalEpochRef.current
    if (source === 'manual') disarmAutoLaunch()
    setErrorText(null)
    setRepoLoading(true)
    const result = await pickRepo()
    if (request !== repoRequest.current || epoch !== modalEpochRef.current || !openRef.current) return
    setRepoLoading(false)
    if (!result.ok) {
      disarmAutoLaunch()
      setErrorText(result.error)
      return
    }
    if (result.data) {
      repoInspectionCache.set(result.data.repoRoot, result.data)
      setRepoInfo(result.data)
      setParentUmbrellaRepo(null)
      setBranchDraft({})
      setRepoManuallyPicked(true)
      setSyncRepoToAgent(true)
      if (source === 'auto' && autoPickRepoOnMissing) {
        autoLaunchArmedRef.current = true
        autoLaunchScopeRef.current = JSON.stringify([epoch, subjectIdentityKey, choiceKey, result.data.repoRoot])
      } else {
        disarmAutoLaunch()
      }
    } else {
      disarmAutoLaunch()
    }
  }, [autoPickRepoOnMissing, choiceKey, disarmAutoLaunch, pickRepo, subjectIdentityKey])

  const handleFocusSubRepo = useCallback(async (childRepoRoot: string): Promise<void> => {
    if (!repoInfo) return
    disarmAutoLaunch()
    const request = ++repoRequest.current
    const epoch = modalEpochRef.current
    setErrorText(null)
    const umbrella = parentUmbrellaRepo ?? repoInfo
    const cachedChild = repoInspectionCache.get(childRepoRoot)
    if (cachedChild) {
      setParentUmbrellaRepo(umbrella)
      setRepoInfo(cachedChild)
      setBranchDraft({})
    }
    setRepoLoading(true)
    const result = await inspectRepo(childRepoRoot)
    if (request !== repoRequest.current || epoch !== modalEpochRef.current || !openRef.current) return
    setRepoLoading(false)
    if (!result.ok) {
      setRepoInfo(umbrella)
      setParentUmbrellaRepo(null)
      setBranchDraft({})
      setErrorText(result.error)
      return
    }
    repoInspectionCache.set(childRepoRoot, result.data)
    setParentUmbrellaRepo(umbrella)
    setRepoInfo(result.data)
    setBranchDraft({})
  }, [disarmAutoLaunch, inspectRepo, parentUmbrellaRepo, repoInfo])

  const handleRestoreUmbrellaRepo = useCallback((): void => {
    if (!parentUmbrellaRepo) return
    disarmAutoLaunch()
    repoRequest.current++
    setRepoLoading(false)
    setErrorText(null)
    setRepoInfo(parentUmbrellaRepo)
    setParentUmbrellaRepo(null)
    setBranchDraft({})
  }, [disarmAutoLaunch, parentUmbrellaRepo])

  useEffect(() => {
    const request = ++repoRequest.current
    const epoch = modalEpochRef.current
    if (!open || scopeError) return
    setParentUmbrellaRepo(null)
    setBranchDraft({})
    const candidate = resolveCandidateRepo(sessions, subject, policyAgent, agentSlot, getProjectRepo)

    if (!candidate) {
      setRepoInfo(null)
      setRepoLoading(false)
      if (autoPickRepoOnMissing && !autoPickedRef.current) {
        autoPickedRef.current = true
        void handlePickRepo('auto')
      }
      return
    }

    const cached = repoInspectionCache.get(candidate)
    if (cached) {
      setRepoInfo(cached)
      setSyncRepoToAgent(!boundRepoPath)
      setRepoManuallyPicked(false)
    } else {
      setRepoInfo(null)
    }
    setRepoLoading(true)
    void inspectRepo(candidate).then((result) => {
      if (request !== repoRequest.current || epoch !== modalEpochRef.current || !openRef.current) return
      setRepoLoading(false)
      if (result.ok) {
        repoInspectionCache.set(candidate, result.data)
        repoInspectionCache.set(result.data.repoRoot, result.data)
        setRepoInfo(result.data)
        setSyncRepoToAgent(!boundRepoPath)
        setRepoManuallyPicked(false)
      } else {
        setRepoInfo(null)
        repoInspectionCache.delete(candidate)
        setErrorText(result.error)
        if (autoPickRepoOnMissing && !autoPickedRef.current) {
          autoPickedRef.current = true
          void handlePickRepo('auto')
        }
      }
    })
    return () => { repoRequest.current++ }
  }, [open, boundRepoPath, choiceKey, repoMemKey, scopeError, subjectIdentityKey])

  const picked = pickPreferredEngineAndModel(engines, selectedInstanceId, agentSlot, runtimeLaunchConfigs)
  const model = selectedModel || picked.model
  const selectedEngine = useMemo(
    () => engines.find(item => item.instanceId === requestedId) ?? null,
    [engines, requestedId],
  )
  const engineOptions = useMemo(
    () =>
      engines.map((item) => ({
        value: item.instanceId,
        label: item.displayName,
      })),
    [engines],
  )
  const modelOptions = useMemo(() => (selectedEngine?.models ?? [])
    .map(item => ({ value: item.id, label: item.displayName })), [selectedEngine?.models])

  const reasoningOption = useMemo(
    () => resolveReasoningOptionForModel(selectedEngine, model),
    [selectedEngine, model],
  )
  const effort = selectedEffort || resolvePresetReasoningEffort(selectedEngine, model, runtimeLaunchConfigs).value
  const effortOptions = useMemo(
    () =>
      (reasoningOption?.choices ?? []).map((choice) => ({
        value: choice.value,
        label: localizeEffortLabel(choice.value, choice.label),
      })),
    [reasoningOption],
  )

  const plan = useMemo(() => repoInfo ? planLaunchBranches(repoInfo, subject, useWorktree, branchDraft) : undefined,
    [repoInfo, subject, useWorktree, branchDraft])
  const selectedBranch = plan?.rows.find(row => row.member.relPath === '.')?.base ?? ''
  const updateBranches = (draft: BranchDraft): void => {
    disarmAutoLaunch()
    setBranchDraft(draft)
    setErrorText(null)
  }

  const branchSections = useMemo<BranchTreeSection[]>(() => {
    const rawBranches = repoInfo?.branches ?? []
    const current = repoInfo?.currentBranch ?? null
    const localLeaves: BranchTreeLeaf[] = []
    const remoteLeaves: BranchTreeLeaf[] = []
    for (const branch of [...rawBranches, ...(repoInfo?.remoteBranches ?? []).map(ref => `refs/remotes/${ref}`)]) {
      const isRemote = branch.startsWith('refs/remotes/')
      const leaf: BranchTreeLeaf = {
        id: branch,
        path: branch.replace(/^refs\/remotes\//, ''),
        kind: isRemote ? 'remote' : 'branch',
        current: branch === current,
        trailing: branch === current ? '当前' : undefined,
      }
      if (isRemote) remoteLeaves.push(leaf)
      else localLeaves.push(leaf)
    }
    const sections: BranchTreeSection[] = []
    if (localLeaves.length > 0) {
      sections.push({
        id: 'local',
        label: '本地分支',
        items: localLeaves,
        defaultOpen: true,
      })
    }
    if (remoteLeaves.length > 0) {
      sections.push({
        id: 'remote',
        label: '远端分支（本地记录）',
        items: remoteLeaves,
        defaultOpen: localLeaves.length === 0,
        autoExpandSingleRootFolder: true,
      })
    }
    return sections
  }, [repoInfo?.branches, repoInfo?.currentBranch, repoInfo?.remoteBranches])

  const filteredBranchSections = useMemo<BranchTreeSection[]>(() => {
    const kw = branchSearch.trim().toLowerCase()
    if (!kw) return branchSections
    return branchSections
      .map((sec) => ({
        ...sec,
        items: sec.items.filter((item) => item.id.toLowerCase().includes(kw) || item.path.toLowerCase().includes(kw)),
      }))
      .filter((sec) => sec.items.length > 0)
  }, [branchSearch, branchSections])

  const hasSelectableBranches = branchSections.length > 0

  const handleEngineChange = (instanceId: string): void => {
    disarmAutoLaunch()
    setErrorText(null)
    setSelectedInstanceId(instanceId)
    setSelectedModel('')
    setSelectedEffort('')
  }

  const handleModelChange = (nextModel: string): void => {
    disarmAutoLaunch()
    setErrorText(null)
    setSelectedModel(nextModel)
    setSelectedEffort('')
  }

  const effectiveIsolation: TaskExecutionIsolation = useWorktree ? 'worktree' : 'direct'

  const presetRuntimeMode = panelRuntimeMode(policyAgent?.id, agentSlot)
  const resolvedRuntimeMode: TaskExecutionRuntimeMode = runtimeModeOverride ?? presetRuntimeMode
  const runtimeModeMatchesPreset = resolvedRuntimeMode === presetRuntimeMode
  const activeEffortOption = reasoningOption && effort ? [{ id: reasoningOption.id, value: effort }] : undefined
  const pending = repoLoading || enginesLoading
  const blocker = ((): string | undefined => {
    if (scopeError) return scopeError
    if (!policyAgent) return '请选择可用的 Agent 或有 Agent 队长的小队。'
    if (pending) return undefined
    if (!repoInfo) return '请选择代码仓库目录。'
    if (useWorktree && (!repoInfo.safeForWorktree || repoInfo.childRepos?.some(child => !child.safeForWorktree))) {
      return '无法创建完整工作树。请选择其他仓库，或在高级选项中切换为原地执行。'
    }
    if (plan?.blocker) return plan.blocker
    if (catalogError) return catalogError
    if (!requestedId) return '请选择本机引擎和模型。'
    return panelSelectionError(selectedEngine, model, activeEffortOption)
  })()

  const maxConcurrency = agentMeta?.concurrency ?? (effectiveIsolation === 'worktree' ? 2 : 1)
  const activeCount = useMemo(
    () => countActiveForChoice(sessions, selectedChoice),
    [selectedChoice, sessions],
  )
  const status = blocker ?? (selectedChoice && activeCount >= maxConcurrency
    ? `并发已满（${activeCount}/${maxConcurrency}），将自动排队。` : undefined)

  const createSpaceId = useMemo(() => {
    if (!isExternalSubject && subject.spaceId) return subject.spaceId
    if (currentSpaceId) return currentSpaceId
    return resolvedSnapshot?.spaces.find((s) => !s.archived)?.id ?? ''
  }, [currentSpaceId, isExternalSubject, resolvedSnapshot?.spaces, subject.spaceId])

  const handleSubmit = async (): Promise<void> => {
    if (!open || submittingRef.current || launching || pending || blocker || !selectedChoice || !repoInfo || !selectedEngine) return
    const epoch = modalEpochRef.current
    disarmAutoLaunch()
    const request = buildPanelLaunch({
      subject, snapshot: resolvedSnapshot, choice: selectedChoice, repo: repoInfo, engine: selectedEngine,
      model, modelOptions: activeEffortOption, runtimeMode: resolvedRuntimeMode,
      skipInitialTurn, maxConcurrency,
      intent: 'implement', isolation: effectiveIsolation, branches: plan, userNote,
      ...(delegateToBot ? { delegatedByBot: { botId: 'cruxbot', botName: 'CruxBot' } } : {}),
    })
    if (!request.ok) {
      setErrorText(request.error)
      return
    }

    submittingRef.current = true
    setErrorText(null)
    setLaunching(true)
    try {
      const result = await launch(request.data)
      if (epoch !== modalEpochRef.current || !openRef.current) return
      if (!result.ok) {
        setActiveFocusMode('full')
        setErrorText(result.error)
        return
      }

      rememberProjectRepo(repoMemKey, repoInfo.repoRoot)
      if (branchDraft.remember && plan && useWorktree) rememberBranches(plan.key, plan.members)
      const boundPathNeedsCanonicalHeal = Boolean(
        boundRepoPath &&
        projectRootKey(boundRepoPath) === projectRootKey(repoInfo.repoRoot) &&
        boundRepoPath !== repoInfo.repoRoot,
      )
      if (policyAgent && ((syncRepoToAgent && (repoManuallyPicked || !boundRepoPath)) || boundPathNeedsCanonicalHeal)) {
        setAgentSlotOverride(policyAgent.id, {
          workingDirectory: 'repo',
          localWorkdirPath: repoInfo.repoRoot,
        })
      }
      onClose()
      companion?.openTaskExecution({
        sessionId: result.data.id,
        taskId: subject.taskId,
        title: `${subject.taskId} · ${subject.taskTitle}`,
      })
      onSessionLaunched?.(result.data)
      onOpenSession?.(result.data)
    } finally {
      submittingRef.current = false
      if (epoch === modalEpochRef.current) setLaunching(false)
    }
  }

  useEffect(() => {
    if (!open || !autoLaunchArmedRef.current || !repoInfo || pending || submittingRef.current) return
    const expectedScope = JSON.stringify([modalEpochRef.current, subjectIdentityKey, choiceKey, repoInfo.repoRoot])
    if (autoLaunchScopeRef.current !== expectedScope) {
      disarmAutoLaunch()
      return
    }
    if (blocker || !selectedChoice || !selectedEngine) {
      disarmAutoLaunch()
      if (useWorktree && (!repoInfo.safeForWorktree || repoInfo.childRepos?.some(child => !child.safeForWorktree))) {
        setActiveFocusMode('worktree')
      } else if (plan?.blocker) {
        setActiveFocusMode('branch')
      } else if (catalogError || !requestedId || !selectedEngine || panelSelectionError(selectedEngine, model, activeEffortOption)) {
        setActiveFocusMode('engine')
      } else {
        setActiveFocusMode('full')
      }
      return
    }
    disarmAutoLaunch()
    void handleSubmit()
  }, [blocker, choiceKey, disarmAutoLaunch, open, pending, repoInfo, selectedChoice, selectedEngine, subjectIdentityKey])

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      void handleSubmit()
    }
  }

  const isFullConfig = activeFocusMode === 'full'
  const showAgentField = isFullConfig
  const showRepoBlock = isFullConfig || activeFocusMode === 'repo' || activeFocusMode === 'worktree'
  const showBranchPicker = isFullConfig
  const showBranchesMatrix = Boolean(plan && repoInfo && plan.rows.length > 0 && (isFullConfig || activeFocusMode === 'branch'))
  const showEngineField = isFullConfig || activeFocusMode === 'engine'
  const showPermissionField = isFullConfig
  const showWorktreeToggleFocused =
    activeFocusMode === 'worktree' ||
    (activeFocusMode === 'branch' && !useWorktree && Boolean(plan?.rows.some(row => row.releaseMismatch)))
  const modalHeading =
    activeFocusMode === 'repo'
      ? '选择代码仓库'
      : activeFocusMode === 'branch'
        ? '确认目标分支'
        : activeFocusMode === 'engine'
          ? '选择引擎与模型'
          : activeFocusMode === 'worktree'
            ? '确认执行方式'
            : '启动工作区'
  const compactContextSummary = [
    selectedChoice?.kind === 'defined_agent'
      ? selectedChoice.agent.name
      : selectedChoice?.kind === 'crew'
        ? selectedChoice.crew.name
        : null,
    activeFocusMode !== 'repo' && repoInfo ? repoInfo.repoName : null,
    activeFocusMode !== 'engine' && selectedEngine ? selectedEngine.displayName : null,
    activeFocusMode !== 'worktree' ? (effectiveIsolation === 'worktree' ? '独立工作树' : '原地执行') : null,
  ].filter(Boolean).join(' · ')
  const isolationSummary = effectiveIsolation === 'worktree' ? '独立工作树' : '直接修改原目录'
  const advancedSummary = [
    isolationSummary,
    skipInitialTurn ? '仅准备工作区' : null,
    delegateToBot ? 'CruxBot 关注' : null,
    trimmedCountNote(userNote, subject.pinnedMaterials.length),
  ].filter(Boolean).join(' · ')

  return (
    <div className="te-launch-modal" onKeyDown={handleKeyDown}>
      <header className="te-modal-header">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="te-popover-title">{modalHeading}</h2>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {!isFullConfig && (
            <button
              type="button"
              className="te-inline-action"
              onClick={() => {
                disarmAutoLaunch()
                setActiveFocusMode('full')
              }}
            >
              全部配置
            </button>
          )}
          <Tooltip label="关闭">
            <button
              type="button"
              className="my-icon-control"
              aria-label="关闭弹窗"
              onClick={onClose}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      </header>

      <div className={!isFullConfig ? 'te-modal-body te-modal-body--compact my-scrollbar' : 'te-modal-body my-scrollbar'}>
        <div className="flex min-w-0 flex-col">
          <div className="te-modal-source-pill" title={`${subject.taskId} · ${subject.taskTitle}`}>
            <span className="shrink-0 font-mono text-my-tertiary">{subject.taskId}</span>
            <span className="min-w-0 flex-1 truncate text-my-primary">{subject.taskTitle}</span>
          </div>
          {!isFullConfig && compactContextSummary && (
            <div className="mt-2 truncate px-0.5 text-my-2xs text-my-tertiary" title={compactContextSummary}>
              {compactContextSummary}
            </div>
          )}
          <DisclosureGrid mode="flow" open={Boolean(errorText && errorText !== blocker)}>
            <div className="pt-2.5">
              <div className="te-alert-inline my-decision-enter" role="alert">
                {errorText}
              </div>
            </div>
          </DisclosureGrid>
          {!showPermissionField && (
            <DisclosureGrid mode="flow" open={Boolean(status)}>
              <div className="pt-2">
                <p className="te-modal-hint" role="status">{status}</p>
              </div>
            </DisclosureGrid>
          )}
        </div>

        {/* 1. Agent（聚焦单问题态隐藏非必要项） */}
        {showAgentField && (
        <div className="te-popover-field">
          <span className="te-field-label">Agent</span>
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
                  <span className="truncate">
                    {selectedChoice?.kind === 'defined_agent'
                      ? selectedChoice.agent.name
                      : selectedChoice?.kind === 'crew'
                        ? selectedChoice.crew.name
                        : '选择 Agent'}
                  </span>
                </span>
                {selectedChoice && (
                  <span className="shrink-0 text-my-2xs tabular-nums text-my-tertiary">
                    {activeCount}/{maxConcurrency}
                  </span>
                )}
                <ChevronDown
                  size={13}
                  className="my-select-chevron te-chevron-flip"
                  data-open={menuOpen || undefined}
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
                          disarmAutoLaunch()
                          setSelectedInstanceId('')
                          setSelectedModel('')
                          setSelectedEffort('')
                          setRuntimeModeOverride(null)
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
                          disarmAutoLaunch()
                          setSelectedInstanceId('')
                          setSelectedModel('')
                          setSelectedEffort('')
                          setRuntimeModeOverride(null)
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
                          disarmAutoLaunch()
                          setSelectedInstanceId('')
                          setSelectedModel('')
                          setSelectedEffort('')
                          setRuntimeModeOverride(null)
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
        )}

        {/* 2. 代码仓库、基线分支（斜杠目录树）与复合子仓范围 */}
        {(showRepoBlock || showBranchesMatrix) && (
        <div className="te-modal-repo-block">
          {showRepoBlock && (
          <div className={showBranchPicker ? 'te-modal-grid-repo' : 'flex flex-col gap-2'}>
            <div className="te-popover-field min-w-0">
              <span className="te-field-label">
                <span>代码仓库</span>
                {repoInfo ? (
                  <button
                    type="button"
                    className="te-inline-action"
                    onClick={() => void handlePickRepo('manual')}
                  >
                    更换
                  </button>
                ) : null}
              </span>
              <button
                type="button"
                className="te-modal-repo-btn"
                disabled={repoLoading}
                title={repoInfo?.repoRoot}
                onClick={() => void handlePickRepo('manual')}
              >
                {repoLoading && !repoInfo ? (
                  <>
                    <Loader2 size={13} className="shrink-0 motion-safe:animate-spin text-my-icon-tertiary" aria-hidden="true" />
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

            {showBranchPicker && (
            <div className="te-popover-field min-w-0">
              <span className="te-field-label">{useWorktree ? '起点分支' : '当前分支'}</span>
              {useWorktree && hasSelectableBranches ? (
                <Dropdown
                  align="right"
                  width={312}
                  gap={4}
                  className="w-full"
                  onOpenChange={(isOpen) => {
                    if (!isOpen) setBranchSearch('')
                  }}
                  trigger={({ open: menuOpen, toggle }) => (
                    <button
                      type="button"
                      className="my-select-trigger my-select-trigger-sm w-full"
                      aria-haspopup="menu"
                      aria-expanded={menuOpen}
                      aria-label="选择基线分支"
                      title={selectedBranch || '当前 HEAD'}
                      onClick={toggle}
                    >
                      <span className="my-select-value flex-1">
                        <GitBranch size={12} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                        <span className="truncate">{selectedBranch.replace(/^refs\/remotes\//, '') || '当前 HEAD'}</span>
                      </span>
                      <ChevronDown
                        size={13}
                        className="my-select-chevron te-chevron-flip"
                        data-open={menuOpen || undefined}
                        aria-hidden="true"
                      />
                    </button>
                  )}
                >
                  {(closeMenu) => (
                    <div className="te-branch-picker">
                      <div className="te-branch-search">
                        <SearchInput
                          size="sm"
                          autoFocus
                          value={branchSearch}
                          onChange={setBranchSearch}
                          placeholder="搜索分支或目录…"
                          ariaLabel="搜索基线分支"
                        />
                      </div>
                      <div className="te-branch-tree-scroll my-scrollbar">
                        {filteredBranchSections.length > 0 ? (
                          <BranchTree
                            sections={filteredBranchSections}
                            selectedId={selectedBranch || null}
                            searchActive={Boolean(branchSearch.trim())}
                            onSelect={(branch) => {
                              updateBranches({ ...branchDraft, overrides: {
                                ...branchDraft.overrides, '.': { ...branchDraft.overrides?.['.'], base: branch, sync: false },
                              } })
                              closeMenu()
                            }}
                          />
                        ) : (
                          <div className="te-quick-no-match">未找到匹配分支</div>
                        )}
                      </div>
                    </div>
                  )}
                </Dropdown>
              ) : (
                <div className="te-modal-readonly-box">
                  <GitBranch size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  <span className="truncate text-my-tertiary">{repoInfo?.currentBranch ?? (repoInfo ? '当前目录' : '未选仓库')}</span>
                </div>
              )}
            </div>
            )}
          </div>
          )}

          {showWorktreeToggleFocused && (
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-my-xs text-my-secondary">使用独立工作树</span>
              <Switch
                checked={useWorktree}
                label="使用独立工作树"
                onChange={value => {
                  disarmAutoLaunch()
                  setUseWorktree(value)
                  updateBranches({
                    versionId: branchDraft.versionId, additionalFixTargets: branchDraft.additionalFixTargets,
                  })
                }}
              />
            </div>
          )}

          {showBranchesMatrix && plan && repoInfo && (
            <TaskLaunchBranches
              key={`${repoInfo.repoIdentity}:${useWorktree}:${activeFocusMode === 'branch' ? 'focused' : 'full'}`}
              focusedChild={Boolean(parentUmbrellaRepo)}
              forceExpanded={activeFocusMode === 'branch'}
              plan={plan}
              draft={branchDraft}
              worktree={useWorktree}
              trusted={Boolean(repoInfo.trustedForFetch)}
              onChange={updateBranches}
              onPick={() => void handlePickRepo()}
            >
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
                    <Tooltip label="包含主仓库与全部子仓库">
                      <span className="te-subrepo-choice" data-selected="true">
                        <Layers size={11} aria-hidden="true" />
                        <span>全部仓库</span>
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
            </TaskLaunchBranches>
          )}
        </div>
        )}

        {/* 3. Runtime、模型与思考程度（同排紧凑对齐，按预设自动填好） */}
        {showEngineField && (
        <div className={effortOptions.length > 0 ? 'te-modal-grid-engine te-modal-grid-engine--with-effort' : 'te-modal-grid-engine'}>
          <div className="te-popover-field min-w-0">
            <span className="te-field-label">Runtime</span>
            {engines.length > 0 ? (
              <Select
                size="sm"
                value={selectedEngine?.instanceId ?? ''}
                options={engineOptions}
                onChange={handleEngineChange}
                placeholder="选择实例"
                ariaLabel="选择 Runtime"
                className="w-full"
              />
            ) : (
              <div className="te-modal-readonly-box">
                <Cpu size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                <span className="truncate text-my-primary">
                  {enginesLoading && engines.length === 0
                    ? '探测中…'
                    : repoInfo ? '无可用实例' : '待选目录'}
                </span>
              </div>
            )}
          </div>

          <div className="te-popover-field min-w-0">
            <span className="te-field-label">模型</span>
            {modelOptions.length > 0 ? (
              <Select
                size="sm"
                value={model}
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
                    : '待选模型'}
                </span>
              </div>
            )}
          </div>

          {effortOptions.length > 0 ? (
            <div className="te-popover-field min-w-0">
              <span className="te-field-label">思考程度</span>
              <Select
                size="sm"
                value={effort}
                options={effortOptions}
                onChange={value => { disarmAutoLaunch(); setSelectedEffort(value); setErrorText(null) }}
                placeholder="跟随引擎"
                ariaLabel="选择思考程度"
                className="w-full"
              />
            </div>
          ) : null}
        </div>
        )}

        {/* 4. 执行权限与状态提示（状态 DisclosureGrid 零外边距内嵌，杜绝 flex gap 瞬跳） */}
        {showPermissionField && (
          <div className="flex min-w-0 flex-col">
            <div className="te-popover-field">
              <span className="te-field-label">
                <span>执行权限</span>
                {policyAgent && agentSlot && !runtimeModeMatchesPreset && (
                  <button
                    type="button"
                    className="te-inline-action"
                    onClick={() => {
                      disarmAutoLaunch()
                      const targetRuntimeKind =
                        selectedEngine?.driverKind === 'claudeCode'
                          ? 'claude-code'
                          : selectedEngine?.driverKind === 'codex'
                            ? 'codex'
                            : agentSlot.runtimeKind
                      persistAgentRuntimeMode(policyAgent.id, targetRuntimeKind, resolvedRuntimeMode)
                      setRuntimeModeOverride(null)
                    }}
                  >
                    设为默认
                  </button>
                )}
              </span>
              <Segmented value={resolvedRuntimeMode} size="sm" ariaLabel="执行权限" className="w-full">
                {RUNTIME_MODE_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    title={option.title}
                    className="my-segment my-segment-label flex-1"
                    aria-pressed={resolvedRuntimeMode === option.value}
                    onClick={() => {
                      disarmAutoLaunch()
                      setRuntimeModeOverride(option.value)
                      setErrorText(null)
                    }}
                  >
                    {option.label}
                  </button>
                ))}
              </Segmented>
            </div>
            <DisclosureGrid mode="flow" open={Boolean(status)}>
              <div className="pt-2.5">
                <p className="te-modal-hint" role="status">{status}</p>
              </div>
            </DisclosureGrid>
          </div>
        )}

        {/* 5. 默认收起的高级选项 */}
        {isFullConfig && (
        <div className="te-modal-advanced">
          <button
            type="button"
            className="te-modal-advanced-toggle"
            aria-expanded={advancedOpen}
            onClick={() => {
              disarmAutoLaunch()
              const next = !advancedOpen
              setAdvancedOpen(next)
              if (next) {
                requestAnimationFrame(() => noteInputRef.current?.focus())
              }
            }}
          >
            <span className="inline-flex shrink-0 items-center gap-1.5 text-my-secondary">
              <ChevronRight
                size={12}
                className="my-disclosure-chevron shrink-0"
                data-open={advancedOpen || undefined}
                aria-hidden="true"
              />
              <span>高级</span>
            </span>
            <span className="truncate text-my-2xs text-my-tertiary" title={advancedSummary}>{advancedSummary}</span>
          </button>

          <DisclosureGrid mode="flow" open={advancedOpen}>
            <div className="te-modal-advanced-panel">
              <div className="flex items-center justify-between gap-2">
                <span className="text-my-xs text-my-secondary">使用独立工作树</span>
                <Switch
                  checked={useWorktree}
                  label="使用独立工作树"
                  onChange={value => {
                    disarmAutoLaunch()
                    setUseWorktree(value)
                    updateBranches({
                      versionId: branchDraft.versionId, additionalFixTargets: branchDraft.additionalFixTargets,
                    })
                  }}
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-my-xs text-my-secondary">仅准备工作区</span>
                <Switch
                  checked={skipInitialTurn}
                  label="仅准备工作区"
                  onChange={(value) => {
                    disarmAutoLaunch()
                    setSkipInitialTurn(value)
                    setPreferredSkipInitialTurn(value)
                  }}
                />
              </div>

              {repoInfo && policyAgent && (!boundRepoPath || repoManuallyPicked) && (
                <label className="te-check-inline">
                  <Checkbox
                    checked={syncRepoToAgent}
                    onChange={(checked) => { disarmAutoLaunch(); setSyncRepoToAgent(checked) }}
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
                  onChange={(checked) => { disarmAutoLaunch(); setDelegateToBot(checked) }}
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
                  placeholder="补充要求"
                  value={userNote}
                  onChange={(event) => { disarmAutoLaunch(); setUserNote(event.target.value) }}
                />
              </div>
            </div>
          </DisclosureGrid>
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
            aria-busy={launching}
            disabled={launching || pending || Boolean(blocker) || !selectedChoice || !selectedEngine || !repoInfo}
            onClick={() => void handleSubmit()}
          >
            {launching && <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden="true" />}
            {launching
              ? '启动中…'
              : plan?.sync ? '同步并启动'
              : activeCount >= maxConcurrency
                ? '加入排队'
                : skipInitialTurn
                  ? '准备工作区'
                  : '启动工作区'}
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

import '@/acp/workspace.css'
import './conversation-workbench.css'
import {
  Activity, Archive, ArrowLeft, ArrowUpRight, Check, ChevronDown, Clock, CodeXml, Copy, Cpu, ExternalLink, FileDiff, FolderOpen, FolderTree, GitBranch, GitCommitHorizontal, GitPullRequest, Globe, History, Link2, ListFilter, MessageSquare, MessageSquarePlus, MoreHorizontal, PanelLeft, PanelRight, Pencil, Pin, Plus, RefreshCw, RotateCcw, Search, Settings2, Sparkles, SquareMenu, SquarePen, Tag, Terminal, Trash2, X } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { ConversationListRow } from '@/acp/ConversationListRow'
import { ConversationSidebar } from '@/acp/ConversationSidebar'
import { ConversationWorkspaceHeader } from '@/acp/ConversationWorkspaceHeader'
import { canInspectManagedWorkflow, ManagedWorkflowRecovery } from '@/acp/workflow/ManagedWorkflowRecovery'
import { api, hasIpc } from '@/api'
import { registerActiveActivityFocus } from '@/applications/activity-model'
import { AdoptThreadModal, AdoptedThreadBar } from '@/bot-assistant/AdoptedThreadBar'
import type { AssistantDrawerTab } from '@/bot-assistant/AssistantCompanionDrawer'
import { AssistantHealthStrip } from '@/bot-assistant/AssistantHealthStrip'
import { AssistantSuggestionRows, AssistantWelcomeHeader } from '@/bot-assistant/AssistantHomeStage'
import { AssistantIntentHint } from '@/bot-assistant/AssistantIntentHint'
import { AssistantSpotlightDock } from '@/bot-assistant/AssistantSpotlightDock'
import { DailyBriefCard } from '@/bot-assistant/DailyBriefCard'
import { summarizeBotAttention, usePersonalAssistant } from '@/bot-assistant/usePersonalAssistant'
import { AgentAvatar } from '@/crux/AgentAvatar'
import {
  buildCruxAgentContext,
  listChatEligibleAgents,
  matchCatalogModelForRuntime,
  resolveCatalogPresetOptions,
  useAgentChatBridge,
  useCruxAgentContext,
  formatAgentStandingInstructions,
} from '@/crux/agent-chat-bridge'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import type { DeliveryTabMode } from '@/crux/execution/TaskCodeDeliveryDialog'
import { taskExecutionApi } from '@/crux/execution/api'
import { prewarmDeliverySession } from '@/crux/execution/delivery-preview-cache'
import { isAdoptionSelectable, projectDeliveryStep } from '@/crux/execution/delivery-step'
import { openExecutionSessionConversation, openFocusedConversationInHome } from '@/crux/execution/navigation'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { resolveRuntimeInstanceId, useLocalExecutionSlot } from '@/crux/local-execution-slot'
import { useCrux } from '@/crux/store'
import {
  notifyRendererDaemonIssue,
  shouldSuppressDaemonCascadeError,
  useDaemonHealth,
  useDaemonRecoveryEffect,
} from '@/daemon/useDaemonHealth'
import { closeGitWorkspace } from '@/git-workspace/useGitWorkspace'
import { ProjectConversationIntake } from '@/knowledge/ProjectConversationIntake'
import { BrandMark } from '@/my/BrandMark'
import { BrandWordmark } from '@/my/BrandWordmark'
import { FeedbackNotice, isDaemonOutdatedError, normalizeFeedbackDiagnostic, summarizeFeedbackMessage } from '@/my/FeedbackNotice'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { ContextRegion } from '@/my/layout/ContextRegion'
import { ModuleLinks } from '@/my/layout/ModuleLinks'
import { useSidebarWidthStyle } from '@/my/layout/SidebarResizeHandle'
import { projectChoices, projectNameFromPath, projectRootKey } from '@/my/navigation'
import { useMy, type ChatWorkdirMode } from '@/my/store'
import { Button, DisclosureGrid, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, Modal, SearchInput, Tooltip, useRetainedValue } from '@/my/ui'
import type { OpenArtifactAskSelection, OpenArtifactFrameHandle, OpenArtifactViewportInsets } from '@/open-artifact/frame-types'
import { useApp } from '@/store'
import { useTerminalStore, type TerminalDirectoryOption } from '@/terminal/store'
import { useInteractionActive, useInteractionGuard } from '@/utils/interaction-scope'
import { useEscLayer } from '@/utils/use-esc-layer'
import type { PersonalAssistantIntent } from '@shared/bot-intent'
import { isCollaborationApi } from '@shared/collaboration-file-scope'
import {
  displayConversationThreadTitle,
  resolveConversationThreadAgent,
  type ConversationAggregatedThread,
  type ConversationKnownAgent,
  type ConversationThreadSummary,
  encodeConversationAgentTags,
} from '@shared/conversation/agent-binding'
import { buildArtifactCommentsReference } from '@shared/conversation/artifactCommentMessage'
import { LOCAL_ASSISTANT_CITATION_ENVIRONMENT } from '@shared/conversation/assistantCitationText'
import type { AssistantCitation } from '@shared/conversation/assistantCitations'
import type { ComposerCodeTaskSelection } from '@shared/conversation/code-task-action'
import type { OrchestrationV2AppThread } from '@shared/conversation/contracts'
import type { ConversationProjectRole } from '@shared/conversation/project-role'
import type { ProviderInteractionMode, RuntimeMode } from '@shared/conversation/providerPolicy'
import type { ConversationTaskScope } from '@shared/conversation/task-scope'
import { isDaemonUnavailableError } from '@shared/daemon/health-errors'
import type { ProviderId } from '@shared/integrations'
import type { CollaborationSource, CollaborationTarget } from '@shared/model-collaboration'
import { projectDeliverySummary } from '@shared/task-execution-evidence'
import { isActiveTaskExecutionStatus, TASK_EXECUTION_INTENT_META, type TaskExecutionSession } from '@shared/task-execution-session'
import type { EmbeddedCruxChatConfig, WorkspaceDeliveryModel } from '@workspace/workspace-host'
import { ArtifactIntentBanner, ArtifactWakeBanner } from './ArtifactIntentBanner'
import { ChatView } from './ChatView'
import { ChildThreadApprovals } from './ChildThreadApprovals'
import type { ComposerDockedNotice } from './ComposerDockedTray'
import type { ComposerPromptEditorHandle } from './ComposerPromptEditorTiptap'
import { ComposerTelemetryBar } from './ComposerTelemetryBar'
import { ConversationActivityControls } from './ConversationActivityControls'
import { ConversationComposer } from './ConversationComposer'
import type { FloatingDockMode } from './ConversationFullscreenFloatingDock'
import { ConversationHistoryControls } from './ConversationHistoryControls'
import { ConversationBotOwnerChip, ConversationOriginChip, openWorkOrigin, resolveThreadOriginMeta } from './ConversationOriginChip'
import { ConversationHeaderPlanMenu, selectHeaderPlan } from './ConversationPlanProgress'
import { ConversationQueue } from './ConversationQueue'
import { ConversationSubagentBar } from './ConversationRelations'
import { ConversationRequestsPanel } from './ConversationRequestsPanel'
import { ConversationFullscreenToolbar, ConversationRightPanel, useNarrowConversationPanel } from './ConversationRightPanel'
import { ConversationRuntimeRequests } from './ConversationRuntimeRequests'
import { ConversationSideThreadComposer, sideThreadDraftScope } from './ConversationSideThreadComposer'
import { ConversationSidebarList, isThreadUnread, visibleThreadTags, type ConversationSidebarStatusFilter } from './ConversationSidebarList'
import type { ConversationCitationNavigation } from './ConversationTimeline'
import { ConversationTranscript } from './ConversationTranscript'
import { ConversationWorkspaceLauncher, type WorkspacePanelOption } from './ConversationWorkspaceLauncher'
import { ConversationWorkspacePopover } from './ConversationWorkspacePopover'
import { ForkThreadModal, type ForkThreadRequest, type ForkThreadSubmitPayload } from './ForkThreadModal'
import { SessionDeleteConfirmModal, type SessionDeleteConfirmTarget } from './SessionDeleteConfirmModal'
import { SideThreadPane } from './SideThreadPane'
import { ThreadFindBar } from './ThreadFindBar'
import { ConversationOverflowMenu } from './ThreadNotificationMenu'
import { ThreadTagsSnoozeModal, formatSnoozeLabel } from './ThreadTagsSnoozeModal'
import type { InlineMessageEditState, TaskLaunchCardMeta } from './TimelineMessageRows'
import { insertAssistantCitationIntoDraft, type CitationDraftHandle } from './assistantCitationDraft'
import { ChatProjectFileLinks, type ChatProjectFile } from './chatProjectFileLinks'
import { conversationError } from './conversation-error'
import { useConversationNavigation } from './conversation-navigation-store'
import { savedWorkRoot } from './conversation-storage'
import { conversationArtifactSurface, conversationChangesSurface, conversationFilesSurface, conversationFileSurface, conversationPanelKey, conversationPanelScope, conversationRequestsSurface, conversationTerminalSurface, conversationThreadSurface, useConversationRightPanel, type ConversationArtifactSurface, type ConversationChangesSurface, type ConversationRightPanelSurface, type ConversationThreadSurface } from './conversationRightPanelStore'
import { buildSpaceComposerSkills } from './inlineSkills'
import { modelSettingsOwner } from './model-settings-navigation'
import { modelPickerKey, readModelPickerPreferences } from './modelPickerPreferences'
import { openChatProject, selectChatDirectory } from './open-chat-project'
import {
  applyOptimisticUserMessagesAction,
  emptyOptimisticUserMessages,
  reconcileOptimisticUserMessages,
  type OptimisticUserMessage,
} from './optimisticUserMessages'
import { deriveNextPromptSuggestion } from './promptSuggestion'
import { ReasoningTranslationContext } from './reasoning-translation'
import { hasBlockingRuntimeRequest, selectActiveRunHasVisibleActivity } from './threadControlState'
import { findThreadMatches } from './threadFindHighlights'
import { userMessageText, type TimelineModelSwitchInfo } from './threadProjectionModel'
import { deriveThreadSessionMachine } from './threadSessionMachine'
import { createChangedFilesSelector } from './turnChangedFiles'
import { useCodeTaskActions } from './useCodeTaskActions'
import { CONVERSATION_TEXT_LIMIT, composerDraftKey, readComposerDraft, hasComposerDraftContent, updateComposerDraft, useComposerDraftInMemory } from './useComposerDraft'
import {
  useComposerSend,
  type ComposerModel,
  type ComposerReceipt,
  type ComposerWorkTaskSelection,
} from './useComposerSend'
import { unavailableModelReason, useConversationModelCatalog } from './useConversationModelCatalog'
import { useConversationOpenArtifact } from './useConversationOpenArtifact'
import {
  applyConversationCommand, isActiveRun, partitionQueuedRuns, pendingApprovalCount, queuedRunsWithText, retainConversationProjection, runStartIso, useConversationThread,
  type ConversationApplyResult, type ConversationTimelineRow, type ThreadReadTarget,
} from './useConversationThread'
import { useMultipleModelSend } from './useMultipleModelSend'
import { usePersonalPreferenceNotice } from './usePersonalPreferences'
import { closeUnusedSideThread, useSideChat } from './useSideChat'
import { deriveThreadDockedNotice } from './useThreadDockedNotice'
import { useThreadNotifications } from './useThreadNotifications'
import { useThreadRecoveryActions } from './useThreadRecoveryActions'
import { useWorkTaskActions } from './useWorkTaskActions'
import {
  clearCachedThreadList, pendingSideCleanup, readCachedThreadList, readPendingThreadChange,
  rememberProjectRole, rememberSideCleanup, rememberThread, savedProjectRole, savedThread,
  savePendingThreadChange, writeCachedThreadList, type PendingThreadChangeRecord, type ThreadChange
} from './workbench-persistence'
import { EMPTY_SESSION_PATHS, sessionPathsOf, type RouteStopId } from './workspaceRouteModel'
import { prewarmConversationWorkspace } from './workspaceRouteStore'

const ConversationFullscreenFloatingDock = lazy(() => import('./ConversationFullscreenFloatingDock').then(m => ({ default: m.ConversationFullscreenFloatingDock })))
const AssistantCompanionDrawer = lazy(() => import('@/bot-assistant/AssistantCompanionDrawer').then((m) => ({ default: m.AssistantCompanionDrawer })))
const OpenArtifactFrame = lazy(() => import('@/open-artifact/OpenArtifactFrame').then((m) => ({ default: m.OpenArtifactFrame })))
const ConversationChangesPanel = lazy(() => import('./ConversationChangesPanel').then((m) => ({ default: m.ConversationChangesPanel })))
const ConversationProjectSurfaces = lazy(() => import('./ConversationProjectSurfaces').then((m) => ({ default: m.ConversationProjectSurfaces })))
const TerminalRightSurface = lazy(() => import('@/terminal/TerminalDockHost').then((m) => ({ default: m.TerminalRightSurface })))
const TerminalRightToolbarActions = lazy(() => import('@/terminal/TerminalDockHost').then((m) => ({ default: m.TerminalRightToolbarActions })))
const TerminalStageDock = lazy(() => import('@/terminal/TerminalDockHost').then((m) => ({ default: m.TerminalStageDock })))
const ConversationQuickSearchModal = lazy(() => import('./ConversationQuickSearchModal').then((m) => ({ default: m.ConversationQuickSearchModal })))
const PersonalPreferencesPanel = lazy(() => import('./PersonalPreferencesPanel').then((m) => ({ default: m.PersonalPreferencesPanel })))
const CollaborationWorkbench = lazy(() => import('@/model-collaboration/Workbench').then(module => ({ default: module.CollaborationWorkbench })))
const loadTaskCodeDeliveryDialog = () => import('@/crux/execution/TaskCodeDeliveryDialog')
const TaskCodeDeliveryDialog = lazy(() => loadTaskCodeDeliveryDialog().then((m) => ({ default: m.TaskCodeDeliveryDialog })))
const TaskWorktreeResources = lazy(() => import('@/crux/execution/TaskWorktreeResources').then((m) => ({ default: m.TaskWorktreeResources })))
/** One adoption request takes this many repositories. */
const MAX_ADOPT_IN_PLACE = 25
const EMPTY_RECENT_PROJECTS: string[] = []

type ThreadChangeIntent = ThreadChange extends infer Change ? Change extends ThreadChange ? Omit<Change, 'commandId'> : never : never

interface CitationRouteRequest {
  readonly citation: AssistantCitation
  readonly target: ThreadReadTarget
  readonly sideThreadId?: string
  readonly resolve: (found: boolean) => void
  phase: 'parent' | 'side' | 'revealing'
}

function threadUpdatedAt(value: OrchestrationV2AppThread['updatedAt']): number | undefined {
  const time = typeof value === 'string' ? Date.parse(value) : value?.epochMilliseconds
  return Number.isFinite(time) ? time : undefined
}

function ConversationIssue({ title, reason, actions, uncertain = false, variant = 'bar' }: {
  title: string
  reason?: string
  actions?: ReactNode
  uncertain?: boolean
  variant?: 'bar' | 'bar-compact' | 'inline'
}): JSX.Element {
  return <FeedbackNotice variant={variant} title={title} description={reason}
    tone={uncertain ? 'warning' : 'error'} actions={actions} />
}

interface ConversationWorkbenchProps {
  root: string
  source?: 'code' | 'native' | 'work' | 'task'
  taskScope?: ConversationTaskScope
  onBackToTask?: () => void
  initialThreadId?: string
  projectIntake?: boolean
  compact?: boolean
  projectRoleRequest?: ConversationProjectRole
  onProjectRoleOpened?: () => void
  embeddedCrux?: EmbeddedCruxChatConfig
}

export function ConversationWorkbench({ root, source = 'native', taskScope, onBackToTask, initialThreadId,
  projectIntake = false, compact = false, projectRoleRequest, onProjectRoleOpened, embeddedCrux }: ConversationWorkbenchProps): JSX.Element {
  const sidebarWidth = useSidebarWidthStyle()
  const collapsed = useMy((state) => state.sidebarCollapsed)
  const agentView = useMy((state) => state.agentTarget)
  const workspaceContext = useCrux(state => state.workspaceContext)
  const cruxSnapshot = useCrux(state => state.snapshot)
  const currentSpaceId = useCrux(state => state.currentSpaceId)
  const selectedAgentId = useAgentChatBridge(state => embeddedCrux ? state.selectedAgentId : state.personalAgentId)
  const selectChatAgent = useAgentChatBridge(state => embeddedCrux ? state.selectAgent : state.selectPersonalAgent)
  const startChatNonce = useAgentChatBridge(state => embeddedCrux && !embeddedCrux.lockedThread ? state.startNonce : 0)
  const lastHandledStartNonce = useRef(startChatNonce)
  const chatEligibleAgents = useMemo(() => listChatEligibleAgents(cruxSnapshot), [cruxSnapshot])
  const knownAgents = useMemo<readonly ConversationKnownAgent[]>(() => {
    if (!cruxSnapshot) return []
    const spaceMap = new Map(cruxSnapshot.spaces.map((space) => [space.id, space]))
    return cruxSnapshot.agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      spaceId: agent.spaceId,
      spaceName: spaceMap.get(agent.spaceId)?.name,
      avatarId: agent.avatarId,
    }))
  }, [cruxSnapshot])
  const lockedThread = embeddedCrux?.lockedThread
  const isCompactExecutionStage = Boolean(lockedThread?.compactHeader)
  const supportsAgent = (source === 'work' || source === 'code') && !taskScope && !compact
  const effectiveAgentId = !supportsAgent ? null : lockedThread ? (lockedThread.agentId ?? null) : selectedAgentId
  const agentContext = useCruxAgentContext(cruxSnapshot, effectiveAgentId)
  const effectiveSkillSpaceId = agentContext?.spaceId ?? currentSpaceId
  const spaceComposerSkills = useMemo(
    () => buildSpaceComposerSkills(cruxSnapshot, effectiveSkillSpaceId),
    [cruxSnapshot, effectiveSkillSpaceId],
  )
  const task = taskScope?.locator
  const rootKey = taskScope ? JSON.stringify([
    source, taskScope.actorId, taskScope.spaceId, taskScope.locator, taskScope.binding.assigneeGeneration,
    taskScope.materialRevision, projectRootKey(root) ?? root,
  ]) : `${source}:${projectRootKey(root) ?? root}`
  const code = source === 'code'
  const aggregatedMode = (source === 'work' || source === 'code') && !taskScope && !compact && !embeddedCrux
  const supportsProjectRole = code && !taskScope && !compact && !embeddedCrux
  const workspaceLabel = taskScope ? '任务对话' : source === 'work' ? 'Work 对话' : code ? 'Code 对话' : '原生对话'
  const interactive = useInteractionActive()
  const canInteract = useInteractionGuard()
  const writable = interactive && hasIpc && taskScope?.canSend !== false
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [quickSearchOpen, setQuickSearchOpen] = useState(false)
  const [statusFilter, setStatusFilter] = useState<ConversationSidebarStatusFilter>('all')
  const [threadFindOpen, setThreadFindOpen] = useState(false)
  const [threadFindQuery, setThreadFindQuery] = useState('')
  const [threadFindIndex, setThreadFindIndex] = useState(0)
  const [findRevision, setFindRevision] = useState(0)
  const pendingJumpFindRef = useRef<{ readonly threadId: string; readonly query: string } | null>(null)
  const lastVisitedMarkRef = useRef<string | null>(null)
  const groupMode = useConversationNavigation((state) => state.groupMode)
  const setGroupMode = useConversationNavigation((state) => state.setGroupMode)
  const scopeFilter = useConversationNavigation((state) => state.scopeFilter)
  const setScopeFilter = useConversationNavigation((state) => state.setScopeFilter)
  const collapsedGroups = useConversationNavigation((state) => state.collapsedGroups)
  const toggleGroupCollapsed = useConversationNavigation((state) => state.toggleGroupCollapsed)
  const aggregatedThreads = useConversationNavigation((state) => state.aggregatedThreads)
  const setAggregatedThreads = useConversationNavigation((state) => state.setAggregatedThreads)
  const pendingOpen = useConversationNavigation((state) => state.pendingOpen)
  const [threadsByRoot, setThreadsByRoot] = useState<{ rootKey: string; items: readonly ConversationThreadSummary[] | undefined }>(() => ({
    rootKey,
    items: readCachedThreadList(rootKey),
  }))
  const threads = threadsByRoot.rootKey === rootKey ? threadsByRoot.items : readCachedThreadList(rootKey)
  const [query, setQuery] = useState('')
  const [listError, setListError] = useState('')
  const [listRevision, setListRevision] = useState(0)
  const refreshThreadList = useCallback(() => setListRevision(value => value + 1), [])
  const [management, setManagement] = useState<{ thread: OrchestrationV2AppThread; cwd: string; title: string }>()
  const [pendingChange, setPendingChange] = useState(() => readPendingThreadChange(rootKey))
  const [managementError, setManagementError] = useState('')
  const [cleanupPending, setCleanupPending] = useState(false)
  const [deletingThreadId, setDeletingThreadId] = useState<string | null>(null)
  const [deleteConfirmTarget, setDeleteConfirmTarget] = useState<(SessionDeleteConfirmTarget & { scope: string }) | null>(null)
  const [deleteConfirmBusy, setDeleteConfirmBusy] = useState(false)
  const [deleteConfirmError, setDeleteConfirmError] = useState('')
  const taskExecutionSessionIdsKey = useTaskExecutions((state) => state.sessions.map((item) => item.id).join(','))
  const prevTaskSessionIdsKeyRef = useRef<string | null>(null)
  const [controlFailure, setControlFailure] = useState<Extract<ConversationApplyResult, { ok: false }>>()
  const [tagsSnoozeOpen, setTagsSnoozeOpen] = useState(false)
  const [dismissedFailedRunId, setDismissedFailedRunId] = useState<string | null>(null)
  const [implementingPlan, setImplementingPlan] = useState(false)
  const [collaboration, setCollaboration] = useState<{
    owner: string; goal: string; source?: CollaborationSource; initialModel?: CollaborationTarget
  }>()
  const [forkModal, setForkModal] = useState<{
    readonly request: ForkThreadRequest
    readonly pending: boolean
    readonly error?: string
  }>()
  const [editRerunDialog, setEditRerunDialog] = useState<{
    readonly threadId: string
    readonly targetRunId: string
    readonly messageId: string
    readonly text: string
    readonly workspaceMode: 'shared' | 'worktree'
    readonly pending: boolean
    readonly error?: string
  }>()
  const changingThread = useRef(false)
  const pendingOpenChangesRef = useRef<string | null>(null)
  const [workflowRecoveryOpen, setWorkflowRecoveryOpen] = useState(false)
  const [worktreeResourcesOpen, setWorktreeResourcesOpen] = useState(false)
  const [deliveryDialog, setDeliveryDialog] = useState<{
    readonly mode?: DeliveryTabMode
    readonly repoKey?: string
  } | null>(null)
  const [target, setTarget] = useState<ThreadReadTarget | null>(() => {
    const pending = useConversationNavigation.getState().pendingOpen
    if (
      aggregatedMode && pending &&
      Date.now() - pending.issuedAt < 15_000 &&
      pending.source === source &&
      (projectRootKey(pending.cwd) ?? pending.cwd) === (projectRootKey(root) ?? root)
    ) {
      useConversationNavigation.getState().consumePendingOpen()
      if (pending.openChanges) pendingOpenChangesRef.current = pending.threadId
      rememberThread(rootKey, pending.threadId)
      return { threadId: pending.threadId }
    }
    const threadId = lockedThread?.threadId ?? initialThreadId ?? (embeddedCrux ? null : savedThread(rootKey))
    return threadId ? { threadId } : null
  })
  const [projectRole, setProjectRole] = useState(() => supportsProjectRole ? savedProjectRole(rootKey) : undefined)
  const draftRole = supportsProjectRole && !target ? projectRole : undefined
  const activeAgentContext = draftRole ? null : agentContext
  const activeAgentAvatarId = activeAgentContext
    ? cruxSnapshot?.agents.find((agent) => agent.id === activeAgentContext.id)?.avatarId
    : undefined
  const [optimistic, setOptimistic] = useState(() => emptyOptimisticUserMessages(''))
  const targetRef = useRef(target)
  const composerRef = useRef<ComposerPromptEditorHandle>(null)
  const citationRef = useRef<ConversationCitationNavigation>(null)
  const sideCitationRef = useRef<ConversationCitationNavigation>(null)
  const sideCitationDraftRef = useRef<CitationDraftHandle>(null)
  const citationRouteGeneration = useRef(0)
  const currentCitationRoute = useRef<CitationRouteRequest | null>(null)
  const [citationRoute, setCitationRoute] = useState<CitationRouteRequest | null>(null)
  const panelTrigger = useRef<HTMLButtonElement>(null)
  const panelReturnFocus = useRef<HTMLElement | null>(null)
  const assistantDrawerTriggerRef = useRef<HTMLButtonElement>(null)
  const [assistantDrawerOpen, setAssistantDrawerOpen] = useState(false)
  const [workspaceCardOpen, setWorkspaceCardOpen] = useState(false)
  const assistantDrawerMountedRef = useRef(false)
  if (assistantDrawerOpen) assistantDrawerMountedRef.current = true
  const workbenchRootRef = useRef<HTMLDivElement>(null)
  const [containerNarrow, setContainerNarrow] = useState(() => isCompactExecutionStage)
  const lastHandledChangesNonceRef = useRef<number | undefined>(undefined)
  const [assistantDrawerTab, setAssistantDrawerTab] = useState<AssistantDrawerTab>('activity')
  const [hoveredSuggestionPrompt, setHoveredSuggestionPrompt] = useState<string | null>(null)
  const [adoptModalOpen, setAdoptModalOpen] = useState(false)
  const [dismissedIntentText, setDismissedIntentText] = useState<string | null>(null)
  const [habitSavedNotice, setHabitSavedNotice] = useState<{ readonly id: string; readonly revision: string; readonly text: string } | null>(null)
  const [habitNoticeHover, setHabitNoticeHover] = useState(false)
  const panelId = useId()
  const mounted = useRef(false)
  const [panelExpanded, setPanelExpanded] = useState(false)
  const [diffModalSurface, setDiffModalSurface] = useState<ConversationChangesSurface | null>(null)
  const retainedDiffModalSurface = useRetainedValue(diffModalSurface)
  const [fullscreenTab, setFullscreenTab] = useState<'conversation' | 'panel'>('panel')
  const [floatingDockMode, setFloatingDockMode] = useState<FloatingDockMode>('compact')
  const [artifactHandles, setArtifactHandles] = useState<Readonly<Record<string, OpenArtifactFrameHandle>>>({})
  const artifactHandlesRef = useRef(artifactHandles)
  artifactHandlesRef.current = artifactHandles
  const [artifactInsetsBySurface, setArtifactInsetsBySurface] = useState<Readonly<Record<string, OpenArtifactViewportInsets>>>({})
  const previousActiveSurfaceId = useRef<string | undefined>(undefined)
  const appRoot = useApp((state) => state.snapshot?.meta.root ?? null)
  const recentProjects = useApp((state) => state.settings?.recentProjects ?? EMPTY_RECENT_PROJECTS)
  const settingsRevision = useApp((state) => state.settingsRevision)
  const canOpenLocalProject = useMy((state) => state.canOpenLocalProject)

  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => () => { if (code) closeGitWorkspace() }, [code])

  const panelScopeKey = taskScope ? rootKey : JSON.stringify([
    rootKey, workspaceContext.key, workspaceContext.actorId, workspaceContext.instanceId, workspaceContext.epoch,
  ])
  // Team operations keep their own authority. A private conversation follows its native directory and thread.
  const privateChat = aggregatedMode || Boolean(embeddedCrux && !lockedThread)
  const draftScopeKey = privateChat || workspaceContext.state === 'local' ? rootKey : panelScopeKey
  const newChatScope = !draftRole && !lockedThread && (embeddedCrux || effectiveAgentId)
    ? JSON.stringify([rootKey, embeddedCrux ? 'workspace-agent' : 'agent', effectiveAgentId, embeddedCrux?.draftContext])
    : undefined
  const readScopeKey = JSON.stringify([conversationPanelScope(panelScopeKey), workspaceContext.authorizationRevision ?? 0, workspaceContext.state])
  const currentReadScope = useRef(readScopeKey)
  currentReadScope.current = readScopeKey
  const finishCitationRoute = useCallback((request: CitationRouteRequest, found: boolean): void => {
    if (currentCitationRoute.current !== request) return
    currentCitationRoute.current = null
    request.resolve(found)
    setCitationRoute(null)
  }, [])
  useLayoutEffect(() => () => {
    citationRouteGeneration.current += 1
    currentCitationRoute.current?.resolve(false)
    currentCitationRoute.current = null
  }, [interactive, readScopeKey])
  const controller = useConversationThread(root, target, interactive && hasIpc, readScopeKey, task, refreshThreadList)
  const { active: read, reload, loadEarlier, loadingEarlier, stop } = controller
  const daemonHealth = useDaemonHealth((state) => state.snapshot)

  useEffect(() => {
    if (
      shouldSuppressDaemonCascadeError(daemonHealth, listError)
      || shouldSuppressDaemonCascadeError(daemonHealth, read?.error)
      || isDaemonUnavailableError(listError)
      || isDaemonUnavailableError(read?.error)
    ) {
      notifyRendererDaemonIssue()
    }
  }, [daemonHealth, listError, read?.error])

  useEffect(() => {
    if (
      controlFailure
      && !(controlFailure.uncertain && controlFailure.commandId)
      && shouldSuppressDaemonCascadeError(daemonHealth, controlFailure.reason)
    ) {
      setControlFailure(undefined)
      useDaemonHealth.getState().nudgeAttention()
    }
  }, [controlFailure, daemonHealth])

  useDaemonRecoveryEffect(() => {
    setListError('')
    setControlFailure(undefined)
    setListRevision((value) => value + 1)
    reload()
  }, interactive)
  const projection = read?.projection
  const hostThreadId = target?.threadId
  const panelStorage = !read?.error && projection?.cursor?.threadId === hostThreadId ? projection?.cursor?.storageId : undefined
  const panelKey = hostThreadId && panelStorage ? conversationPanelKey(panelScopeKey, root, hostThreadId, panelStorage) : null
  const sideCleanupKey = hostThreadId ? JSON.stringify([panelScopeKey, root, hostThreadId]) : null
  const relatedThreads = useMemo(() => {
    const set = new Set<string>()
    if (!read?.error && projection?.thread.id === hostThreadId) {
      for (const relation of projection?.relations.children ?? []) {
        if (relation.parentThreadId === hostThreadId && relation.childThreadId) set.add(relation.childThreadId)
      }
    }
    return set
  }, [read?.error, projection?.thread.id, projection?.relations.children, hostThreadId])
  const panel = useConversationRightPanel(panelKey, hostThreadId ?? null, relatedThreads, {
    restoreOpen: !isCompactExecutionStage,
  })
  const narrowWindow = useNarrowConversationPanel()
  useLayoutEffect(() => {
    const node = workbenchRootRef.current
    if (!node) return
    const measure = (): void => {
      const width = node.clientWidth
      if (width <= 0) return
      setContainerNarrow(width < 920)
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const narrowPanel = compact || narrowWindow || containerNarrow
  const expandedActive = panelExpanded && Boolean(panel.active) && !narrowPanel
  const activeSurfaceId = panel.active?.id
  useEffect(() => {
    if (!panel.active) {
      setPanelExpanded(false)
      setFullscreenTab('panel')
      previousActiveSurfaceId.current = undefined
      return
    }
    if (previousActiveSurfaceId.current && previousActiveSurfaceId.current !== activeSurfaceId) {
      setFullscreenTab('panel')
    }
    previousActiveSurfaceId.current = activeSurfaceId
  }, [activeSurfaceId, panel.active])
  const updateArtifactHandle = useCallback((surfaceId: string, handle: OpenArtifactFrameHandle | null) => {
    setArtifactHandles((current) => {
      if (!handle) {
        if (!(surfaceId in current)) return current
        const next = { ...current }
        delete next[surfaceId]
        return next
      }
      const prev = current[surfaceId]
      if (
        prev &&
        prev.canRename === handle.canRename &&
        prev.canOpenExternal === handle.canOpenExternal &&
        prev.typeLabel === handle.typeLabel &&
        prev.commentMode === handle.commentMode &&
        prev.openCommentCount === handle.openCommentCount &&
        prev.pendingComments === handle.pendingComments &&
        prev.openRename === handle.openRename &&
        prev.reload === handle.reload &&
        prev.openExternal === handle.openExternal &&
        prev.setCommentMode === handle.setCommentMode &&
        prev.markPendingCommentsSent === handle.markPendingCommentsSent &&
        prev.fitCanvas === handle.fitCanvas
      ) {
        return current
      }
      return { ...current, [surfaceId]: handle }
    })
  }, [])
  const updateArtifactInsets = useCallback((surfaceId: string, insets: OpenArtifactViewportInsets) => {
    setArtifactInsetsBySurface((current) => {
      const prev = current[surfaceId]
      if (prev && prev.left === insets.left && prev.right === insets.right) return current
      return { ...current, [surfaceId]: insets }
    })
  }, [])
  const renderPanelSurfaceActions = useCallback((surface: ConversationRightPanelSurface): ReactNode => {
    if (surface.kind === 'terminal') {
      return <Suspense fallback={null}><TerminalRightToolbarActions /></Suspense>
    }
    if (surface.kind !== 'artifact') return null
    const handle = artifactHandles[surface.id]
    if (!handle) return null
    return (
      <>
        {handle.canRename && (
          <button
            type="button"
            className="my-icon-control"
            title="重命名产物标题"
            aria-label="重命名产物标题"
            onClick={handle.openRename}
          >
            <Pencil size={14} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className="my-icon-control"
          title="刷新产物画布"
          aria-label="刷新产物画布"
          onClick={handle.reload}
        >
          <RefreshCw size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="my-icon-control"
          title="在系统浏览器中打开"
          aria-label="在系统浏览器中打开"
          disabled={!handle.canOpenExternal}
          onClick={handle.openExternal}
        >
          <ExternalLink size={14} aria-hidden="true" />
        </button>
      </>
    )
  }, [artifactHandles])
  const projectAvailable = hasIpc && typeof api.conversationProjectWorkbench === 'function'
  const openPanel = panel.open
  const panelRef = useRef(panel)
  panelRef.current = panel
  const changedFilesLookupRef = useRef(createChangedFilesSelector())
  const sessionPathsLookupRef = useRef(createChangedFilesSelector())
  const sessionPaths = useMemo(
    () => (projection ? sessionPathsOf(sessionPathsLookupRef.current(projection.turnItems ?? [], projection.runs), projection.runs) : EMPTY_SESSION_PATHS),
    [projection],
  )
  const lastRun = projection?.runs.at(-1)
  const workspaceFreshness = `${lastRun?.id ?? ''}|${lastRun?.status ?? ''}`
  const fileLinkRoot = projectAvailable && projection ? projection.thread.worktreePath ?? root : undefined
  const openProjectFile = useCallback((file: ChatProjectFile): void => {
    if (!interactive || !canInteract() || !hostThreadId || targetRef.current?.threadId !== hostThreadId) return
    if (document.activeElement instanceof HTMLElement && !document.activeElement.closest('.conversation-right-surface')) {
      panelReturnFocus.current = document.activeElement
    }
    setDiffModalSurface(null)
    if (projection && projection.runs.length > 0) {
      const normalizedTarget = file.path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').trim()
      const changedMap = changedFilesLookupRef.current(projection.turnItems ?? [], projection.runs)
      const sortedRuns = [...projection.runs].sort((a, b) => b.ordinal - a.ordinal)
      for (const candidateRun of sortedRuns) {
        const files = changedMap.get(candidateRun.id)
        if (!files || files.length === 0) continue
        const hit = files.find((item) => {
          const itemPath = item.path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').trim()
          return itemPath === normalizedTarget || itemPath.endsWith(`/${normalizedTarget}`) || normalizedTarget.endsWith(`/${itemPath}`)
        })
        if (hit) {
          setAssistantDrawerOpen(false)
          const latestPanel = panelRef.current
          for (const existingSurface of latestPanel.state.surfaces) {
            if (existingSurface.kind !== 'file') continue
            const existingPath = existingSurface.path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').trim()
            if (existingPath === normalizedTarget || existingPath.endsWith(`/${normalizedTarget}`) || normalizedTarget.endsWith(`/${existingPath}`)) {
              latestPanel.close(existingSurface.id)
            }
          }
          openPanel(conversationChangesSurface({
            scope: 'turn',
            runId: candidateRun.id,
            focusPath: hit.path,
            focusLine: file.line,
            viewMode: 'source',
            inspectCode: true,
          }))
          return
        }
      }
    }
    openPanel(conversationFileSurface(file.path, file.line))
  }, [canInteract, hostThreadId, interactive, openPanel, projection])
  const fileLinks = useMemo(() => fileLinkRoot ? { root: fileLinkRoot, open: openProjectFile } : null, [fileLinkRoot, openProjectFile])
  const run = target?.runId
    ? projection?.runs.find((item) => item.id === target.runId)
    : projection?.runs.at(-1)
  const selectedThread = projection?.thread ?? threads?.find((item) => item.id === target?.threadId)
  const archivedThread = Boolean(selectedThread?.archivedAt)
  const [draftRuntimeMode, setDraftRuntimeMode] = useState<RuntimeMode>('approval-required')
  const [draftInteractionMode, setDraftInteractionMode] = useState<ProviderInteractionMode>('default')
  const isDelegatedThread = projection?.relations.parent?.kind === 'delegated'
  const supportsPersonalModes = !taskScope && !isDelegatedThread && !archivedThread
  const effectiveRuntimeMode: RuntimeMode = projection ? (projection.thread.runtimeMode ?? 'approval-required') : draftRuntimeMode
  const effectiveInteractionMode: ProviderInteractionMode = projection ? (projection.thread.interactionMode ?? 'default') : draftInteractionMode
  const activeRun = useMemo(() => {
    const runs = projection?.runs
    if (!runs) return undefined
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      const item = runs[i]
      if (item.status !== 'queued' && isActiveRun(item)) return item
    }
    return undefined
  }, [projection?.runs])
  const [settingsCatalogId, setSettingsCatalogId] = useState<string>()
  const catalog = useConversationModelCatalog(root, writable, JSON.stringify([readScopeKey, settingsCatalogId, settingsRevision]), task)
  const instanceId = selectedThread?.modelSelection.instanceId
  const instance = catalog.instances.find(item => item.instanceId === instanceId)
  const descriptor = instance?.read?.status === 'ready' ? instance.read.descriptor : undefined
  const usableModels = catalog.models
  const runtimeDefaults = useApp(state => state.settings?.acp?.runtimeDefaults)
  const primarySlot = useLocalExecutionSlot(state => state.defaultSlot)
  const explicitPrimary = !taskScope && Boolean(primarySlot.runtimeId || primarySlot.runtimeKind !== 'codex' || primarySlot.model !== 'follow-runtime')
  const primaryRuntime = explicitPrimary ? resolveRuntimeInstanceId(primarySlot.runtimeKind, primarySlot.runtimeId) : undefined
  const canSteer = Boolean(activeRun && descriptor?.actions.steer?.state === 'verified')
  const [sideCleanup, setSideCleanup] = useState<{ owner: string; threadId: string; commandId: string; reason: string }>()
  const [sideInputFailure, setSideInputFailure] = useState<{ owner: string; reason: string }>()
  const cleaningSide = useRef(false)
  const currentPanelOwner = useRef(panelKey)
  currentPanelOwner.current = panelKey
  const currentSurface = useRef(panel.active)
  currentSurface.current = panel.active
  const currentPanelOpen = useRef(panel.state.isOpen)
  currentPanelOpen.current = panel.state.isOpen
  const comparisonModels = useMemo(() => catalog.models.filter(model => model.instanceId === 'codex'), [catalog.models])

  async function loadComparisonModels(): Promise<void> {
    if (!writable || !canInteract() || !panelKey || comparisonModels.length >= 2) return
    const codex = catalog.instances.find(item => item.instanceId === 'codex')
    if (catalog.status === 'ready' && !codex) return
    if (catalog.status !== 'ready') await catalog.refresh()
    if (mounted.current && canInteract() && currentPanelOwner.current === panelKey && targetRef.current?.threadId === hostThreadId) {
      await catalog.ensure('codex', true)
    }
  }

  function openRelatedThread(surface: ConversationThreadSurface): void {
    if (!interactive || !canInteract() || !hostThreadId || targetRef.current?.threadId !== hostThreadId) return
    const relation = projection?.relations.children.find(item => item.childThreadId === surface.threadId)
    if (relation?.kind === 'fork') {
      select({ threadId: surface.threadId })
      return
    }
    if (!panel.active && document.activeElement instanceof HTMLElement) panelReturnFocus.current = document.activeElement
    panel.open(surface)
  }

  const sideChat = useSideChat({ controller, root, task, threadId: hostThreadId,
    enabled: writable && Boolean(projection) && !archivedThread, onOpenRelatedThread: openRelatedThread })

  function restorePanelFocus(): void {
    requestAnimationFrame(() => {
      if (currentPanelOwner.current !== panelKey || currentPanelOpen.current || !canInteract()) return
      const previous = panelReturnFocus.current
      if (previous?.isConnected && !previous.closest('[inert]')) previous.focus({ preventScroll: true })
      else panelTrigger.current?.focus({ preventScroll: true })
    })
  }

  function hidePanel(restoreFocus = true): void {
    panel.hide()
    if (restoreFocus) restorePanelFocus()
  }

  function closePanelSurface(surface: ConversationRightPanelSurface): void {
    const closingLast = panel.state.surfaces.length <= 1
    if (closingLast && panelExpanded) {
      setPanelExpanded(false)
      setFullscreenTab('panel')
    }
    panel.close(surface.id)
    closePanelTab(surface)
    if (closingLast) restorePanelFocus()
  }

  useEscLayer(interactive && Boolean(projection && panel.state.isOpen) && !narrowPanel, {
    kind: 'overlay',
    id: panelId,
    onClose: () => {
      const currentHandle = panel.active?.kind === 'artifact' ? artifactHandles[panel.active.id] : undefined
      if (currentHandle?.commentMode) {
        currentHandle.setCommentMode(false)
        return
      }
      if (expandedActive && fullscreenTab === 'panel' && floatingDockMode === 'expanded') {
        setFloatingDockMode('compact')
      } else if (expandedActive) {
        setPanelExpanded(false)
        setFullscreenTab('panel')
        currentHandle?.fitCanvas()
      } else {
        hidePanel()
      }
    },
    deferWhenInputFocused: true,
  })

  async function settleSideCleanup(threadId: string, commandId: string, check = false): Promise<void> {
    if (!panelKey || !sideCleanupKey || !writable || !canInteract() || cleaningSide.current) return
    cleaningSide.current = true
    const pending = pendingSideCleanup(sideCleanupKey) ?? { threadId, commandId, reason: '侧聊清理尚无确定回执。' }
    rememberSideCleanup(sideCleanupKey, pending)
    try {
      const result = await closeUnusedSideThread({ root, task, threadId, commandId, check })
      const unresolved = result.ok
        ? result.receipt.dispatch !== 'completed' ? pending : undefined
        : result.uncertain ? { ...pending, reason: result.reason } : undefined
      rememberSideCleanup(sideCleanupKey, unresolved)
      if (mounted.current && canInteract() && currentPanelOwner.current === panelKey) {
        setSideCleanup(unresolved && { owner: panelKey, ...unresolved })
        if (result.ok && !unresolved) reload()
      }
    } catch (error) {
      const unresolved = { ...pending, reason: conversationError(error) }
      rememberSideCleanup(sideCleanupKey, unresolved)
      if (mounted.current && canInteract() && currentPanelOwner.current === panelKey) {
        setSideCleanup({ owner: panelKey, ...unresolved })
      }
    } finally { cleaningSide.current = false }
  }

  function closePanelTab(surface: ConversationRightPanelSurface): void {
    if (surface.kind === 'terminal') {
      void useTerminalStore.getState().handleRightPanelSurfaceClosed().then(({ keptBusyCount }) => {
        if (keptBusyCount > 0) {
          useApp.getState().pushToast({
            kind: 'info',
            title: `${keptBusyCount} 个运行中终端已转入后台`,
            action: {
              label: '展开',
              onClick: () => {
                void useTerminalStore.getState().openTerminal({ source: 'conversation' })
              },
            },
          })
        }
      })
      return
    }
    if (surface.kind !== 'thread' || !hostThreadId || !panelKey || sideCleanup?.owner === panelKey || pendingSideCleanup(sideCleanupKey)) return
    const relation = projection?.relations.children.find(item => item.childThreadId === surface.threadId)
    if (relation?.kind !== 'side-chat') return
    const draft = readComposerDraft(composerDraftKey(root, surface.threadId, sideThreadDraftScope(draftScopeKey, root, hostThreadId)))
    if (hasComposerDraftContent(draft) || draft.state.phase !== 'idle' || draft.stash) return
    void settleSideCleanup(surface.threadId, crypto.randomUUID())
  }

  useEffect(() => {
    if (interactive && (source === 'work' || source === 'code') && !cruxSnapshot) {
      void useCrux.getState().bootstrap()
    }
  }, [cruxSnapshot, interactive, source])

  const recentProjectsKey = useMemo(() => recentProjects.join('\0'), [recentProjects])
  const useAggregatedListApi = aggregatedMode && typeof api.conversationListAll === 'function'

  useEffect(() => {
    if (!useAggregatedListApi || !aggregatedThreads) return
    const currentNormalizedRoot = projectRootKey(root) ?? root
    const currentThreads = aggregatedThreads
      .filter((item) => item.source === source && (projectRootKey(item.cwd) ?? item.cwd) === currentNormalizedRoot)
      .map((item) => item.thread)
    setThreadsByRoot({ rootKey, items: currentThreads })
    writeCachedThreadList(rootKey, currentThreads)
  }, [aggregatedThreads, root, rootKey, source, useAggregatedListApi])

  useEffect(() => {
    if (!interactive || !hasIpc || !useAggregatedListApi) return
    let cancelled = false
    let retryTimer: number | null = null
    async function listAll(attempt = 0): Promise<void> {
      try {
        const result = await api.conversationListAll()
        if (cancelled) return
        if (!result.ok) throw new Error(result.error)
        setAggregatedThreads(result.items)
        setListError('')
      } catch (error) {
        if (!cancelled) {
          const message = conversationError(error)
          const transientQueueBusy = /daemon (?:request|admission) queue is full/i.test(message)
          const transientDaemonDrop = isDaemonUnavailableError(message) || /daemon ownership changed/i.test(message)
          const cascadeSuppressed = shouldSuppressDaemonCascadeError(useDaemonHealth.getState().snapshot, message)
          if (transientQueueBusy && attempt < 2) {
            retryTimer = window.setTimeout(() => {
              retryTimer = null
              if (!cancelled) void listAll(attempt + 1)
            }, attempt === 0 ? 400 : 1200)
            return
          }
          if (cascadeSuppressed || transientDaemonDrop) {
            notifyRendererDaemonIssue()
          }
          if (transientDaemonDrop && attempt === 0) {
            retryTimer = window.setTimeout(() => {
              retryTimer = null
              if (!cancelled) void listAll(1)
            }, 800)
            return
          }
          setListError(message)
        }
      }
    }
    void listAll(0)
    return () => {
      cancelled = true
      if (retryTimer !== null) window.clearTimeout(retryTimer)
    }
  }, [interactive, listRevision, recentProjectsKey, setAggregatedThreads, useAggregatedListApi])

  useEffect(() => {
    if (!interactive || !hasIpc || useAggregatedListApi) return
    let cancelled = false
    let retryTimer: number | null = null
    async function list(attempt = 0): Promise<void> {
      try {
        const result = await api.conversationList(root, { query, ...(task && { task }) })
        if (cancelled) return
        if (!result.ok) throw new Error(result.error)
        setThreadsByRoot({ rootKey, items: result.threads })
        if (!query) {
          writeCachedThreadList(rootKey, result.threads)
        }
        setListError('')
      } catch (error) {
        if (!cancelled) {
          const message = conversationError(error)
          const transientQueueBusy = /daemon (?:request|admission) queue is full/i.test(message)
          const transientDaemonDrop = isDaemonUnavailableError(message) || /daemon ownership changed/i.test(message)
          const cascadeSuppressed = shouldSuppressDaemonCascadeError(useDaemonHealth.getState().snapshot, message)
          if (transientQueueBusy && attempt < 2) {
            retryTimer = window.setTimeout(() => {
              retryTimer = null
              if (!cancelled) void list(attempt + 1)
            }, attempt === 0 ? 400 : 1200)
            return
          }
          if (cascadeSuppressed || transientDaemonDrop) {
            notifyRendererDaemonIssue()
          }
          if (transientDaemonDrop && attempt === 0) {
            retryTimer = window.setTimeout(() => {
              retryTimer = null
              if (!cancelled) void list(1)
            }, 800)
            return
          }
          if (!cascadeSuppressed && !transientDaemonDrop && !transientQueueBusy && !query) {
            clearCachedThreadList(rootKey)
            setThreadsByRoot({ rootKey, items: undefined })
          }
          setListError(message)
        }
      }
    }
    if (!query) {
      void list(0)
      return () => {
        cancelled = true
        if (retryTimer !== null) window.clearTimeout(retryTimer)
      }
    }
    const timer = window.setTimeout(() => void list(0), 160)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      if (retryTimer !== null) window.clearTimeout(retryTimer)
    }
  }, [interactive, listRevision, query, readScopeKey, root, rootKey, task, useAggregatedListApi])

  function select(next: ThreadReadTarget | null): void {
    citationRouteGeneration.current += 1
    if (currentCitationRoute.current) finishCitationRoute(currentCitationRoute.current, false)
    if (!embeddedCrux) rememberThread(rootKey, next?.threadId ?? null)
    targetRef.current = next
    setTarget(next)
    setControlFailure(undefined)
    setForkModal(undefined)
    setEditRerunDialog(undefined)
    setTagsSnoozeOpen(false)
    setDismissedFailedRunId(null)
    const pendingFind = pendingJumpFindRef.current
    if (pendingFind && next?.threadId === pendingFind.threadId) {
      pendingJumpFindRef.current = null
      setThreadFindQuery(pendingFind.query)
      setThreadFindIndex(0)
      setThreadFindOpen(true)
    } else {
      pendingJumpFindRef.current = null
      setThreadFindOpen(false)
      setThreadFindQuery('')
      setThreadFindIndex(0)
    }
    setSidebarOpen(false)
  }

  useEffect(() => {
    if (!aggregatedMode || !pendingOpen || Date.now() - pendingOpen.issuedAt >= 15_000) return
    if (pendingOpen.source !== source || (projectRootKey(pendingOpen.cwd) ?? pendingOpen.cwd) !== (projectRootKey(root) ?? root)) return
    useConversationNavigation.getState().consumePendingOpen()
    if (pendingOpen.openChanges) pendingOpenChangesRef.current = pendingOpen.threadId
    if (targetRef.current?.threadId !== pendingOpen.threadId) {
      select({ threadId: pendingOpen.threadId })
    } else if (pendingOpen.openChanges && panelKey) {
      pendingOpenChangesRef.current = null
      setAssistantDrawerOpen(false)
      if (narrowPanel) setDiffModalSurface(conversationChangesSurface({ viewMode: 'diff', inspectCode: true }))
      else panel.open(conversationChangesSurface({ viewMode: 'diff', inspectCode: true }))
    }
  }, [aggregatedMode, narrowPanel, panel, panelKey, pendingOpen, root, source])

  useEffect(() => {
    const pendingThreadId = pendingOpenChangesRef.current
    if (!pendingThreadId || !panelKey || projection?.thread.id !== pendingThreadId) return
    pendingOpenChangesRef.current = null
    setAssistantDrawerOpen(false)
    if (narrowPanel) setDiffModalSurface(conversationChangesSurface({ viewMode: 'diff', inspectCode: true }))
    else panel.open(conversationChangesSurface({ viewMode: 'diff', inspectCode: true }))
  }, [narrowPanel, panel, panelKey, projection?.thread.id])

  useEffect(() => {
    setWorkflowRecoveryOpen(false)
    setDeliveryDialog(null)
    setDiffModalSurface(null)
  }, [rootKey, target?.threadId])

  useEffect(() => {
    const req = lockedThread?.openChangesRequest
    if (!req || req.nonce === lastHandledChangesNonceRef.current) return
    if (!panelKey || !projection || projection.thread.id !== lockedThread.threadId) return
    lastHandledChangesNonceRef.current = req.nonce
    setAssistantDrawerOpen(false)
    setDiffModalSurface(null)
    panel.open(conversationChangesSurface({
      scope: req.scope ?? 'workspace',
      viewMode: 'diff',
      inspectCode: true,
    }))
  }, [lockedThread?.openChangesRequest, lockedThread?.threadId, panel, panelKey, projection])

  useEffect(() => {
    if (!lockedThread?.threadId) return
    if (targetRef.current?.threadId !== lockedThread.threadId) {
      select({ threadId: lockedThread.threadId })
    }
  }, [lockedThread?.threadId])

  async function openAssistantCitation(citation: AssistantCitation): Promise<boolean> {
    if (!interactive || !hasIpc || !canInteract() || citation.environmentId !== LOCAL_ASSISTANT_CITATION_ENVIRONMENT) return false
    const generation = ++citationRouteGeneration.current
    if (currentCitationRoute.current) finishCitationRoute(currentCitationRoute.current, false)
    const origin = targetRef.current
    if (origin?.threadId === citation.threadId) {
      if (narrowPanel && panel.active) hidePanel(false)
      return citationRef.current?.open(citation) ?? false
    }
    const canContinue = () => mounted.current && canInteract() && citationRouteGeneration.current === generation
    try {
      const sourceRead = await api.conversationRead(citation.threadId, root, task)
      if (!canContinue() || !sourceRead.ok || sourceRead.thread.id !== citation.threadId ||
        sourceRead.cursor.threadId !== citation.threadId) return false
      const relation = sourceRead.relations?.parent
      const sideThreadId = relation?.kind === 'side-chat' && relation.childThreadId === citation.threadId
        ? citation.threadId : undefined
      const parentId = sideThreadId && relation ? relation.parentThreadId : citation.threadId
      if (sideThreadId && parentId === sideThreadId) return false
      if (sideThreadId && parentId !== origin?.threadId) {
        const parentRead = await api.conversationRead(parentId, root, task)
        if (!canContinue() || !parentRead.ok || parentRead.thread.id !== parentId ||
          parentRead.cursor.threadId !== parentId || !parentRead.relations?.children.some(child =>
            child.kind === 'side-chat' && child.parentThreadId === parentId && child.childThreadId === sideThreadId)) return false
      }
      const next = origin?.threadId === parentId ? origin : { threadId: parentId }
      if (next !== origin) select(next)
      return new Promise<boolean>(resolve => {
        const request: CitationRouteRequest = { citation, target: next, sideThreadId, resolve, phase: 'parent' }
        currentCitationRoute.current = request
        setCitationRoute(request)
      })
    } catch {
      return false
    }
  }

  const revealSideCitation = useCallback((threadId: string, readable: boolean): void => {
    if (!citationRoute || currentCitationRoute.current !== citationRoute || citationRoute.sideThreadId !== threadId ||
      citationRoute.target !== targetRef.current || citationRoute.phase === 'revealing') return
    queueMicrotask(() => {
      if (currentCitationRoute.current !== citationRoute || citationRoute.phase !== 'side') return
      const timeline = sideCitationRef.current
      if (!readable || !canInteract() || !timeline) {
        finishCitationRoute(citationRoute, false)
        return
      }
      citationRoute.phase = 'revealing'
      void timeline.open(citationRoute.citation).then(
        found => finishCitationRoute(citationRoute, found),
        () => finishCitationRoute(citationRoute, false),
      )
    })
  }, [canInteract, citationRoute, finishCitationRoute])

  useEffect(() => {
    if (!citationRoute || currentCitationRoute.current !== citationRoute) return
    if (!interactive || citationRoute.target !== targetRef.current || read?.error) {
      finishCitationRoute(citationRoute, false)
      return
    }
    if (!projection || projection.thread.id !== citationRoute.target.threadId) return
    if (citationRoute.sideThreadId) {
      const surface = conversationThreadSurface(citationRoute.sideThreadId)
      if (!panelKey || !projection.relations.children.some(child => child.kind === 'side-chat' &&
        child.parentThreadId === projection.thread.id && child.childThreadId === citationRoute.sideThreadId)) {
        finishCitationRoute(citationRoute, false)
        return
      }
      if (citationRoute.phase === 'parent') {
        citationRoute.phase = 'side'
        openPanel(surface)
      } else if (panel.active?.id !== surface.id) {
        finishCitationRoute(citationRoute, false)
      }
      return
    }
    if (citationRoute.phase === 'revealing') return
    if (narrowPanel && panel.active) panel.hide()
    citationRoute.phase = 'revealing'
    queueMicrotask(() => {
      if (currentCitationRoute.current !== citationRoute) return
      const lookup = citationRef.current?.open(citationRoute.citation) ?? Promise.resolve(false)
      void lookup.then(found => finishCitationRoute(citationRoute, found), () => finishCitationRoute(citationRoute, false))
    })
  }, [citationRoute, finishCitationRoute, interactive, narrowPanel, openPanel, panel.active, panel.hide, panelKey, projection, read?.error])

  function clearPendingChangeState(): void {
    savePendingThreadChange(rootKey)
    setPendingChange(undefined)
    setCleanupPending(false)
    setManagementError('')
  }

  function changeConfirmed(command: ThreadChange): void {
    savePendingThreadChange(rootKey)
    setPendingChange(undefined)
    setCleanupPending(false)
    setManagement(undefined)
    setManagementError('')
    if (targetRef.current?.threadId === command.threadId) {
      if (command.type === 'thread.delete' || command.type === 'thread.archive' && command.archived) select(null)
      else reload()
    }
    setListRevision(value => value + 1)
  }

  // 任务执行会话被其他入口删除/新增时，自动刷新全局对话列表保持双向一致
  useEffect(() => {
    if (prevTaskSessionIdsKeyRef.current === null) {
      prevTaskSessionIdsKeyRef.current = taskExecutionSessionIdsKey
      return
    }
    if (prevTaskSessionIdsKeyRef.current !== taskExecutionSessionIdsKey) {
      prevTaskSessionIdsKeyRef.current = taskExecutionSessionIdsKey
      setListRevision(value => value + 1)
    }
  }, [taskExecutionSessionIdsKey])

  useEffect(() => {
    if (!interactive || !hasIpc || !pendingChange || changingThread.current) return
    const { command, cwd: targetCwd = root } = pendingChange
    let cancelled = false
    void (async () => {
      try {
        const check = await api.conversationThreadCommand({
          cwd: targetCwd,
          threadId: command.threadId,
          commandId: command.commandId,
          ...(task && { task }),
        })
        if (cancelled || !mounted.current) return
        if (check.ok && check.receipt?.dispatch === 'completed') changeConfirmed(command)
        else if (command.type === 'thread.delete') {
          setCleanupPending(true)
          setManagementError('上次删除结果待核对，请刷新会话列表。')
          setListRevision(value => value + 1)
        } else clearPendingChangeState()
      } catch (error) {
        if (!cancelled && mounted.current) setManagementError(conversationError(error))
      }
    })()
    return () => { cancelled = true }
  }, [interactive, pendingChange, root, rootKey, task])

  async function applyThreadChange(command: ThreadChange, targetCwd = root): Promise<{ ok: boolean; error?: string }> {
    if (changingThread.current || !writable || !canInteract()) return { ok: false }
    const alreadyAdmitted = cleanupPending && pendingChange?.command.commandId === command.commandId
    changingThread.current = true
    const record: PendingThreadChangeRecord = { cwd: targetCwd, command }
    savePendingThreadChange(rootKey, record)
    setPendingChange(record)
    setManagementError('')
    try {
      const result = await api.conversationApply({ cwd: targetCwd, command, ...(task && { task }) })
      if (!mounted.current || !canInteract()) return { ok: false }
      if (result.ok) {
        if (result.receipt.dispatch === 'completed') {
          changeConfirmed(command)
          return { ok: true }
        }
        if (command.type === 'thread.delete' && result.receipt.dispatch === 'pending-reconciliation') {
          // 数据库已标记删除：立即刷新列表移除该行并释放选中态，同时给出轻提示而非锁死整个页面
          if (targetRef.current?.threadId === command.threadId) select(null)
          setListRevision(value => value + 1)
          setCleanupPending(true)
          const msg = '会话已移除，后台正在释放残留引擎资源；若持续提示可重启应用完成清理。'
          setManagementError(msg)
          return { ok: true, error: msg }
        }
        const msg = result.receipt.detail ?? '操作尚未完成，请稍后重试。'
        setManagementError(msg)
        return { ok: false, error: msg }
      }
      setManagementError(result.error)
      if (!alreadyAdmitted && 'outcome' in result && result.outcome === 'not-admitted') {
        savePendingThreadChange(rootKey)
        setPendingChange(undefined)
        setCleanupPending(false)
      }
      return { ok: false, error: result.error }
    } catch (error) {
      const msg = conversationError(error)
      if (mounted.current && canInteract()) setManagementError(msg)
      return { ok: false, error: msg }
    } finally { changingThread.current = false }
  }

  function changeThread(intent: ThreadChangeIntent, targetCwd = root): void {
    const operation = applyThreadChange({ ...intent, commandId: crypto.randomUUID() }, targetCwd)
    if (intent.type !== 'thread.archive' || !intent.archived) return
    const title = sidebarAggregatedItems.find(item => item.thread.id === intent.threadId &&
      projectRootKey(item.cwd) === projectRootKey(targetCwd))?.thread.title
    void operation.then(result => {
      if (!result.ok || !mounted.current || !canInteract() || currentReadScope.current !== readScopeKey) return
      useApp.getState().pushToast({
        kind: 'info', title: '会话已归档', body: title,
        action: { label: '撤销', onClick: () => {
          if (!mounted.current || !canInteract() || currentReadScope.current !== readScopeKey || changingThread.current) {
            useApp.getState().pushToast({ kind: 'info', title: '请在归档会话中恢复' })
            return
          }
          changeThread({ ...intent, archived: false }, targetCwd)
        } },
      })
    })
  }

  async function requestDeleteThread(
    thread: OrchestrationV2AppThread,
    targetCwd: string,
    displayTitle: string,
  ): Promise<void> {
    if (!writable || !canInteract() || deletingThreadId) return
    setDeletingThreadId(thread.id)
    setManagementError('')
    try {
      const localRunning = thread.id === hostThreadId && projectRootKey(targetCwd) === projectRootKey(root) && Boolean(activeRun)
      const client = taskExecutionApi()
      const preflightRes = client
        ? await client.preflightRemove({ threadId: thread.id })
        : null
      if (!mounted.current || !canInteract() || currentReadScope.current !== readScopeKey) return
      if (preflightRes && !preflightRes.ok) {
        setManagementError(preflightRes.error)
        return
      }
      const preflight = preflightRes
        ? preflightRes.data
        : {
            hasTaskSession: false,
            isRunning: false,
            hasWorktree: false,
            worktreeDirty: false,
            dirtyFileCount: 0,
            dirtyRepos: [],
            sampleFiles: [],
            adopted: false,
          }

      setDeleteConfirmError('')
      setDeleteConfirmTarget({
        scope: readScopeKey, threadId: thread.id, sessionId: preflight.sessionId, cwd: targetCwd,
        title: displayTitle, preflight, localRunning,
      })
    } catch (error) {
      if (mounted.current && canInteract()) setManagementError(conversationError(error))
    } finally {
      if (mounted.current) setDeletingThreadId(current => (current === thread.id ? null : current))
    }
  }

  async function confirmDeleteThread(): Promise<void> {
    if (!deleteConfirmTarget || deleteConfirmTarget.scope !== currentReadScope.current || deleteConfirmBusy || !writable || !canInteract()) return
    setDeleteConfirmBusy(true)
    setDeleteConfirmError('')
    try {
      const { sessionId, threadId, cwd: targetCwd = root, preflight, localRunning } = deleteConfirmTarget
      const force = Boolean(localRunning || preflight.isRunning || preflight.worktreeDirty)
      if (sessionId) {
        const removed = await useTaskExecutions.getState().remove({ sessionId, force: preflight.worktreeDirty })
        if (!mounted.current || !canInteract()) return
        if (!removed.ok) {
          setDeleteConfirmError(removed.error)
          return
        }
        clearPendingChangeState()
        if (threadId && targetRef.current?.threadId === threadId) select(null)
        setDeleteConfirmTarget(null)
        setListRevision(value => value + 1)
        return
      }
      if (threadId) {
        const res = await applyThreadChange(
          { type: 'thread.delete', threadId, commandId: crypto.randomUUID(), ...(force && { force: true }) },
          targetCwd,
        )
        if (!mounted.current || !canInteract()) return
        if (!res.ok) {
          setDeleteConfirmError(res.error ?? '删除失败，请重试。')
          return
        }
        setDeleteConfirmTarget(null)
      }
    } catch (error) {
      if (mounted.current && canInteract()) setDeleteConfirmError(conversationError(error))
    } finally {
      if (mounted.current) setDeleteConfirmBusy(false)
    }
  }

  function onAccepted(receipt: ComposerReceipt, message: OptimisticUserMessage, workTaskSelection?: ComposerWorkTaskSelection,
    codeTaskSelection?: ComposerCodeTaskSelection): void {
    const openThreadId = targetRef.current?.threadId
    if (!openThreadId || openThreadId === receipt.threadId) {
      setOptimistic(current => applyOptimisticUserMessagesAction(
        current.threadId === receipt.threadId ? current : emptyOptimisticUserMessages(receipt.threadId),
        receipt.threadId,
        existing => [...existing, message],
      ))
      if (openThreadId) reload()
      else {
        if (source === 'work' && workTaskSelection) workTask.bindAfterSend(receipt.threadId, workTaskSelection)
        if (code && codeTaskSelection) codeTask.bindAfterSend(receipt.threadId, codeTaskSelection)
        if (draftRole) {
          rememberProjectRole(rootKey, undefined)
          setProjectRole(undefined)
        }
        select({ threadId: receipt.threadId })
      }
    }
    const sentArtifacts = submittedArtifactCommentsRef.current
    submittedArtifactCommentsRef.current = []
    for (const entry of sentArtifacts) {
      const handle = artifactHandles[entry.surfaceId]
      if (!handle) continue
      if (entry.threadIds.length > 0) {
        suppressArtifactWakeRef.current?.(3500)
        handle.markPendingCommentsSent(entry.threadIds)
      }
      if (handle.commentMode) handle.setCommentMode(false)
    }
    setListRevision((value) => value + 1)
  }

  const suppressArtifactWakeRef = useRef<((durationMs?: number) => void) | null>(null)
  const submittedArtifactCommentsRef = useRef<readonly { readonly surfaceId: string; readonly threadIds: readonly string[] }[]>([])

  useLayoutEffect(() => {
    if (!supportsProjectRole || !writable || !projectRoleRequest) return
    openDraft('', projectRoleRequest)
    void catalog.ensure(projectRoleRequest.instanceId, 'local')
    onProjectRoleOpened?.()
  }, [onProjectRoleOpened, projectRoleRequest, supportsProjectRole, writable, catalog.ensure])

  const composer = useComposerSend({
    root, threadId: target?.threadId ?? null, scopeKey: draftScopeKey, newChatScope, interactive: writable, task,
    previousScope: privateChat && workspaceContext.state === 'connected' ? panelScopeKey : undefined,
    role: draftRole,
    runtimeMode: supportsPersonalModes && !target ? draftRuntimeMode : undefined,
    interactionMode: supportsPersonalModes && !target ? draftInteractionMode : undefined,
    agentContext: activeAgentContext,
    validateSelection: selection => {
      const unavailable = unavailableModelReason(catalog, selection)
      if (unavailable || target || draftRole || !supportsAgent || lockedThread) return unavailable
      const bridge = useAgentChatBridge.getState()
      const currentId = embeddedCrux ? bridge.selectedAgentId : bridge.personalAgentId
      if (currentId !== effectiveAgentId) return '对话对象已变更，请确认后再发送。'
      if (!currentId) return undefined
      const current = buildCruxAgentContext(useCrux.getState().snapshot, currentId)
      if (!current || !activeAgentContext || current.spaceId !== activeAgentContext.spaceId ||
        current.instanceId !== activeAgentContext.instanceId || current.preferredModel !== activeAgentContext.preferredModel) {
        return 'Agent 或其本机引擎配置已变更，请重新选择对话对象。'
      }
      const defaultId = useApp.getState().settings?.acp?.runtimeDefaults?.[selection.instanceId]?.modelId
      const expected = matchCatalogModelForRuntime(catalog, current.instanceId, current.preferredModel, undefined, defaultId)
      if (!expected || selection.instanceId !== expected.instanceId || selection.id !== expected.id) {
        return '无法确认 Agent 的原模型，请刷新模型目录或修改本机引擎设置。'
      }
      return undefined
    },
    workTaskSource: source === 'work' && !taskScope,
    running: Boolean(activeRun), canSteer, targetRunId: activeRun?.id, onAccepted,
    onSideChat: projection && !archivedThread ? input => { setSideInputFailure(undefined); return sideChat.open(input) } : undefined,
    onSideChatError: reason => { if (panelKey) setSideInputFailure({ owner: panelKey, reason }) },
  })
  const multiModel = useMultipleModelSend({
    cwd: root,
    runtimeMode: supportsPersonalModes && !target ? draftRuntimeMode : undefined,
    interactionMode: supportsPersonalModes && !target ? draftInteractionMode : undefined,
    role: draftRole ? { id: draftRole.id, revision: draftRole.revision } : undefined,
    tags: activeAgentContext ? encodeConversationAgentTags({ id: activeAgentContext.id, name: activeAgentContext.name, spaceName: activeAgentContext.spaceName }) : undefined,
    task,
    standingInstructions: !target && activeAgentContext ? formatAgentStandingInstructions(activeAgentContext) : undefined,
    onClearDraft: () => updateComposerDraft(composer.draftKey, (current) => ({ ...current, text: '', references: [] })),
    onOpenThread: (threadId) => select({ threadId }),
    onRefreshList: () => setListRevision((value) => value + 1),
  })
  const [draftArtifact, setDraftArtifact] = useState<ConversationArtifactSurface | null>(null)
  useEffect(() => {
    if (hostThreadId) setDraftArtifact(null)
  }, [hostThreadId])
  const openArtifactSurface = useCallback((surface: ConversationArtifactSurface): void => {
    if (panelKey) openPanel(surface)
    else setDraftArtifact(surface)
  }, [openPanel, panelKey])
  const closeArtifactSurface = useCallback((artifactId: string): void => {
    const surfaceId = `artifact:${artifactId}`
    panel.close(surfaceId)
    setDraftArtifact((current) => (current?.artifactId === artifactId ? null : current))
  }, [panel])
  const reloadArtifactSurface = useCallback((artifactId: string): void => {
    artifactHandlesRef.current[`artifact:${artifactId}`]?.reload()
  }, [])
  const focusComposerStable = useCallback((): void => {
    const threadId = targetRef.current?.threadId
    requestAnimationFrame(() => {
      if (targetRef.current?.threadId === threadId && canInteract()) composerRef.current?.focus()
    })
  }, [canInteract])
  const handlePromptFromArtifact = useCallback((prompt: string): void => {
    composer.setDraft(prompt)
    setFloatingDockMode((current) => (current === 'minimized' ? 'compact' : current))
    focusComposerStable()
  }, [composer.setDraft, focusComposerStable])
  const handleSelectArtifactAskContext = useCallback((selection: OpenArtifactAskSelection): void => {
    if (!writable) return
    const cleanTarget = selection.target.trim() || '当前画布'
    composer.addReference({
      id: `artifact-selection:${selection.artifactId}:${cleanTarget}`,
      label: cleanTarget === '当前画布' ? `产物 · ${selection.artifactTitle}` : `选区 · ${cleanTarget}`,
      text: cleanTarget === '当前画布'
        ? `针对产物「${selection.artifactTitle}」当前画布：`
        : `针对产物「${selection.artifactTitle}」中的 ${cleanTarget}：`,
    })
    setFloatingDockMode((current) => (current === 'minimized' ? 'compact' : current))
    focusComposerStable()
  }, [composer.addReference, focusComposerStable, writable])

  const activeArtifactSurface = panel.active?.kind === 'artifact' ? panel.active : null
  const activeArtifactHandle = activeArtifactSurface ? artifactHandles[activeArtifactSurface.id] : undefined
  const activeArtifactPendingComments = activeArtifactHandle?.pendingComments
  const activeArtifactRefId = activeArtifactSurface ? `artifact-annotations:${activeArtifactSurface.id}` : null
  const isArtifactCommentsQuoted = Boolean(
    activeArtifactRefId && composer.references.some((item) => item.id === activeArtifactRefId)
  )

  const buildActiveArtifactCommentsRef = useCallback(() => {
    if (!activeArtifactSurface) return null
    const items = activeArtifactPendingComments ?? []
    if (items.length === 0) return null
    return buildArtifactCommentsReference({
      surfaceId: activeArtifactSurface.id,
      title: activeArtifactSurface.title,
      url: activeArtifactSurface.url,
      items,
    })
  }, [activeArtifactPendingComments, activeArtifactSurface])

  // Scheme A: never inject canvas comments into the composer automatically;
  // only keep an already-quoted chip up-to-date (or prune it when pending comments drop to 0).
  useEffect(() => {
    if (!activeArtifactRefId) return
    const nextRef = buildActiveArtifactCommentsRef()
    updateComposerDraft(composer.draftKey, (current) => {
      const existingIndex = current.references.findIndex((item) => item.id === activeArtifactRefId)
      if (existingIndex < 0) return current
      if (!nextRef) {
        return { ...current, references: current.references.filter((item) => item.id !== activeArtifactRefId) }
      }
      const existing = current.references[existingIndex]
      if (existing.label === nextRef.label && existing.text === nextRef.text) return current
      const nextRefs = [...current.references]
      nextRefs[existingIndex] = nextRef
      return { ...current, references: nextRefs }
    })
  }, [activeArtifactRefId, buildActiveArtifactCommentsRef, composer.draftKey])

  // Track only the artifact comment batches that were actually attached to the submitted turn.
  useEffect(() => {
    if (composer.state.phase !== 'submitting') return
    const refs = composer.state.submission.source?.references ?? []
    const matched: { readonly surfaceId: string; readonly threadIds: readonly string[] }[] = []
    for (const ref of refs) {
      if (!ref.id.startsWith('artifact-annotations:')) continue
      const surfaceId = ref.id.slice('artifact-annotations:'.length)
      const handle = artifactHandles[surfaceId]
      if (handle && handle.pendingComments.length > 0) {
        matched.push({ surfaceId, threadIds: handle.pendingComments.map((item) => item.id) })
      }
    }
    submittedArtifactCommentsRef.current = matched
  }, [artifactHandles, composer.state])

  const handleToggleArtifactCommentsQuote = useCallback((): void => {
    if (!writable || !activeArtifactRefId) return
    if (isArtifactCommentsQuoted) {
      composer.removeReference(activeArtifactRefId)
      return
    }
    const nextRef = buildActiveArtifactCommentsRef()
    if (!nextRef) return
    updateComposerDraft(composer.draftKey, (current) => {
      const idx = current.references.findIndex((item) => item.id === nextRef.id)
      if (idx >= 0) {
        const nextRefs = [...current.references]
        nextRefs[idx] = nextRef
        return { ...current, references: nextRefs }
      }
      return { ...current, references: [...current.references, nextRef] }
    })
    setFloatingDockMode((current) => (current === 'minimized' ? 'compact' : current))
    focusComposerStable()
  }, [activeArtifactRefId, buildActiveArtifactCommentsRef, composer, focusComposerStable, isArtifactCommentsQuoted, writable])
  const openArtifact = useConversationOpenArtifact({
    interactive,
    writable,
    root,
    source,
    threadId: hostThreadId,
    agentName: activeAgentContext?.name,
    agentRole: activeAgentContext?.description ?? draftRole?.name,
    draft: composer.draft,
    onOpenArtifactSurface: openArtifactSurface,
    onCloseArtifactSurface: closeArtifactSurface,
    onReloadArtifactSurface: reloadArtifactSurface,
    onSetDraft: composer.setDraft,
    onFocusComposer: focusComposerStable
  })
  suppressArtifactWakeRef.current = openArtifact.suppressNextWake
  const artifactBanner = (openArtifact.pendingWake || openArtifact.suggestion) ? (
    <div className="flex flex-col gap-2">
      {openArtifact.pendingWake && (
        <ArtifactWakeBanner
          wake={openArtifact.pendingWake}
          onApplyToDraft={openArtifact.applyWakeToDraft}
          onDismiss={openArtifact.dismissWake}
        />
      )}
      {openArtifact.suggestion && (
        <ArtifactIntentBanner
          suggestion={openArtifact.suggestion}
          busy={openArtifact.enabling}
          onAccept={() => { void openArtifact.acceptSuggestion() }}
          onDismiss={openArtifact.dismissSuggestion}
          onOpenExisting={(item) => { void openArtifact.openExisting(item) }}
        />
      )}
    </div>
  ) : undefined
  // A workspace launch belongs to the embedded chat, including when the private editor is parked.
  useEffect(() => {
    if (startChatNonce === lastHandledStartNonce.current) return
    lastHandledStartNonce.current = startChatNonce
    if (embeddedCrux && !lockedThread && supportsAgent) {
      openDraft()
      requestAnimationFrame(() => {
        if (!targetRef.current && canInteract()) composerRef.current?.focus()
      })
    }
  }, [startChatNonce, embeddedCrux, lockedThread, supportsAgent, canInteract])

  // 响应伴随舞台传入的外部引用/润色/快捷指令草稿注入
  const lastHandledDraftNonce = useRef(0)
  const pendingDraftNonce = embeddedCrux?.pendingDraft?.nonce ?? 0
  const pendingDraftText = embeddedCrux?.pendingDraft?.text ?? ''
  const pendingDraftMode = embeddedCrux?.pendingDraft?.mode ?? 'append'
  useEffect(() => {
    if (!writable || !canInteract() || !pendingDraftNonce || pendingDraftNonce === lastHandledDraftNonce.current || !pendingDraftText.trim()) return
    lastHandledDraftNonce.current = pendingDraftNonce
    updateComposerDraft(composer.draftKey, (current) => {
      const nextText = pendingDraftMode === 'replace' || !current.text.trim()
        ? pendingDraftText
        : `${current.text.trimEnd()}\n\n${pendingDraftText}`
      return { ...current, text: nextText }
    })
    embeddedCrux?.onDraftApplied?.(pendingDraftNonce)
    requestAnimationFrame(() => {
      if (canInteract()) composerRef.current?.focus()
    })
  }, [pendingDraftNonce, pendingDraftText, pendingDraftMode, composer.draftKey, canInteract, embeddedCrux, writable])

  const runtimeLaunchConfigs = useCollaborationPlatform((state) => state.runtimeLaunchConfigs)
  const [assignedOverride, setAssignedOverride] = useState<{ key: string; model: ComposerModel }>()
  const assignedDraft = !target && Boolean(draftRole || effectiveAgentId)
  const assignedInstanceId = assignedDraft ? draftRole?.instanceId ?? activeAgentContext?.instanceId : undefined
  const assignedInstance = catalog.instances.find(item => item.instanceId === assignedInstanceId)
  const assignedDefault = assignedInstanceId && draftRole?.modelId !== null ? runtimeDefaults?.[assignedInstanceId]?.modelId : undefined
  const preferredModel = draftRole ? draftRole.modelId ?? 'follow-runtime' : activeAgentContext?.preferredModel
  const assignedModel = assignedDraft && preferredModel
    ? matchCatalogModelForRuntime(catalog, assignedInstanceId, preferredModel, runtimeLaunchConfigs, assignedDefault)
    : null
  const assignedRead = assignedInstance?.read
  const assignedIssue = !assignedDraft || assignedModel ? undefined
    : !draftRole && !activeAgentContext ? '原 Agent 或其空间不可用，请重新选择对话对象。'
    : !assignedInstanceId ? '请先为这个 Agent 选择本机引擎。'
      : catalog.status === 'failed' ? catalog.error
        : catalog.status === 'ready' && !assignedInstance ? '原引擎未登记或已停用，请检查引擎设置。'
          : !assignedRead || assignedRead.status === 'loading' || assignedRead.status === 'ready' && assignedRead.refreshing ? '正在读取角色模型…'
            : assignedRead.error ?? (assignedRead.status === 'ready' ? assignedRead.refreshError : undefined) ?? (assignedRead.status === 'ready' && assignedRead.descriptor.provisional
              ? '请打开模型选择器，获取该引擎的模型。' : '无法确认角色的模型，请刷新目录或修改角色设置。')
  const assignedKey = assignedModel && JSON.stringify([composer.draftKey, draftRole?.revision, activeAgentContext?.id,
    assignedModel.instanceId, assignedModel.id, assignedModel.options])

  const catalogRefresh = catalog.refresh
  const catalogEnsure = catalog.ensure
  const modelSettingsResumeDraft = useApp(state => state.modelSettingsResumeDraft)
  const currentComposerDraftKey = useRef(composer.draftKey)
  currentComposerDraftKey.current = composer.draftKey
  const resumingAfterModelSettings = modelSettingsResumeDraft?.draftKey === composer.draftKey &&
    modelSettingsResumeDraft.owner === modelSettingsOwner(code)
  useLayoutEffect(() => {
    if (!writable || !resumingAfterModelSettings || !modelSettingsResumeDraft) return
    setSettingsCatalogId(modelSettingsResumeDraft.id)
    const frame = requestAnimationFrame(() => {
      if (!canInteract() || currentComposerDraftKey.current !== composer.draftKey) return
      if (useApp.getState().consumeModelSettingsResume(composer.draftKey, modelSettingsOwner(code), modelSettingsResumeDraft.id)) {
        composerRef.current?.focus()
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [writable, resumingAfterModelSettings, modelSettingsResumeDraft, composer.draftKey, code, canInteract])

  useEffect(() => {
    if (!writable || resumingAfterModelSettings && settingsCatalogId !== modelSettingsResumeDraft?.id) return
    void catalogRefresh()
  }, [writable, settingsRevision, catalogRefresh, resumingAfterModelSettings, settingsCatalogId, modelSettingsResumeDraft?.id])

  useEffect(() => {
    if (!writable || catalog.status !== 'ready') return
    if (resumingAfterModelSettings && (settingsCatalogId !== modelSettingsResumeDraft?.id || target && !instanceId)) return
    if (catalog.instances.length === 0) return
    if (assignedDraft) {
      if (assignedInstance && !assignedInstance.read) void catalogEnsure(assignedInstance.instanceId)
      return
    }
    const fixedInstance = instanceId ?? composer.model?.instanceId ?? primaryRuntime
    if (fixedInstance || explicitPrimary) {
      const entry = catalog.instances.find(item => item.instanceId === fixedInstance)
      if (entry && !entry.read) void catalogEnsure(entry.instanceId)
      return
    }
    const preferredInstances = new Set<string>()
    const normalizedRoot = projectRootKey(root)
    if (normalizedRoot) {
      const prefs = readModelPickerPreferences(normalizedRoot)
      const latestRecent = prefs.recent[0]?.split('\u0000', 1)[0]
      if (latestRecent) preferredInstances.add(latestRecent)
    }
    if (preferredInstances.size === 0) {
      const codexInstance = catalog.instances.find(item => item.instanceId === 'codex')
      const fallback = codexInstance ?? catalog.instances[0]
      if (fallback) preferredInstances.add(fallback.instanceId)
    }
    for (const targetInstance of preferredInstances) {
      const entry = catalog.instances.find(item => item.instanceId === targetInstance)
      if (entry && (!entry.read || entry.read.status === 'ready' && !entry.read.descriptor.provisional)) {
        void catalogEnsure(targetInstance)
      }
    }
    if (!instanceId && !usableModels.length &&
      !catalog.instances.some(item => item.read?.status === 'loading')) {
      const preferred = catalog.instances.filter(item => preferredInstances.has(item.instanceId))
      if (preferred.every(item => item.read)) {
        const next = catalog.instances.find(item => !item.read)
        if (next) void catalogEnsure(next.instanceId)
      }
    }
  }, [writable, root, target, instanceId, assignedDraft, assignedInstance, primaryRuntime, explicitPrimary, composer.model, catalog.status, catalog.instances, catalogEnsure,
    resumingAfterModelSettings, settingsCatalogId, modelSettingsResumeDraft?.id, usableModels.length])

  const usePrimary = !target && !assignedDraft && !composer.model && explicitPrimary
  const primaryModel = usePrimary && primaryRuntime
    ? matchCatalogModelForRuntime(catalog, primaryRuntime, primarySlot.model, runtimeLaunchConfigs, runtimeDefaults?.[primaryRuntime]?.modelId)
    : null
  const primaryIssue = usePrimary && !primaryModel && catalog.status === 'ready'
    ? '无法确认主力引擎的默认模型，请获取模型目录或手动选择其他模型。' : undefined
  useEffect(() => {
    if (!writable || target || assignedDraft || explicitPrimary || composer.model || !usableModels.length || resumingAfterModelSettings) return
    if (composer.state.phase !== 'idle' && !(composer.state.phase === 'rejected' && composer.state.restored)) return
    const normalizedRoot = projectRootKey(root)
    const recent = normalizedRoot ? readModelPickerPreferences(normalizedRoot).recent[0] : undefined
    const previous = recent && usableModels.find(model => modelPickerKey(model.instanceId, model.id) === recent)
    const preferred = previous || usableModels.find(model => model.isDefault)
    if (!preferred || recent && !previous && !taskScope) return
    const configured = runtimeDefaults?.[preferred.instanceId]?.modelId
    const chosen = configured
      ? usableModels.find(model => model.instanceId === preferred.instanceId && model.id === configured)
      : preferred
    if (!chosen) return
    composer.setModel({
      instanceId: chosen.instanceId, id: chosen.id, displayName: chosen.displayName,
      options: resolveCatalogPresetOptions(catalog, chosen, runtimeLaunchConfigs),
    })
  }, [writable, target, assignedDraft, explicitPrimary, composer.model, composer.state, composer.setModel,
    catalog, usableModels, root, taskScope, resumingAfterModelSettings, runtimeLaunchConfigs, runtimeDefaults])
  const canPreselectTask = composer.state.phase === 'idle' || (composer.state.phase === 'rejected' && composer.state.restored)
  const workTask = useWorkTaskActions({
    root, threadId: hostThreadId, isWork: source === 'work', enabled: source === 'work' && writable && !archivedThread && (!target || Boolean(projection)),
    draftKey: composer.draftKey, draftSelection: composer.workTask,
    canPreselect: canPreselectTask,
  })
  const codeTask = useCodeTaskActions({
    root, threadId: code ? hostThreadId : undefined,
    enabled: code && writable && !archivedThread && (!target || Boolean(projection)),
    draftKey: composer.draftKey,
    draftSelection: code ? composer.codeTask : undefined,
    canPreselect: code && canPreselectTask,
    onPreselect: selection => updateComposerDraft(composer.draftKey, current =>
      current.state.phase === 'idle' || current.state.phase === 'rejected' && current.state.restored
        ? { ...current, codeTask: selection } : current),
    onClearSelection: () => updateComposerDraft(composer.draftKey, current =>
      current.state.phase === 'idle' || current.state.phase === 'rejected' && current.state.restored
        ? { ...current, codeTask: undefined } : current),
  })
  const threadModel = selectedThread ? {
    instanceId: selectedThread.modelSelection.instanceId,
    id: selectedThread.modelSelection.model,
    options: selectedThread.modelSelection.options,
    displayName: catalog.models.find(model => model.instanceId === selectedThread.modelSelection.instanceId
      && model.id === selectedThread.modelSelection.model)?.displayName ?? selectedThread.modelSelection.model,
  } : null
  const selectedModel = assignedDraft
    ? assignedOverride && assignedOverride.key === assignedKey ? assignedOverride.model : assignedModel
    : composer.model ?? threadModel ?? primaryModel
  const acpSelection = catalog.instances.some(item => item.instanceId === selectedModel?.instanceId && item.driverKind === 'acp')
  const acpPlanIssue = acpSelection && effectiveInteractionMode === 'plan' ? '当前引擎无法保证只读，请退出规划模式后再发送。' : undefined
  const submission = composer.state.phase === 'idle' ? undefined : composer.state.submission
  const submitting = composer.state.phase === 'submitting' || composer.state.phase === 'accepted'
  const outcomeUnknown = composer.state.phase === 'unknown'
  const draftMessage = submitting || outcomeUnknown ? submission?.message : undefined
  const visibleThreadId = target?.threadId ?? ''
  const timelineKey = JSON.stringify([readScopeKey, visibleThreadId, panelStorage])
  const acknowledgedIds = useMemo(() => new Set<string>(projection?.messages.map(message => message.id)), [projection?.messages])
  const reconciled = reconcileOptimisticUserMessages(optimistic, visibleThreadId, acknowledgedIds)
  if (reconciled !== optimistic) setOptimistic(reconciled)

  const { dispatchingRun, queued } = useMemo(() => {
    if (!projection) return { dispatchingRun: undefined, queued: [] }
    const partition = partitionQueuedRuns(projection)
    return { dispatchingRun: partition.dispatchingRun, queued: queuedRunsWithText(partition.waitingQueuedRuns, projection.messages) }
  }, [projection])
  const rows = useMemo<readonly ConversationTimelineRow[]>(() => {
    const original = projection?.rows ?? []
    const formatModelSwitch = (info: TimelineModelSwitchInfo): string => {
      const sameInstance = info.fromInstanceId === info.toInstanceId
      const sameModel = sameInstance && info.fromModel === info.toModel
      const optionChoiceLabel = (targetInstanceId: string, optionId: string, value: string | boolean | undefined): string | undefined => {
        if (value === undefined) return undefined
        const targetInstance = catalog.instances.find(item => item.instanceId === targetInstanceId)
        const optionSpec = targetInstance?.read?.status === 'ready'
          ? targetInstance.read.descriptor.options.find(item => item.id === optionId)
          : undefined
        const choice = optionSpec?.choices.find(item => item.value === value)
        return choice?.label ?? (typeof value === 'boolean' ? (value ? '开' : '关') : String(value))
      }
      const changedOptionIds = (() => {
        const ids = new Set<string>([
          ...(info.fromOptions ?? []).map(item => item.id),
          ...(info.toOptions ?? []).map(item => item.id),
        ])
        return [...ids].filter(id => {
          const fromVal = info.fromOptions?.find(item => item.id === id)?.value
          const toVal = info.toOptions?.find(item => item.id === id)?.value
          return fromVal !== toVal
        })
      })()
      const formatSide = (
        targetInstanceId: string,
        modelId: string,
        options: TimelineModelSwitchInfo['fromOptions'],
      ): string => {
        const modelName = catalog.models.find(
          item => item.instanceId === targetInstanceId && item.id === modelId,
        )?.displayName ?? modelId
        const optionSummary = changedOptionIds
          .map(id => optionChoiceLabel(targetInstanceId, id, options?.find(item => item.id === id)?.value))
          .filter((item): item is string => Boolean(item))
          .join(' · ')
        if (sameModel && optionSummary) {
          return `${modelName} ${optionSummary}`
        }
        const runtimeName = !sameInstance
          ? catalog.instances.find(item => item.instanceId === targetInstanceId)?.displayName
          : undefined
        const base = runtimeName && !modelName.toLowerCase().includes(runtimeName.toLowerCase())
          ? `${modelName} · ${runtimeName}`
          : modelName
        return optionSummary ? `${base} ${optionSummary}` : base
      }
      return `${formatSide(info.fromInstanceId, info.fromModel, info.fromOptions)} → ${formatSide(info.toInstanceId, info.toModel, info.toOptions)}`
    }
    const formatRow = (row: ConversationTimelineRow): ConversationTimelineRow => {
      if (row.kind !== 'notice' || row.variant !== 'model-switch' || !row.modelSwitch) return row
      const formatted = formatModelSwitch(row.modelSwitch)
      return formatted === row.title ? row : { ...row, title: formatted }
    }
    if (!queued.length && !reconciled.messages.length && !draftMessage) {
      let changed = false
      const mapped = original.map(row => {
        const next = formatRow(row)
        if (next !== row) changed = true
        return next
      })
      return changed ? mapped : original
    }
    const queuedMessageIds = new Set<string>(queued.map(({ run }) => run.userMessageId))
    const queuedSwitchRowIds = new Set<string>(queued.map(({ run }) => `model-switch:${run.id}`))
    const visible = original
      .filter(row => !queuedMessageIds.has(row.id) && !queuedSwitchRowIds.has(row.id))
      .map(formatRow)
    const optimisticMessages = [...reconciled.messages]
    if (draftMessage && !acknowledgedIds.has(draftMessage.id) && !optimisticMessages.some(message => message.id === draftMessage.id)) {
      optimisticMessages.push(draftMessage)
    }
    for (const message of optimisticMessages) {
      visible.push({ kind: 'message', id: message.id, message: { ...message, runId: null, streaming: false } })
    }
    return visible
  }, [acknowledgedIds, catalog.instances, catalog.models, draftMessage, projection?.rows, queued, reconciled.messages])
  const headerPlan = useMemo(
    () => selectHeaderPlan(projection?.rows, projection?.runs),
    [projection?.rows, projection?.runs],
  )
  const normalizedFindQuery = threadFindOpen ? threadFindQuery.trim().toLowerCase() : ''
  const findMatches = useMemo(() => findThreadMatches(rows, normalizedFindQuery), [normalizedFindQuery, rows])
  const matchedFindRowSet = useMemo(() => new Set(findMatches.map(match => match.rowId)), [findMatches])
  const matchCount = findMatches.length
  const clampedFindIndex = matchCount ? Math.min(threadFindIndex, matchCount - 1) : 0
  const highlightedFindRowId = findMatches[clampedFindIndex]?.rowId ?? null
  const highlightedEntryId = findMatches[clampedFindIndex]?.entryId

  const jumpToFindIndex = useCallback((nextIndex: number) => {
    if (!matchCount) return
    const wrapped = (nextIndex + matchCount) % matchCount
    setThreadFindIndex(wrapped)
    setFindRevision(value => value + 1)
  }, [matchCount])

  const scrollToRowRequest = useMemo(() => highlightedFindRowId
    ? { rowId: highlightedFindRowId, entryId: highlightedEntryId, nonce: findRevision } : null,
  [findRevision, highlightedFindRowId, highlightedEntryId, normalizedFindQuery])

  useEffect(() => {
    if (!interactive || !writable || !projection || read?.error || taskScope || isDelegatedThread) return
    if (!isThreadUnread(projection.thread)) return
    const sequence = projection.cursor?.sequence ?? 0
    const token = `${projection.thread.id}:${sequence}:${String(projection.thread.updatedAt)}`
    if (lastVisitedMarkRef.current === token) return
    lastVisitedMarkRef.current = token
    void controller.markVisited(sequence).then(result => {
      if (result.ok) setListRevision(value => value + 1)
    })
  }, [controller, interactive, isDelegatedThread, projection, read?.error, taskScope, writable])

  const pendingRun = activeRun ?? dispatchingRun
  const runningProvider = catalog.instances.find(item => item.instanceId === activeRun?.modelSelection.instanceId)?.driverKind
  const loadingThread = Boolean(target && !projection && !read?.error)
  const draftIsEmpty = !target && !rows.length && composer.state.phase === 'idle'

  const modelLabel = (id: string, targetInstanceId = instanceId): string =>
    catalog.models.find(model => model.instanceId === targetInstanceId && model.id === id)?.displayName ?? id

  function openDraft(text = '', role?: ConversationProjectRole): void {
    if (aggregatedMode && useConversationNavigation.getState().activeCodeTarget) {
      useConversationNavigation.getState().setActiveCodeTarget(null)
    }
    if (supportsProjectRole) {
      if (role) selectChatAgent(null)
      rememberProjectRole(rootKey, role)
      setProjectRole(role)
    }
    select(null)
    updateComposerDraft(composerDraftKey(root, null, newChatScope ?? draftScopeKey), current => {
      const clearRejected = current.state.phase === 'rejected' && current.state.restored
      const nextText = text ? (current.text || text) : current.text
      if (!clearRejected && nextText === current.text) return current
      return {
        ...current,
        text: nextText,
        ...(clearRejected ? { state: { phase: 'idle' as const } } : {}),
      }
    })
    requestAnimationFrame(() => {
      if (!targetRef.current && canInteract()) composerRef.current?.focus()
    })
  }

  function appendIntake(text: string, newConversation: boolean): boolean {
    if (!writable || !canInteract()) return false
    const threadId = newConversation ? null : targetRef.current?.threadId ?? null
    if (!newConversation && (!threadId || projection?.thread.id !== threadId || archivedThread)) return false
    let appended = false
    updateComposerDraft(composerDraftKey(root, threadId, threadId ? draftScopeKey : newChatScope ?? draftScopeKey), current => {
      if (current.state.phase !== 'idle' && (current.state.phase !== 'rejected' || !current.state.restored)) return current
      const next = [current.text, text].filter(part => part.trim()).join('\n\n')
      if (next.length > CONVERSATION_TEXT_LIMIT) return current
      appended = true
      return { ...current, text: next }
    })
    if (appended) {
      if (newConversation) openDraft()
      else focusComposer()
    }
    return appended
  }

  const runModel = run && modelLabel(run.modelSelection.model, run.modelSelection.instanceId)
  const previousPrompt = projection
    ? [...projection.messages].reverse().find((message) => message.role === 'user')
    : undefined

  function focusComposer(): void {
    const threadId = targetRef.current?.threadId
    requestAnimationFrame(() => {
      if (targetRef.current?.threadId === threadId && canInteract()) composerRef.current?.focus()
    })
  }

  function insertAssistantCitation(citation: AssistantCitation): void {
    const origin = targetRef.current
    if (!writable || !canInteract() || origin?.threadId !== citation.threadId || !projection || projection.thread.id !== citation.threadId ||
      !projection.messages.some(message => message.id === citation.messageId && message.role === 'assistant' && !message.streaming)) return
    insertAssistantCitationIntoDraft(citation, composer, composerRef, () => canInteract() && targetRef.current === origin)
  }

  function applyControl(operation: ReturnType<typeof stop>): void {
    const originalThread = targetRef.current?.threadId
    void operation.then(result => {
      if (!mounted.current || !canInteract() || targetRef.current?.threadId !== originalThread) return
      setControlFailure(result.ok ? undefined : result)
    })
  }

  const handleImplementPlan = useCallback((planMarkdown: string): void => {
    const threadId = targetRef.current?.threadId
    if (!threadId || !writable || !canInteract() || implementingPlan || !projection || activeRun) return
    const dispatchPrompt = `请按以下选定的方案开始实施。\n\n${planMarkdown}`
    if (!selectedModel) {
      composer.setDraft(dispatchPrompt)
      focusComposerStable()
      return
    }
    setImplementingPlan(true)
    void (async () => {
      try {
        if (supportsPersonalModes && effectiveInteractionMode === 'plan') {
          const modeResult = await controller.setInteractionMode('default')
          if (!mounted.current || targetRef.current?.threadId !== threadId) return
          if (!modeResult.ok) {
            setControlFailure(modeResult)
            return
          }
        }
        const result = await controller.apply({
          type: 'message.dispatch',
          commandId: crypto.randomUUID(),
          threadId,
          messageId: `msg_${crypto.randomUUID()}`,
          text: dispatchPrompt,
          instanceId: selectedModel.instanceId,
          model: selectedModel.id,
          ...(selectedModel.options?.length ? { options: selectedModel.options.map(option => ({ id: option.id, value: option.value })) } : {}),
        })
        if (!mounted.current || targetRef.current?.threadId !== threadId) return
        setControlFailure(result.ok ? undefined : result)
        if (result.ok) {
          reload()
          setListRevision(value => value + 1)
        }
      } finally {
        if (mounted.current) setImplementingPlan(false)
      }
    })()
  }, [activeRun, canInteract, composer, controller, effectiveInteractionMode, focusComposerStable, implementingPlan, projection, reload, selectedModel, supportsPersonalModes, writable])

  const {
    resumableRunId,
    canResume,
    resumeLabel,
    isResuming,
    resumingStartedAt,
    recoveringRunId,
    isForceStopping,
    stoppingSubagentId,
    usageLimitRecovery,
    usageLimitRemainingSeconds,
    usageLimitActionPending,
    failedRunIssue,
    failedUserMessageId,
    canRetryFailedRun,
    handleResume,
    handleForceStop,
    handleStopSubagent,
    handleCancelUsageLimitRecovery,
    handleRetryUsageLimitRecoveryNow,
    handleRetryFailedRun,
    handleFailedRunAction,
  } = useThreadRecoveryActions({
    controller,
    projection,
    visibleThreadId,
    selectedModel,
    latestRun: run,
    latestRunModelLabel: runModel,
    previousPrompt,
    writable,
    submitting,
    archivedThread,
    isTaskThread: Boolean(task),
    outcomeUnknown,
    controlFailureUncertain: Boolean(controlFailure?.uncertain),
    mountedRef: mounted,
    targetRef,
    onApplyControl: applyControl,
    onClearControlFailure: () => setControlFailure(undefined),
    onBumpListRevision: () => setListRevision(value => value + 1),
    onReload: reload,
    onOpenEngineSettings: () => useApp.getState().setPage('machines'),
  })

  const threadChangeActions = (pendingChange || managementError) && <>
    {pendingChange?.command.type === 'thread.delete' && <Button type="button" size="sm" variant="outline"
      onClick={refreshThreadList}>刷新列表</Button>}
    {pendingChange && pendingChange.command.type !== 'thread.delete' && writable && <Button type="button" size="sm" variant="outline"
      onClick={() => void applyThreadChange(pendingChange.command, pendingChange.cwd ?? root)}>重试</Button>}
    <Button type="button" size="sm" variant="ghost" onClick={clearPendingChangeState}>关闭</Button>
  </>
  const sidebarAggregatedItems = useMemo<readonly ConversationAggregatedThread[]>(() => {
    if (aggregatedMode && aggregatedThreads) return aggregatedThreads
    const fallbackSource: 'work' | 'code' = source === 'code' ? 'code' : 'work'
    const fallbackProjectName = fallbackSource === 'code' ? projectNameFromPath(root) : '托管目录'
    return (threads ?? []).map((thread) => ({
      thread,
      cwd: root,
      source: fallbackSource,
      projectName: fallbackProjectName,
    }))
  }, [aggregatedMode, aggregatedThreads, root, source, threads])

  const openAggregatedThread = useCallback((item: ConversationAggregatedThread): void => {
    const sameRoot = item.source === source && (projectRootKey(item.cwd) ?? item.cwd) === (projectRootKey(root) ?? root)
    if (sameRoot) {
      if (item.thread.id === targetRef.current?.threadId) setSidebarOpen(false)
      else select({ threadId: item.thread.id })
      return
    }
    const nextRootKey = `${item.source}:${projectRootKey(item.cwd) ?? item.cwd}`
    rememberThread(nextRootKey, item.thread.id)
    useConversationNavigation.getState().setPendingOpen({
      cwd: item.cwd,
      source: item.source,
      threadId: item.thread.id,
      issuedAt: Date.now(),
    })
    setSidebarOpen(false)
    if (item.source === 'work') {
      useConversationNavigation.getState().setActiveCodeTarget(null)
      useMy.getState().setChatWorkdirMode('default')
      return
    }
    useConversationNavigation.getState().setActiveCodeTarget({
      cwd: item.cwd,
      source: item.source,
      threadId: item.thread.id,
    })
  }, [root, source])

  const startNewConversation = useCallback((agentId?: string | null): void => {
    if (agentId !== undefined) {
      selectChatAgent(agentId)
      setAssignedOverride(undefined)
      if (agentId && cruxSnapshot) {
        const agent = cruxSnapshot.agents.find((item) => item.id === agentId)
        if (agent) {
          const { slot } = useLocalExecutionSlot.getState().resolveAgentSlot(agent.id, {
            runtimeKind: agent.runtimeKind,
            workingDirectory: agent.workingDirectory,
          })
          if (slot.workingDirectory === 'repo' && appRoot && source !== 'code') {
            rememberThread(`code:${projectRootKey(appRoot) ?? appRoot}`, null)
            useConversationNavigation.getState().setPendingOpen(null)
            setSidebarOpen(false)
            useMy.getState().setChatWorkdirMode('directory')
            return
          }
          if (slot.workingDirectory === 'temp' && source === 'code') {
            const workRootCached = savedWorkRoot()
            if (workRootCached) rememberThread(`work:${projectRootKey(workRootCached) ?? workRootCached}`, null)
            useConversationNavigation.getState().setPendingOpen(null)
            setSidebarOpen(false)
            useMy.getState().setChatWorkdirMode('default')
            return
          }
        }
      }
    }
    openDraft()
  }, [appRoot, cruxSnapshot, selectChatAgent, source])

  const newChat = useApp(state => state.page === 'chat' && state.pageTarget?.kind === 'new-chat' ? state.pageTarget : null)
  useLayoutEffect(() => {
    if (newChat && aggregatedMode && writable && useApp.getState().consumePageTarget(newChat)) startNewConversation()
  }, [newChat, aggregatedMode, writable, startNewConversation])

  const openNewChatInDirectory = useCallback((mode: ChatWorkdirMode): void => {
    selectChatDirectory(mode)
    // Changing the global project may already have mounted its last thread.
    if (aggregatedMode && useApp.getState().page === 'chat') {
      useApp.getState().setPage('chat', { target: { kind: 'new-chat' } })
    }
  }, [aggregatedMode])

  const openLocalDirectoryForNewChat = useCallback(async (recentPath?: string): Promise<void> => {
    if (!canOpenLocalProject || !canInteract()) return
    const { navigationRevision, projectOpenRevision } = useApp.getState()
    const owner = modelSettingsOwner(false)
    const draftKey = currentComposerDraftKey.current
    const isCurrent = (): boolean => useApp.getState().navigationRevision === navigationRevision &&
      modelSettingsOwner(false) === owner && currentComposerDraftKey.current === draftKey
    try {
      const path = recentPath ?? await api.pickProject()
      if (!path || !mounted.current || !canInteract() || !isCurrent() || useApp.getState().projectOpenRevision !== projectOpenRevision) return
      const key = await openChatProject(path)
      if (!key || !isCurrent()) return
      if (!aggregatedMode) {
        rememberThread(`code:${key}`, null)
        if (source === 'code' && key === projectRootKey(root)) openDraft()
      }
      openNewChatInDirectory('directory')
    } catch (error) {
      if (mounted.current && canInteract() && isCurrent()) {
        useApp.getState().pushToast({ kind: 'error', title: '工程打开失败', body: conversationError(error) })
      }
    }
  }, [canOpenLocalProject, canInteract, aggregatedMode, root, source, openNewChatInDirectory])

  const searchRemoteAggregated = useCallback(async (searchQuery: string): Promise<readonly ConversationAggregatedThread[] | null> => {
    if (!hasIpc || typeof api.conversationListAll !== 'function') return null
    const result = await api.conversationListAll({ query: searchQuery })
    return result.ok ? result.items : null
  }, [])

  const searchContentAggregated = useCallback(async (searchQuery: string): Promise<readonly import('@shared/conversation/desktop').ConversationAggregatedSearchMatch[] | null> => {
    if (!hasIpc) return null
    if (aggregatedMode && typeof api.conversationSearchAll === 'function') {
      const result = await api.conversationSearchAll({ query: searchQuery, limit: 25 })
      return result.ok ? result.matches : null
    }
    if (typeof api.conversationSearch === 'function') {
      const result = await api.conversationSearch(root, { query: searchQuery, limit: 25, ...(task && { task }) })
      if (!result.ok) return null
      return result.matches.map(match => ({
        ...match,
        cwd: root,
        source: source === 'code' ? 'code' : 'work',
        projectName: projectNameFromPath(root),
      }))
    }
    return null
  }, [aggregatedMode, root, source, task])

  useEffect(() => {
    if (!interactive) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.altKey) return
      const mod = event.ctrlKey || event.metaKey
      if (!mod) return
      const targetEl = event.target instanceof HTMLElement ? event.target : null
      if (targetEl?.closest('.conversation-queue-editor, .xterm, [data-terminal-surface="true"]')) return
      const inEditor = Boolean(targetEl && (targetEl.isContentEditable || targetEl.closest('input, textarea, select, [role="textbox"]')))
      const key = event.key.toLowerCase()
      if (key === 'f' && !event.shiftKey) {
        if (projection && !quickSearchOpen && !management && !forkModal && !editRerunDialog) {
          event.preventDefault()
          setThreadFindOpen(true)
          return
        }
        if (aggregatedMode && !inEditor) {
          event.preventDefault()
          setQuickSearchOpen(true)
          return
        }
      }
      if (aggregatedMode && ((key === 'f' && event.shiftKey) || (key === 'k' && event.shiftKey))) {
        event.preventDefault()
        setQuickSearchOpen(true)
        return
      }
      if (aggregatedMode && key === 'n' && !event.shiftKey && writable && !management) {
        event.preventDefault()
        setQuickSearchOpen(false)
        startNewConversation()
        return
      }
      if (aggregatedMode && key === 'o' && !event.shiftKey && canOpenLocalProject && (quickSearchOpen || (!inEditor && !management))) {
        event.preventDefault()
        setQuickSearchOpen(false)
        void openLocalDirectoryForNewChat()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [aggregatedMode, canOpenLocalProject, editRerunDialog, forkModal, interactive, management, openLocalDirectoryForNewChat, projection, quickSearchOpen, startNewConversation, writable])

  const selectedThreadAgent = useMemo(
    () => (selectedThread ? resolveConversationThreadAgent(selectedThread, knownAgents) : null),
    [knownAgents, selectedThread],
  )
  const assistantName = selectedThreadAgent?.name ?? (!selectedThread || lockedThread ? activeAgentContext?.name : undefined)
  const assistantAvatar = selectedThreadAgent ? selectedThreadAgent.avatarId : activeAgentAvatarId
  const assistantIdentity = useMemo(() => assistantName ? (
    <Tooltip label={assistantName}>
      <span className="conversation-turn-avatar" tabIndex={0} role="img" aria-label={assistantName}>
        <AgentAvatar avatarId={assistantAvatar} size={16} />
      </span>
    </Tooltip>
  ) : <>
    <BrandMark size={16} />
    <BrandWordmark width={32} />
    <span className="sr-only">Crux</span>
  </>, [assistantName, assistantAvatar])
  const selectedThreadTitle = useMemo(
    () => (selectedThread ? displayConversationThreadTitle(selectedThread, selectedThreadAgent) : undefined),
    [selectedThread, selectedThreadAgent],
  )
  useThreadNotifications(interactive ? projection : undefined, selectedThreadTitle)
  const executionSessions = useTaskExecutions((state) => state.sessions)
  const { pendingApprovalCounts, runningThreadIds } = useMemo(() => {
    const approvals = new Map<string, number>()
    const running = new Set<string>()

    for (const { thread } of sidebarAggregatedItems) {
      if (thread.pendingApprovalCount) approvals.set(thread.id, thread.pendingApprovalCount)
    }

    if (hostThreadId && projection?.thread.id === hostThreadId) {
      const liveBlockingCount = pendingApprovalCount(projection.runtimeRequests)
      if (liveBlockingCount > 0) approvals.set(hostThreadId, liveBlockingCount)
      else approvals.delete(hostThreadId)
      if (activeRun) running.add(hostThreadId)
    }

    for (const child of projection?.relations?.children ?? []) {
      if (child.status === 'waiting' && child.childThreadId) {
        approvals.set(child.childThreadId, Math.max(approvals.get(child.childThreadId) ?? 0, 1))
      }
    }

    for (const session of executionSessions) {
      if (!session.threadId) continue
      // 当前已打开的主会话直接以守护进程洁净快照为唯一真源，避免旧任务镜像覆盖审批状态。
      if (hostThreadId && projection?.thread.id === hostThreadId && session.threadId === hostThreadId) continue
      if (session.status === 'awaiting_approval') {
        const unresolved = session.approvals.filter((item) => !item.resolvedAt).length
        approvals.set(session.threadId, Math.max(approvals.get(session.threadId) ?? 0, unresolved || 1))
      } else if (isActiveTaskExecutionStatus(session.status)) {
        running.add(session.threadId)
      }
    }

    return { pendingApprovalCounts: approvals, runningThreadIds: running }
  }, [activeRun, sidebarAggregatedItems, executionSessions, hostThreadId, projection])
  const linkedSession = useMemo(
    () => (selectedThread ? executionSessions.find((item) => item.threadId === selectedThread.id) ?? null : null),
    [executionSessions, selectedThread],
  )
  const terminalCurrentSpaceId = useCrux((state) => state.currentSpaceId)
  const terminalSpaceId = agentContext?.spaceId ?? terminalCurrentSpaceId
  const [spaceRepoState, setSpaceRepoState] = useState<{
    readonly selectedRepoPath?: string | null
    readonly defaultRepoPath?: string | null
    readonly repos: readonly { readonly path: string; readonly name?: string }[]
  } | null>(null)
  useEffect(() => {
    if (!terminalSpaceId || !interactive || !hasIpc) {
      setSpaceRepoState(null)
      return
    }
    const spaceContextApi = (api as unknown as {
      readonly cruxSpaceContext?: {
        readonly getRepos?: (input: { readonly scopeKey: string; readonly spaceId: string }) => Promise<{
          readonly ok?: boolean
          readonly data?: {
            readonly selectedRepoPath?: string | null
            readonly defaultRepoPath?: string | null
            readonly repos: readonly { readonly path: string; readonly name?: string }[]
          }
        }>
      }
    }).cruxSpaceContext
    if (typeof spaceContextApi?.getRepos !== 'function') {
      setSpaceRepoState(null)
      return
    }
    let cancelled = false
    void spaceContextApi.getRepos({ scopeKey: workspaceContext.key, spaceId: terminalSpaceId }).then((res) => {
      if (!cancelled) {
        setSpaceRepoState(res?.ok && res.data ? res.data : null)
      }
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [interactive, terminalSpaceId, workspaceContext.key])

  const terminalContext = useMemo(() => {
    const options: TerminalDirectoryOption[] = []
    const seen = new Set<string>()
    const addOption = (option: TerminalDirectoryOption): void => {
      const trimmedPath = option.path.trim()
      if (!trimmedPath) return
      const key = projectRootKey(trimmedPath) ?? trimmedPath.toLowerCase()
      if (seen.has(key)) return
      seen.add(key)
      options.push({ ...option, path: trimmedPath })
    }

    const cleanedRoot = root.replace(/[\\/]+$/u, '')
    const isInternalWorkRoot = source === 'work' || /conversation-v2-workspace$/iu.test(cleanedRoot)
    const isInternalWorktreePath = (candidate?: string | null): boolean =>
      Boolean(candidate && /[\\/]w-[a-f0-9]{6,}$/iu.test(candidate.replace(/[\\/]+$/u, '')))

    if (linkedSession) {
      const ws = linkedSession.workspace
      const repoName = ws.repoName?.trim() || projectNameFromPath(ws.repoRoot) || '项目目录'
      if (ws.repoRoot) {
        addOption({
          path: ws.repoRoot,
          label: repoName,
          badge: ws.isolation === 'worktree' ? '主项目' : undefined,
          group: 'primary',
        })
      }
      if (ws.isolation === 'worktree' && ws.worktreePath) {
        addOption({
          path: ws.worktreePath,
          label: repoName,
          badge: '任务工作树',
          group: 'primary',
          indicator: (linkedSession.delivery?.files.length ?? 0) > 0 ? 'info' : undefined,
          worktreeSessionId: linkedSession.id,
        })
      }
      for (const child of ws.childWorktrees ?? []) {
        if (child.repoRoot) {
          addOption({ path: child.repoRoot, label: child.relPath, badge: '子仓库', group: 'child' })
        }
        if (child.worktreePath) {
          addOption({
            path: child.worktreePath,
            label: child.relPath,
            badge: '子仓工作树',
            group: 'child',
            worktreeSessionId: linkedSession.id,
          })
        }
      }
      for (const member of ws.directMembers ?? []) {
        if (member.repoRoot) {
          addOption({ path: member.repoRoot, label: member.relPath, badge: '子仓库', group: 'child' })
        }
      }
    } else if (!isInternalWorkRoot) {
      const rootLabel = isInternalWorktreePath(root)
        ? (projectNameFromPath(appRoot ?? '') || '当前目录')
        : (projectNameFromPath(root) || '当前目录')
      addOption({
        path: root,
        label: rootLabel,
        badge: projection?.thread.worktreePath && projectRootKey(projection.thread.worktreePath) !== projectRootKey(root)
          ? '主项目'
          : undefined,
      })
      if (projection?.thread.worktreePath && projectRootKey(projection.thread.worktreePath) !== projectRootKey(root)) {
        addOption({
          path: projection.thread.worktreePath,
          label: rootLabel,
          badge: '会话工作树',
        })
      }
    }

    if (spaceRepoState) {
      const preferredPaths = [
        spaceRepoState.selectedRepoPath,
        spaceRepoState.defaultRepoPath,
        ...spaceRepoState.repos.map((item) => item.path),
      ].filter((candidate): candidate is string => Boolean(candidate && candidate.trim()))
      for (const repoPath of preferredPaths) {
        const matched = spaceRepoState.repos.find((item) => projectRootKey(item.path) === projectRootKey(repoPath))
        addOption({
          path: repoPath,
          label: matched?.name || projectNameFromPath(repoPath) || '空间项目',
          badge: options.length > 0 ? '空间仓库' : undefined,
        })
      }
    }

    if (options.length === 0 && appRoot) {
      addOption({
        path: appRoot,
        label: projectNameFromPath(appRoot) || '本地工程',
      })
    }

    if (options.length === 0 && root) {
      addOption({
        path: root,
        label: isInternalWorkRoot ? '工作区' : (projectNameFromPath(root) || '终端'),
      })
    }

    const primary = options[0]
    return {
      cwd: primary?.path ?? root,
      label: primary?.label ?? '终端',
      options,
    }
  }, [appRoot, linkedSession, projection?.thread.worktreePath, root, source, spaceRepoState])

  const terminalCwd = terminalContext.cwd
  const terminalDisplayLabel = terminalContext.label
  const terminalConversationKey = hostThreadId ? `${rootKey}:${hostThreadId}` : rootKey
  const terminalBridgeId = useId()
  const terminalStageDockMounted = useTerminalStore((s) => s.dockEverOpened && s.activeStageScope === 'conversation')
  const terminalBottomOpen = useTerminalStore((s) => s.dockOpen && s.activeStageScope === 'conversation')
  const terminalRightOpen = useTerminalStore((s) => s.rightPanelTerminalOpen)
  const liveTerminalCount = useTerminalStore((s) =>
    Object.values(s.panes).filter((pane) =>
      pane.status === 'starting' || pane.status === 'running' || pane.status === 'closing',
    ).length,
  )
  const busyTerminalCount = useTerminalStore((s) =>
    Object.values(s.panes).filter((pane) => pane.status === 'running' && pane.busy).length,
  )
  const terminalPanelRef = useRef(panel)
  terminalPanelRef.current = panel
  const hidePanelRef = useRef(hidePanel)
  hidePanelRef.current = hidePanel

  const canRegisterRightPanelTerminal = Boolean(interactive && !read?.error && hostThreadId && projection?.thread.id === hostThreadId)
  useEffect(() => {
    if (!canRegisterRightPanelTerminal) return
    const { setRightPanelHost, clearRightPanelHost } = useTerminalStore.getState()
    setRightPanelHost({
      id: terminalBridgeId,
      openTerminalSurface: () => {
        setAssistantDrawerOpen(false)
        terminalPanelRef.current.open(conversationTerminalSurface())
      },
      closeTerminalSurface: () => {
        terminalPanelRef.current.close('terminal')
      },
      hideRightPanel: () => {
        hidePanelRef.current(false)
      },
      hasNonTerminalRightSurface: () => {
        const current = terminalPanelRef.current.state
        return Boolean(current.isOpen && current.activeSurfaceId && current.activeSurfaceId !== 'terminal')
      },
      isTerminalSurfaceVisible: () => {
        const current = terminalPanelRef.current.state
        return Boolean(current.isOpen && current.activeSurfaceId === 'terminal')
      },
    })
    return () => clearRightPanelHost(terminalBridgeId)
  }, [canRegisterRightPanelTerminal, terminalBridgeId])

  const handOffToComposer = useCallback((text: string) => {
    if (!canInteract() || !text.trim()) return
    updateComposerDraft(composer.draftKey, current => ({ ...current, text: current.text.trim() ? `${current.text.trimEnd()}\n\n${text}` : text }))
    requestAnimationFrame(() => {
      if (canInteract()) composerRef.current?.focus()
    })
  }, [canInteract, composer.draftKey])
  useEffect(() => {
    if (!interactive) return
    const canQuote = Boolean(writable && !archivedThread)
    const { setComposerBridge, clearComposerBridge } = useTerminalStore.getState()
    setComposerBridge({
      id: terminalBridgeId,
      conversationKey: terminalConversationKey,
      cwd: terminalCwd,
      label: terminalDisplayLabel,
      directoryOptions: terminalContext.options,
      canQuote,
      openExternalTerminal: async () => {
        if (!hasIpc || !hostThreadId || typeof api.conversationProjectWorkbench !== 'function') return false
        const res = await api.conversationProjectWorkbench({
          cwd: root,
          threadId: hostThreadId,
          ...(task ? { task } : {}),
          action: { kind: 'terminal.open' },
        })
        return res.ok
      },
      insertQuote: (text, options) => {
        if (!canQuote || !canInteract() || !text.trim()) return false
        updateComposerDraft(composer.draftKey, (current) => {
          const nextText = !current.text.trim()
            ? text
            : `${current.text.trimEnd()}\n\n${text}`
          return { ...current, text: nextText }
        })
        if (options?.focusComposer !== false) {
          requestAnimationFrame(() => {
            if (canInteract()) composerRef.current?.focus()
          })
        }
        return true
      },
    })
    return () => clearComposerBridge(terminalBridgeId)
  }, [archivedThread, canInteract, composer.draftKey, hostThreadId, interactive, root, task, terminalBridgeId, terminalContext.options, terminalConversationKey, terminalCwd, terminalDisplayLabel, writable])
  useEffect(() => {
    if (!interactive || !selectedThread?.id) return
    return registerActiveActivityFocus({
      threadId: selectedThread.id,
      ...(linkedSession?.id ? { sessionId: linkedSession.id } : {}),
    })
  }, [interactive, linkedSession?.id, selectedThread?.id])
  const activeThreadRecord = useMemo(() => {
    const id = projection?.thread.id
    if (!id) return null
    if (aggregatedMode) {
      const hit = sidebarAggregatedItems.find((item) => item.thread.id === id)
      return hit ? { thread: hit.thread, cwd: hit.cwd } : null
    }
    const hit = threads?.find((item) => item.id === id)
    return hit ? { thread: hit, cwd: root } : null
  }, [aggregatedMode, projection?.thread.id, root, sidebarAggregatedItems, threads])
  const retainedDeliverySession = useRetainedValue(deliveryDialog ? linkedSession : null)
  const retainedWorktreeSession = useRetainedValue(worktreeResourcesOpen ? linkedSession : null)
  const threadOrigin = useMemo(
    () => resolveThreadOriginMeta(selectedThread, linkedSession),
    [linkedSession, selectedThread],
  )
  const canDeliverLinkedSession = Boolean(
    !compact && !taskScope && linkedSession
    && linkedSession.intent === 'implement'
    && linkedSession.workspace.isolation !== 'readonly',
  )
  const linkedActive = Boolean(activeRun || (linkedSession && (isActiveTaskExecutionStatus(linkedSession.status) || linkedSession.stopIntent)))
  const [bringingBack, setBringingBack] = useState(false)
  const bringBack = useCallback(async (session: TaskExecutionSession): Promise<void> => {
    setBringingBack(true)
    try {
      const preview = await taskExecutionApi()?.previewAdoption({ sessionId: session.id })
      const waiting = preview?.ok ? preview.data.members.filter(member => !member.applied && (member.files.length > 0 || member.problem)) : []
      const smooth = waiting.length > 0 && waiting.length <= MAX_ADOPT_IN_PLACE && waiting.every(member => isAdoptionSelectable(member) && !member.jiraMismatch)
      const result = preview?.ok && smooth
        ? await useTaskExecutions.getState().adoptChanges({ sessionId: session.id, revision: preview.data.revision, selected: waiting.map(member => member.key) })
        : null
      if (!canInteract()) return
      if (result?.ok) {
        const targets = [...new Set(waiting.map(member => member.target))]
        useApp.getState().pushToast({ kind: 'info', title: `已合回 ${waiting.reduce((sum, member) => sum + member.files.length, 0)} 个文件`, ...(targets.length === 1 && targets[0] ? { body: targets[0] } : {}) })
        return
      }
      if (result) useApp.getState().pushToast({ kind: 'warn', title: '未能合回', body: result.error })
      // Conflicts, branch mismatches and version differences need the full view to be settled.
      setDeliveryDialog({ mode: 'adopt' })
    } catch (error) {
      if (canInteract()) useApp.getState().pushToast({ kind: 'warn', title: '未能合回', body: conversationError(error) })
    } finally {
      setBringingBack(false)
    }
  }, [canInteract])
  // An isolated copy is brought back, never committed in place, so it needs its delivery step on every page that shows it.
  const workspaceDelivery = useMemo<WorkspaceDeliveryModel | undefined>(() => {
    const provided = lockedThread?.workspacePopoverExtras?.deliveryModel
    if (provided || linkedSession?.workspace.isolation !== 'worktree') return provided
    const checks = linkedSession.delivery?.checks ?? []
    return projectDeliveryStep({
      session: linkedSession,
      summary: projectDeliverySummary(linkedSession),
      checksFailed: checks.some(check => !check.passed || check.exitCode !== 0),
      verificationReturned: linkedSession.verifications?.at(-1)?.result === 'failed',
      busy: bringingBack,
      open: canDeliverLinkedSession && !linkedActive ? mode => setDeliveryDialog({ mode }) : undefined,
      adopt: () => void bringBack(linkedSession),
    })
  }, [bringBack, bringingBack, canDeliverLinkedSession, linkedActive, linkedSession, lockedThread?.workspacePopoverExtras?.deliveryModel])
  const canManageLinkedWorktree = Boolean(
    !compact && !taskScope && linkedSession
    && linkedSession.workspace.isolation === 'worktree'
    && (linkedSession.workspace.worktreePath || linkedSession.worktreeReclamation)
    && typeof taskExecutionApi()?.worktreeResources === 'function',
  )
  const canInspectWorkflowForRoot = Boolean(
    interactive
    && code
    && canInspectManagedWorkflow()
    && !linkedSession
    && appRoot
    && projectRootKey(appRoot) === projectRootKey(root),
  )
  const triggerDeliveryPrewarm = useCallback((minAgeMs: number) => {
    if (!canDeliverLinkedSession || !linkedSession) return
    void loadTaskCodeDeliveryDialog()
    prewarmDeliverySession(linkedSession, { minAgeMs })
  }, [canDeliverLinkedSession, linkedSession])

  useEffect(() => {
    if (
      !canDeliverLinkedSession
      || !linkedSession
      || activeRun
      || isActiveTaskExecutionStatus(linkedSession.status)
      || linkedSession.stopIntent
      || deliveryDialog
    ) {
      return
    }
    const timer = window.setTimeout(() => {
      triggerDeliveryPrewarm(15_000)
    }, 350)
    return () => window.clearTimeout(timer)
  }, [
    activeRun,
    canDeliverLinkedSession,
    deliveryDialog,
    linkedSession?.delivery?.adoptedAt,
    linkedSession?.id,
    linkedSession?.status,
    linkedSession?.stopIntent,
    linkedSession?.turnDelivery?.commandId,
    triggerDeliveryPrewarm,
  ])
  const openSessionDirectory = useCallback(async (action: { kind: 'open.directory' } | { kind: 'open.ide'; ideId?: string; executable?: string }): Promise<void> => {
    if (!hostThreadId || !canInteract()) return
    try {
      const result = await api.conversationProjectWorkbench({ cwd: root, threadId: hostThreadId, action })
      if (!result.ok && canInteract()) {
        useApp.getState().pushToast({
          kind: 'warn',
          title: action.kind === 'open.ide' ? '未能打开 IDE' : '未能打开目录',
          body: result.error,
        })
      }
    } catch (error) {
      if (canInteract()) {
        useApp.getState().pushToast({
          kind: 'warn',
          title: action.kind === 'open.ide' ? '未能打开 IDE' : '未能打开目录',
          body: conversationError(error),
        })
      }
    }
  }, [canInteract, hostThreadId, root])
  const copySessionDirectory = useCallback((): void => {
    const dir = projection?.thread.worktreePath ?? root
    if (!dir) return
    void navigator.clipboard?.writeText(dir).then(() => {
      if (canInteract()) useApp.getState().pushToast({ kind: 'info', title: '已复制目录路径', body: dir })
    }).catch(() => undefined)
  }, [canInteract, projection?.thread.worktreePath, root])
  const openBotFromHeader = useCallback((): void => {
    useAgentChatBridge.getState().startAgentChat(null)
    useCrux.getState().setModule('chat')
    useApp.getState().setPage('crux')
  }, [])
  const openAssistantThread = useCallback((threadId: string): void => {
    if (threads?.some((item) => item.id === threadId)) {
      select({ threadId })
      return
    }
    const matchedSession = executionSessions.find((item) => item.threadId === threadId)
    if (matchedSession) {
      openExecutionSessionConversation(matchedSession, aggregatedMode ? 'global' : 'home')
      return
    }
    const matchedAggregated = aggregatedThreads?.find((item) => item.thread.id === threadId)
    if (matchedAggregated) {
      if (aggregatedMode) {
        openAggregatedThread(matchedAggregated)
      } else {
        const agentId = resolveConversationThreadAgent(matchedAggregated.thread, knownAgents)?.id
        openFocusedConversationInHome({
          threadId: matchedAggregated.thread.id,
          cwd: matchedAggregated.cwd,
          source: matchedAggregated.source,
          ...(agentId ? { agentId } : {}),
          title: matchedAggregated.thread.title,
        })
      }
      return
    }
    select({ threadId })
  }, [aggregatedMode, aggregatedThreads, executionSessions, knownAgents, openAggregatedThread, threads])
  const isPersonalAssistantHost = Boolean(hasIpc && !compact && !taskScope)
  const isPersonalBriefHost = Boolean(isPersonalAssistantHost && !lockedThread &&
    (embeddedCrux ? embeddedCrux.assistantMode : source === 'work' && !effectiveAgentId))
  const assistant = usePersonalAssistant(isPersonalAssistantHost)
  const currentAdoptedRoute = useMemo(
    () => (target?.threadId ? assistant.snapshot?.adoptedRoutes.find(item => item.threadId === target.threadId) : undefined),
    [assistant.snapshot?.adoptedRoutes, target?.threadId],
  )
  const { assistantAttentionCount, assistantRunningCount, assistantActiveCount } = useMemo(() => {
    const summary = summarizeBotAttention(assistant.snapshot)
    return {
      assistantAttentionCount: summary.attentionCount,
      assistantRunningCount: summary.runningCount,
      assistantActiveCount: summary.attentionCount + summary.runningCount,
    }
  }, [assistant.snapshot])

  function toggleAssistantDrawer(tab?: AssistantDrawerTab): void {
    if (!canInteract()) return
    if (assistantDrawerOpen && (!tab || tab === assistantDrawerTab)) {
      setAssistantDrawerOpen(false)
      requestAnimationFrame(() => assistantDrawerTriggerRef.current?.focus({ preventScroll: true }))
      return
    }
    if (panel.active) hidePanel(false)
    if (tab) setAssistantDrawerTab(tab)
    setAssistantDrawerOpen(true)
  }

  useEscLayer(interactive && assistantDrawerOpen, {
    kind: 'overlay',
    id: `${panelId}:assistant-drawer`,
    onClose: () => {
      setAssistantDrawerOpen(false)
      requestAnimationFrame(() => assistantDrawerTriggerRef.current?.focus({ preventScroll: true }))
    },
    deferWhenInputFocused: true,
  })

  useEffect(() => {
    if (!habitSavedNotice || habitNoticeHover) return
    const timer = window.setTimeout(() => setHabitSavedNotice(null), 5000)
    return () => window.clearTimeout(timer)
  }, [habitNoticeHover, habitSavedNotice])

  const embeddedFilteredThreads = useMemo(() => {
    const raw = threads ?? []
    if (!embeddedCrux) return raw
    if (effectiveAgentId && !activeAgentContext) return []
    const scoped = effectiveAgentId
      ? raw.filter(thread => resolveConversationThreadAgent(thread)?.id === effectiveAgentId)
      : raw.filter(thread => !resolveConversationThreadAgent(thread, knownAgents))
    if (!assistant.pinnedThreadId || activeAgentContext) return scoped
    const pinnedIdx = scoped.findIndex(item => item.id === assistant.pinnedThreadId)
    if (pinnedIdx <= 0) return scoped
    return [scoped[pinnedIdx], ...scoped.slice(0, pinnedIdx), ...scoped.slice(pinnedIdx + 1)]
  }, [activeAgentContext, assistant.pinnedThreadId, effectiveAgentId, embeddedCrux, knownAgents, threads])

  const defaultAdoptObjective = useMemo(() => {
    const lastUser = projection?.messages.filter(m => m.role === 'user').at(-1)?.text.trim()
    if (lastUser) return `围绕「${lastUser.slice(0, 80)}」把当前任务收尾并验证通过，完事通知我`
    if (selectedThreadTitle) return `完成「${selectedThreadTitle}」当前目标并验证通过后停下等我验收`
    return '接着把刚才梳理的最后一步处理并核对清楚，完事停下通知我'
  }, [projection?.messages, selectedThreadTitle])

  const handleAssistantIntent = useCallback(async (intent: PersonalAssistantIntent): Promise<void> => {
    if (intent.kind === 'once_wait') {
      const created = await assistant.createWatch({
        title: intent.title,
        waitEventKind: intent.waitEventKind,
        waitTargetRef: intent.waitTargetRef,
        ttlMinutes: intent.ttlMinutes,
      })
      if (created) {
        composer.setDraft('')
        setDismissedIntentText(null)
        setAssistantDrawerTab('activity')
        if (panel.active) hidePanel(false)
        setAssistantDrawerOpen(true)
      }
      return
    }
    if (intent.kind === 'daily_brief') {
      const updated = await assistant.toggleDailyBrief(intent.enabled)
      if (updated) {
        composer.setDraft('')
        setDismissedIntentText(null)
      }
      return
    }
    if (intent.kind === 'remember_habit' && typeof api.conversationPersonalPreferences === 'function') {
      const id = crypto.randomUUID()
      const res = await api.conversationPersonalPreferences({
        action: 'save',
        workspaceKey: workspaceContext.key,
        id,
        text: intent.text,
        expectedRevision: null,
      })
      if (res.ok && 'preferences' in res.value) {
        const savedItem = res.value.preferences.find(item => item.id === id)
        composer.setDraft('')
        setDismissedIntentText(null)
        if (savedItem) {
          setHabitSavedNotice({ id, revision: savedItem.revision, text: intent.text })
        }
      }
    }
  }, [assistant, composer, panel.active, workspaceContext.key])

  const agentPickerControl = !lockedThread && supportsAgent && !target && !draftRole ? (
    <Dropdown width={300} className="min-w-0 max-w-52" trigger={({ open, toggle }) => (
      <button type="button" className="my-control my-control-ghost inline-flex max-w-full min-w-0 items-center gap-1.5 text-my-xs text-my-primary"
        aria-label="选择对话对象" aria-expanded={open} onClick={toggle}>
        {activeAgentContext ? <AgentAvatar avatarId={activeAgentAvatarId} size={18} /> : <BrandMark size={16} />}
        <span className="min-w-0 truncate font-medium">{activeAgentContext?.name ?? (effectiveAgentId ? '重新选择 Agent' : 'CruxBot')}</span>
        <ChevronDown size={12} className="shrink-0" aria-hidden="true" />
      </button>
    )}>
      {(close) => (
        <div className="flex flex-col gap-0.5 p-1">
          <DropdownHeader>选择对话对象</DropdownHeader>
          <button type="button" onClick={() => { selectChatAgent(null); setAssignedOverride(undefined); close() }}
            className="flex min-h-8 w-full items-center gap-2 rounded-my-base px-2.5 py-1.5 text-left text-my-sm text-my-secondary hover:bg-my-layer-1-hover hover:text-my-primary">
            <BrandMark size={16} />
            <span className="min-w-0 flex-1 truncate">CruxBot（通用自由对话）</span>
            {!effectiveAgentId && <Check size={14} className="shrink-0 text-my-icon-accent" />}
          </button>
          {chatEligibleAgents.length > 0 && <div className="my-menu-divider" role="separator" />}
          {chatEligibleAgents.length > 0 && <DropdownHeader>空间 Agent（自动注入指令与技能）</DropdownHeader>}
          {chatEligibleAgents.map(({ agent, spaceName }) => {
            const selected = activeAgentContext?.id === agent.id
            return (
              <button key={agent.id} type="button" onClick={() => { selectChatAgent(agent.id); setAssignedOverride(undefined); close() }}
                className="flex min-h-9 w-full items-center gap-2 rounded-my-base px-2.5 py-1.5 text-left text-my-sm text-my-secondary hover:bg-my-layer-1-hover hover:text-my-primary">
                <AgentAvatar avatarId={agent.avatarId} size={20} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-my-primary">{agent.name}</span>
                  <span className="block truncate text-my-2xs text-my-tertiary">{spaceName} · {agent.skillIds.length} 项技能</span>
                </span>
                {selected && <Check size={14} className="shrink-0 text-my-icon-accent" />}
              </button>
            )
          })}
          {chatEligibleAgents.length === 0 && (
            <p className="px-2.5 py-1.5 text-my-xs text-my-tertiary">尚未创建空间 Agent，可前往工作台创建专属岗位。</p>
          )}
        </div>
      )}
    </Dropdown>
  ) : null

  const directoryChoices = projectChoices(appRoot, recentProjects)
  const workdirControl = (source === 'work' || source === 'code') && !taskScope && !compact && !target ? (
    <Dropdown width={300} className="min-w-0 max-w-48" trigger={({ open, toggle }) => (
      <button type="button" className="my-control my-control-ghost inline-flex max-w-full min-w-0 items-center gap-1.5 text-my-xs text-my-secondary hover:text-my-primary"
        aria-label="选择工作目录" aria-expanded={open} onClick={toggle}
        {...guideAnchorProps(GUIDE_ANCHORS.chatWorkdir)}>
        <FolderOpen size={13} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{code ? projectNameFromPath(root) : '默认托管目录'}</span>
        <ChevronDown size={12} className="shrink-0" aria-hidden="true" />
      </button>
    )}>
      {(close) => (
        <div className="flex flex-col gap-0.5 p-1">
          <DropdownHeader>新建对话工作目录</DropdownHeader>
          <button type="button" onClick={() => {
            close()
            if (code) openNewChatInDirectory('default')
          }}
            className="flex min-h-8 w-full items-center gap-2 rounded-my-base px-2.5 py-1.5 text-left text-my-sm text-my-secondary hover:bg-my-layer-1-hover hover:text-my-primary">
            <FolderOpen size={14} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate">默认托管目录（无仓库门槛）</span>
            {!code && <Check size={14} className="shrink-0 text-my-icon-accent" />}
          </button>
          {directoryChoices.map((path) => {
            const selected = code && projectRootKey(path) === projectRootKey(root)
            return (
              <button key={projectRootKey(path)} type="button" disabled={!canOpenLocalProject}
                onClick={() => {
                  close()
                  if (!selected) void openLocalDirectoryForNewChat(path)
                }}
                className="flex min-h-8 w-full items-center gap-2 rounded-my-base px-2.5 py-1.5 text-left text-my-sm text-my-secondary hover:bg-my-layer-1-hover hover:text-my-primary disabled:text-my-disabled">
                <FolderOpen size={14} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate" title={path}>{projectNameFromPath(path)}</span>
                {selected && <Check size={14} className="shrink-0 text-my-icon-accent" />}
              </button>
            )
          })}
          <div className="my-menu-divider" role="separator" />
          <button type="button" disabled={!canOpenLocalProject}
            onClick={() => {
              close()
              void openLocalDirectoryForNewChat()
            }}
            className="flex min-h-8 w-full items-center gap-2 rounded-my-base px-2.5 py-1.5 text-left text-my-sm text-my-secondary hover:bg-my-layer-1-hover hover:text-my-primary disabled:text-my-disabled">
            <FolderOpen size={14} className="shrink-0" />
            <span>选择本机目录…</span>
          </button>
        </div>
      )}
    </Dropdown>
  ) : null
  const currentCleanup = sideCleanup?.owner === panelKey ? sideCleanup : pendingSideCleanup(sideCleanupKey)
  const chatLinks = useMemo(() => (
    fileLinks || openArtifact.artifactLinkHandler
      ? { ...(fileLinks ?? {}), ...(openArtifact.artifactLinkHandler ? { artifact: openArtifact.artifactLinkHandler } : {}) }
      : null
  ), [fileLinks, openArtifact.artifactLinkHandler])

  const translationThreadId = projection?.thread.id
  const translationScope = useMemo(
    () => (translationThreadId ? { cwd: root, threadId: translationThreadId, task } : undefined),
    [root, translationThreadId, task],
  )

  const retainedManagement = useRetainedValue(management)

  useEffect(() => {
    if (!editRerunDialog) return
    if (editRerunDialog.threadId !== projection?.thread.id || activeRun) {
      setEditRerunDialog(undefined)
    }
  }, [activeRun, editRerunDialog, projection?.thread.id])

  const inlineMessageEdit: InlineMessageEditState | null = (() => {
    if (!editRerunDialog || !projection || editRerunDialog.threadId !== projection.thread.id || activeRun) return null
    const canWorktree = Boolean(
      supportsPersonalModes
      && !task
      && projectAvailable
      && (
        Boolean(projection.thread.worktreePath)
        || projection.checkpoints.length === 0
        || projection.checkpoints.some(item => item.status === 'captured' && Boolean(item.headRef))
      ),
    )
    const targetModel = selectedModel ?? {
      instanceId: projection.thread.modelSelection.instanceId,
      id: projection.thread.modelSelection.model,
      displayName: projection.thread.modelSelection.model,
      options: projection.thread.modelSelection.options,
    }
    return {
      messageId: editRerunDialog.messageId,
      text: editRerunDialog.text,
      pending: editRerunDialog.pending,
      error: editRerunDialog.error,
      canWorktree,
      workspaceMode: canWorktree ? editRerunDialog.workspaceMode : 'shared',
      onTextChange: text => setEditRerunDialog(current => current ? { ...current, text, error: undefined } : undefined),
      onWorkspaceModeChange: workspaceMode => setEditRerunDialog(current => current ? { ...current, workspaceMode, error: undefined } : undefined),
      onCancel: () => {
        if (!editRerunDialog.pending) setEditRerunDialog(undefined)
      },
      onSubmit: () => {
        if (editRerunDialog.pending || !editRerunDialog.text.trim() || !targetModel || targetRef.current?.threadId !== editRerunDialog.threadId) return
        const snapshotDialog = editRerunDialog
        const targetThreadId = crypto.randomUUID()
        const selection = {
          instanceId: targetModel.instanceId,
          model: targetModel.id,
          ...(targetModel.options?.length ? { options: [...targetModel.options] } : {}),
        }
        setEditRerunDialog(current => current ? { ...current, pending: true, error: undefined } : undefined)
        void controller.forkThread({
          targetThreadId,
          sourcePoint: { type: 'run', runId: snapshotDialog.targetRunId, boundary: 'before' },
          workspaceMode: canWorktree ? snapshotDialog.workspaceMode : 'shared',
          selection,
        }).then(async forkResult => {
          if (!mounted.current) return
          if (!forkResult.ok) {
            setEditRerunDialog(current => current ? { ...current, pending: false, error: forkResult.reason } : undefined)
            return
          }
          const childThreadId = forkResult.receipt.childThreadId ?? targetThreadId
          const dispatchResult = await applyConversationCommand(root, {
            type: 'message.dispatch',
            threadId: childThreadId,
            commandId: crypto.randomUUID(),
            messageId: crypto.randomUUID(),
            text: snapshotDialog.text,
            ...selection,
          }, task)
          if (!mounted.current) return
          setEditRerunDialog(undefined)
          setListRevision(value => value + 1)
          select({ threadId: childThreadId })
          if (!dispatchResult.ok) {
            updateComposerDraft(composerDraftKey(root, childThreadId, draftScopeKey), draft => ({
              ...draft,
              text: snapshotDialog.text,
            }))
            setControlFailure(dispatchResult)
          }
        })
      },
    }
  })()

  useEscLayer(Boolean(inlineMessageEdit), {
    kind: 'modal',
    id: `inline-edit-${visibleThreadId}`,
    onClose: () => {
      if (!editRerunDialog?.pending) setEditRerunDialog(undefined)
    },
  })

  const isChassisUnavailable = !hasIpc || Boolean(read?.error)
  const composerDraftInMemory = useComposerDraftInMemory(composer.draftKey)
  const returningToDraft = useApp(state => state.modelSettingsReturn?.draftKey === composer.draftKey)
  const keepProjection = !interactive && (returningToDraft || composerDraftInMemory || submitting || outcomeUnknown)
  useEffect(() => {
    if (keepProjection) return retainConversationProjection(controller.scope)
  }, [controller.scope, keepProjection])
  const [preferencesOpen, setPreferencesOpen] = useState(false)
  const preferenceNotice = usePersonalPreferenceNotice(writable && source === 'work' && !taskScope && !activeAgentContext && !selectedThreadAgent)
  const hasSidebarItems = aggregatedMode ? sidebarAggregatedItems.length > 0 : (threads?.length ?? 0) > 0
  const listCascadeSuppressed = shouldSuppressDaemonCascadeError(daemonHealth, listError)
  const listMatchesMainReadError = (() => {
    if (!listError || !read?.error) return false
    const left = summarizeFeedbackMessage(listError)
    const right = summarizeFeedbackMessage(read.error)
    if (left.summary && right.summary && left.summary === right.summary) return true
    return normalizeFeedbackDiagnostic(listError).trim() === normalizeFeedbackDiagnostic(read.error).trim()
  })()
  const activeSidebarListError = Boolean(listError) && !listCascadeSuppressed && !listMatchesMainReadError
  const activeBackgroundManageError = !management && Boolean(managementError) && !shouldSuppressDaemonCascadeError(daemonHealth, managementError)
  const canSwitchRuntime = Boolean(
    writable
    && projection
    && !archivedThread
    && !assignedDraft
    && !task
    && supportsPersonalModes
    && (!linkedSession || (linkedSession.workspace.isolation !== 'readonly' && linkedSession.intent === 'implement'))
    && projection.relations.parent?.access !== 'read-only'
    && !activeRun
    && !(projection.queuePaused && projection.queuedRuns.length > 0)
    && !hasBlockingRuntimeRequest(projection.runtimeRequests),
  )
  const sessionMachine = deriveThreadSessionMachine({
    projection,
    loadingThread,
    readError: Boolean(read?.error),
    hasTarget: Boolean(target),
    submitting,
    isResuming,
    resumingStartedAt,
    canSwitchRuntime,
    pendingRun,
    activeRun,
    runningProvider,
    pendingRunStartedAt: runStartIso(pendingRun) ?? undefined,
    resumableRunId,
    canResume,
    canSteer: canSteer && activeRun?.modelSelection.model === selectedModel?.id,
    hasSendableDraft: composer.hasSendableContent,
    controlFailure,
  })
  const composerDockedNotice: ComposerDockedNotice | null = deriveThreadDockedNotice({
    hasIpc,
    readError: read?.error,
    suppressReadError: Boolean(read?.error && shouldSuppressDaemonCascadeError(daemonHealth, read.error)),
    composerDraftInMemory,
    composerHasDraftContent: composerDraftInMemory ? hasComposerDraftContent(readComposerDraft(composer.draftKey)) : false,
    controlFailure,
    suppressControlFailure: Boolean(controlFailure && shouldSuppressDaemonCascadeError(daemonHealth, controlFailure.reason)),
    pendingControlCheck: Boolean(controlFailure?.commandId && controller.pendingCommands.has(controlFailure.commandId)),
    selectedModel,
    projection,
    sideChatFailure: sideChat.failure,
    sideChatPending: sideChat.pending,
    sideInputFailure,
    panelKey,
    currentCleanup,
    usageLimitRecovery,
    usageLimitRemainingSeconds,
    usageLimitActionPending,
    runModel,
    latestRun: run,
    failedRunIssue,
    dismissedFailedRunId,
    recoveringRunId,
    activeBackgroundManageError,
    pendingChange,
    cleanupPending,
    managementError,
    activeSidebarListError,
    hasSidebarItems,
    listError,
    hasTarget: Boolean(target),
    acpSelection,
    writable,
    onReload: reload,
    onOpenMachines: () => useApp.getState().setPage('machines'),
    onCheckControlCommand: (commandId) => applyControl(controller.checkCommand(commandId)),
    onDismissControlFailure: () => setControlFailure(undefined),
    onCheckSideChat: () => void sideChat.check(),
    onClearSideChatFailure: sideChat.clearFailure,
    onDismissSideInputFailure: () => setSideInputFailure(undefined),
    onCheckSideCleanup: (threadId, commandId) => void settleSideCleanup(threadId, commandId, true),
    onRetryUsageLimitNow: handleRetryUsageLimitRecoveryNow,
    onCancelUsageLimit: handleCancelUsageLimitRecovery,
    onFailedRunAction: handleFailedRunAction,
    onDismissFailedRun: (runId) => setDismissedFailedRunId(runId),
    onRefreshThreadList: refreshThreadList,
    onRetryThreadChange: () => {
      if (pendingChange) void applyThreadChange(pendingChange.command, pendingChange.cwd ?? root)
    },
    onClearPendingChange: clearPendingChangeState,
    onRetryList: () => setListRevision((value) => value + 1),
    onDismissListError: () => setListError(''),
  })

  const pendingRuntimeRequests = sessionMachine.pendingRuntimeRequests
  const pendingRuntimeRequestCount = pendingRuntimeRequests.length
  const hasPendingRuntimeRequest = pendingRuntimeRequestCount > 0
  const fullscreenConversationTitle = selectedThreadTitle ?? taskScope?.title ?? (target ? '当前对话' : draftRole?.name ?? '新建对话')
  const openSideChatFromPanel = writable && projection && !archivedThread && !sideChat.pending && !sideChat.failure?.uncertain
    ? () => {
        setSideInputFailure(undefined)
        void sideChat.open()
      }
    : undefined
  const togglePanelFullscreen = (): void => {
    setPanelExpanded((value) => {
      const next = !value
      if (next) {
        setFullscreenTab('panel')
        setFloatingDockMode('compact')
      }
      return next
    })
    activeArtifactHandle?.fitCanvas()
  }
  const canRenderRightPanel = Boolean(interactive && !read?.error && hostThreadId && projection?.thread.id === hostThreadId)
  const showFullscreenChrome = expandedActive && canRenderRightPanel
  const showFloatingComposer = showFullscreenChrome && fullscreenTab === 'panel'
  const hasUnrelatedComposerDraft = !isArtifactCommentsQuoted && Boolean(
    composer.draft.trim() || composer.attachments.length > 0 || composer.references.length > 0
  )
  const handleSendArtifactCommentsDirectly = useCallback((): void => {
    if (!writable || !selectedModel || Boolean(read?.error) || !activeArtifactSurface) return
    const nextRef = buildActiveArtifactCommentsRef()
    if (!nextRef) return
    const current = readComposerDraft(composer.draftKey)
    const hasOtherDraft = !isArtifactCommentsQuoted && Boolean(
      current.text.trim() || current.attachments.length > 0 || current.references.length > 0
    )
    updateComposerDraft(composer.draftKey, (draft) => {
      const idx = draft.references.findIndex((item) => item.id === nextRef.id)
      if (idx >= 0) {
        const nextRefs = [...draft.references]
        nextRefs[idx] = nextRef
        return { ...draft, references: nextRefs }
      }
      return { ...draft, references: [...draft.references, nextRef] }
    })
    if (hasOtherDraft) {
      setFloatingDockMode((mode) => (mode === 'minimized' ? 'compact' : mode))
      focusComposerStable()
      return
    }
    const items = activeArtifactPendingComments ?? []
    submittedArtifactCommentsRef.current = [{
      surfaceId: activeArtifactSurface.id,
      threadIds: items.map((item) => item.id),
    }]
    void composer.send(selectedModel)
  }, [
    activeArtifactPendingComments,
    activeArtifactSurface,
    buildActiveArtifactCommentsRef,
    composer,
    focusComposerStable,
    isArtifactCommentsQuoted,
    read?.error,
    selectedModel,
    writable,
  ])
  const pendingCommentCount = activeArtifactHandle?.pendingComments.length ?? 0
  const annotationBarNode = activeArtifactHandle && (activeArtifactHandle.commentMode || pendingCommentCount > 0) ? (
    <div
      className="conversation-annotation-bar"
      data-quoted={isArtifactCommentsQuoted ? 'true' : undefined}
      role="region"
      aria-label="画布批注控制条"
    >
      <span className="conversation-annotation-bar-status">
        <span className="conversation-annotation-bar-dot" aria-hidden="true" />
        <span>
          {pendingCommentCount === 0 ? (
            '批注模式 · 点击画布元素或拖拽框选添加'
          ) : isArtifactCommentsQuoted ? (
            <>已引用 <strong>{pendingCommentCount}</strong> 条画布批注，将随本次输入一并发送</>
          ) : activeArtifactHandle.commentMode ? (
            <>批注模式 · <strong>{pendingCommentCount}</strong> 条待处理批注</>
          ) : (
            <>画布有 <strong>{pendingCommentCount}</strong> 条待处理批注</>
          )}
        </span>
      </span>
      <div className="conversation-annotation-bar-actions">
        {pendingCommentCount > 0 && (
          <Button
            size="sm"
            variant={isArtifactCommentsQuoted ? 'ghost' : 'soft'}
            aria-pressed={isArtifactCommentsQuoted}
            disabled={!writable || Boolean(read?.error)}
            title={isArtifactCommentsQuoted
              ? '仅从本次输入中移除引用，不删除画布上的批注'
              : `将这 ${pendingCommentCount} 条画布批注带入输入框补充说明（移除引用不会删除画布批注）`}
            onClick={handleToggleArtifactCommentsQuote}
          >
            {isArtifactCommentsQuoted ? '取消引用' : '引用到输入'}
          </Button>
        )}
        {pendingCommentCount > 0 && !isArtifactCommentsQuoted && !hasUnrelatedComposerDraft && (
          <Button
            size="sm"
            variant="primary"
            disabled={!writable || !selectedModel || Boolean(read?.error)}
            title="直接将这批画布批注发送给 crux 处理"
            onClick={handleSendArtifactCommentsDirectly}
          >
            直接发送
          </Button>
        )}
        {activeArtifactHandle.commentMode && (
          <button
            type="button"
            className="my-icon-control"
            title="退出批注模式 (Esc)"
            aria-label="退出批注模式 (Esc)"
            onClick={() => activeArtifactHandle.setCommentMode(false)}
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  ) : undefined
  const activeViewportInsets: OpenArtifactViewportInsets = panel.active?.kind === 'artifact'
    ? (artifactInsetsBySurface[panel.active.id] ?? { left: 0, right: 0 })
    : { left: 0, right: 0 }
  const timelineWorking = sessionMachine.timelineWorking
  const isTimelineWorking = timelineWorking.working
  const workingLabelText = timelineWorking.label
  const workingStartedAtIso = timelineWorking.startedAt
  const activeRunHasVisibleActivity = selectActiveRunHasVisibleActivity({
    runId: pendingRun?.id,
    turnItems: projection?.turnItems,
    messages: projection?.messages,
  })
  const floatingRuntimeRequestsNode = projection && hasPendingRuntimeRequest ? (
    <>
      <ChildThreadApprovals
        cwd={root}
        relations={projection.relations}
        task={task}
        disabled={!writable}
        onOpenRelatedThread={openRelatedThread}
        onResponded={reload}
      />
      <ConversationRuntimeRequests
        controller={controller}
        requests={projection.runtimeRequests}
        disabled={!writable}
        cwd={root}
        threadId={projection.thread.id}
        task={task}
        runtimeMode={supportsPersonalModes ? effectiveRuntimeMode : undefined}
        canUpgradeRuntimeMode={supportsPersonalModes && !acpSelection}
      />
    </>
  ) : undefined
  const queueTray = <ConversationQueue controller={controller} queued={queued} queuePaused={Boolean(projection?.queuePaused)}
    activeRunId={activeRun?.id ?? null} canSteer={canSteer} disabled={!writable || !projection || Boolean(read?.error)}
    canEdit={!controlFailure?.uncertain}
    onWithdrawn={text => {
      if (!canInteract() || targetRef.current?.threadId !== visibleThreadId) return
      updateComposerDraft(composer.draftKey, draft =>
        draft.state.phase === 'idle' && !hasComposerDraftContent(draft) && !draft.workTask && !draft.codeTask
          ? { ...draft, text: userMessageText(text) } : draft)
    }} />
  const collaborationAvailable = Boolean(writable && api.modelCollaboration && supportsPersonalModes && !lockedThread &&
    !compact && !assignedDraft && !read?.error && !projection?.relations.parent)
  const collaborationOwner = JSON.stringify([readScopeKey, rootKey, hostThreadId, composer.draftKey])
  useEffect(() => {
    if (collaboration && (!collaborationAvailable || collaboration.owner !== collaborationOwner)) setCollaboration(undefined)
  }, [collaboration, collaborationAvailable, collaborationOwner])
  const openCollaboration = (goal: string, selected?: ComposerModel, origin?: CollaborationSource): void => {
    if (!canInteract() || !collaborationAvailable) return
    const pick = selected ?? selectedModel
    const instance = catalog.instances.find(candidate => candidate.instanceId === pick?.instanceId)
    const rows = instance?.read?.status === 'ready' ? instance.read.descriptor.models.filter(row => row.id === pick?.id) : []
    const configured = isCollaborationApi(pick?.instanceId)
    const initialModel = pick && (configured || rows.length === 1) ? {
      instanceId: pick.instanceId, modelId: pick.id, providerId: configured ? pick.instanceId.slice(4) : rows[0].providerId,
      ...(pick.options?.length ? { options: pick.options.map(option => ({ id: option.id, value: option.value })) } : {}),
    } : undefined
    setCollaboration({ owner: collaborationOwner, goal, source: origin, initialModel })
  }
  const collaborationRef = useRef({ openCollaboration, projection, source, activeRun })
  collaborationRef.current = { openCollaboration, projection, source, activeRun }
  const collaborateFromReply = useCallback((messageId: string, text: string, runId: string, kind?: 'message') => {
    const current = collaborationRef.current
    const threadId = current.projection?.thread.id
    if (!threadId || current.activeRun) return
    current.openCollaboration('按选定方案实施，并核对验收条件。', undefined, {
      threadId, messageId, text, runId, kind, managed: current.source === 'work' ? true : undefined
    })
  }, [])
  // A stale projection may briefly coexist with a new task or a pending follow-up.
  const resultRunId = linkedSession?.turnDelivery?.runId
  const lockedSessionSettled = Boolean(
    lockedThread
    && projection?.thread.id === lockedThread.threadId
    && !pendingRun
    && !isTimelineWorking
    && !read?.error
    && (!resultRunId || projection.runs.at(-1)?.id === resultRunId),
  )
  const taskResult = lockedSessionSettled ? lockedThread?.taskResult : undefined
  const composerDock = lockedSessionSettled ? lockedThread?.composerDock : undefined
  const showComposerDock = Boolean(!showFloatingComposer && composerDock)
  const composerDockEntry = useMemo(
    () => (showComposerDock && lockedThread && composerDock
      ? { threadId: lockedThread.threadId, node: composerDock }
      : undefined),
    [composerDock, lockedThread, showComposerDock],
  )
  const retainedComposerDockEntry = useRetainedValue(composerDockEntry)
  const resolvedLockedHeaderTrailing = lockedThread?.renderHeaderTrailingStatus
    ? lockedThread.renderHeaderTrailingStatus({
        dockedErrorVisible: composerDockedNotice?.tone === 'error',
        canRestoreDismissedError: Boolean(run && failedRunIssue && dismissedFailedRunId === run.id),
        onRestoreDismissedError: () => setDismissedFailedRunId(null),
      })
    : lockedThread?.headerTrailingActions
  const scopedComposerDock = retainedComposerDockEntry && retainedComposerDockEntry.threadId === lockedThread?.threadId
    ? retainedComposerDockEntry.node
    : undefined

  const contextControl = projection ? <ConversationActivityControls controller={controller} projection={projection} disabled={!writable}
    compactAvailable={descriptor?.actions.compact.state === 'verified' ||
      (instance?.driverKind === 'codex' || !instance && instanceId === 'codex') && descriptor?.actions.compact.state !== 'unsupported'}
    comparisonModels={comparisonModels} onLoadComparisonModels={loadComparisonModels}
    onCompareModels={sideChat.compare}
    onOpenRequests={canRenderRightPanel ? () => panel.open(conversationRequestsSurface()) : undefined} /> : undefined

  const composerNode = taskScope?.canSend === false ? <div className="my-conversation-column acp-composer-region">
    {queueTray}
    <p className="my-item-description">{taskScope.reason ?? '当前任务会话仅供阅读。'}</p>
  </div> : <ConversationComposer
    interactive={writable && !read?.error} send={composer} model={selectedModel}
    catalog={assignedDraft ? { ...catalog, models: catalog.models.filter(model => model.instanceId === assignedModel?.instanceId && model.id === assignedModel.id) } : catalog}
    root={root}
    spaceSkills={spaceComposerSkills}
    placeholder={isPersonalBriefHost && !activeAgentContext && draftIsEmpty ? (hoveredSuggestionPrompt ?? undefined) : undefined}
    dockedNotice={composerDockedNotice}
    topDock={scopedComposerDock}
    topDockVisible={Boolean(lockedThread && showComposerDock)}
    topDockKey={lockedThread?.threadId}
    queueTray={queueTray}
    footerTray={showFloatingComposer ? undefined : (
      <ComposerTelemetryBar
        root={root}
        source={source}
        projection={projection}
        activeProvider={instance?.driverKind ?? selectedModel?.instanceId}
        hideDirectory={isCompactExecutionStage}
        contextControl={contextControl}
      />
    )}
    collapsed={Boolean(inlineMessageEdit)}
    quietDisabled={isChassisUnavailable}
    suppressModelStatusHint={isChassisUnavailable}
    onOpenModelSettings={aggregatedMode ? () => useApp.getState().openModelSettingsFromChat(composer.draftKey, code, modelSettingsOwner(code)) : undefined}
    onCurrentModelSelected={() => { if (primaryModel) composer.setModel(primaryModel) }}
    onModelChange={next => {
      if (!assignedDraft) {
        composer.setModel(next)
        // 空闲已有会话选模后即时同步到线程真源（不销毁 native_bindings），
        // 确保后续发送、任务快捷追问与重开会话读取完全一致的模型真源。
        if (
          next
          && projection
          && canSwitchRuntime
          && !unavailableModelReason(catalog, next)
          && (
            next.instanceId !== projection.thread.modelSelection.instanceId
            || next.id !== projection.thread.modelSelection.model
            || JSON.stringify(next.options ?? []) !== JSON.stringify(projection.thread.modelSelection.options ?? [])
          )
        ) {
          void controller.switchProvider({
            instanceId: next.instanceId,
            model: next.id,
            ...(next.options?.length ? { options: next.options.map(option => ({ id: option.id, value: option.value })) } : {}),
          })
        }
      } else if (assignedKey && next && next.instanceId === assignedModel?.instanceId && next.id === assignedModel.id) {
        setAssignedOverride({ key: assignedKey, model: next })
      }
    }} lockedInstanceId={canSwitchRuntime ? undefined : (instanceId ?? assignedInstanceId)}
    running={Boolean(activeRun)} activeRunId={activeRun?.id ?? null}
    canStop={Boolean(activeRun) && descriptor?.actions.cancel.state !== 'unsupported'}
    onStop={() => { if (activeRun) applyControl(stop(activeRun.id)) }}
    onForceStop={activeRun ? () => handleForceStop(activeRun.id) : undefined}
    forceStopping={isForceStopping}
    stopUnconfirmed={Boolean(activeRun?.lifecycle?.stopRequested)}
    canResume={canResume} resuming={isResuming} resumeLabel={resumeLabel}
    onResume={resumableRunId !== null ? handleResume : undefined}
    queuePaused={Boolean(projection?.queuePaused)}
    canSteer={canSteer && activeRun?.modelSelection.model === selectedModel?.id}
    leadingControls={projection && !archivedThread && <button type="button" className="my-icon-control"
      aria-label="开启侧聊" title="开启侧聊" disabled={!writable || sideChat.pending || sideChat.failure?.uncertain}
      onClick={() => { setSideInputFailure(undefined); void sideChat.open() }}><MessageSquarePlus size={16} aria-hidden="true" /></button>}
    contextControl={showFloatingComposer ? contextControl : undefined}
    taskSection={code ? codeTask.taskSection : source === 'work' ? {
      label: workTask.linkedTask ? `查看关联任务 · ${workTask.linkedTask.title}` : '当前会话',
      ...(workTask.linkedTask ? { onView: () => workTask.view() } : { actions: [
        { label: '关联已有团队任务…', icon: 'link', onSelect: () => workTask.open('bind'), disabledReason: workTask.linkedReason ?? workTask.bindReason },
        { label: '从此对话创建任务…', icon: 'create', onSelect: () => workTask.open('create'), disabledReason: workTask.linkedReason ?? workTask.createReason },
        { label: '个人习惯…', icon: 'preferences', onSelect: () => setPreferencesOpen(true),
          description: preferenceNotice?.count ? `发送时带上 ${preferenceNotice.count} 条已启用的习惯` : '查看和管理本机保存的个人习惯' },
        ...(workTask.pendingTitle ? [{
          label: `取消待关联 · ${workTask.pendingTitle}`, icon: 'link' as const, onSelect: workTask.clearPending, disabledReason: workTask.bindReason,
        }] : workTask.needsReselection ? [{
          label: '清除原预选', icon: 'link' as const, onSelect: workTask.clearPending,
          description: '团队授权或原任务有变化，需重新选择。',
        }] : []),
      ] }),
    } : undefined}
    disabledReason={target && !projection && !read?.error ? '正在读取原会话…' : assignedIssue ?? primaryIssue ?? acpPlanIssue}
    editorRef={composerRef} previousPrompt={previousPrompt?.text}
    promptHistoryMessages={projection?.messages}
    promptSuggestion={projection && !archivedThread && !read?.error ? deriveNextPromptSuggestion({
      threadId: projection.thread.id,
      runs: projection.runs,
      turnItems: projection.turnItems,
    }) : null}
    projectPaths={code && projectAvailable && projection ? { cwd: root, threadId: projection.thread.id, task } : undefined}
    artifactBanner={artifactBanner}
    mentionableThreads={embeddedFilteredThreads.filter(thread => thread.id !== visibleThreadId)
      .map(({ id, title }) => ({ id, title }))}
    runtimeMode={supportsPersonalModes ? effectiveRuntimeMode : undefined}
    interactionMode={supportsPersonalModes ? effectiveInteractionMode : undefined}
    onRuntimeModeChange={supportsPersonalModes && !acpSelection ? (next) => {
      if (projection) applyControl(controller.setRuntimeMode(next))
      else setDraftRuntimeMode(next)
    } : undefined}
    onInteractionModeChange={supportsPersonalModes && (!acpSelection || effectiveInteractionMode === 'plan') ? (next) => {
      if (projection) applyControl(controller.setInteractionMode(next))
      else setDraftInteractionMode(next)
    } : undefined}
    modesDisabled={!writable || Boolean(read?.error)}
    onCollaborate={collaborationAvailable ? openCollaboration : undefined}
    multiModel={!target && !taskScope && !assignedDraft && writable ? {
      selectedModels: multiModel.selectedModels,
      sending: multiModel.sending,
      issue: multiModel.issue,
      onToggleModel: multiModel.toggleModel,
      onClear: multiModel.clearSelection,
      onDismissIssue: multiModel.dismissIssue,
      onSend: multiModel.sendToSelected,
    } : undefined}
  />

  const timelineHandlersRef = useRef({
    canInteract,
    openPanel,
    openProjectFile,
    sideChat,
    projection,
    run,
    handleRetryFailedRun,
    composer,
    focusComposer,
    openRelatedThread,
    openParentThread: (parentThreadId: string) => {
      const matched = sidebarAggregatedItems.find(item => item.thread.id === parentThreadId)
      if (matched) openAggregatedThread(matched)
      else select({ threadId: parentThreadId })
    },
  })
  timelineHandlersRef.current = {
    canInteract,
    openPanel,
    openProjectFile,
    sideChat,
    projection,
    run,
    handleRetryFailedRun,
    composer,
    focusComposer,
    openRelatedThread,
    openParentThread: (parentThreadId: string) => {
      const matched = sidebarAggregatedItems.find(item => item.thread.id === parentThreadId)
      if (matched) openAggregatedThread(matched)
      else select({ threadId: parentThreadId })
    },
  }
  const closeMatchingFileTabs = useCallback((candidatePaths: readonly (string | undefined)[]): void => {
    const normalized = candidatePaths
      .filter((item): item is string => Boolean(item))
      .map((item) => item.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').trim())
      .filter(Boolean)
    if (normalized.length === 0) return
    const latestPanel = panelRef.current
    for (const existingSurface of latestPanel.state.surfaces) {
      if (existingSurface.kind !== 'file') continue
      const existingPath = existingSurface.path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').trim()
      if (normalized.some((targetPath) => existingPath === targetPath || existingPath.endsWith(`/${targetPath}`) || targetPath.endsWith(`/${existingPath}`))) {
        latestPanel.close(existingSurface.id)
      }
    }
  }, [])
  const openFullChangesDiff = useCallback((options?: {
    readonly scope?: 'turn' | 'workspace' | 'branch'
    readonly runId?: string
    readonly focusPath?: string
    readonly repoPath?: string
    readonly focusStop?: RouteStopId
  }) => {
    if (!canInteract()) return
    setAssistantDrawerOpen(false)
    setDiffModalSurface(null)
    closeMatchingFileTabs([options?.focusPath])
    openPanel(conversationChangesSurface({
      ...options,
      viewMode: 'diff',
      inspectCode: true,
    }))
  }, [canInteract, closeMatchingFileTabs, openPanel])
  const stableOpenTurnDiff = useCallback((runId: string, filePath?: string) => {
    const cur = timelineHandlersRef.current
    if (!cur.canInteract()) return
    if (document.activeElement instanceof HTMLElement && !document.activeElement.closest('.conversation-right-surface')) {
      panelReturnFocus.current = document.activeElement
    }
    setAssistantDrawerOpen(false)
    setDiffModalSurface(null)
    const runFiles = cur.projection
      ? (changedFilesLookupRef.current(cur.projection.turnItems ?? [], cur.projection.runs).get(runId) ?? []).map((item) => item.path)
      : []
    closeMatchingFileTabs([filePath, ...runFiles])
    cur.openPanel(conversationChangesSurface({
      scope: 'turn',
      runId,
      focusPath: filePath,
      viewMode: 'diff',
      inspectCode: true,
    }))
  }, [closeMatchingFileTabs])
  const stableOpenChangedFile = useCallback((path: string) => {
    timelineHandlersRef.current.openProjectFile({ path })
  }, [])
  const stableSideChatQuote = useCallback((citation: { readonly text: string }) => {
    setSideInputFailure(undefined)
    const quoted = citation.text.split(/\r?\n/u).map((line) => `> ${line}`).join('\n')
    void timelineHandlersRef.current.sideChat.open({ text: `${quoted}\n\n请进一步说明或分析上述内容。` })
  }, [])
  const stableForkFromRun = useCallback((runId: string) => {
    const curProj = timelineHandlersRef.current.projection
    if (!curProj) return
    const targetRun = curProj.runs.find(item => item.id === runId)
    const hasCheckpoint = curProj.checkpoints.some(
      item => item.runId === runId && item.phase === 'after' && item.status === 'captured',
    )
    const initialGitCapable = curProj.checkpoints.some(
      item => item.status === 'captured' && Boolean(item.headRef),
    ) || Boolean(curProj.thread.worktreePath)
    setForkModal({
      request: {
        threadId: curProj.thread.id,
        parentTitle: curProj.thread.title,
        runId,
        ordinal: targetRun?.ordinal ?? 1,
        hasCheckpoint,
        initialGitCapable,
      },
      pending: false,
    })
  }, [])
  const stableOpenParentThread = useCallback((parentThreadId: string) => {
    timelineHandlersRef.current.openParentThread(parentThreadId)
  }, [])
  const handleSubmitForkModal = (payload: ForkThreadSubmitPayload): void => {
    if (!forkModal || forkModal.pending || targetRef.current?.threadId !== forkModal.request.threadId) return
    const snapshotModal = forkModal
    const targetThreadId = crypto.randomUUID()
    setForkModal(current => current ? { ...current, pending: true, error: undefined } : undefined)
    void controller.forkThread({
      targetThreadId,
      sourcePoint: { type: 'run', runId: snapshotModal.request.runId, boundary: 'after' },
      workspaceMode: payload.workspaceMode,
      title: payload.title,
      ...(payload.model ? {
        selection: {
          instanceId: payload.model.instanceId,
          model: payload.model.id,
          ...(payload.model.options?.length ? { options: [...payload.model.options] } : {}),
        },
      } : {}),
    }).then(result => {
      if (!mounted.current) return
      if (result.ok) {
        const childId = result.receipt.childThreadId ?? targetThreadId
        setForkModal(undefined)
        setListRevision(value => value + 1)
        select({ threadId: childId })
      } else {
        setForkModal(current => current ? { ...current, pending: false, error: result.reason } : undefined)
      }
    })
  }
  const stableEditAndRerun = useCallback((message: { readonly id: string; readonly runId?: string | null; readonly text: string }) => {
    const curProj = timelineHandlersRef.current.projection
    if (!curProj || !message.runId) return
    setEditRerunDialog({
      threadId: curProj.thread.id,
      targetRunId: message.runId,
      messageId: message.id,
      text: message.text,
      workspaceMode: 'shared',
      pending: false,
    })
  }, [])
  const stableRetryFailedMessage = useCallback(() => {
    const cur = timelineHandlersRef.current
    if (cur.run) void cur.handleRetryFailedRun(cur.run.id)
  }, [])
  const quotePlanStep = useCallback((text: string) => {
    if (!writable || !visibleThreadId || targetRef.current?.threadId !== visibleThreadId || !canInteract()) return
    const current = timelineHandlersRef.current
    const label = `步骤 · ${text}`
    if (!current.composer.references.some(reference => reference.label === label && reference.text === text)) {
      current.composer.addReference({ id: crypto.randomUUID(), label, text, kind: 'quote' })
    }
    current.focusComposer()
  }, [canInteract, visibleThreadId, writable])
  const stableEditMessage = useCallback((message: { readonly id: string; readonly text: string }) => {
    const cur = timelineHandlersRef.current
    if (cur.composer.hasContent) {
      cur.composer.addReference({ id: `edit:${message.id}`, label: '引用原消息', text: message.text, kind: 'quote' })
    } else cur.composer.setDraft(message.text)
    cur.focusComposer()
  }, [])
  const stableOpenRelatedThread = useCallback((surface: ConversationThreadSurface) => {
    timelineHandlersRef.current.openRelatedThread(surface)
  }, [])

  const taskLaunchCard = useMemo<TaskLaunchCardMeta | null>(() => {
    const origin = resolveThreadOriginMeta(selectedThread, linkedSession)
    if (!origin || origin.kind === 'direct') return null
    const isExternal = origin.kind === 'external-work'
    const providerLabel = isExternal
      ? (origin.providerId === 'jira' ? 'Jira' : origin.providerId.toUpperCase())
      : '空间任务'
    const knownExternalProviders: readonly ProviderId[] = ['jira', 'github', 'gitlab', 'gitee', 'dingtalk', 'feishu', 'weknora']
    const providerId = isExternal && knownExternalProviders.includes(origin.providerId as ProviderId)
      ? (origin.providerId as ProviderId)
      : undefined
    const intentLabel = linkedSession ? TASK_EXECUTION_INTENT_META[linkedSession.intent].shortLabel : undefined
    const rawItemKind = linkedSession?.externalRef?.itemKind?.trim() || undefined
    const externalItemKindLabels: Record<string, string> = {
      story: '需求',
      'user story': '需求',
      feature: '需求',
      requirement: '需求',
      bug: '缺陷',
      defect: '缺陷',
      task: '任务',
      subtask: '子任务',
      'sub-task': '子任务',
      epic: '史诗',
      improvement: '优化',
      enhancement: '优化',
    }
    const itemKind = rawItemKind
      ? (externalItemKindLabels[rawItemKind.toLowerCase()] ?? rawItemKind)
      : undefined
    const fixVersionDetails = linkedSession?.externalRef?.fixVersionDetails
    const selectedFixVersionId = linkedSession?.externalRef?.selectedFixVersionId
    const fixVersion = selectedFixVersionId
      ? (fixVersionDetails?.find(item => item.id === selectedFixVersionId)?.name ?? selectedFixVersionId)
      : (fixVersionDetails?.length === 1 ? fixVersionDetails[0]?.name : undefined)
    const acceptanceCriteria = linkedSession?.brief.acceptanceCriteria
      ?.map(item => item.trim())
      .filter(Boolean)
    return {
      id: origin.id,
      providerId,
      providerLabel,
      isExternal,
      title: linkedSession?.brief.taskTitle || origin.title || origin.id,
      intentLabel,
      itemKind,
      fixVersion,
      acceptanceCriteria: acceptanceCriteria && acceptanceCriteria.length > 0 ? acceptanceCriteria : undefined,
      onOpenOrigin: () => openWorkOrigin(origin, linkedSession),
    }
  }, [linkedSession, selectedThread])

  const canOpenChanges = Boolean(
    panelKey && projection && !taskScope && !compact && (projectAvailable || projection.checkpoints.length > 0),
  )
  const canToggleRightPanel = Boolean(
    panelKey && projection && !compact && !taskScope,
  )
  const canShowWorkspacePopover = Boolean(
    interactive && !compact && !taskScope && projectAvailable && hostThreadId && projection,
  )
  const activeChangesRepoPath = panel.active?.kind === 'changes' ? panel.active.repoPath : undefined
  const changesOwnsFullscreenHeader = Boolean(
    showFullscreenChrome
    && fullscreenTab === 'panel'
    && panel.active?.kind === 'changes'
    && panel.state.surfaces.length === 1,
  )
  const changesOwnsRightHeader = Boolean(
    panel.active?.kind === 'changes'
    && (!showFullscreenChrome || changesOwnsFullscreenHeader)
    && panel.state.surfaces.length === 1,
  )
  const terminalOwnsRightHeader = Boolean(
    panel.active?.kind === 'terminal'
    && !showFullscreenChrome
    && panel.state.surfaces.length === 1,
  )
  const workspaceBadge = lockedThread?.workspacePopoverExtras?.badge ?? null
  // The drawer is the card's route pinned to the side; showing both would only cover the conversation.
  const changesDrawerOpen = Boolean(!showFullscreenChrome && panel.state.isOpen && panel.active?.kind === 'changes')
  const workspaceCardVisible = workspaceCardOpen && !changesDrawerOpen
  const showWorkspaceBadgeDot = Boolean(
    workspaceBadge && (!workspaceCardVisible || workspaceBadge.tone === 'danger' || workspaceBadge.tone === 'warning'),
  )
  const workspacePopoverTooltip = workspaceCardVisible
    ? '收起工作区卡片'
    : (workspaceBadge?.tooltip || '工作区卡片')
  const workspacePopoverButton = canShowWorkspacePopover && hostThreadId ? (
    <Tooltip label={workspacePopoverTooltip} side="bottom">
      <button
        type="button"
        className="my-icon-control cwp-trigger-btn"
        aria-label={workspacePopoverTooltip}
        aria-expanded={workspaceCardVisible}
        aria-pressed={workspaceCardVisible}
        onPointerEnter={() => prewarmConversationWorkspace({ cwd: root, threadId: hostThreadId, task, repoPath: activeChangesRepoPath })}
        onFocus={() => prewarmConversationWorkspace({ cwd: root, threadId: hostThreadId, task, repoPath: activeChangesRepoPath })}
        onClick={() => {
          setWorkspaceCardOpen(!workspaceCardVisible)
          if (changesDrawerOpen) hidePanel()
        }}
      >
        <SquareMenu size={15} aria-hidden="true" />
        {showWorkspaceBadgeDot && workspaceBadge && (
          <span className="cwp-trigger-dot" data-tone={workspaceBadge.tone} aria-hidden="true" />
        )}
      </button>
    </Tooltip>
  ) : null
  const workspaceFloatingCard = canShowWorkspacePopover && hostThreadId ? (
    <ConversationWorkspacePopover
      open={workspaceCardVisible}
      cwd={root}
      threadId={hostThreadId}
      task={task}
      activeRepoPath={activeChangesRepoPath}
      linkedSession={linkedSession}
      canManageWorktree={Boolean(lockedThread?.workspacePopoverExtras?.onOpenWorktree || canManageLinkedWorktree)}
      sessionPaths={sessionPaths}
      freshness={workspaceFreshness}
      onHandOff={writable && !archivedThread ? handOffToComposer : undefined}
      onSelectRepoPath={(repoPath) => {
        if (panel.active?.kind === 'changes') {
          panel.open(conversationChangesSurface({
            ...panel.active,
            repoPath,
            inspectCode: true,
          }))
        }
      }}
      onOpenChanges={(options) => {
        openFullChangesDiff({
          scope: options?.scope ?? 'workspace',
          ...(options?.repoPath !== undefined ? { repoPath: options.repoPath } : {}),
          ...(options?.focusStop ? { focusStop: options.focusStop } : {}),
          ...(options?.focusPath ? { focusPath: options.focusPath } : {}),
        })
      }}
      onOpenWorktree={
        lockedThread?.workspacePopoverExtras?.onOpenWorktree
        ?? (canManageLinkedWorktree ? () => setWorktreeResourcesOpen(true) : undefined)
      }
      onOpenGitHistory={lockedThread?.workspacePopoverExtras?.onOpenGitHistory}
      onOpenParentSession={lockedThread?.workspacePopoverExtras?.onOpenParentSession}
      deliveryModel={workspaceDelivery}
      extraFooter={lockedThread?.workspacePopoverExtras?.extraFooter}
      onRequestClose={() => setWorkspaceCardOpen(false)}
    />
  ) : null
  const rightPanelVisible = Boolean(panel.state.isOpen || diffModalSurface)
  const terminalButtonLabel = (terminalBottomOpen || terminalRightOpen)
    ? '收起终端 (Ctrl+`)'
    : liveTerminalCount > 0
      ? busyTerminalCount > 0
        ? `终端 · ${liveTerminalCount} 个后台运行中 (Ctrl+\`)`
        : `终端 · ${liveTerminalCount} 个后台待机 (Ctrl+\`)`
      : '终端 (Ctrl+`)'
  const terminalHeaderButton = hasIpc ? (
    <Tooltip label={terminalButtonLabel} side="bottom">
      <button
        type="button"
        className="my-icon-control relative"
        aria-label={terminalButtonLabel}
        aria-pressed={terminalBottomOpen}
        onClick={() => {
          if (!canInteract()) return
          useTerminalStore.getState().toggleDock({
            cwd: terminalCwd,
            label: terminalDisplayLabel,
            source: 'conversation',
          })
        }}
      >
        <Terminal size={15} aria-hidden="true" />
        {!terminalBottomOpen && (terminalRightOpen || liveTerminalCount > 0) && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-1 right-1 h-1.5 w-1.5 rounded-my-full bg-my-info"
          />
        )}
      </button>
    </Tooltip>
  ) : null
  const panelButton = canToggleRightPanel && (
    <Tooltip
      label={rightPanelVisible ? '收起工作区' : '打开工作区'}
      side="bottom"
    >
      <button
        type="button"
        ref={panelTrigger}
        className="my-icon-control"
        aria-label={rightPanelVisible ? '收起工作区' : '打开工作区'}
        aria-expanded={rightPanelVisible}
        aria-pressed={rightPanelVisible}
        {...guideAnchorProps(GUIDE_ANCHORS.chatRightPanel)}
        onClick={() => {
          if (!canInteract()) return
          if (panel.state.isOpen) {
            hidePanel()
            return
          }
          if (diffModalSurface) {
            setDiffModalSurface(null)
            return
          }
          setAssistantDrawerOpen(false)
          panelReturnFocus.current = panelTrigger.current
          panel.show()
        }}
      >
        <PanelRight size={15} aria-hidden="true" />
      </button>
    </Tooltip>
  )
  const workspaceLauncherOptions: readonly WorkspacePanelOption[] = [
    {
      id: 'browser',
      label: '浏览器',
      icon: <Globe size={15} />,
      shortcut: 'B',
      disabled: true,
      onSelect: () => {},
    },
    {
      id: 'terminal',
      label: '终端',
      icon: <Terminal size={15} />,
      shortcut: 'T',
      disabled: !hasIpc,
      onSelect: () => {
        void useTerminalStore.getState().openTerminal({
          cwd: terminalCwd,
          label: terminalDisplayLabel,
          source: 'conversation',
          preferredSlot: 'right-panel',
        })
      },
    },
    {
      id: 'files',
      label: '文件',
      icon: <FolderTree size={15} />,
      shortcut: 'F',
      disabled: !projectAvailable,
      onSelect: () => panel.open(conversationFilesSurface()),
    },
    {
      id: 'changes',
      label: '差异',
      icon: <FileDiff size={15} />,
      shortcut: 'D',
      disabled: !canOpenChanges,
      onSelect: () => panel.open(conversationChangesSurface({ viewMode: 'diff', inspectCode: true })),
    },
    {
      id: 'requests',
      label: '请求',
      icon: <Activity size={15} />,
      shortcut: 'R',
      onSelect: () => panel.open(conversationRequestsSurface()),
    },
    {
      id: 'pr',
      label: 'PR',
      icon: <GitPullRequest size={15} />,
      shortcut: 'P',
      disabled: !(canDeliverLinkedSession || lockedThread?.workspacePopoverExtras?.onOpenGitHistory),
      onSelect: () => {
        if (canDeliverLinkedSession && linkedSession) {
          setDeliveryDialog({})
        } else if (lockedThread?.workspacePopoverExtras?.onOpenGitHistory) {
          lockedThread.workspacePopoverExtras.onOpenGitHistory(root, 'history')
        }
      },
    },
    {
      id: 'linked',
      label: '已关联项',
      icon: <Link2 size={15} />,
      shortcut: 'L',
      disabled: !taskLaunchCard?.onOpenOrigin,
      onSelect: () => taskLaunchCard?.onOpenOrigin?.(),
    },
    {
      id: 'sidechat',
      label: '侧聊',
      icon: <MessageSquare size={15} />,
      shortcut: 'S',
      disabled: !openSideChatFromPanel,
      onSelect: () => openSideChatFromPanel?.(),
    },
  ]

  return <ChatProjectFileLinks.Provider value={chatLinks}><ReasoningTranslationContext.Provider value={translationScope}><div ref={workbenchRootRef} className="acp-workspace conversation-workbench" style={sidebarWidth}>
    {workTask.dialog}
    {code && codeTask.dialog}
    {isPersonalAssistantHost && projection && (
      <AdoptThreadModal
        open={adoptModalOpen}
        threadTitle={selectedThreadTitle ?? '当前对话'}
        defaultObjective={defaultAdoptObjective}
        busy={assistant.busy}
        onClose={() => setAdoptModalOpen(false)}
        onConfirm={async ({ objective, maxTurns }) => {
          const adopted = await assistant.adoptThread({
            threadId: projection.thread.id,
            objective,
            maxTurns,
            workspaceRoot: root,
          })
          if (adopted) {
            setAdoptModalOpen(false)
            if (isPersonalBriefHost) {
              setAssistantDrawerTab('activity')
              if (panel.active) hidePanel(false)
              setAssistantDrawerOpen(true)
            }
          }
        }}
      />
    )}
    {collaborationAvailable && collaboration?.owner === collaborationOwner && (
      <Suspense fallback={null}>
        <CollaborationWorkbench open cwd={root} source={collaboration.source} goal={collaboration.goal}
          initialModel={collaboration.initialModel} onClose={() => { setCollaboration(undefined); focusComposer() }} />
      </Suspense>
    )}
    {preferencesOpen && <Suspense fallback={null}><PersonalPreferencesPanel onClose={() => setPreferencesOpen(false)} /></Suspense>}
    {aggregatedMode && quickSearchOpen && (
      <Suspense fallback={null}><ConversationQuickSearchModal
        open={quickSearchOpen}
        onClose={() => setQuickSearchOpen(false)}
        items={sidebarAggregatedItems}
        activeThreadId={target?.threadId}
        writable={writable}
        canOpenLocalProject={canOpenLocalProject}
        knownAgents={knownAgents}
        onSelectThread={openAggregatedThread}
        onNewConversation={(agentId) => startNewConversation(agentId)}
        onOpenLocalDirectory={openLocalDirectoryForNewChat}
        onSearchRemote={searchRemoteAggregated}
        onSearchContent={searchContentAggregated}
        onSelectContentMatch={(match, findQuery) => {
          const existing = sidebarAggregatedItems.find(item => item.thread.id === match.threadId)
          pendingJumpFindRef.current = { threadId: match.threadId, query: findQuery }
          if (existing) {
            openAggregatedThread(existing)
          } else {
            const matchThreadId = match.threadId as OrchestrationV2AppThread['id']
            openAggregatedThread({
              thread: {
                createdBy: 'user',
                creationSource: 'web',
                id: matchThreadId,
                projectId: match.cwd as never,
                title: match.threadTitle,
                providerInstanceId: 'codex' as never,
                modelSelection: { instanceId: 'codex', model: 'codex' } as never,
                runtimeMode: 'approval-required',
                interactionMode: 'default',
                branch: null,
                worktreePath: null,
                activeProviderThreadId: null,
                lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: matchThreadId },
                forkedFrom: null,
                createdAt: match.updatedAt as never,
                updatedAt: match.updatedAt as never,
                archivedAt: null,
                settledAt: null,
                settledOverride: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
              cwd: match.cwd,
              source: match.source,
              projectName: match.projectName,
            })
          }
        }}
      /></Suspense>
    )}
    <ForkThreadModal
      request={forkModal?.request ?? null}
      cwd={root}
      task={task}
      projectAvailable={projectAvailable}
      supportsWorktree={supportsPersonalModes && !task}
      models={catalog.models}
      defaultModel={selectedModel}
      pending={Boolean(forkModal?.pending)}
      error={forkModal?.error}
      onClose={() => { if (!forkModal?.pending) setForkModal(undefined) }}
      onSubmit={handleSubmitForkModal}
    />
    {canInspectWorkflowForRoot && !compact && (
      <ManagedWorkflowRecovery
        key={rootKey}
        root={root}
        open={workflowRecoveryOpen}
        onClose={() => setWorkflowRecoveryOpen(false)}
      />
    )}
    {retainedWorktreeSession && (
      <Suspense fallback={null}>
        <TaskWorktreeResources
          session={retainedWorktreeSession}
          open={Boolean(worktreeResourcesOpen && linkedSession)}
          onOpenChange={setWorktreeResourcesOpen}
          hideTrigger
        />
      </Suspense>
    )}
    {retainedDeliverySession && (
      <Suspense fallback={null}>
        <TaskCodeDeliveryDialog
          open={Boolean(deliveryDialog && linkedSession)}
          session={retainedDeliverySession}
          initialRepoKey={deliveryDialog?.repoKey}
          initialMode={deliveryDialog?.mode}
          close={() => setDeliveryDialog(null)}
        />
      </Suspense>
    )}
    <Modal
      open={Boolean(diffModalSurface && canRenderRightPanel && projection && hostThreadId)}
      placement="center"
      onClose={() => setDiffModalSurface(null)}
      ariaLabel="代码变更审查"
      width="min(1120px, calc(100vw - 48px))"
    >
      {retainedDiffModalSurface && projection && hostThreadId && (
        <div className="conversation-changes-modal-shell">
          <Suspense fallback={null}>
            <ConversationChangesPanel
              cwd={root}
              threadId={hostThreadId}
              task={task}
              runs={projection.runs}
              messages={projection.messages}
              turnItems={projection.turnItems ?? []}
              checkpoints={projection.checkpoints}
              surface={retainedDiffModalSurface}
              selected={Boolean(diffModalSurface)}
              projectAvailable={projectAvailable}
              sessionPaths={sessionPaths}
              freshness={workspaceFreshness}
              deliveryModel={workspaceDelivery}
              linkedSession={linkedSession}
              readOnly={linkedSession?.workspace.isolation === 'readonly'}
              onHandOff={writable && !archivedThread ? handOffToComposer : undefined}
              onUpdateSurface={setDiffModalSurface}
              onClose={() => setDiffModalSurface(null)}
              onOpenFile={projectAvailable ? (path) => {
                setDiffModalSurface(null)
                openProjectFile({ path })
              } : undefined}
              onOpenArtifact={(artifactId, title) => {
                setDiffModalSurface(null)
                void openArtifact.openArtifactUrl(`open-artifact://artifact/${artifactId}`, title)
              }}
            />
          </Suspense>
        </div>
      )}
    </Modal>
    <SessionDeleteConfirmModal
      target={deleteConfirmTarget?.scope === readScopeKey ? deleteConfirmTarget : null}
      busy={deleteConfirmBusy}
      error={deleteConfirmError}
      onClose={() => {
        setDeleteConfirmTarget(null)
        setDeleteConfirmError('')
      }}
      onConfirm={() => void confirmDeleteThread()}
    />
    <Modal open={Boolean(management)} placement="center" onClose={() => setManagement(undefined)} ariaLabel="重命名会话" width={420}>
      {retainedManagement && <form className="space-y-4 p-4" onSubmit={event => {
        event.preventDefault()
        if (!management) return
        const threadId = management.thread.id
        if (management.title.trim()) void changeThread({ type: 'thread.rename', threadId, title: management.title }, management.cwd)
      }}>
        <h2 className="text-my-lg font-medium">重命名会话</h2>
        <input className="my-input w-full" aria-label="会话名称" maxLength={500} value={retainedManagement.title}
          onChange={event => setManagement(current => current ? { ...current, title: event.target.value } : undefined)} />
        {managementError && <ConversationIssue title="未能更新会话" reason={managementError}
          actions={threadChangeActions} />}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => setManagement(undefined)}>取消</Button>
          <Button type="submit" variant="primary" disabled={!retainedManagement.title.trim()}>保存</Button>
        </div>
      </form>}
    </Modal>
    {projection && writable && !archivedThread && (
      <ThreadTagsSnoozeModal
        open={tagsSnoozeOpen}
        onClose={() => setTagsSnoozeOpen(false)}
        currentTags={projection.thread.tags ?? []}
        snoozedUntil={typeof projection.thread.snoozedUntil === 'string'
          ? projection.thread.snoozedUntil
          : projection.thread.snoozedUntil
            ? new Date(projection.thread.snoozedUntil.epochMilliseconds).toISOString()
            : null}
        onSaveTags={async (nextTags) => {
          const result = await controller.setTags(nextTags)
          if (result.ok) setListRevision((value) => value + 1)
          return result.ok ? { ok: true } : { ok: false, reason: result.reason }
        }}
        onSaveSnooze={async (nextSnooze) => {
          const result = await controller.snoozeThread(nextSnooze)
          if (result.ok) setListRevision((value) => value + 1)
          return result.ok ? { ok: true } : { ok: false, reason: result.reason }
        }}
      />
    )}
    {!embeddedCrux && <ContextRegion collapsed={collapsed && !sidebarOpen}><div className="acp-navigation-host flex min-h-0 shrink-0">
    <ConversationSidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} ariaLabel={`${workspaceLabel}历史`} resizable={!compact}
      title={taskScope ? <strong className="my-sidebar-heading truncate" title={taskScope.title}>{taskScope.title}</strong>
        : projectIntake ? <Dropdown trigger={({ open, toggle }) => <button type="button" className="acp-module-switch" aria-label="切换对话模块" aria-expanded={open} onClick={toggle}>
        <strong className="my-sidebar-heading">{source === 'native' ? '原生对话' : '对话'}</strong><ChevronDown size={13} aria-hidden="true" />
      </button>}>{(close) => <div onClick={close}><ModuleLinks domain="agents" agentView={agentView === 'native' ? 'native' : 'conversation'} /></div>}</Dropdown>
        : <strong className="my-sidebar-heading">对话</strong>}
      actions={aggregatedMode ? (
        <div className="conversation-sidebar-toolbar">
          <Tooltip side="bottom" label="搜索对话 · Ctrl Shift F">
            <button type="button" className="conversation-sidebar-tool-btn my-icon-control" aria-label="搜索对话"
              aria-keyshortcuts="Control+Shift+F" onClick={() => setQuickSearchOpen(true)}>
              <Search size={15} aria-hidden="true" />
            </button>
          </Tooltip>
          <Dropdown
            align="right"
            width={184}
            trigger={({ open, toggle }) => (
              <Tooltip side="bottom" label="分组与范围">
                <button
                  type="button"
                  className={open || groupMode !== 'auto' || scopeFilter !== 'all' || statusFilter !== 'all' ? 'conversation-sidebar-tool-btn my-icon-control is-active' : 'conversation-sidebar-tool-btn my-icon-control'}
                  aria-label="分组与显示范围"
                  aria-expanded={open}
                  onClick={toggle}
                >
                  <ListFilter size={15} aria-hidden="true" />
                </button>
              </Tooltip>
            )}
          >
            {(close) => (
              <>
                <DropdownHeader>分组方式</DropdownHeader>
                <DropdownItem selected={groupMode === 'auto'} onClick={() => { setGroupMode('auto'); close() }}>自动分组</DropdownItem>
                <DropdownItem selected={groupMode === 'agent'} onClick={() => { setGroupMode('agent'); close() }}>按智能体分组</DropdownItem>
                <DropdownItem selected={groupMode === 'time'} onClick={() => { setGroupMode('time'); close() }}>按时间排序</DropdownItem>
                <DropdownDivider />
                <DropdownHeader>目录范围</DropdownHeader>
                <DropdownItem selected={scopeFilter === 'all'} onClick={() => { setScopeFilter('all'); close() }}>全部目录</DropdownItem>
                <DropdownItem selected={scopeFilter === 'current'} onClick={() => { setScopeFilter('current'); close() }}>仅当前目录</DropdownItem>
                <DropdownDivider />
                <DropdownHeader>会话状态</DropdownHeader>
                <DropdownItem selected={statusFilter === 'all'} onClick={() => { setStatusFilter('all'); close() }}>全部状态</DropdownItem>
                <DropdownItem selected={statusFilter === 'awaiting_approval'} onClick={() => { setStatusFilter('awaiting_approval'); close() }}>
                  {pendingApprovalCounts.size > 0 ? `待审批 (${pendingApprovalCounts.size})` : '待审批'}
                </DropdownItem>
                <DropdownItem selected={statusFilter === 'unread'} onClick={() => { setStatusFilter('unread'); close() }}>仅未读</DropdownItem>
                <DropdownItem selected={statusFilter === 'running'} onClick={() => { setStatusFilter('running'); close() }}>运行中</DropdownItem>
              </>
            )}
          </Dropdown>
          {writable && <Tooltip side="bottom" label="新建对话 · Ctrl N">
            <button type="button" className="conversation-sidebar-tool-btn my-icon-control" aria-label="新建对话"
              aria-keyshortcuts="Control+N" onClick={() => startNewConversation()}>
              <SquarePen size={15} aria-hidden="true" />
            </button>
          </Tooltip>}
        </div>
      ) : undefined}
      primaryAction={aggregatedMode ? undefined : <div className="grid gap-2">{writable && <button type="button" className="my-nav-item" onClick={() => openDraft()}><Plus size={15} aria-hidden="true" />新建对话</button>}
        <SearchInput value={query} onChange={value => setQuery(value.slice(0, 160))} size="sm" placeholder="搜索对话" /></div>}>
      {(() => {
        const showEmptySidebarListError = activeSidebarListError && !hasSidebarItems
        const showQuietSyncHint = listCascadeSuppressed && !hasSidebarItems
        if (!showEmptySidebarListError && !showQuietSyncHint) return null
        return <div className="mb-3 space-y-2">
          {showQuietSyncHint && (
            <p className="my-item-description px-2 py-1">
              {daemonHealth.phase === 'updating' ? '后台正在更新，稍后自动同步会话…' : '后台切换完成后将自动同步会话'}
            </p>
          )}
          {showEmptySidebarListError && <ConversationIssue variant="bar-compact"
            title="无法读取会话列表"
            reason={listError}
            actions={<>
              {isDaemonOutdatedError(listError) && <Button size="sm" variant="outline" onClick={() => useApp.getState().setPage('machines')}>运行状态</Button>}
              <Button size="sm" variant="outline" onClick={() => setListRevision((value) => value + 1)}>重试</Button>
            </>} />}
        </div>
      })()}
      {aggregatedMode ? (
        <ConversationSidebarList
          items={sidebarAggregatedItems}
          knownAgents={knownAgents}
          activeThreadId={target?.threadId}
          activeRunThreadId={activeRun ? hostThreadId : undefined}
          runningThreadIds={runningThreadIds}
          pendingApprovalCounts={pendingApprovalCounts}
          currentRoot={root}
          currentSource={source === 'code' ? 'code' : 'work'}
          groupMode={groupMode}
          scopeFilter={scopeFilter}
          statusFilter={statusFilter}
          collapsedGroups={collapsedGroups}
          writable={writable}
          onToggleGroup={toggleGroupCollapsed}
          onResetScopeFilter={() => { setScopeFilter('all'); setStatusFilter('all') }}
          onSelectItem={openAggregatedThread}
          onNewWithAgent={(agentId) => startNewConversation(agentId)}
          onTogglePin={(item) => void changeThread({ type: 'thread.pin', threadId: item.thread.id, pinned: !item.thread.pinnedAt }, item.cwd)}
          onToggleArchive={(item) => void changeThread({ type: 'thread.archive', threadId: item.thread.id, archived: !item.thread.archivedAt }, item.cwd)}
          onRename={(item) => {
            const binding = resolveConversationThreadAgent(item.thread, knownAgents)
            setManagement({ thread: item.thread, cwd: item.cwd, title: displayConversationThreadTitle(item.thread, binding) })
          }}
          onDelete={(item) => {
            const binding = resolveConversationThreadAgent(item.thread, knownAgents)
            void requestDeleteThread(item.thread, item.cwd, displayConversationThreadTitle(item.thread, binding))
          }}
          deletingThreadId={deletingThreadId}
          onRegenerateTitle={(item) => void changeThread({ type: 'thread.title.regenerate', threadId: item.thread.id }, item.cwd)}
          onToggleUnread={(item, unread) => void changeThread(unread ? { type: 'thread.mark-unread', threadId: item.thread.id } : { type: 'thread.visit', threadId: item.thread.id }, item.cwd)}
        />
      ) : (
        <>
          {query.trim() && threads?.length === 0 && <p className="my-item-description p-2">没有匹配的会话</p>}
          {(threads ?? []).map(thread => {
            const cleanTitle = displayConversationThreadTitle(thread, null)
            const unread = isThreadUnread(thread)
            const tags = visibleThreadTags(thread.tags)
            const pendingCount = pendingApprovalCounts.get(thread.id) ?? 0
            const isForkThread = (thread.lineage as { readonly relationshipToParent?: string | null; readonly sideChat?: boolean } | undefined)?.relationshipToParent === 'fork'
            return <ConversationListRow key={thread.id} id={thread.id} title={cleanTitle}
            leading={isForkThread ? <GitBranch size={12} className="text-my-icon-tertiary" aria-hidden="true" /> : undefined}
            badge={thread.worktreePath && thread.branch ? thread.branch : undefined}
            selected={thread.id === target?.threadId} pinned={Boolean(thread.pinnedAt)}
            archived={Boolean(thread.archivedAt)} unread={unread} tags={tags} time={threadUpdatedAt(thread.updatedAt)}
            busy={(thread.id === hostThreadId && Boolean(activeRun)) || runningThreadIds.has(thread.id)}
            awaitingApproval={pendingCount > 0}
            pendingApprovalCount={pendingCount}
            onSelect={() => thread.id === targetRef.current?.threadId ? setSidebarOpen(false) : select({ threadId: thread.id })}
            onTogglePin={writable ? () => void changeThread({ type: 'thread.pin', threadId: thread.id, pinned: !thread.pinnedAt }) : undefined}
            onToggleArchive={writable ? () => void changeThread({ type: 'thread.archive', threadId: thread.id, archived: !thread.archivedAt }) : undefined}
            actions={writable && <Dropdown trigger={({ open, toggle }) => <button type="button" className="acp-recent-action-btn my-icon-control"
              aria-label={`${cleanTitle}的更多操作`} aria-expanded={open} onClick={toggle}><MoreHorizontal size={16} aria-hidden="true" /></button>}>
              {close => <>
                <DropdownItem icon={<Sparkles size={14} aria-hidden="true" />} onClick={() => { close(); void changeThread({ type: 'thread.title.regenerate', threadId: thread.id }) }}>重新生成标题</DropdownItem>
                <DropdownItem icon={<Check size={14} aria-hidden="true" />} onClick={() => { close(); void changeThread(unread ? { type: 'thread.visit', threadId: thread.id } : { type: 'thread.mark-unread', threadId: thread.id }) }}>{unread ? '标为已读' : '标为未读'}</DropdownItem>
                <DropdownItem icon={<Pencil size={14} aria-hidden="true" />} onClick={() => { close(); setManagement({ thread, cwd: root, title: cleanTitle }) }}>重命名</DropdownItem>
                <DropdownItem danger icon={<Trash2 size={14} aria-hidden="true" />} onClick={() => { close(); void requestDeleteThread(thread, root, cleanTitle) }}>删除</DropdownItem>
              </>}
            </Dropdown>} />
          })}
        </>
      )}
    </ConversationSidebar>
    </div></ContextRegion>}
    <div
      className="conversation-workbench-stage"
      data-fullscreen={showFullscreenChrome ? 'true' : undefined}
      data-fullscreen-tab={showFullscreenChrome ? fullscreenTab : undefined}
    >
      {showFullscreenChrome && !changesOwnsFullscreenHeader && projection && (
        <ConversationFullscreenToolbar
          panel={panel}
          conversationTitle={fullscreenConversationTitle}
          conversationRunning={Boolean(activeRun)}
          pendingApprovalCount={pendingRuntimeRequestCount}
          activeTab={fullscreenTab}
          onSelectConversation={() => setFullscreenTab('conversation')}
          onSelectSurface={(surfaceId) => {
            panel.activate(surfaceId)
            setFullscreenTab('panel')
          }}
          onCloseSurface={closePanelSurface}
          onExitFullscreen={() => {
            setPanelExpanded(false)
            setFullscreenTab('panel')
            activeArtifactHandle?.fitCanvas()
          }}
          threadTitle={threadId => projection.relations.children.find(item => item.childThreadId === threadId)?.title}
          terminalLabel="终端"
          surfaceActions={renderPanelSurfaceActions}
        />
      )}
      <div className="conversation-workbench-panes">
    <ChatView label={workspaceLabel} draftHero={draftIsEmpty}
      floatingOverlay={showFullscreenChrome ? null : workspaceFloatingCard}
      floatingOverlayOpen={Boolean(!showFullscreenChrome && workspaceCardVisible && canShowWorkspacePopover && hostThreadId)}
      header={showFullscreenChrome ? null : embeddedCrux ? <ConversationWorkspaceHeader
        leading={lockedThread?.headerLeading ?? (embeddedCrux.hideCloseButton ? undefined : <>
          <button type="button" className="my-icon-control" title="关闭对话" aria-label="关闭对话" onClick={embeddedCrux.onClose}>
            <X size={15} aria-hidden="true" />
          </button>
          <span className="mx-0.5 h-3.5 w-px bg-my-line" aria-hidden="true" />
        </>)}
        identity={<div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          {agentPickerControl ?? (() => {
            const agentBadge = (
              <span className={lockedThread?.compactHeader ? 'te-header-agent inline-flex min-w-0 shrink items-center gap-1.5' : 'inline-flex max-w-[44%] shrink-0 items-center gap-1.5'}>
                {selectedThreadAgent ? <AgentAvatar avatarId={selectedThreadAgent.avatarId} size={18} /> : activeAgentContext ? <AgentAvatar avatarId={activeAgentAvatarId} size={18} /> : null}
                <strong className="truncate">{selectedThreadAgent?.name ?? activeAgentContext?.name ?? 'CruxBot'}</strong>
              </span>
            )
            return lockedThread?.hideDuplicateTitle && selectedThreadTitle
              ? <Tooltip label={selectedThreadTitle} side="bottom">{agentBadge}</Tooltip>
              : agentBadge
          })()}
          {lockedThread?.headerInlineMeta}
          {(() => {
            const resolvedHeaderTitle = lockedThread?.headerTitle?.trim() || selectedThreadTitle
            const resolvedTaskKey = lockedThread?.headerTaskKey?.trim()
            if (lockedThread?.hideDuplicateTitle || (!resolvedHeaderTitle && !resolvedTaskKey)) return null
            const fullTitle = resolvedTaskKey && resolvedHeaderTitle && !resolvedHeaderTitle.startsWith(resolvedTaskKey)
              ? `${resolvedTaskKey} ${resolvedHeaderTitle}`
              : (resolvedHeaderTitle || resolvedTaskKey)
            return (
              <>
                <span className="shrink-0 text-my-tertiary opacity-60" aria-hidden="true">/</span>
                {resolvedTaskKey && (!resolvedHeaderTitle || !resolvedHeaderTitle.startsWith(resolvedTaskKey)) && (
                  <span className="shrink-0 font-mono text-my-xs text-my-tertiary" title={fullTitle}>
                    {resolvedTaskKey}
                  </span>
                )}
                {resolvedHeaderTitle && (
                  <span className="min-w-0 flex-1 truncate text-my-sm font-normal text-my-primary" title={fullTitle}>
                    {resolvedHeaderTitle}
                  </span>
                )}
              </>
            )
          })()}
          {selectedThread && !lockedThread?.compactHeader && (
            <>
              {!embeddedCrux.hideCloseButton && (
                <ConversationOriginChip thread={selectedThread} session={linkedSession} />
              )}
              <ConversationBotOwnerChip
                thread={selectedThread}
                route={currentAdoptedRoute}
                session={linkedSession}
                onOpenBot={isPersonalBriefHost ? () => toggleAssistantDrawer('activity') : openBotFromHeader}
              />
            </>
          )}
          {lockedThread?.headerActions}
          {writable && !lockedThread && (
            <Tooltip label="新建对话">
              <button type="button" className="my-icon-control ml-0.5" aria-label="新建对话" onClick={() => openDraft()}>
                <RotateCcw size={13} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
        </div>}
        actions={lockedThread?.compactHeader ? (
          <>
            {headerPlan && (
              <ConversationHeaderPlanMenu
                item={headerPlan.item}
                run={headerPlan.run}
                onQuote={writable && projection && !archivedThread && !read?.error && !inlineMessageEdit ? quotePlanStep : undefined}
              />
            )}
            {resolvedLockedHeaderTrailing}
            {resolvedLockedHeaderTrailing && (projection || workspacePopoverButton || (!lockedThread.hidePanelButton && panelButton)) && (
              <span className="my-toolbar-divider" aria-hidden="true" />
            )}
            {projection && (
              <Tooltip label="在当前对话中查找 · Ctrl F" side="bottom">
                <button
                  type="button"
                  className="my-icon-control"
                  aria-label="在当前对话中查找"
                  aria-pressed={threadFindOpen}
                  onClick={() => setThreadFindOpen(value => !value)}
                >
                  <Search size={14} aria-hidden="true" />
                </button>
              </Tooltip>
            )}
            {workspacePopoverButton}
            {terminalHeaderButton}
            {!lockedThread.hidePanelButton && panelButton}
            {(Boolean(lockedThread.overflowActions)
              || Boolean(activeAgentContext && embeddedCrux.onOpenSettings)
              || Boolean(isPersonalAssistantHost && projection && writable && !archivedThread && !isDelegatedThread && !currentAdoptedRoute)) && (
              <Dropdown
                align="right"
                width={184}
                trigger={({ open, toggle }) => (
                  <Tooltip label="更多会话操作" side="bottom">
                    <button
                      type="button"
                      className="my-icon-control"
                      aria-label="更多会话操作"
                      aria-expanded={open}
                      aria-haspopup="menu"
                      onClick={toggle}
                    >
                      <MoreHorizontal size={15} aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
              >
                {(close) => (
                  <>
                    {isPersonalAssistantHost && projection && writable && !archivedThread && !isDelegatedThread && !currentAdoptedRoute && (
                      <DropdownItem
                        icon={<Sparkles size={14} aria-hidden="true" />}
                        onClick={() => {
                          close()
                          setAdoptModalOpen(true)
                        }}
                      >
                        交给 CruxBot 托管
                      </DropdownItem>
                    )}
                    {activeAgentContext && embeddedCrux.onOpenSettings && (
                      <DropdownItem
                        icon={<Settings2 size={14} aria-hidden="true" />}
                        onClick={() => {
                          close()
                          embeddedCrux.onOpenSettings?.(activeAgentContext.id)
                        }}
                      >
                        Agent 设置
                      </DropdownItem>
                    )}
                    {lockedThread.overflowActions?.(close)}
                  </>
                )}
              </Dropdown>
            )}
            {lockedThread.headerStageControls && (
              <>
                <span className="my-toolbar-divider" aria-hidden="true" />
                {lockedThread.headerStageControls}
              </>
            )}
          </>
        ) : <>
          {headerPlan && (
            <ConversationHeaderPlanMenu
              item={headerPlan.item}
              run={headerPlan.run}
              onQuote={writable && projection && !archivedThread && !read?.error && !inlineMessageEdit ? quotePlanStep : undefined}
            />
          )}
          {!lockedThread && (
          <Dropdown
            align="right"
            width={280}
            trigger={({ open, toggle }) => (
              <button type="button" className="my-icon-control" title="对话历史" aria-label="对话历史" aria-expanded={open} onClick={toggle}>
                <History size={15} aria-hidden="true" />
              </button>
            )}
          >
            {(close) => (
              <div className="flex flex-col gap-1.5 p-1">
                <div className="flex items-center justify-between px-2 pt-1 pb-0.5">
                  <span className="text-my-xs font-medium text-my-secondary">
                    {activeAgentContext ? `${activeAgentContext.name} 的对话历史` : '对话历史'}
                  </span>
                  {writable && (
                    <button type="button" className="text-my-2xs text-my-secondary hover:text-my-primary" onClick={() => { close(); openDraft() }}>
                      + 新建
                    </button>
                  )}
                </div>
                <SearchInput value={query} onChange={value => setQuery(value.slice(0, 160))} size="sm" placeholder="搜索历史对话" />
                <div className="collab-scroll max-h-64 space-y-0.5">
                  {embeddedFilteredThreads.length === 0 ? (
                    <div className="py-5 text-center text-my-xs text-my-tertiary">暂无历史会话</div>
                  ) : (
                    embeddedFilteredThreads.slice(0, 20).map((thread) => {
                      const binding = resolveConversationThreadAgent(thread, knownAgents)
                      const cleanTitle = displayConversationThreadTitle(thread, binding)
                      const isPinnedMain = !activeAgentContext && assistant.pinnedThreadId === thread.id
                      return (
                        <div key={thread.id} className="flex items-center gap-1">
                          <button
                            type="button"
                            data-selected={thread.id === target?.threadId || undefined}
                            onClick={() => { close(); select({ threadId: thread.id }) }}
                            className="my-menu-item flex-1 justify-between"
                          >
                            <span className="min-w-0 flex-1 truncate">{cleanTitle}</span>
                            {isPinnedMain && <span className="shrink-0 text-my-2xs text-my-secondary">主对话</span>}
                            {thread.id === target?.threadId && <Check size={13} className="shrink-0 text-my-success-text" />}
                          </button>
                          {isPersonalBriefHost && !activeAgentContext && (
                            <button
                              type="button"
                              className="my-icon-control shrink-0"
                              title={isPinnedMain ? '取消置顶主对话' : '置顶为个人主对话'}
                              aria-label={isPinnedMain ? '取消置顶主对话' : '置顶为个人主对话'}
                              onClick={() => assistant.setPinnedThreadId(isPinnedMain ? null : thread.id)}
                            >
                              <Pin size={12} className={isPinnedMain ? 'text-my-primary' : 'text-my-icon-tertiary'} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      )
                    })
                  )}
                </div>
              </div>
            )}
          </Dropdown>
          )}
          {activeAgentContext && embeddedCrux.onOpenSettings && (
            <Tooltip label="Agent 设置">
              <button
                type="button"
                aria-label="Agent 设置"
                onClick={() => embeddedCrux.onOpenSettings?.(activeAgentContext.id)}
                className="my-icon-control"
              >
                <Settings2 size={15} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
          {isPersonalAssistantHost && projection && writable && !archivedThread && !isDelegatedThread && !currentAdoptedRoute && (
            <Tooltip label="交给 CruxBot 托管">
              <button
                type="button"
                className="my-icon-control"
                aria-label="交给 CruxBot 托管"
                onClick={() => setAdoptModalOpen(true)}
              >
                <Sparkles size={15} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
          {isPersonalBriefHost && (
            <>
              {assistantActiveCount > 0 && (
                <button
                  type="button"
                  className="bot-status-pill"
                  aria-expanded={assistantDrawerOpen && assistantDrawerTab === 'activity'}
                  onClick={() => toggleAssistantDrawer('activity')}
                >
                  <span
                    aria-hidden="true"
                    className="bot-attention-dot"
                    data-tone={assistantAttentionCount > 0 ? 'warning' : 'success'}
                  />
                  <span className="tabular-nums">
                    {assistantAttentionCount > 0 ? `${assistantAttentionCount} 待拍板` : `${assistantActiveCount} 进行中`}
                  </span>
                </button>
              )}
              <button
                ref={assistantDrawerTriggerRef}
                type="button"
                className="my-icon-control"
                title="CruxBot 动态与偏好"
                aria-label="CruxBot 动态与偏好"
                aria-expanded={assistantDrawerOpen}
                onClick={() => toggleAssistantDrawer(assistantActiveCount > 0 ? 'activity' : 'settings')}
              >
                <Settings2 size={15} aria-hidden="true" />
              </button>
            </>
          )}
          {workspacePopoverButton}
          {terminalHeaderButton}
          {panelButton}
        </>} />
      : <ConversationWorkspaceHeader leading={<>
        {aggregatedMode && interactive && <ConversationHistoryControls
          scope="personal"
          source={source} root={root} threadId={target?.threadId} items={sidebarAggregatedItems} onOpen={openAggregatedThread} />}
        {onBackToTask && <button type="button" className="my-icon-control" title="返回任务" aria-label="返回任务" onClick={onBackToTask}>
          <ArrowLeft size={16} aria-hidden="true" />
        </button>}
        <button type="button" className="my-icon-control acp-mobile-only"
          aria-label="打开会话导航" aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(true)}><PanelLeft size={16} aria-hidden="true" /></button>
      </>}
        identity={<div className="conversation-thread-identity">
          {agentPickerControl ?? (
            projection && !compact ? (
              <Dropdown
                align="left"
                width={236}
                className="min-w-0"
                trigger={({ open, toggle }) => (
                  <button
                    type="button"
                    className="conversation-title-trigger"
                    aria-expanded={open}
                    aria-haspopup="menu"
                    title={selectedThreadTitle ?? taskScope?.title}
                    onClick={toggle}
                    {...guideAnchorProps(GUIDE_ANCHORS.chatWorkdir)}
                  >
                    {selectedThreadAgent && (
                      <span className="shrink-0" aria-label={selectedThreadAgent.name}>
                        <AgentAvatar avatarId={selectedThreadAgent.avatarId} size={18} />
                      </span>
                    )}
                    <strong className="min-w-0 truncate">{selectedThreadTitle ?? taskScope?.title ?? '会话'}</strong>
                    <ChevronDown size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  </button>
                )}
              >
                {(close) => {
                  const pinned = Boolean(activeThreadRecord?.thread.pinnedAt)
                  const archived = Boolean(projection.thread.archivedAt)
                  const recordCwd = activeThreadRecord?.cwd ?? root
                  const canOpenOrigin = Boolean(threadOrigin && threadOrigin.kind !== 'direct')
                  // 顶栏已有工作区浮层时，不再在标题下拉里重复堆目录/IDE 入口；无浮层时保留回退入口
                  const canOpenDir = Boolean(!canShowWorkspacePopover && interactive && code && projectAvailable && hostThreadId)
                  const canCopyDir = Boolean(!canShowWorkspacePopover && (projection.thread.worktreePath || root))
                  const hasLocationSection = canOpenOrigin || canOpenDir || canCopyDir
                  return (
                    <>
                      {writable && (
                        <>
                          {activeThreadRecord && (
                            <DropdownItem
                              icon={<Pencil size={14} aria-hidden="true" />}
                              onClick={() => {
                                close()
                                setManagement({
                                  thread: activeThreadRecord.thread,
                                  cwd: activeThreadRecord.cwd,
                                  title: selectedThreadTitle ?? activeThreadRecord.thread.title,
                                })
                              }}
                            >
                              重命名
                            </DropdownItem>
                          )}
                          {activeThreadRecord && (
                            <DropdownItem
                              icon={<Pin size={14} aria-hidden="true" />}
                              onClick={() => {
                                close()
                                void changeThread({ type: 'thread.pin', threadId: projection.thread.id, pinned: !pinned }, recordCwd)
                              }}
                            >
                              {pinned ? '取消置顶' : '置顶'}
                            </DropdownItem>
                          )}
                          <DropdownItem
                            icon={<Sparkles size={14} aria-hidden="true" />}
                            onClick={() => {
                              close()
                              void changeThread({ type: 'thread.title.regenerate', threadId: projection.thread.id }, recordCwd)
                            }}
                          >
                            重新生成标题
                          </DropdownItem>
                          {!archived && (
                            <DropdownItem
                              icon={<Tag size={14} aria-hidden="true" />}
                              onClick={() => {
                                close()
                                setTagsSnoozeOpen(true)
                              }}
                            >
                              标签与置后提醒
                            </DropdownItem>
                          )}
                          <DropdownItem
                            icon={<Archive size={14} aria-hidden="true" />}
                            onClick={() => {
                              close()
                              void changeThread({ type: 'thread.archive', threadId: projection.thread.id, archived: !archived }, recordCwd)
                            }}
                          >
                            {archived ? '取消归档' : '归档'}
                          </DropdownItem>
                          {activeThreadRecord && (
                            <DropdownItem
                              danger
                              icon={<Trash2 size={14} aria-hidden="true" />}
                              onClick={() => {
                                close()
                                void requestDeleteThread(
                                  activeThreadRecord.thread,
                                  activeThreadRecord.cwd,
                                  selectedThreadTitle ?? activeThreadRecord.thread.title,
                                )
                              }}
                            >
                              删除
                            </DropdownItem>
                          )}
                        </>
                      )}
                      {writable && hasLocationSection && <DropdownDivider />}
                      {canOpenOrigin && threadOrigin && (
                        <DropdownItem
                          icon={<ArrowUpRight size={14} aria-hidden="true" />}
                          onClick={() => {
                            close()
                            openWorkOrigin(threadOrigin, linkedSession)
                          }}
                        >
                          {threadOrigin.kind === 'external-work'
                            ? `打开 ${threadOrigin.providerId === 'jira' ? 'Jira' : threadOrigin.providerId.toUpperCase()} 工单 ${threadOrigin.id}`
                            : `打开任务 ${threadOrigin.id}`}
                        </DropdownItem>
                      )}
                      {canOpenDir && (
                        <>
                          <DropdownItem
                            icon={<FolderOpen size={14} aria-hidden="true" />}
                            onClick={() => {
                              close()
                              void openSessionDirectory({ kind: 'open.directory' })
                            }}
                          >
                            在文件夹中打开
                          </DropdownItem>
                          <DropdownItem
                            icon={<CodeXml size={14} aria-hidden="true" />}
                            onClick={() => {
                              close()
                              void openSessionDirectory({ kind: 'open.ide' })
                            }}
                          >
                            在 IDE 中打开
                          </DropdownItem>
                        </>
                      )}
                      {canCopyDir && (
                        <DropdownItem
                          icon={<Copy size={14} aria-hidden="true" />}
                          onClick={() => {
                            close()
                            copySessionDirectory()
                          }}
                        >
                          复制目录路径
                        </DropdownItem>
                      )}
                    </>
                  )
                }}
              </Dropdown>
            ) : selectedThreadAgent ? (
              <>
                <Tooltip label={selectedThreadAgent.name}>
                  <span className="shrink-0" aria-label={selectedThreadAgent.name}><AgentAvatar avatarId={selectedThreadAgent.avatarId} size={18} /></span>
                </Tooltip>
                <strong className="truncate" title={selectedThreadTitle}>{selectedThreadTitle}</strong>
              </>
            ) : (
              <strong className="truncate" title={selectedThreadTitle ?? taskScope?.title}>{selectedThreadTitle ?? taskScope?.title ?? (target ? '会话' : draftRole?.name ?? '新建对话')}</strong>
            )
          )}
          {projection?.forkOrigin && (
            projection.relations.parent ? (
              <button
                type="button"
                className="conversation-fork-header-chip"
                title={`返回父会话：${projection.forkOrigin.parentTitle}`}
                onClick={() => stableOpenParentThread(projection.forkOrigin!.parentThreadId)}
              >
                <GitBranch size={11} className="shrink-0" aria-hidden="true" />
                <span className="truncate">{projection.forkOrigin.parentTitle}</span>
              </button>
            ) : (
              <span
                className="conversation-worktree-branch-chip"
                title={`分叉自：${projection.forkOrigin.parentTitle}`}
              >
                <GitBranch size={11} className="shrink-0" aria-hidden="true" />
                <span className="truncate">{projection.forkOrigin.parentTitle}</span>
              </span>
            )
          )}
          {projection?.thread.worktreePath && projection.thread.branch && (
            <span
              className="conversation-worktree-branch-chip"
              title={projection.thread.worktreePath}
            >
              <span className="truncate">{projection.thread.branch}</span>
            </span>
          )}
          {selectedThread && (
            <ConversationBotOwnerChip
              thread={selectedThread}
              route={currentAdoptedRoute}
              session={linkedSession}
              onOpenBot={isPersonalBriefHost ? () => toggleAssistantDrawer('activity') : openBotFromHeader}
            />
          )}
          {projection && (
            (() => {
              const snoozeIso = typeof projection.thread.snoozedUntil === 'string'
                ? projection.thread.snoozedUntil
                : projection.thread.snoozedUntil
                  ? new Date(projection.thread.snoozedUntil.epochMilliseconds).toISOString()
                  : null
              const snoozeLabel = formatSnoozeLabel(snoozeIso)
              return snoozeLabel ? (
                <button
                  type="button"
                  className="conversation-snooze-chip"
                  title="调整或清除置后提醒"
                  onClick={() => setTagsSnoozeOpen(true)}
                >
                  <Clock size={11} aria-hidden="true" />
                  <span>{snoozeLabel}</span>
                </button>
              ) : null
            })()
          )}
          {workdirControl}
        </div>}
        actions={<>
          {headerPlan && (
            <ConversationHeaderPlanMenu
              item={headerPlan.item}
              run={headerPlan.run}
              onQuote={writable && projection && !archivedThread && !read?.error && !inlineMessageEdit ? quotePlanStep : undefined}
            />
          )}
          {canDeliverLinkedSession && linkedSession && !canShowWorkspacePopover && (
            <Button
              size="sm"
              variant={linkedSession.status === 'awaiting_review' && !linkedSession.delivery?.adoptedAt ? 'soft' : 'ghost'}
              onMouseEnter={() => triggerDeliveryPrewarm(3_000)}
              onFocus={() => triggerDeliveryPrewarm(3_000)}
              onClick={() => setDeliveryDialog({})}
            >
              <GitCommitHorizontal size={14} aria-hidden="true" />
              <span>交付</span>
            </Button>
          )}
          {compact && projection && writable && !archivedThread && <button type="button" className="my-icon-control"
            title="标签与置后提醒" aria-label="标签与置后提醒"
            onClick={() => setTagsSnoozeOpen(true)}><Tag size={15} aria-hidden="true" /></button>}
          {!compact && <ConversationOverflowMenu
            onFind={projection ? () => setThreadFindOpen(value => !value) : undefined}
            onTags={Boolean(agentPickerControl) && projection && writable && !archivedThread
              ? () => setTagsSnoozeOpen(true) : undefined}
            onAdopt={isPersonalAssistantHost && projection && writable && !archivedThread && !isDelegatedThread && !currentAdoptedRoute
              ? () => setAdoptModalOpen(true) : undefined}
            onManageWorktree={canManageLinkedWorktree
              ? () => setWorktreeResourcesOpen(true) : undefined}
            onInspectWorkflow={canInspectWorkflowForRoot
              ? () => setWorkflowRecoveryOpen(true) : undefined} />}
          {isPersonalBriefHost && (
            <>
              {assistantActiveCount > 0 && (
                <button
                  type="button"
                  className="bot-status-pill"
                  aria-expanded={assistantDrawerOpen && assistantDrawerTab === 'activity'}
                  onClick={() => toggleAssistantDrawer('activity')}
                >
                  <span
                    aria-hidden="true"
                    className="bot-attention-dot"
                    data-tone={assistantAttentionCount > 0 ? 'warning' : 'success'}
                  />
                  <span className="tabular-nums">
                    {assistantAttentionCount > 0 ? `${assistantAttentionCount} 待拍板` : `${assistantActiveCount} 进行中`}
                  </span>
                </button>
              )}
              <button
                ref={assistantDrawerTriggerRef}
                type="button"
                className="my-icon-control"
                title="CruxBot 动态与偏好"
                aria-label="CruxBot 动态与偏好"
                aria-expanded={assistantDrawerOpen}
                onClick={() => toggleAssistantDrawer(assistantActiveCount > 0 ? 'activity' : 'settings')}
              >
                <Settings2 size={15} aria-hidden="true" />
              </button>
            </>
          )}
          {workspacePopoverButton}
          {terminalHeaderButton}
          {panelButton}
        </>} />}
      projectIntake={projectIntake && <ProjectConversationIntake root={root} enabled={writable}
        canAppend={Boolean(projection && !archivedThread)} onAppend={appendIntake}
        canAddReference={(!hostThreadId || projection?.thread.id === hostThreadId) && !archivedThread &&
          composer.attachmentIntake.available && composer.attachmentIntake.canEdit && !composer.attachmentIntake.state.pending}
        onAddReference={async (knowledge, isCurrent) => {
          const originalThread = targetRef.current?.threadId
          const added = await composer.attachmentIntake.addKnowledge(knowledge,
            () => isCurrent() && targetRef.current?.threadId === originalThread)
          if (added) focusComposer()
          return added
        }} />}>
        {lockedThread?.headerExtra}
        {isPersonalAssistantHost && (
          <AdoptedThreadBar
            route={currentAdoptedRoute}
            takeOverNotice={assistant.lastTakeOverNotice}
            busy={assistant.busy}
            onTakeOver={(route) => void assistant.takeOverThread({
              threadId: route.threadId,
              expectedLeaseGeneration: route.leaseGeneration,
            }).then(() => reload())}
            onDismissNotice={assistant.clearTakeOverNotice}
            onOpenDrawer={() => toggleAssistantDrawer('activity')}
          />
        )}
        {isPersonalBriefHost && (
          <DailyBriefCard
            brief={assistant.snapshot?.dailyBrief}
            busy={assistant.busy}
            onFillDraft={(draftText) => {
              composer.setDraft(draftText)
              focusComposerStable()
            }}
            onSelectThread={openAssistantThread}
            onDismiss={assistant.dismissBriefItem}
            onRefresh={() => void assistant.refresh()}
            onTriggerBrief={async () => {
              const scheduleId = assistant.snapshot?.dailyBrief.scheduleId
              return scheduleId ? assistant.triggerSchedule(scheduleId) : false
            }}
          />
        )}
        {projection && (
          <ThreadFindBar
            open={threadFindOpen}
            query={threadFindQuery}
            matchCount={matchCount}
            activeMatchIndex={clampedFindIndex}
            onQueryChange={(next) => {
              setThreadFindQuery(next)
              setThreadFindIndex(0)
            }}
            onNext={() => jumpToFindIndex(clampedFindIndex + 1)}
            onPrev={() => jumpToFindIndex(clampedFindIndex - 1)}
            onClose={() => setThreadFindOpen(false)}
          />
        )}
        <ConversationTranscript key={timelineKey} threadId={timelineKey} rows={rows}
          assistantIdentity={assistantIdentity}
          stopping={Boolean(pendingRun?.lifecycle?.stopRequested)}
          findQuery={threadFindOpen ? threadFindQuery : ''}
          highlightedRowId={highlightedFindRowId}
          matchedRowIds={matchedFindRowSet}
          scrollToRowRequest={scrollToRowRequest}
          onImplementPlan={writable && projection && !archivedThread && !activeRun && !read?.error ? handleImplementPlan : undefined}
          onCollaboratePlan={collaborationAvailable && projection && !activeRun ? collaborateFromReply : undefined}
          implementingPlan={implementingPlan}
          turnItems={projection?.turnItems}
          runs={projection?.runs}
          messages={projection?.messages}
          taskLaunchCard={taskLaunchCard}
          onOpenTurnDiff={projection ? stableOpenTurnDiff : undefined}
          onOpenChangedFile={projectAvailable && projection ? stableOpenChangedFile : undefined}
          sourceThreadId={projection?.thread.id} citationRef={citationRef} onCite={writable && projection ? insertAssistantCitation : undefined}
          onSideChatQuote={writable && projection && !archivedThread ? stableSideChatQuote : undefined}
          onOpenCitation={openAssistantCitation}
          onOpenRelatedThread={stableOpenRelatedThread}
          onStopSubagent={writable ? handleStopSubagent : undefined}
          stoppingChildThreadId={stoppingSubagentId}
          onForkFromRun={writable && projection && !archivedThread && !read?.error ? stableForkFromRun : undefined}
          onOpenParentThread={projection?.forkOrigin && projection.relations.parent ? stableOpenParentThread : undefined}
          onEditAndRerun={supportsPersonalModes && projection && !activeRun && writable && !read?.error
            ? stableEditAndRerun
            : undefined}
          inlineEdit={inlineMessageEdit}
          failedMessageId={!isChassisUnavailable && canRetryFailedRun ? failedUserMessageId : null}
          retryingFailedRun={Boolean(run && recoveringRunId === run.id)}
          onRetryFailedMessage={!isChassisUnavailable && run && canRetryFailedRun ? stableRetryFailedMessage : undefined}
          working={isTimelineWorking}
          workingWaitingForUser={timelineWorking.waitingForUser}
          workingLabel={workingLabelText}
          workingStartedAt={workingStartedAtIso}
          workingUserMessageId={pendingRun?.userMessageId ?? draftMessage?.id}
          workingHasActivity={pendingRun ? activeRunHasVisibleActivity : false}
          hasOlderHistory={Boolean(projection?.hasOlderHistory)} loadingEarlier={loadingEarlier}
          loadedHistoryPages={projection?.loadedHistory?.pages}
          onLoadEarlier={loadEarlier}
          onQuotePlanStep={writable && projection && !archivedThread && !read?.error && !inlineMessageEdit ? quotePlanStep : undefined}
          onEdit={writable && projection ? stableEditMessage : undefined}
          emptyTitle={target ? '暂无消息' : activeAgentContext ? `与 ${activeAgentContext.name} 开始对话` : undefined}
          hideEmptyState={Boolean(read?.error) || Boolean(isPersonalBriefHost && !activeAgentContext && draftIsEmpty)}
          header={lockedThread?.transcriptHeader}
          footer={taskResult ?? (draftIsEmpty && activeAgentContext ? (
            <div className="mx-auto mb-2 flex flex-wrap items-center justify-center gap-2 text-my-xs text-my-tertiary">
              <span className="inline-flex items-center gap-1.5 rounded-my-base border border-my-line bg-my-panel px-2.5 py-1 text-my-secondary">
                <AgentAvatar avatarId={activeAgentAvatarId} size={15} />
                <span>{activeAgentContext.spaceName}</span>
              </span>
              <span className="inline-flex items-center gap-1 rounded-my-base border border-my-line bg-my-panel px-2.5 py-1">
                <Cpu size={12} aria-hidden="true" />
                <span>{assignedInstance?.displayName ?? activeAgentContext.instanceId ?? '未选择本机引擎'}</span>
              </span>
              {activeAgentContext.skills.length > 0 && (
                <span className="inline-flex items-center gap-1 rounded-my-base border border-my-line bg-my-panel px-2.5 py-1 tabular-nums">
                  <span>{activeAgentContext.skills.length} 项技能</span>
                </span>
              )}
            </div>
          ) : (draftIsEmpty && isPersonalBriefHost && !activeAgentContext && !read?.error ? (
            <AssistantWelcomeHeader
              attentionCount={assistantAttentionCount}
              runningCount={assistantRunningCount}
              onOpenActivity={() => toggleAssistantDrawer('activity')}
            />
          ) : undefined))} />
        <div className="conversation-bottom-dock">
        <div className="my-conversation-column conversation-controls">
          {projection && <>
            <ConversationSubagentBar
              relations={projection.relations}
              onOpenRelatedThread={openRelatedThread}
              onStopSubagent={writable ? handleStopSubagent : undefined}
              stoppingChildThreadId={stoppingSubagentId}
            />
            <ChildThreadApprovals
              cwd={root}
              relations={projection.relations}
              task={task}
              disabled={!writable}
              onOpenRelatedThread={openRelatedThread}
              onResponded={reload}
            />
            <ConversationRuntimeRequests controller={controller} requests={projection.runtimeRequests} disabled={!writable}
              cwd={root} threadId={projection.thread.id} task={task}
              runtimeMode={supportsPersonalModes ? effectiveRuntimeMode : undefined}
              canUpgradeRuntimeMode={supportsPersonalModes && !acpSelection} />
          </>}
          {taskScope?.canSend === false && !hasIpc && <ConversationIssue title="请在 crux 桌面端使用原生对话" />}
          {taskScope?.canSend === false && read?.error && !shouldSuppressDaemonCascadeError(daemonHealth, read.error) && <ConversationIssue title="无法读取会话" reason={read.error}
            actions={<>
              {isDaemonOutdatedError(read.error) && <Button size="sm" variant="outline" onClick={() => useApp.getState().setPage('machines')}>运行状态</Button>}
              <Button size="sm" variant="outline" onClick={reload}>重新读取</Button>
            </>} />}
          {taskScope?.canSend === false && activeSidebarListError && hasSidebarItems && <ConversationIssue title="未能刷新会话列表" reason={listError}
            actions={<>
              {isDaemonOutdatedError(listError) && <Button size="sm" variant="outline" onClick={() => useApp.getState().setPage('machines')}>运行状态</Button>}
              <Button size="sm" variant="outline" onClick={() => setListRevision((value) => value + 1)}>重试</Button>
            </>} />}
          {!showFloatingComposer && annotationBarNode}
        </div>
        {!showFloatingComposer && isPersonalBriefHost && (
          <>
            <AssistantHealthStrip
              message={assistant.error}
              recovery={assistant.errorRecovery}
              detail={assistant.errorDetail}
              busy={assistant.busy}
              restarting={assistant.restartingDaemon}
              onRestartDaemon={assistant.restartDaemon}
              onRetry={() => void assistant.refresh()}
            />
            {writable && (
              <>
                <AssistantSpotlightDock
                  preflights={assistant.snapshot?.preflights ?? []}
                  needsYou={assistant.snapshot?.needsYou ?? []}
                  busy={assistant.busy}
                  onAdoptPreflight={assistant.adoptPreflight}
                  onDiscardPreflight={assistant.discardPreflight}
                  onRespondNeedsYou={assistant.respondNeedsYou}
                  onSelectThread={openAssistantThread}
                  onOpenAllActivity={() => toggleAssistantDrawer('activity')}
                />
                <AssistantIntentHint
                  draftText={composer.draft}
                  busy={assistant.busy}
                  dismissedText={dismissedIntentText}
                  onExecute={handleAssistantIntent}
                  onDismiss={(text) => setDismissedIntentText(text)}
                />
              </>
            )}
            {habitSavedNotice && (
              <div className="my-conversation-column mb-1.5">
                <div
                  role="status"
                  onMouseEnter={() => setHabitNoticeHover(true)}
                  onMouseLeave={() => setHabitNoticeHover(false)}
                  className="flex items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-layer-2 px-3 py-1.5 text-my-xs text-my-secondary"
                >
                  <span className="truncate">已记住习惯：{habitSavedNotice.text}</span>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button size="sm" variant="ghost" onClick={() => {
                      const targetId = habitSavedNotice.id
                      const expectedRevision = habitSavedNotice.revision
                      setHabitSavedNotice(null)
                      if (typeof api.conversationPersonalPreferences === 'function') {
                        void api.conversationPersonalPreferences({ action: 'delete', workspaceKey: workspaceContext.key, id: targetId, expectedRevision })
                      }
                    }}>撤销</Button>
                    <button type="button" className="my-icon-control" aria-label="关闭提示" onClick={() => setHabitSavedNotice(null)}>
                      <X size={12} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
        {!showFloatingComposer && lockedThread && taskScope?.canSend === false && (
          <DisclosureGrid
            key={lockedThread.threadId}
            mode="flow"
            open={showComposerDock}
            className="my-conversation-column conversation-composer-dock-shell"
          >
            {scopedComposerDock && (
              <div className="conversation-composer-dock">{scopedComposerDock}</div>
            )}
          </DisclosureGrid>
        )}
        {!showFloatingComposer && composerNode}
        {!showFloatingComposer && isPersonalBriefHost && !activeAgentContext && draftIsEmpty && writable && !read?.error && (
          <AssistantSuggestionRows
            onHoverPrompt={setHoveredSuggestionPrompt}
            onPickPrompt={(prompt) => {
              composer.setDraft(prompt)
              focusComposerStable()
            }}
          />
        )}
        </div>
    </ChatView>
    {canRenderRightPanel && projection && hostThreadId &&
      <ConversationRightPanel
        key={panelKey}
        panel={panel}
        narrow={narrowPanel}
        expanded={showFullscreenChrome}
        hideToolbar={showFullscreenChrome || (narrowPanel && panel.active?.kind === 'changes') || changesOwnsRightHeader || terminalOwnsRightHeader}
        changesLabel="差异"
        terminalLabel="终端"
        launcher={<ConversationWorkspaceLauncher options={workspaceLauncherOptions} />}
        onToggleExpand={togglePanelFullscreen}
        onHide={hidePanel}
        onCloseSurface={closePanelSurface}
        surfaceActions={renderPanelSurfaceActions}
        threadTitle={threadId => projection.relations.children.find(item => item.childThreadId === threadId)?.title}
      >
        {(surface, selected) => surface.kind === 'changes' ? (
          selected && (
            <Suspense fallback={null}><ConversationChangesPanel
              cwd={root}
              threadId={hostThreadId}
              task={task}
              runs={projection.runs}
              messages={projection.messages}
              turnItems={projection.turnItems ?? []}
              checkpoints={projection.checkpoints}
              surface={surface}
              selected={selected}
              projectAvailable={projectAvailable}
              sessionPaths={sessionPaths}
              freshness={workspaceFreshness}
              deliveryModel={workspaceDelivery}
              linkedSession={linkedSession}
              readOnly={linkedSession?.workspace.isolation === 'readonly'}
              onHandOff={writable && !archivedThread ? handOffToComposer : undefined}
              expanded={showFullscreenChrome}
              ownsPanelHeader={changesOwnsRightHeader}
              onUpdateSurface={panel.open}
              onOpenLauncher={() => panel.openLauncher()}
              onToggleExpand={!narrowPanel && changesOwnsRightHeader ? togglePanelFullscreen : undefined}
              onClose={narrowPanel
                ? () => hidePanel()
                : changesOwnsRightHeader
                  ? () => closePanelSurface(surface)
                  : undefined}
              onOpenFile={projectAvailable ? path => openProjectFile({ path }) : undefined}
              onOpenArtifact={(artifactId, title) => {
                void openArtifact.openArtifactUrl(`open-artifact://artifact/${artifactId}`, title)
              }}
            /></Suspense>
          )
        ) : surface.kind === 'artifact' ? <Suspense fallback={null}><OpenArtifactFrame
          artifactId={surface.artifactId}
          title={surface.title}
          artifactType={surface.artifactType}
          viewUrl={surface.viewUrl}
          threadId={hostThreadId}
          embeddedInTab
          onActionsChange={(handle) => updateArtifactHandle(surface.id, handle)}
          onViewportInsetsChange={(insets) => updateArtifactInsets(surface.id, insets)}
          onSelectAskContext={handleSelectArtifactAskContext}
          onResolved={(info) => openArtifactSurface(conversationArtifactSurface(info))}
          onPromptFromPage={handlePromptFromArtifact}
        /></Suspense> : surface.kind === 'thread' ? selected && <SideThreadPane
          root={root} scopeKey={readScopeKey} hostThreadId={hostThreadId}
          onApprovalsChanged={refreshThreadList}
          threadId={surface.threadId} task={task} interactive={interactive && hasIpc} writable={writable}
          citationRef={sideCitationRef} onOpenCitation={openAssistantCitation}
          onCitationReady={citationRoute?.sideThreadId === surface.threadId ? revealSideCitation : undefined}
          onCite={writable && !archivedThread ? citation => {
            if (currentPanelOwner.current !== panelKey || targetRef.current?.threadId !== hostThreadId ||
              citation.threadId !== surface.threadId || !canInteract()) return
            sideCitationDraftRef.current?.insert(citation)
          } : undefined}
          onOpenParent={() => hidePanel()}
          onMergeBackToParent={writable && !archivedThread && supportsPersonalModes
            ? async ({ sourceThreadId }) => {
              const result = await controller.mergeBackThread({ sourceThreadId })
              if (result.ok) setListRevision(value => value + 1)
              return result
            }
            : undefined}
          onAddToParentDraft={writable ? reference => {
            if (currentPanelOwner.current !== panelKey || targetRef.current?.threadId !== hostThreadId || !canInteract()) return
            composer.addReference({ ...reference, id: JSON.stringify([reference.threadId, reference.messageIds ?? []]) })
            if (narrowPanel) hidePanel(false)
            focusComposer()
          } : undefined}
          renderComposer={({ threadId, controller: childController }) => <ConversationSideThreadComposer root={root}
            scopeKey={sideThreadDraftScope(draftScopeKey, root, hostThreadId)}
            previousScope={privateChat ? sideThreadDraftScope(panelScopeKey, root, hostThreadId) : undefined}
            task={task} threadId={threadId}
            citationDraftRef={sideCitationDraftRef}
            controller={childController} catalog={catalog} writable={writable} />} />
          : (surface.kind === 'file' || surface.kind === 'files') && projectAvailable ? <Suspense fallback={null}><ConversationProjectSurfaces
            selected={selected}
            target={{ cwd: root, threadId: hostThreadId, ...(task && { task }) }}
            surface={surface}
            onSelectDirectory={dir => panel.open(conversationFilesSurface(dir))}
            onOpenFile={path => openProjectFile({ path })}
          /></Suspense>
            : surface.kind === 'requests' ? projection && <ConversationRequestsPanel projection={projection}
              loadingEarlier={loadingEarlier} onLoadEarlier={() => void loadEarlier()} />
            : surface.kind === 'terminal' ? <Suspense fallback={null}><TerminalRightSurface
              selected={selected}
              ownsPanelHeader={terminalOwnsRightHeader}
              conversationKey={terminalConversationKey}
              defaultCwd={terminalCwd}
              defaultLabel={terminalDisplayLabel}
              directoryOptions={terminalContext.options}
              onOpenLauncher={terminalOwnsRightHeader ? () => panel.openLauncher() : undefined}
              onToggleExpand={!narrowPanel && terminalOwnsRightHeader ? togglePanelFullscreen : undefined}
              onHide={terminalOwnsRightHeader ? () => hidePanel() : undefined}
            /></Suspense>
              : null}
      </ConversationRightPanel>}
    {isPersonalBriefHost && assistantDrawerMountedRef.current && (
      <Suspense fallback={null}><AssistantCompanionDrawer
        open={assistantDrawerOpen}
        activeTab={assistantDrawerTab}
        onTabChange={setAssistantDrawerTab}
        onClose={() => {
          setAssistantDrawerOpen(false)
          requestAnimationFrame(() => assistantDrawerTriggerRef.current?.focus({ preventScroll: true }))
        }}
        onSelectThread={openAssistantThread}
        onPrefillDraft={(text) => {
          composer.setDraft(text)
          focusComposerStable()
        }}
        assistant={assistant}
      /></Suspense>
    )}
    {interactive && !hostThreadId && draftArtifact && (
      <aside className="conversation-right-surface" aria-label="产物画布">
        <Suspense fallback={null}><OpenArtifactFrame
          artifactId={draftArtifact.artifactId}
          title={draftArtifact.title}
          artifactType={draftArtifact.artifactType}
          viewUrl={draftArtifact.viewUrl}
          showBack
          onBack={() => setDraftArtifact(null)}
          onSelectAskContext={handleSelectArtifactAskContext}
          onResolved={(info) => setDraftArtifact(conversationArtifactSurface(info))}
          onPromptFromPage={handlePromptFromArtifact}
        /></Suspense>
      </aside>
    )}
      </div>
      {terminalStageDockMounted && (
        <Suspense fallback={null}>
          <TerminalStageDock scope="conversation" />
        </Suspense>
      )}
      {showFloatingComposer && projection && (() => {
        const currentAppThread = threads?.find((item) => item.id === projection.thread.id)
          ?? sidebarAggregatedItems.find((entry) => entry.thread.id === projection.thread.id)?.thread
        const isThreadPinned = Boolean(currentAppThread?.pinnedAt)
        return (
          <Suspense fallback={null}>
            <ConversationFullscreenFloatingDock
              mode={floatingDockMode}
              onModeChange={setFloatingDockMode}
              title={fullscreenConversationTitle}
              running={Boolean(activeRun)}
              pinned={isThreadPinned}
              archived={Boolean(projection.thread.archivedAt)}
              writable={writable}
              pendingApprovalCount={pendingRuntimeRequestCount}
              viewportInsets={activeViewportInsets}
              rows={rows}
              working={isTimelineWorking}
              workingLabel={workingLabelText}
              workingStartedAt={workingStartedAtIso}
              workingWaitingForUser={hasPendingRuntimeRequest}
              runtimeRequestsNode={floatingRuntimeRequestsNode}
              annotationBarNode={annotationBarNode}
              composerNode={composerNode}
              onSwitchToConversationTab={() => {
                if (changesOwnsFullscreenHeader) {
                  setPanelExpanded(false)
                  setFullscreenTab('panel')
                } else {
                  setFullscreenTab('conversation')
                }
              }}
              onOpenSideChat={openSideChatFromPanel}
              onRename={writable && currentAppThread ? () => setManagement({ thread: currentAppThread, cwd: root, title: fullscreenConversationTitle }) : undefined}
              onTogglePin={writable ? () => void changeThread({ type: 'thread.pin', threadId: projection.thread.id, pinned: !isThreadPinned }) : undefined}
              onToggleArchive={writable ? () => void changeThread({ type: 'thread.archive', threadId: projection.thread.id, archived: !projection.thread.archivedAt }) : undefined}
              onDelete={writable && currentAppThread ? () => void requestDeleteThread(currentAppThread, root, fullscreenConversationTitle) : undefined}
            />
          </Suspense>
        )
      })()}
    </div>
  </div></ReasoningTranslationContext.Provider></ChatProjectFileLinks.Provider>
}

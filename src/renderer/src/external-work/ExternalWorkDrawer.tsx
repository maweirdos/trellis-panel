import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { clsx } from 'clsx'
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  FolderPlus,
  GitBranch,
  GitCommitHorizontal,
  Image as ImageIcon,
  Link2,
  Loader2,
  Maximize2,
  PanelRight,
  Paperclip,
  RefreshCw,
  Send,
  X
} from 'lucide-react'
import {
  hasExternalWorkApi,
  type ExternalCodeActivity,
  type ExternalDocReference,
  type ExternalLinkPreview,
  type ExternalWorkAction,
  type ExternalWorkComment,
  type ExternalWorkItem,
  type ExternalWorkItemDetail,
  type ExternalWorkPriority,
  type ExternalWorkStatusCategory
} from '@shared/external-work'
import { sameTaskExternalRef, type TaskExecutionSession } from '@shared/task-execution-session'
import type { CruxStatusCategory } from '@shared/crux'
import { api, hasIpc } from '../api'
import { MarkdownView } from '../components/MarkdownView'
import { useApp } from '../store'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import {
  TaskLaunchAction,
  externalWorkToLaunchSubject,
  useTaskExecutions,
} from '../crux/execution'
import {
  projectRepoMemoryKey,
  resolveAgentBoundRepo,
  resolveAgentRuntimeMode,
} from '@workspace/collaboration/execution/agent-config'
import { useCollaborationPlatform } from '../crux/collaboration-platform-store'
import { useLocalExecutionSlot } from '../crux/local-execution-slot'
import { useCrux } from '../crux/store'
import { IntegrationProductIcon } from '../my/pages/integrations/IntegrationProductIcon'
import { Button, Checkbox, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, Modal, Tooltip } from '../my/ui'
import {
  matchSpacesForExternalItem,
  promoteExternalItemToSpace,
  resolveEffectiveAutoPromote,
  resolveEffectiveJiraMilestones
} from './jira-space-routing'
import { externalLiveKey, useExternalWorkLiveCache } from './live-cache'
import {
  ExternalDeliveryPanel,
  ExternalDocPreview,
  ExternalGitLabDiffPanel
} from './ExternalCompanionPanels'
import { ExternalImageLightbox } from './ExternalImageViewer'
import { ExternalLinkSummaryCard } from './ExternalLinkCard'
import { formatAttachmentSize, formatDateTime } from './format'
import type { ExternalWorkFrontendPlugin, ExternalWorkSourceDescriptor } from './types'

function statusDotClass(category: ExternalWorkStatusCategory): string {
  switch (category) {
    case 'in_progress': return 'ew-dot-progress'
    case 'review': return 'ew-dot-review'
    case 'done': return 'ew-dot-done'
    case 'cancelled': return 'ew-dot-cancelled'
    case 'backlog': return 'ew-dot-backlog'
    default: return 'ew-dot-todo'
  }
}

function priorityTextClass(priority: ExternalWorkPriority): string {
  switch (priority) {
    case 'urgent': return 'text-my-urgent font-medium'
    case 'high': return 'text-my-high font-medium'
    case 'medium': return 'text-my-primary'
    case 'low': return 'text-my-secondary'
    default: return 'text-my-tertiary'
  }
}

function buildSuggestedBranch(item: ExternalWorkItem): string {
  const safeKey = item.ref.displayKey.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'issue'
  const isBug = item.ref.itemKind === 'bug' || /缺陷|bug|故障|报错|异常|修复/i.test(`${item.itemTypeName} ${item.title}`)
  return `${isBug ? 'fix' : 'feat'}/${safeKey}`
}

/** 忠实整理工单正文为标准 Markdown（仅清除孤立列表空符与已由画廊展示的图片占位，不擅自硬拆盒子）。 */
function prepareDescriptionMarkdown(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/^\s*\[截图：.+\]\s*$/gim, '')
    .replace(/\{(?:quote|noformat)\}/gi, '\n')
    .split('\n')
    .filter((line) => !/^\s*[-*•]\s*$/.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 将文本中的 Markdown 链接 [名称](url) 安全渲染为可点击内联链接，供评论与提示文本使用。 */
function InlineLinkedText({ text }: { text: string }): JSX.Element {
  const parts: Array<{ type: 'text'; value: string } | { type: 'link'; label: string; url: string }> = []
  const regex = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g
  let lastIndex = 0
  for (const match of text.matchAll(regex)) {
    const start = match.index ?? 0
    if (start > lastIndex) parts.push({ type: 'text', value: text.slice(lastIndex, start) })
    parts.push({ type: 'link', label: match[1], url: match[2] })
    lastIndex = start + match[0].length
  }
  if (lastIndex < text.length) parts.push({ type: 'text', value: text.slice(lastIndex) })
  return (
    <>
      {parts.map((part, idx) => part.type === 'text' ? (
        <span key={idx}>{part.value}</span>
      ) : (
        <button
          key={idx}
          type="button"
          className="ew-inline-link"
          title={part.url}
          onClick={(event) => {
            event.stopPropagation()
            if (hasIpc) void api.openExternal(part.url)
          }}
        >
          {part.label}
        </button>
      ))}
    </>
  )
}

/** 客户端防御性增强：即使旧版守护进程尚未重启，也能从原始评论补齐 GitLab 仓库名、分支与提交说明。 */
function enrichCodeActivityFromComment(
  activity: ExternalCodeActivity,
  comments: readonly ExternalWorkComment[]
): ExternalCodeActivity {
  if (activity.branch && activity.message) return activity
  const commentId = activity.id.replace(/^code-/, '')
  const rawComment = comments.find((c) => c.id === commentId)
  if (!rawComment) return activity
  const body = rawComment.body
    .replace(/\{(?:quote|noformat)\}/gi, '\n')
    .replace(/\[([^\]|]+)\|(https?:\/\/[^\]]+)\]/gi, '[$1]($2)')
  const ofRepo = body.match(/\bof\s+\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/i)?.[1]?.trim()
  const onBranch = body.match(/\bon\s+branch\s+\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/i)?.[1]?.trim()
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean)
  const msgFromLines = lines.length > 1 ? lines.slice(1).join(' ').replace(/^>\s*/, '').trim() : null
  const msgFromColon = !msgFromLines ? body.match(/\):\s*(.+)$/)?.[1]?.trim() ?? null : null
  const message = activity.message || msgFromLines || msgFromColon
  return {
    ...activity,
    repo: ofRepo || activity.repo,
    branch: activity.branch || onBranch || null,
    message: message || null
  }
}

/** 原生风格状态下拉控件：状态展示与合法流转合一，取代占空间的重复阶段大按钮。 */
function StatusActionDropdown({
  item,
  actions,
  disabled,
  compact = false,
  onSelectAction,
  onOpenDelivery
}: {
  item: ExternalWorkItem
  actions: readonly ExternalWorkAction[]
  disabled: boolean
  compact?: boolean
  onSelectAction: (action: ExternalWorkAction) => void
  onOpenDelivery: () => void
}): JSX.Element {
  if (disabled || actions.length === 0) {
    return (
      <span className="inline-flex items-center gap-1.5 text-my-xs text-my-primary">
        <span className={clsx('ew-column-dot', statusDotClass(item.statusCategory))} aria-hidden="true" />
        <span className="truncate">{item.statusName}</span>
      </span>
    )
  }

  return (
    <Dropdown
      align={compact ? 'left' : 'right'}
      width={220}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          aria-expanded={open}
          aria-haspopup="true"
          onClick={toggle}
          className={clsx(
            'ew-status-trigger',
            compact ? 'is-compact' : 'w-full justify-between'
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span className={clsx('ew-column-dot', statusDotClass(item.statusCategory))} aria-hidden="true" />
            <span className="truncate">{item.statusName}</span>
          </span>
          <ChevronDown size={12} className={clsx('shrink-0 text-my-icon-tertiary transition-transform', open && 'rotate-180')} />
        </button>
      )}
    >
      {(close) => (
        <div className="my-scrollbar max-h-72 overflow-y-auto">
          <DropdownHeader>流转至目标状态</DropdownHeader>
          {actions.map((act) => (
            <DropdownItem
              key={act.id}
              trailing={act.targetStatusName && act.targetStatusName !== act.name ? (
                <span className="text-my-2xs text-my-tertiary">→ {act.targetStatusName}</span>
              ) : undefined}
              onClick={() => {
                close()
                onSelectAction(act)
              }}
            >
              {act.name}
            </DropdownItem>
          ))}
          <DropdownDivider />
          <DropdownItem
            icon={<Send size={13} />}
            onClick={() => {
              close()
              onOpenDelivery()
            }}
          >
            交付回写与流转…
          </DropdownItem>
        </div>
      )}
    </Dropdown>
  )
}

export interface ExternalWorkDrawerProps {
  source: ExternalWorkSourceDescriptor
  plugin: ExternalWorkFrontendPlugin
  summaryItem: ExternalWorkItem
  companion: CompanionHostBridge
  /** 从外部看板拖拽到交付列时可要求自动展开交付伴随标签 */
  initialIntent?: { kind: 'delivery'; actionId?: string; nonce: number } | null
  onClose: () => void
  onScheduleUndoStart: (item: ExternalWorkItem, action: ExternalWorkAction) => void
  onItemMutated: () => Promise<void> | void
}

export function ExternalWorkDrawer({
  source,
  plugin,
  summaryItem,
  companion,
  initialIntent,
  onClose,
  onScheduleUndoStart,
  onItemMutated
}: ExternalWorkDrawerProps): JSX.Element {
  const [detail, setDetail] = useState<ExternalWorkItemDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [refetching, setRefetching] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [propertiesOpen, setPropertiesOpen] = useState(true)
  const [showBotComments, setShowBotComments] = useState(false)
  const [checkedIds, setCheckedIds] = useState<Record<string, boolean>>({})
  const [commentText, setCommentText] = useState('')
  const [sendingComment, setSendingComment] = useState(false)
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const [lightboxAttachmentId, setLightboxAttachmentId] = useState<string | null>(null)
  const [copiedAction, setCopiedAction] = useState<string | null>(null)
  const mounted = useRef(true)
  const handledIntentRef = useRef<number | null>(null)

  const loadDetail = useCallback(async (isRefetch = false) => {
    if (isRefetch) setRefetching(true)
    else setLoading(true)
    setError(null)
    if (!hasIpc || !hasExternalWorkApi(api.externalWork)) {
      setError('当前未加载外部任务源桥接，请完整重启应用后再试。')
      setLoading(false)
      setRefetching(false)
      return
    }
    const result = await api.externalWork.getItem({
      ...source.scope,
      remoteId: summaryItem.ref.remoteId,
      displayKey: summaryItem.ref.displayKey
    })
    if (!mounted.current) return
    if (!result.ok) {
      setError(result.error)
    } else {
      setDetail(result.data)
      useExternalWorkLiveCache.getState().recordSnapshot(
        externalLiveKey(result.data.item.ref),
        { item: result.data.item, detail: result.data }
      )
    }
    setLoading(false)
    setRefetching(false)
  }, [source.scope, summaryItem.ref.remoteId, summaryItem.ref.displayKey])

  useEffect(() => {
    mounted.current = true
    setDetail(null)
    setCheckedIds({})
    setThumbs({})
    setShowBotComments(false)
    setLightboxAttachmentId(null)
    void loadDetail(false)
    return () => { mounted.current = false }
  }, [loadDetail])

  // 后台自动预加载前 4 张图片缩略图，点开全屏灯箱可瞬开
  useEffect(() => {
    if (!detail || !hasIpc || !hasExternalWorkApi(api.externalWork)) return
    const previewTargets = detail.attachments.filter((att) => att.isImage && att.downloadable).slice(0, 4)
    if (previewTargets.length === 0) return
    let cancelled = false
    for (const att of previewTargets) {
      void api.externalWork.readAttachment({
        ...source.scope,
        remoteId: detail.item.ref.remoteId,
        attachmentId: att.id
      }).then((res) => {
        if (cancelled || !mounted.current || !res.ok) return
        setThumbs((prev) => (prev[att.id] ? prev : { ...prev, [att.id]: res.data.dataUrl }))
      }).catch(() => undefined)
    }
    return () => { cancelled = true }
  }, [detail, source.scope])

  const activeItem = detail?.item ?? summaryItem
  const showRail = !companion.isSplit && propertiesOpen
  const cruxSnapshot = useCrux((state) => state.snapshot)
  const workspaceKey = useCrux((state) => state.workspaceContext.key)
  const pendingOpenSession = useTaskExecutions((state) => state.pendingOpenSession)
  const consumePendingOpenSession = useTaskExecutions((state) => state.consumePendingOpenSession)
  const spaceSettings = useCollaborationPlatform((state) => state.spaceSettings)
  const jiraGlobalDefaults = useCollaborationPlatform((state) => state.jiraGlobalDefaults)
  const lastJiraTargetSpaceId = useCollaborationPlatform((state) => state.lastJiraTargetSpaceId)
  const setLastJiraTargetSpaceId = useCollaborationPlatform((state) => state.setLastJiraTargetSpaceId)
  const [adoptingToSpace, setAdoptingToSpace] = useState(false)
  const [spacePickOpen, setSpacePickOpen] = useState(false)
  const [pickedSpaceId, setPickedSpaceId] = useState('')

  const availableSpaces = useMemo(
    () => (cruxSnapshot?.spaces ?? []).filter((sp) => !sp.archived),
    [cruxSnapshot?.spaces],
  )
  const linkedSpaceTask = useMemo(
    () => cruxSnapshot?.tasks.find((item) => sameTaskExternalRef(item.externalRef, activeItem.ref)),
    [activeItem.ref, cruxSnapshot?.tasks],
  )
  const spaceRouting = useMemo(
    () => matchSpacesForExternalItem(activeItem, availableSpaces, spaceSettings, lastJiraTargetSpaceId, detail),
    [activeItem, availableSpaces, detail, lastJiraTargetSpaceId, spaceSettings],
  )
  const orderedSpaces = useMemo(() => {
    const recId = spaceRouting.recommendedSpace?.id
    if (!recId) return availableSpaces
    return [...availableSpaces].sort((a, b) => (a.id === recId ? -1 : b.id === recId ? 1 : 0))
  }, [availableSpaces, spaceRouting.recommendedSpace?.id])

  const handleOpenLinkedSpaceTask = useCallback((taskId: string, spaceId?: string) => {
    const crux = useCrux.getState()
    if (spaceId) crux.setCurrentSpace(spaceId)
    crux.setModule('tasks')
    useApp.getState().setPage('crux')
    crux.openTask(taskId)
  }, [])

  const handleAdoptToSpace = useCallback(async (
    spaceId: string,
    spaceName: string,
    desiredCategory?: CruxStatusCategory
  ): Promise<void> => {
    if (adoptingToSpace || linkedSpaceTask) return
    setAdoptingToSpace(true)
    try {
      const mapping = useCollaborationPlatform.getState().getSpaceJiraMapping(spaceId)
      const milestones = resolveEffectiveJiraMilestones(useCollaborationPlatform.getState().jiraGlobalDefaults, mapping)
      const result = await promoteExternalItemToSpace({
        item: activeItem,
        detail,
        spaceId,
        spaceName,
        desiredCategory,
        milestones
      })
      if (result.ok) {
        setLastJiraTargetSpaceId(spaceId)
        const createdTask = result.task
        useApp.getState().pushToast({
          kind: 'info',
          title: `已纳入空间「${spaceName}」`,
          body: createdTask ? `空间任务 ${createdTask.id} 已建立，历史执行记录与对话将自动衔接` : undefined,
          ...(createdTask
            ? {
                action: {
                  label: '打开任务',
                  onClick: () => handleOpenLinkedSpaceTask(createdTask.id, spaceId),
                },
              }
            : {}),
        })
      }
    } finally {
      setAdoptingToSpace(false)
    }
  }, [activeItem, adoptingToSpace, detail, handleOpenLinkedSpaceTask, linkedSpaceTask, setLastJiraTargetSpaceId])

  /** 方案 C+ 意图分流：仅在「编码实现 (implement)」时自动路由并升格为空间任务；只读排查分析绝不建单。 */
  const handleSessionLaunched = useCallback((session: TaskExecutionSession): void => {
    if (session.intent !== 'implement') return
    if (linkedSpaceTask || availableSpaces.length === 0) return

    const platform = useCollaborationPlatform.getState()
    const routing = matchSpacesForExternalItem(
      activeItem,
      availableSpaces,
      platform.spaceSettings,
      platform.lastJiraTargetSpaceId,
      detail
    )
    if (routing.kind === 'unique' || availableSpaces.length === 1) {
      const target = routing.recommendedSpace ?? availableSpaces[0]
      if (!target) return
      const mapping = platform.getSpaceJiraMapping(target.id)
      if (!resolveEffectiveAutoPromote(platform.jiraGlobalDefaults, mapping)) return
      void handleAdoptToSpace(target.id, target.name, 'in_progress')
      return
    }
    if (platform.jiraGlobalDefaults.autoPromoteOnImplement) {
      setPickedSpaceId(routing.recommendedSpace?.id ?? availableSpaces[0]?.id ?? '')
      setSpacePickOpen(true)
    }
  }, [activeItem, availableSpaces, detail, handleAdoptToSpace, linkedSpaceTask])

  const launchSubject = useMemo(
    () => externalWorkToLaunchSubject(activeItem, detail, source.scope),
    [activeItem, detail, source.scope],
  )

  useEffect(() => {
    if (!pendingOpenSession || pendingOpenSession.taskId !== launchSubject.taskId) return
    companion.openTaskExecution({
      sessionId: pendingOpenSession.sessionId,
      taskId: pendingOpenSession.taskId,
      title: pendingOpenSession.title,
    })
    consumePendingOpenSession(pendingOpenSession.nonce)
  }, [companion, consumePendingOpenSession, launchSubject.taskId, pendingOpenSession])

  const launchImageAnalysisExecution = useCallback(
    async (filename: string): Promise<void> => {
      const store = useTaskExecutions.getState()
      const agents = (cruxSnapshot?.agents ?? []).filter((a) => a.enabled && !a.archived && !a.exclusiveCrewId)
      const chosenAgent = agents[0]
      if (!chosenAgent) {
        useApp.getState().pushToast({
          kind: 'warn',
          title: '请先创建执行 Agent',
          body: '请先在「全部 Agent」中创建至少一个 Agent 并绑定目标业务代码目录。',
        })
        return
      }
      const slot = useLocalExecutionSlot.getState().resolveAgentSlot(chosenAgent.id, {
        runtimeKind: chosenAgent.runtimeKind,
        workingDirectory: chosenAgent.workingDirectory,
      }).slot
      const meta = useCollaborationPlatform.getState().getAgentMeta(chosenAgent.id)
      const candidateRepo =
        resolveAgentBoundRepo(chosenAgent, slot) ||
        useCollaborationPlatform.getState().getProjectRepo(projectRepoMemoryKey(launchSubject)) ||
        ''
      const repoRes = candidateRepo ? await store.inspectRepo(candidateRepo) : null
      const repo = repoRes && repoRes.ok ? repoRes.data : null
      const skills = chosenAgent.skillIds
        .map((id) => cruxSnapshot?.skills.find((s) => s.id === id))
        .filter((s): s is NonNullable<typeof s> => Boolean(s))
        .map((s) => ({ name: s.name, content: s.content }))

      const result = await store.launch({
        workspaceKey,
        spaceId: launchSubject.spaceId,
        taskId: launchSubject.taskId,
        taskTitle: launchSubject.taskTitle,
        ...(launchSubject.taskDescription ? { taskDescription: launchSubject.taskDescription } : {}),
        ...(launchSubject.acceptanceCriteria.length > 0
          ? { acceptanceCriteria: launchSubject.acceptanceCriteria }
          : {}),
        ...(launchSubject.confirmedNotes.length > 0
          ? { confirmedNotes: launchSubject.confirmedNotes }
          : {}),
        ...(launchSubject.pinnedMaterials.length > 0
          ? { pinnedMaterials: launchSubject.pinnedMaterials }
          : {}),
        executor: {
          kind: 'defined_agent',
          agentId: chosenAgent.id,
          agentName: chosenAgent.name,
          ...(chosenAgent.avatarId ? { avatarId: chosenAgent.avatarId } : {}),
        },
        ...(chosenAgent.instructions.trim() ? { executorInstructions: chosenAgent.instructions } : {}),
        ...(skills.length > 0 ? { executorSkills: skills } : {}),
        preferredRuntimeKind: chosenAgent.runtimeKind,
        intent: 'plan',
        isolation: 'readonly',
        ...(repo?.repoRoot ? { repoRoot: repo.repoRoot } : {}),
        ...(repo?.currentBranch ? { baseBranch: repo.currentBranch } : {}),
        runtimeMode: resolveAgentRuntimeMode(meta, slot),
        maxConcurrency: meta.concurrency,
        userNote: `请重点分析截图「${filename}」并定位相关代码`,
        ...(launchSubject.externalRef ? { externalRef: launchSubject.externalRef } : {}),
      })
      if (!result.ok) {
        useApp.getState().pushToast({
          kind: 'error',
          title: '无法启动截图分析执行',
          body: result.error,
        })
        return
      }
      companion.openTaskExecution({
        sessionId: result.data.id,
        taskId: launchSubject.taskId,
        title: `${launchSubject.taskId} · ${launchSubject.taskTitle}`,
      })
    },
    [companion, cruxSnapshot?.agents, cruxSnapshot?.skills, launchSubject, workspaceKey],
  )

  const openDocTab = useCallback((doc: ExternalDocReference, initialPreview?: ExternalLinkPreview | null): void => {
    const key = `ew-doc:${activeItem.ref.remoteId}:${doc.id}`
    companion.openArtifact({
      key,
      kind: 'custom',
      icon: 'doc',
      title: initialPreview?.title || doc.title,
      externalUrl: doc.url,
      allowPairWithAgent: true,
      render: ({ onReferenceToAgent }) => (
        <ExternalDocPreview
          displayKey={activeItem.ref.displayKey}
          doc={doc}
          initialPreview={initialPreview}
          onReferenceToAgent={onReferenceToAgent}
        />
      )
    })
  }, [activeItem.ref.displayKey, activeItem.ref.remoteId, companion])

  const openCommitDiffTab = useCallback((activity: ExternalCodeActivity): void => {
    const key = `ew-commit:${activeItem.ref.remoteId}:${activity.id}`
    companion.openArtifact({
      key,
      kind: 'custom',
      icon: 'doc',
      title: `${activity.refLabel} · ${activity.repo.split('/').pop()?.trim() || activity.repo}`,
      externalUrl: activity.url,
      allowPairWithAgent: true,
      render: ({ onReferenceToAgent }) => (
        <ExternalGitLabDiffPanel
          displayKey={activeItem.ref.displayKey}
          activity={activity}
          onReferenceToAgent={onReferenceToAgent}
        />
      )
    })
  }, [activeItem.ref.displayKey, activeItem.ref.remoteId, companion])

  const openDeliveryTab = useCallback((preferredActionId?: string): void => {
    if (!detail) return
    const key = `ew-delivery:${detail.item.ref.remoteId}`
    companion.openArtifact({
      key,
      kind: 'custom',
      icon: 'delivery',
      title: `交付回写 · ${detail.item.ref.displayKey}`,
      externalUrl: detail.item.ref.url,
      allowPairWithAgent: false,
      render: () => (
        <ExternalDeliveryPanel
          scope={source.scope}
          detail={detail}
          plugin={plugin}
          initialActionId={preferredActionId}
          onCompleted={async () => {
            await loadDetail(true)
            await onItemMutated()
          }}
        />
      )
    })
  }, [companion, detail, loadDetail, onItemMutated, plugin, source.scope])

  useEffect(() => {
    if (!initialIntent || !detail) return
    if (handledIntentRef.current === initialIntent.nonce) return
    handledIntentRef.current = initialIntent.nonce
    if (initialIntent.kind === 'delivery') {
      openDeliveryTab(initialIntent.actionId)
    }
  }, [initialIntent, detail, openDeliveryTab])

  const handleSelectAction = useCallback((action: ExternalWorkAction): void => {
    if (!detail) return
    if (action.semantic === 'start') {
      onScheduleUndoStart(detail.item, action)
    } else {
      openDeliveryTab(action.id)
    }
  }, [detail, onScheduleUndoStart, openDeliveryTab])

  const copyWithFeedback = useCallback((id: string, value: string, toastTitle: string): void => {
    void navigator.clipboard.writeText(value).then(() => {
      setCopiedAction(id)
      window.setTimeout(() => setCopiedAction((prev) => (prev === id ? null : prev)), 1500)
      useApp.getState().pushToast({ kind: 'success', title: toastTitle })
    }).catch(() => undefined)
  }, [])

  const handlePostComment = async (bodyOverride?: string): Promise<void> => {
    const body = (bodyOverride ?? commentText).trim()
    if (!body || sendingComment) return
    if (!hasIpc || !hasExternalWorkApi(api.externalWork)) return
    setSendingComment(true)
    try {
      const result = await api.externalWork.addComment({
        ...source.scope,
        remoteId: activeItem.ref.remoteId,
        displayKey: activeItem.ref.displayKey,
        body,
        commandId: crypto.randomUUID()
      })
      if (!result.ok) {
        useApp.getState().pushToast({ kind: 'error', title: '评论发送失败', body: result.error })
        return
      }
      if (!bodyOverride) setCommentText('')
      useApp.getState().pushToast({ kind: 'success', title: `已向 ${activeItem.ref.displayKey} 发送评论` })
      await loadDetail(true)
      await onItemMutated()
    } finally {
      setSendingComment(false)
    }
  }

  const DetailSlot = plugin.DetailSlot
  const imageAttachments = useMemo(
    () => detail?.attachments.filter((att) => att.isImage) ?? [],
    [detail]
  )
  const fileAttachments = useMemo(
    () => detail?.attachments.filter((att) => !att.isImage) ?? [],
    [detail]
  )
  const descriptionMarkdown = useMemo(
    () => (detail ? prepareDescriptionMarkdown(detail.descriptionText) : ''),
    [detail]
  )

  // 客户端增强代码提交（兼容尚未重启的守护进程）
  const codeActivities = useMemo(() => {
    if (!detail) return []
    return (detail.codeActivities ?? []).map((act) => enrichCodeActivityFromComment(act, detail.comments))
  }, [detail])

  // 将机器人提交评论与人工评论拆分，评论区默认只展示人工讨论，不重复刷屏
  const { humanComments, botCommentCount } = useMemo(() => {
    if (!detail) return { humanComments: [] as ExternalWorkComment[], botCommentCount: 0 }
    const botIds = new Set(codeActivities.map((act) => act.id.replace(/^code-/, '')))
    const human = detail.comments.filter((c) => !botIds.has(c.id))
    return {
      humanComments: human,
      botCommentCount: detail.comments.length - human.length
    }
  }, [detail, codeActivities])

  const displayedComments = showBotComments ? (detail?.comments ?? []) : humanComments

  // 仅当正文真的写了 Markdown 复选框时才渲染清单，绝不把普通文字拼成假勾选框
  const realChecklist = useMemo(() => {
    if (!detail) return []
    const hasMarkdownTask = /^\s*[-*•]?\s*\[[ xX]?\]\s+/m.test(detail.descriptionText)
    return hasMarkdownTask ? detail.brief.checklist : []
  }, [detail])

  const railExtraProps = useMemo(
    () => (detail && plugin.extractRailProperties ? plugin.extractRailProperties(detail) : []),
    [detail, plugin]
  )

  const suggestedBranch = useMemo(() => buildSuggestedBranch(activeItem), [activeItem])
  const hasEvidence = imageAttachments.length > 0 || (detail?.externalDocs.length ?? 0) > 0 || fileAttachments.length > 0

  return (
    <div className="ew-drawer">
      {/* 单层静谧顶栏：严格对齐 crux 原生 collab-task-detail-header 与右侧伴随舞台顶栏 */}
      <header className="ew-drawer-header">
        <Tooltip label="关闭详情 (Esc)">
          <Button size="sm" variant="ghost" aria-label="关闭详情" onClick={onClose}>
            <X size={16} />
          </Button>
        </Tooltip>

        <IntegrationProductIcon provider={source.scope.providerId} size="sm" />
        {activeItem.projectName && (
          <span className="min-w-0 truncate text-my-xs text-my-tertiary">{activeItem.projectName}</span>
        )}
        <span className="shrink-0 font-mono text-my-sm text-my-secondary">{activeItem.ref.displayKey}</span>
        <span className="collab-task-source-chip">{plugin.displayName}</span>
        {linkedSpaceTask && (
          <button
            type="button"
            className="collab-task-source-chip cursor-pointer hover:border-my-line-strong hover:text-my-primary"
            title={`打开关联的空间任务 ${linkedSpaceTask.id}`}
            onClick={() => handleOpenLinkedSpaceTask(linkedSpaceTask.id)}
          >
            <span>已纳入空间 · {linkedSpaceTask.id}</span>
            <ArrowUpRight size={11} aria-hidden="true" />
          </button>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <Tooltip label="刷新远端状态">
            <Button size="sm" variant="ghost" aria-label="刷新远端状态" disabled={refetching} onClick={() => void loadDetail(true)}>
              <RefreshCw size={14} className={clsx(refetching && 'animate-spin motion-reduce:animate-none')} />
            </Button>
          </Tooltip>
          {hasIpc && activeItem.ref.url && (
            <Tooltip label={`在 ${plugin.displayName} 中打开`}>
              <Button size="sm" variant="ghost" aria-label={`在 ${plugin.displayName} 中打开`} onClick={() => void api.openExternal(activeItem.ref.url)}>
                <ArrowUpRight size={15} />
              </Button>
            </Tooltip>
          )}
          {!companion.isSplit && (
            <Tooltip label={propertiesOpen ? '收起属性栏' : '展开属性栏'}>
              <Button
                size="sm"
                variant="ghost"
                aria-label={propertiesOpen ? '收起属性栏' : '展开属性栏'}
                aria-pressed={propertiesOpen}
                onClick={() => setPropertiesOpen((v) => !v)}
              >
                <PanelRight size={15} />
              </Button>
            </Tooltip>
          )}
        </div>
      </header>

      {/* 主体：左纯白文档阅读流 + 右 248px 属性与快捷操作栏（对齐原生 collab-task-detail-body） */}
      <div className={clsx('ew-drawer-body', !showRail && 'is-single')}>
        <div className="ew-doc-pane">
          <div className="ew-doc-scroll my-scrollbar">
            <article className="ew-doc-article" aria-label="外部工单详情">
              {/* 标题区：与右侧属性栏零重复；仅在右栏收起/分屏时展现紧凑内联元信息行 */}
              <header className="flex flex-col gap-2.5">
                <h2 className="text-my-title font-semibold leading-snug text-my-primary">{activeItem.title}</h2>

                {!showRail && (
                  <div className="collab-inline-meta-bar">
                    <TaskLaunchAction
                      subject={launchSubject}
                      snapshot={cruxSnapshot ?? undefined}
                      companion={companion}
                      variant="inline"
                      onSessionLaunched={handleSessionLaunched}
                    />
                    <span className="collab-inline-meta-divider" aria-hidden="true" />
                    <StatusActionDropdown
                      item={activeItem}
                      actions={detail?.actions ?? []}
                      disabled={!detail}
                      compact
                      onSelectAction={handleSelectAction}
                      onOpenDelivery={() => openDeliveryTab()}
                    />
                    <span className="text-my-xs text-my-tertiary">·</span>
                    <span className={clsx('text-my-xs', priorityTextClass(activeItem.priority))}>{activeItem.priorityName}</span>
                    <span className="text-my-xs text-my-tertiary">· {activeItem.assigneeName}</span>
                    <Button size="sm" variant="ghost" disabled={!detail} onClick={() => openDeliveryTab()}>
                      <Send size={12} />
                      <span>交付回写</span>
                    </Button>
                  </div>
                )}

                {activeItem.labels.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {activeItem.labels.slice(0, 6).map((label) => (
                      <span key={label} className="my-chip">{label}</span>
                    ))}
                  </div>
                )}
              </header>

              {loading && !detail && (
                <div className="ew-centered-state py-12" role="status">
                  <Loader2 size={18} className="animate-spin motion-reduce:animate-none text-my-icon-secondary" />
                  <span className="text-my-xs text-my-tertiary">正在同步工单内容与流转状态…</span>
                </div>
              )}

              {error && !detail && (
                <div className="rounded-my-base bg-my-danger-subtle p-4 text-my-sm text-my-danger-text" role="alert">
                  <p className="font-medium">未能读取工单详情</p>
                  <p className="mt-1 text-my-xs">{error}</p>
                  <Button size="sm" variant="outline" className="mt-3" onClick={() => void loadDetail(false)}>
                    <RefreshCw size={12} />重试加载
                  </Button>
                </div>
              )}

              {detail && (
                <>
                  {/* 1. 忠实正文内容：使用 crux 原生 MarkdownView 还原作者原貌，不再硬猜固定模板盒子 */}
                  <section aria-label="工单描述">
                    {descriptionMarkdown ? (
                      <div className="my-chat-prose ew-markdown-body">
                        <MarkdownView content={descriptionMarkdown} />
                      </div>
                    ) : (
                      <p className="text-my-xs text-my-tertiary">远端工单正文为空。</p>
                    )}

                    {/* 仅当工单正文真实存在 Markdown 待办勾选行时展示 */}
                    {realChecklist.length > 0 && (
                      <div className="mt-4 space-y-1 rounded-my-base border border-my-line bg-my-layer-1 p-3">
                        <div className="mb-1.5 flex items-center justify-between text-my-xs text-my-tertiary">
                          <span>正文待办</span>
                          <span className="tabular-nums">
                            {Object.values(checkedIds).filter(Boolean).length}/{realChecklist.length}
                          </span>
                        </div>
                        {realChecklist.map((step) => {
                          const checked = Boolean(checkedIds[step.id])
                          return (
                            <label key={step.id} className="flex cursor-pointer items-start gap-2 rounded-my-base px-1.5 py-1 text-my-sm hover:bg-my-layer-2">
                              <Checkbox
                                checked={checked}
                                onChange={() => setCheckedIds((prev) => ({ ...prev, [step.id]: !prev[step.id] }))}
                              />
                              <span className={clsx('leading-relaxed', checked ? 'line-through text-my-tertiary' : 'text-my-primary')}>
                                <InlineLinkedText text={step.text} />
                              </span>
                            </label>
                          )
                        })}
                      </div>
                    )}

                    {/* 信息缺口轻提示 */}
                    {detail.brief.openQuestions.length > 0 && (
                      <div className="mt-4 space-y-2">
                        {detail.brief.openQuestions.map((item, idx) => (
                          <div key={idx} className="ew-gap-notice">
                            <AlertTriangle size={13} className="mt-0.5 shrink-0 text-my-warning-text" aria-hidden="true" />
                            <div className="min-w-0 flex-1">
                              <p className="text-my-xs font-medium text-my-primary">{item.question}</p>
                              <p className="mt-0.5 text-my-2xs text-my-tertiary">{item.reason}</p>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => copyWithFeedback(`ask-${idx}`, item.draftReply, '已复制追问话术')}
                              >
                                复制话术
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={sendingComment}
                                onClick={() => void handlePostComment(item.draftReply)}
                              >
                                发评论确认
                              </Button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  {/* 2. 附件与关联外链（外链自动升级为图 4 风格摘要卡，点击原位阅读；截图点击弹全屏灯箱） */}
                  {hasEvidence && (
                    <section className="ew-doc-section" aria-label="附件与关联文档">
                      <div className="ew-doc-section-head">
                        <h3 className="ew-doc-section-title">
                          附件与文档（{imageAttachments.length + detail.externalDocs.length + fileAttachments.length}）
                        </h3>
                      </div>

                      {detail.externalDocs.length > 0 && (
                        <div className="space-y-2">
                          {detail.externalDocs.map((doc) => (
                            <ExternalLinkSummaryCard
                              key={doc.id}
                              doc={doc}
                              onPreview={(targetDoc, preview) => openDocTab(targetDoc, preview)}
                            />
                          ))}
                        </div>
                      )}

                      {imageAttachments.length > 0 && (
                        <div className="ew-gallery">
                          {imageAttachments.map((att) => {
                            const thumbUrl = thumbs[att.id]
                            return (
                              <div key={att.id} className="ew-gallery-item">
                                <button
                                  type="button"
                                  className="ew-gallery-trigger"
                                  onClick={() => setLightboxAttachmentId(att.id)}
                                >
                                  <div className="ew-gallery-thumb">
                                    {thumbUrl ? (
                                      <img src={thumbUrl} alt={att.filename} className="ew-gallery-img" />
                                    ) : (
                                      <div className="ew-gallery-placeholder">
                                        <ImageIcon size={16} className="text-my-icon-tertiary" />
                                      </div>
                                    )}
                                    <span className="ew-gallery-zoom-badge" aria-hidden="true">
                                      <Maximize2 size={11} />
                                      <span>查看大图</span>
                                    </span>
                                  </div>
                                  <div className="ew-gallery-meta">
                                    <span className="truncate text-my-xs text-my-primary">{att.filename}</span>
                                    <span className="shrink-0 text-my-2xs text-my-tertiary">
                                      {formatAttachmentSize(att.size) || att.author || '图片'}
                                    </span>
                                  </div>
                                </button>
                              </div>
                            )
                          })}
                        </div>
                      )}

                      {fileAttachments.length > 0 && (
                        <div className="divide-y divide-my-line rounded-my-base border border-my-line bg-my-layer-1">
                          {fileAttachments.map((att) => (
                            <div key={att.id} className="flex items-center gap-2.5 px-3 py-2 text-my-xs">
                              <Paperclip size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                              <span className="min-w-0 flex-1 truncate text-my-primary">{att.filename}</span>
                              {att.size !== null && (
                                <span className="shrink-0 text-my-2xs tabular-nums text-my-tertiary">{formatAttachmentSize(att.size)}</span>
                              )}
                              {hasIpc && activeItem.ref.url && (
                                <button
                                  type="button"
                                  className="shrink-0 text-my-2xs text-my-secondary hover:text-my-primary"
                                  onClick={() => void api.openExternal(activeItem.ref.url)}
                                >
                                  源站下载
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  )}

                  {/* 3. 代码提交记录（点击直接在右侧伴随舞台原位看 GitLab Diff，右上角小图标可外跳） */}
                  {codeActivities.length > 0 && (
                    <section className="ew-doc-section" aria-label="代码提交">
                      <div className="ew-doc-section-head">
                        <h3 className="ew-doc-section-title">代码提交（{codeActivities.length}）</h3>
                        {activeItem.statusCategory === 'todo' && (
                          <button
                            type="button"
                            className="text-my-2xs text-my-success-text hover:underline"
                            onClick={() => openDeliveryTab()}
                          >
                            已有提交，推进状态 →
                          </button>
                        )}
                      </div>

                      <div className="divide-y divide-my-line rounded-my-base border border-my-line bg-my-layer-1">
                        {codeActivities.slice(0, 8).map((act) => (
                          <div key={act.id} className="ew-commit-item">
                            <button
                              type="button"
                              onClick={() => openCommitDiffTab(act)}
                              className="ew-commit-row"
                              title="点击在右侧查看完整代码 Diff"
                            >
                              <GitCommitHorizontal size={14} className="mt-0.5 shrink-0 text-my-success-text" aria-hidden="true" />
                              <div className="min-w-0 flex-1 text-left">
                                <div className="flex items-baseline gap-2">
                                  <span className="shrink-0 rounded-my-base bg-my-layer-2 px-1.5 py-0.5 font-mono text-my-2xs text-my-secondary">
                                    {act.refLabel}
                                  </span>
                                  <span className="min-w-0 flex-1 truncate text-my-xs font-medium text-my-primary">
                                    {act.message || act.summary}
                                  </span>
                                </div>
                                <p className="mt-1 truncate text-my-2xs text-my-tertiary">
                                  {[act.repo, act.branch, act.author, act.at ? formatDateTime(act.at) : null].filter(Boolean).join(' · ')}
                                </p>
                              </div>
                            </button>
                            {hasIpc && (
                              <Tooltip label="在外部浏览器打开此提交">
                                <button
                                  type="button"
                                  aria-label={`在浏览器打开提交 ${act.refLabel}`}
                                  className="ew-icon-btn mr-2 shrink-0"
                                  onClick={() => void api.openExternal(act.url)}
                                >
                                  <ArrowUpRight size={13} />
                                </button>
                              </Tooltip>
                            )}
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* 4. 厂商关联工单与子任务（无数据时完全隐藏，零杂音） */}
                  <DetailSlot detail={detail} compact />

                  {/* 5. 评论讨论流（遵循 crux 原生 task-discussion-thread 视觉语言） */}
                  <section className="ew-doc-section" aria-label="评论">
                    <div className="ew-doc-section-head">
                      <h3 className="ew-doc-section-title">
                        评论{humanComments.length > 0 ? `（${humanComments.length}）` : ''}
                      </h3>
                      {botCommentCount > 0 && (
                        <button
                          type="button"
                          className="text-my-2xs text-my-tertiary hover:text-my-primary"
                          onClick={() => setShowBotComments((v) => !v)}
                        >
                          {showBotComments ? '隐藏代码机器人原文' : `查看机器人原文 (${botCommentCount})`}
                        </button>
                      )}
                    </div>

                    {displayedComments.length === 0 ? (
                      <p className="text-my-xs text-my-tertiary">暂无人工评论。</p>
                    ) : (
                      <div className="space-y-2.5">
                        {displayedComments.map((c) => (
                          <article key={c.id} className="ew-comment-card">
                            <div className="flex items-center gap-2 text-my-xs">
                              <span className="ew-comment-avatar" aria-hidden="true">
                                {(c.author || '?').slice(0, 1)}
                              </span>
                              <span className="font-medium text-my-primary">{c.author}</span>
                              <time className="text-my-2xs tabular-nums text-my-tertiary">
                                {formatDateTime(c.updatedAt ?? c.createdAt) || '—'}
                              </time>
                            </div>
                            <p className="mt-1.5 whitespace-pre-wrap break-words pl-7 text-my-sm leading-relaxed text-my-primary">
                              {c.body ? <InlineLinkedText text={c.body} /> : '(空评论)'}
                            </p>
                          </article>
                        ))}
                      </div>
                    )}
                  </section>

                  {detail.warnings.length > 0 && (
                    <div className="rounded-my-base bg-my-layer-1 px-3 py-2 text-my-2xs text-my-tertiary">
                      {detail.warnings.map((w, idx) => <p key={idx}>提示：{w}</p>)}
                    </div>
                  )}
                </>
              )}
            </article>
          </div>

          {/* 底部常驻简洁评论输入条（无需切换标签即可直接回复同步到远端） */}
          <div className="ew-comment-composer">
            <textarea
              rows={1}
              value={commentText}
              disabled={sendingComment || !detail}
              onChange={(event) => setCommentText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault()
                  void handlePostComment()
                }
              }}
              placeholder={`添加 ${plugin.displayName} 评论（Ctrl + Enter 发送）…`}
              aria-label={`添加 ${plugin.displayName} 评论`}
              className="ew-composer-input"
            />
            <Button
              size="sm"
              variant="primary"
              disabled={!detail || !commentText.trim() || sendingComment}
              onClick={() => void handlePostComment()}
            >
              {sendingComment ? <Loader2 size={13} className="animate-spin motion-reduce:animate-none" /> : <Send size={13} />}
              <span>发送</span>
            </Button>
          </div>
        </div>

        {/* 右侧 248px 原生风格属性与快捷操作栏（背景 bg-my-sidebar，对齐 collab-task-detail-properties） */}
        {showRail && (
          <aside className="ew-drawer-rail my-scrollbar" aria-label="工单属性与操作">
            <TaskLaunchAction
              subject={launchSubject}
              snapshot={cruxSnapshot ?? undefined}
              companion={companion}
              variant="rail"
              onSessionLaunched={handleSessionLaunched}
            />
            {!linkedSpaceTask && availableSpaces.length > 0 && jiraGlobalDefaults.autoPromoteOnImplement && (
              <p className="-mt-1 px-0.5 text-my-2xs leading-relaxed text-my-tertiary">
                {spaceRouting.kind === 'unique' && spaceRouting.recommendedSpace
                  ? `编码实现自动纳入「${spaceRouting.recommendedSpace.name}」 · 只读分析不建单`
                  : '只读分析不建单 · 编码实现后可选归属空间'}
              </p>
            )}

            <section className="ew-rail-group" aria-label="属性">
              <h3 className="ew-rail-heading">属性</h3>
              <dl className="ew-prop-list">
                <div className="ew-prop-row is-control">
                  <dt>状态</dt>
                  <dd>
                    <StatusActionDropdown
                      item={activeItem}
                      actions={detail?.actions ?? []}
                      disabled={!detail}
                      onSelectAction={handleSelectAction}
                      onOpenDelivery={() => openDeliveryTab()}
                    />
                  </dd>
                </div>
                <div className="ew-prop-row">
                  <dt>优先级</dt>
                  <dd className={priorityTextClass(activeItem.priority)}>{activeItem.priorityName}</dd>
                </div>
                <div className="ew-prop-row">
                  <dt>类型</dt>
                  <dd>{activeItem.itemTypeName}</dd>
                </div>
                <div className="ew-prop-row">
                  <dt>负责人</dt>
                  <dd>{activeItem.assigneeName}</dd>
                </div>
                <div className="ew-prop-row">
                  <dt>报告人</dt>
                  <dd>{activeItem.reporterName}</dd>
                </div>
                <div className="ew-prop-row">
                  <dt>项目</dt>
                  <dd>{activeItem.projectName || activeItem.projectKey || '—'}</dd>
                </div>
                <div className="ew-prop-row">
                  <dt>更新</dt>
                  <dd className="tabular-nums text-my-secondary">{formatDateTime(activeItem.updatedAt) || '—'}</dd>
                </div>

                {railExtraProps.map((prop) => (
                  <div key={prop.id} className="ew-prop-row">
                    <dt title={prop.label}>{prop.label}</dt>
                    <dd className={clsx(prop.mono && 'font-mono text-my-2xs')}>{prop.value}</dd>
                  </div>
                ))}
              </dl>
            </section>

            <section className="ew-rail-group" aria-label="快捷操作">
              <h3 className="ew-rail-heading">快捷操作</h3>
              <div className="flex flex-col gap-0.5">
                <button
                  type="button"
                  disabled={!detail}
                  className="ew-rail-action"
                  onClick={() => openDeliveryTab()}
                >
                  <Send size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  <span>交付回写与流转</span>
                </button>
                {linkedSpaceTask ? (
                  <button
                    type="button"
                    className="ew-rail-action"
                    onClick={() => handleOpenLinkedSpaceTask(linkedSpaceTask.id)}
                  >
                    <ArrowUpRight size={13} className="shrink-0 text-my-icon-accent" aria-hidden="true" />
                    <span>打开空间任务 · {linkedSpaceTask.id}</span>
                  </button>
                ) : availableSpaces.length > 0 ? (
                  <Dropdown
                    align="right"
                    width={220}
                    disabled={adoptingToSpace}
                    trigger={({ open, toggle }) => (
                      <button
                        type="button"
                        disabled={adoptingToSpace}
                        aria-expanded={open}
                        onClick={toggle}
                        className="ew-rail-action"
                      >
                        <FolderPlus size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                        <span>{adoptingToSpace ? '正在纳入空间…' : '纳入空间任务'}</span>
                      </button>
                    )}
                  >
                    {(closeMenu) => (
                      <>
                        <DropdownHeader>
                          {spaceRouting.recommendedSpace
                            ? `选择归属空间（推荐：${spaceRouting.recommendedSpace.name}）`
                            : '选择归属空间'}
                        </DropdownHeader>
                        {orderedSpaces.map((sp) => (
                          <DropdownItem
                            key={sp.id}
                            trailing={spaceRouting.recommendedSpace?.id === sp.id ? (
                              <span className="text-my-2xs text-my-tertiary">推荐</span>
                            ) : undefined}
                            onClick={() => {
                              closeMenu()
                              void handleAdoptToSpace(sp.id, sp.name)
                            }}
                          >
                            {sp.name}
                          </DropdownItem>
                        ))}
                      </>
                    )}
                  </Dropdown>
                ) : null}
                {hasIpc && activeItem.ref.url && (
                  <button
                    type="button"
                    className="ew-rail-action"
                    onClick={() => void api.openExternal(activeItem.ref.url)}
                  >
                    <ArrowUpRight size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                    <span>在 {plugin.displayName} 中打开</span>
                  </button>
                )}
                <button
                  type="button"
                  className="ew-rail-action"
                  onClick={() => copyWithFeedback('key', activeItem.ref.displayKey, `已复制单号 ${activeItem.ref.displayKey}`)}
                >
                  {copiedAction === 'key' ? <Check size={13} className="shrink-0 text-my-success-text" /> : <Copy size={13} className="shrink-0 text-my-icon-tertiary" />}
                  <span>复制工单号</span>
                </button>
                {activeItem.ref.url && (
                  <button
                    type="button"
                    className="ew-rail-action"
                    onClick={() => copyWithFeedback('url', activeItem.ref.url, '已复制工单链接')}
                  >
                    {copiedAction === 'url' ? <Check size={13} className="shrink-0 text-my-success-text" /> : <Link2 size={13} className="shrink-0 text-my-icon-tertiary" />}
                    <span>复制工单链接</span>
                  </button>
                )}
                <button
                  type="button"
                  className="ew-rail-action"
                  title={suggestedBranch}
                  onClick={() => copyWithFeedback('branch', suggestedBranch, `已复制分支名 ${suggestedBranch}`)}
                >
                  {copiedAction === 'branch' ? <Check size={13} className="shrink-0 text-my-success-text" /> : <GitBranch size={13} className="shrink-0 text-my-icon-tertiary" />}
                  <span>复制建议分支名</span>
                </button>
              </div>
            </section>
          </aside>
        )}
      </div>

      {/* 多空间未唯一命中时的轻量确认弹窗（方案 C+ 编码实现升格确认） */}
      <Modal
        open={spacePickOpen}
        onClose={() => setSpacePickOpen(false)}
        width={420}
        placement="center"
        ariaLabel="选择归属空间"
      >
        <div className="flex flex-col gap-4 px-6 py-5">
          <div>
            <h2 className="text-my-md font-medium text-my-primary">确认 {activeItem.ref.displayKey} 的归属空间</h2>
            <p className="my-item-description mt-1">{spaceRouting.reason}</p>
          </div>
          <div className="space-y-1.5">
            {orderedSpaces.map((sp) => {
              const selected = pickedSpaceId === sp.id
              const isRec = spaceRouting.recommendedSpace?.id === sp.id
              return (
                <button
                  key={sp.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setPickedSpaceId(sp.id)}
                  className={clsx(
                    'flex w-full items-center justify-between gap-2 rounded-my-base border px-3 py-2 text-left transition-colors',
                    selected
                      ? 'border-my-line-strong bg-my-navigation-selected text-my-primary'
                      : 'border-my-line bg-my-canvas text-my-secondary hover:bg-my-layer-1'
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="my-item-title truncate">{sp.name}</span>
                    <span className="font-mono text-my-2xs text-my-tertiary">{sp.key}</span>
                  </span>
                  {isRec && <span className="my-chip text-my-secondary">推荐</span>}
                </button>
              )
            })}
          </div>
          <div className="flex items-center justify-end gap-2 pt-1">
            <Button size="sm" variant="ghost" onClick={() => setSpacePickOpen(false)}>
              暂不纳入空间
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!pickedSpaceId || adoptingToSpace}
              onClick={() => {
                const sp = availableSpaces.find((item) => item.id === pickedSpaceId)
                setSpacePickOpen(false)
                if (sp) void handleAdoptToSpace(sp.id, sp.name, 'in_progress')
              }}
            >
              纳入所选空间
            </Button>
          </div>
        </div>
      </Modal>

      {/* 全屏居中图片灯箱：滚轮缩放 + 拖拽平移 + 键盘左右切图 + 一键引用问 Agent */}
      <ExternalImageLightbox
        open={Boolean(lightboxAttachmentId)}
        scope={source.scope}
        remoteId={activeItem.ref.remoteId}
        displayKey={activeItem.ref.displayKey}
        issueUrl={activeItem.ref.url}
        attachments={imageAttachments}
        initialAttachmentId={lightboxAttachmentId}
        cachedThumbs={thumbs}
        onClose={() => setLightboxAttachmentId(null)}
        onAskAgent={(att) => {
          void launchImageAnalysisExecution(att.filename)
        }}
      />
    </div>
  )
}

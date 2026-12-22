import './external-work.css'
import { clsx } from 'clsx'
import {
  AlertTriangle,
  ArrowUpRight,
  Bug,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  GitCommitHorizontal,
  Image as ImageIcon,
  ImageOff,
  Layers,
  Loader2,
  Maximize2,
  PanelRight,
  Paperclip,
  RefreshCw,
  Send,
  Sparkles,
  User,
  Wrench,
  X
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { MarkdownView } from '@/components/MarkdownView'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { TaskLaunchAction } from '@/crux/execution/TaskLaunchAction'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { externalWorkToLaunchSubject } from '@workspace/collaboration/execution/subjects'
import { useCrux } from '@/crux/store'
import { PriorityIcon } from '@/my/icons'
import { IntegrationProductIcon } from '@/my/pages/integrations/IntegrationProductIcon'
import { Button, CopyMorphIcon, DisclosureGrid, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, LazyStage, Modal, Tooltip } from '@/my/ui'
import { useApp } from '@/store'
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
import {
  PANEL_READONLY_UNAVAILABLE,
  matchesExternalPanelIdentity,
  type TaskExecutionContextReceiptFirstTurnState,
  type TaskExecutionSession,
} from '@shared/task-execution-session'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import { canReadTaskSpace } from '@workspace/collaboration/task-detail/task-access'
import {
  ExternalDeliveryPanel,
  ExternalDocPreview,
  ExternalGitLabDiffPanel
} from './ExternalCompanionPanels'
import { ExternalImageLightbox } from './ExternalImageViewer'
import { ExternalLinkSummaryCard } from './ExternalLinkCard'
import {
  getCachedExternalAttachment,
  invalidateCachedExternalAttachment,
  loadExternalAttachment
} from './attachment-cache'
import { issueProjectChanged, linkedIssue } from './delivery-task'
import { formatAttachmentSize, formatDateTime } from './format'
import {
  automaticJiraSpace,
  isStartAction,
  matchSpacesForExternalItem,
  promoteExternalItemToSpace,
  resolveEffectiveJiraMilestones,
} from './jira-space-routing'
import { externalLiveKey, useExternalWorkLiveCache } from './live-cache'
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

function drawerTypeMeta(item: ExternalWorkItem): { tone: 'bug' | 'story' | 'improve' | 'epic' | 'task'; label: string } {
  const label = item.itemTypeName?.trim() || '工单'
  if (item.ref.itemKind === 'bug' || /缺陷|bug|故障|报错|问题|异常/i.test(label)) return { tone: 'bug', label }
  if (item.ref.itemKind === 'epic' || /epic|史诗/i.test(label)) return { tone: 'epic', label }
  if (/优化|改进|重构|enhancement|improvement|调优/i.test(label)) return { tone: 'improve', label }
  if (item.ref.itemKind === 'story' || /需求|故事|story|feature|功能/i.test(label)) return { tone: 'story', label }
  return { tone: 'task', label }
}

function DrawerTypeIcon({ tone }: { tone: 'bug' | 'story' | 'improve' | 'epic' | 'task' }): JSX.Element {
  switch (tone) {
    case 'bug': return <Bug size={12} aria-hidden="true" />
    case 'story': return <Sparkles size={12} aria-hidden="true" />
    case 'improve': return <Wrench size={12} aria-hidden="true" />
    case 'epic': return <Layers size={12} aria-hidden="true" />
    default: return <CheckSquare size={12} aria-hidden="true" />
  }
}

function DrawerPersonValue({ name }: { name: string }): JSX.Element {
  const clean = name.trim()
  if (!clean || clean === '未指派' || clean === '—') {
    return (
      <span className="inline-flex items-center gap-1.5 text-my-tertiary">
        <span className="ew-mini-avatar is-unassigned" aria-hidden="true"><User size={10} /></span>
        <span>未指派</span>
      </span>
    )
  }
  let hash = 0
  for (let i = 0; i < clean.length; i += 1) hash = (hash * 31 + clean.charCodeAt(i)) >>> 0
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <span className={clsx('ew-mini-avatar', `is-tone-${hash % 5}`)} aria-hidden="true">
        {clean.slice(0, 1).toUpperCase()}
      </span>
      <span className="truncate text-my-primary">{clean}</span>
    </span>
  )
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
  if (disabled) {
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
            compact ? 'is-compact' : 'is-rail'
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span className={clsx('ew-column-dot', statusDotClass(item.statusCategory))} aria-hidden="true" />
            <span className="truncate">{item.statusName}</span>
          </span>
          <ChevronDown
            size={12}
            className="ew-chevron-flip shrink-0 text-my-icon-tertiary"
            data-open={open || undefined}
            aria-hidden="true"
          />
        </button>
      )}
    >
      {(close) => {
        return (
          <div className="my-scrollbar max-h-72 overflow-y-auto">
            {actions.length > 0 && <DropdownHeader>流转至目标状态</DropdownHeader>}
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
            {actions.length > 0 && <DropdownDivider />}
            <DropdownItem icon={<Send size={13} />} onClick={() => {
              close()
              onOpenDelivery()
            }}>
              提测与记录
            </DropdownItem>
          </div>
        )
      }}
    </Dropdown>
  )
}

export interface ExternalWorkDrawerProps {
  source: ExternalWorkSourceDescriptor
  plugin: ExternalWorkFrontendPlugin
  summaryItem: ExternalWorkItem
  companion: CompanionHostBridge
  /** 分栏审阅模式下内嵌右栏时隐藏关闭按钮，保留清晰面包屑与动作 */
  hideCloseButton?: boolean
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
  hideCloseButton = false,
  initialIntent,
  onClose,
  onScheduleUndoStart,
  onItemMutated
}: ExternalWorkDrawerProps): JSX.Element {
  const activeIssueKey = useRef('')
  activeIssueKey.current = externalLiveKey(summaryItem.ref)
  const entryAtOpen = useExternalWorkLiveCache.getState().entries[activeIssueKey.current]
  const cachedEntry = entryAtOpen?.detail?.item.ref.connectionRevision === source.scope.connectionRevision ? entryAtOpen : undefined
  const [detail, setDetail] = useState<ExternalWorkItemDetail | null>(() => cachedEntry?.detail ?? null)
  const [loading, setLoading] = useState(() => !cachedEntry?.detail)
  const [refetching, setRefetching] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const drawer = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState(false)
  const [propertiesOpen, setPropertiesOpen] = useState(true)
  const [propertiesModal, setPropertiesModal] = useState(false)
  useLayoutEffect(() => {
    const node = drawer.current
    if (!node) return
    const measure = (): void => setNarrow(node.clientWidth <= 620)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const [showBotComments, setShowBotComments] = useState(false)
  const [warningsOpen, setWarningsOpen] = useState(false)
  const [commentText, setCommentText] = useState('')
  const [sendingComment, setSendingComment] = useState(false)
  const [thumbs, setThumbs] = useState<Record<string, string>>(() => {
    const initialDetail = cachedEntry?.detail
    if (!initialDetail) return {}
    const seeded: Record<string, string> = {}
    for (const att of initialDetail.attachments) {
      if (!att.isImage || !att.downloadable) continue
      const hit = getCachedExternalAttachment(source.scope, initialDetail.item.ref.remoteId, att.id)
      if (hit) seeded[att.id] = hit.url
    }
    return seeded
  })
  const [thumbErrors, setThumbErrors] = useState<Record<string, string>>({})
  const [lightboxAttachmentId, setLightboxAttachmentId] = useState<string | null>(null)
  const [copiedAction, setCopiedAction] = useState<string | null>(null)
  const mounted = useRef(true)
  const handledIntentRef = useRef<number | null>(null)

  const readId = useRef(0)
  const loadDetail = useCallback(async (isRefetch = false) => {
    const request = ++readId.current
    if (isRefetch) setRefetching(true)
    else setLoading(true)
    setError(null)
    if (!hasIpc || !hasExternalWorkApi(api.externalWork)) {
      setError('外部任务源未就绪，请重启应用后重试')
      setLoading(false)
      setRefetching(false)
      return
    }
    const result = await api.externalWork.getItem({
      ...source.scope,
      remoteId: summaryItem.ref.remoteId,
      displayKey: summaryItem.ref.displayKey
    }).catch(() => ({ ok: false as const, error: '工单读取失败，请重试' }))
    if (!mounted.current || request !== readId.current || activeIssueKey.current !== externalLiveKey(summaryItem.ref)) return
    if (!result.ok) {
      setError(result.error)
    } else if (externalLiveKey(result.data.item.ref) !== activeIssueKey.current ||
      result.data.item.ref.connectionRevision !== source.scope.connectionRevision) {
      setError('工单来源已变化，请刷新。')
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
    const entry = useExternalWorkLiveCache.getState().entries[externalLiveKey(summaryItem.ref)]
    const cachedDetail = entry?.detail?.item.ref.connectionRevision === source.scope.connectionRevision ? entry.detail : null
    setDetail(cachedDetail)
    setLoading(!cachedDetail)
    setError(null)
    setShowBotComments(false)
    setWarningsOpen(false)
    setLightboxAttachmentId(null)
    setThumbErrors({})
    if (cachedDetail) {
      const seeded: Record<string, string> = {}
      for (const att of cachedDetail.attachments) {
        if (!att.isImage || !att.downloadable) continue
        const hit = getCachedExternalAttachment(source.scope, cachedDetail.item.ref.remoteId, att.id)
        if (hit) seeded[att.id] = hit.url
      }
      setThumbs(seeded)
      // 缓存未过期时不阻断显示，超过 30 秒在后台静默保鲜
      if (!entry || Date.now() - entry.lastCheckedAt > 30_000) {
        void loadDetail(true)
      }
    } else {
      setThumbs({})
      void loadDetail(false)
    }
    return () => { mounted.current = false }
  }, [loadDetail, source.scope, summaryItem.ref])

  // 共享 Blob 缓存 + 单飞去重拉取前 6 张截图，命中缓存 0ms 瞬开并与全屏灯箱复用同一请求
  useEffect(() => {
    if (!detail || !hasIpc || !hasExternalWorkApi(api.externalWork)) return
    const previewTargets = detail.attachments.filter((att) => att.isImage && att.downloadable).slice(0, 6)
    if (previewTargets.length === 0) return
    let cancelled = false
    const immediate: Record<string, string> = {}
    const pending: typeof previewTargets = []
    for (const att of previewTargets) {
      const hit = getCachedExternalAttachment(source.scope, detail.item.ref.remoteId, att.id)
      if (hit) immediate[att.id] = hit.url
      else pending.push(att)
    }
    if (Object.keys(immediate).length > 0) {
      setThumbs((prev) => ({ ...immediate, ...prev }))
    }
    for (const att of pending) {
      void loadExternalAttachment(source.scope, detail.item.ref.remoteId, att.id).then((res) => {
        if (cancelled || !mounted.current) return
        if (res.ok) {
          setThumbs((prev) => (prev[att.id] ? prev : { ...prev, [att.id]: res.data.url }))
          setThumbErrors((prev) => {
            if (!prev[att.id]) return prev
            const next = { ...prev }
            delete next[att.id]
            return next
          })
        } else {
          setThumbErrors((prev) => ({ ...prev, [att.id]: res.error }))
        }
      }).catch(() => {
        if (cancelled || !mounted.current) return
        setThumbErrors((prev) => ({ ...prev, [att.id]: '预览加载失败' }))
      })
    }
    return () => { cancelled = true }
  }, [detail, source.scope])

  const retryThumb = useCallback((attachmentId: string): void => {
    if (!detail) return
    invalidateCachedExternalAttachment(source.scope, detail.item.ref.remoteId, attachmentId)
    setThumbs((prev) => {
      if (!prev[attachmentId]) return prev
      const next = { ...prev }
      delete next[attachmentId]
      return next
    })
    setThumbErrors((prev) => {
      if (!prev[attachmentId]) return prev
      const next = { ...prev }
      delete next[attachmentId]
      return next
    })
    void loadExternalAttachment(source.scope, detail.item.ref.remoteId, attachmentId).then((res) => {
      if (!mounted.current) return
      if (res.ok) {
        setThumbs((prev) => ({ ...prev, [attachmentId]: res.data.url }))
      } else {
        setThumbErrors((prev) => ({ ...prev, [attachmentId]: res.error }))
      }
    })
  }, [detail, source.scope])

  const activeItem = detail?.item ?? summaryItem
  const showRail = !companion.isSplit && !narrow && propertiesOpen && !propertiesModal
  const cruxSnapshot = useCrux((state) => state.snapshot)
  const context = useCrux((state) => state.workspaceContext)
  const pendingOpenSession = useTaskExecutions((state) => state.pendingOpenSession)
  const executionSessions = useTaskExecutions((state) => state.sessions)
  const consumePendingOpenSession = useTaskExecutions((state) => state.consumePendingOpenSession)
  const setLastJiraTargetSpaceId = useCollaborationPlatform((state) => state.setLastJiraTargetSpaceId)
  const linkedTasks = useMemo(
    () => cruxSnapshot?.tasks.filter(task => linkedIssue(task, activeItem.ref)) ?? [],
    [activeItem.ref, cruxSnapshot?.tasks]
  )

  const linkedSpaceTask = linkedTasks[0]
  const conflictingSource = linkedTasks.length > 1 || Boolean(linkedSpaceTask && issueProjectChanged(linkedSpaceTask, activeItem.ref))
  const availableSpaces = useMemo(
    () => cruxSnapshot && context.state !== 'access-revoked'
      ? cruxSnapshot.spaces.filter(space => !space.archived && canReadTaskSpace(cruxSnapshot, context, space.id))
      : [],
    [context, cruxSnapshot],
  )
  const launchSubject = useMemo(() => {
    const base = externalWorkToLaunchSubject(activeItem, detail, source.scope)
    return linkedSpaceTask?.executor
      ? { ...base, workspaceKey: context.key, executorRef: linkedSpaceTask.executor }
      : { ...base, workspaceKey: context.key }
  }, [activeItem, context.key, detail, linkedSpaceTask?.executor, source.scope])

  const linkedTaskIdentity = useMemo(
    () =>
      linkedSpaceTask
        ? {
            id: linkedSpaceTask.id,
            spaceId: linkedSpaceTask.spaceId,
            createdAt: linkedSpaceTask.createdAt,
            externalRef: linkedSpaceTask.externalRef,
          }
        : undefined,
    [linkedSpaceTask],
  )

  const launchedSessionIdsRef = useRef<Set<string>>(new Set())
  const autoLinkAttemptedRef = useRef<Set<string>>(new Set())

  const handleOpenLinkedSpaceTask = useCallback((taskId: string, spaceId?: string): void => {
    const crux = useCrux.getState()
    if (spaceId) crux.setCurrentSpace(spaceId)
    crux.setModule('tasks')
    useApp.getState().setPage('crux')
    crux.openTask(taskId)
  }, [])

  // P0 #6/#7：不在 preparing/queued 阶段提前建空间任务；仅登记本次主动启动的会话 ID，待真实首轮入队/运行后再安全关联。
  const handleSessionLaunched = useCallback((session: TaskExecutionSession): void => {
    if (session.intent !== 'implement') return
    launchedSessionIdsRef.current.add(session.id)
  }, [])

  useEffect(() => {
    if (linkedSpaceTask || conflictingSource || !detail || error || availableSpaces.length === 0) return
    if (context.state === 'access-revoked') return
    const admittedStates = new Set<TaskExecutionContextReceiptFirstTurnState>([
      'admitted',
      'delivered',
      'active',
      'settled',
    ])
    const readySession = executionSessions.find((session) => {
      if (!launchedSessionIdsRef.current.has(session.id)) return false
      if (session.intent !== 'implement' || session.linkedTask || !session.threadId) return false
      const firstTurnState = session.contextReceipt?.firstTurnState
      const reachedExecution =
        (firstTurnState !== undefined && admittedStates.has(firstTurnState)) ||
        session.status === 'running' ||
        session.status === 'completed' ||
        session.status === 'awaiting_review'
      if (!reachedExecution) return false
      return matchesExternalPanelIdentity(session, launchSubject, linkedTaskIdentity).matched
    })
    if (!readySession) return

    const dedupeKey = `${context.key}:${externalLiveKey(activeItem.ref)}:${source.scope.connectionRevision}:${readySession.id}`
    if (autoLinkAttemptedRef.current.has(dedupeKey)) return

    const platform = useCollaborationPlatform.getState()
    const routing = matchSpacesForExternalItem(
      activeItem,
      availableSpaces,
      platform.spaceSettings,
      platform.lastJiraTargetSpaceId,
      detail,
    )
    const target = automaticJiraSpace(
      routing,
      availableSpaces,
      platform.spaceSettings,
      platform.jiraGlobalDefaults,
    )
    if (!target) return

    const mapping = platform.getSpaceJiraMapping(target.id)
    const milestones = resolveEffectiveJiraMilestones(platform.jiraGlobalDefaults, mapping)
    const isConnectedTeam = context.key !== 'local' && context.state === 'connected'
    const validTeamActor =
      isConnectedTeam && context.actorId && (target.memberIds.length === 0 || target.memberIds.includes(context.actorId))
        ? context.actorId
        : undefined
    const localOwnerId =
      context.key === 'local'
        ? cruxSnapshot?.members.find(member => member.role === 'owner')?.id
        : undefined
    const assigneeIds = validTeamActor ? [validTeamActor] : localOwnerId ? [localOwnerId] : undefined

    // 同一 session.id 仅尝试一次自动关联，失败/异常不删去重键，杜绝流式轮询期间重复 createTask 请求风暴
    autoLinkAttemptedRef.current.add(dedupeKey)
    const snapshotWorkspaceKey = context.key
    const snapshotActorId = context.actorId
    const snapshotIssueKey = externalLiveKey(activeItem.ref)

    void promoteExternalItemToSpace({
      item: activeItem,
      detail,
      spaceId: target.id,
      spaceName: target.name,
      desiredCategory: 'in_progress',
      milestones,
      startWorkflow: isConnectedTeam,
      ...(assigneeIds ? { assigneeIds } : {}),
    }).then((result) => {
      const now = useCrux.getState().workspaceContext
      if (
        !mounted.current ||
        now.key !== snapshotWorkspaceKey ||
        now.actorId !== snapshotActorId ||
        activeIssueKey.current !== snapshotIssueKey
      ) {
        return
      }
      if (result.ok) {
        setLastJiraTargetSpaceId(target.id)
      }
    }).catch(() => {
      // 保留该 session.id 的已尝试标记，避免后台轮询重试风暴
    })
  }, [
    activeItem,
    availableSpaces,
    conflictingSource,
    context.actorId,
    context.key,
    context.state,
    cruxSnapshot?.members,
    detail,
    error,
    executionSessions,
    launchSubject,
    linkedSpaceTask,
    linkedTaskIdentity,
    setLastJiraTargetSpaceId,
    source.scope.connectionRevision,
  ])

  useEffect(() => {
    const pending = executionSessions.find(session => session.id === pendingOpenSession?.sessionId)
    if (!pendingOpenSession || pendingOpenSession.taskId !== launchSubject.taskId || !pending) return
    if (!matchesExternalPanelIdentity(pending, launchSubject, linkedTaskIdentity).matched) return
    companion.openTaskExecution({
      sessionId: pendingOpenSession.sessionId,
      taskId: pendingOpenSession.taskId,
      title: pendingOpenSession.title,
    })
    consumePendingOpenSession(pendingOpenSession.nonce)
  }, [companion, consumePendingOpenSession, executionSessions, launchSubject, linkedTaskIdentity, pendingOpenSession])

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

  const openDeliveryTab = useCallback((preferredActionId?: string, session?: TaskExecutionSession): void => {
    if (!detail || conflictingSource || error) return
    const key = `ew-delivery:${externalLiveKey(detail.item.ref)}:${source.scope.connectionRevision}`
    companion.openArtifact({
      key,
      kind: 'custom',
      icon: 'delivery',
      title: `提测与记录 · ${detail.item.ref.displayKey}`,
      externalUrl: detail.item.ref.url,
      allowPairWithAgent: false,
      render: () => (
        <ExternalDeliveryPanel
          scope={source.scope}
          detail={detail}
          plugin={plugin}
          task={linkedSpaceTask}
          session={session}
          onOpenSession={row => companion.openTaskExecution({
            sessionId: row.id, taskId: row.taskId, title: `${row.taskId} · ${row.brief.taskTitle}`, showVerification: true
          })}
          initialActionId={preferredActionId}
          onCompleted={async fresh => {
            if (!mounted.current || activeIssueKey.current !== externalLiveKey(fresh.item.ref)) return
            setDetail(fresh)
            await onItemMutated()
          }}
        />
      )
    })
  }, [companion, conflictingSource, detail, error, linkedSpaceTask, onItemMutated, plugin, source.scope])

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
    if (isStartAction(action)) {
      onScheduleUndoStart(detail.item, action)
    } else {
      openDeliveryTab(action.id)
    }
  }, [detail, onScheduleUndoStart, openDeliveryTab])

  const copyWithFeedback = useCallback((id: string, value: string): void => {
    void navigator.clipboard.writeText(value).then(() => {
      setCopiedAction(id)
      window.setTimeout(() => setCopiedAction((prev) => (prev === id ? null : prev)), 1500)
    }).catch(() => useApp.getState().pushToast({ kind: 'error', title: '复制失败，请重试' }))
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

  const railExtraProps = useMemo(
    () => (detail && plugin.extractRailProperties ? plugin.extractRailProperties(detail) : []),
    [detail, plugin]
  )

  // 将扩展字段按语义归组：人物类并入「参与人」、版本类用等宽胶囊呈现，避免十行平铺堆砌
  const { extraPeopleProps, extraDetailProps } = useMemo(() => {
    const people: typeof railExtraProps[number][] = []
    const others: typeof railExtraProps[number][] = []
    for (const prop of railExtraProps) {
      if (/人员|测试人|开发人|验收人|经办|处理人|负责人|关注/i.test(prop.label)) {
        people.push(prop)
      } else {
        others.push(prop)
      }
    }
    return { extraPeopleProps: people, extraDetailProps: others }
  }, [railExtraProps])

  // 客户端防御性过滤：已有截图或关联文档的工单不再弹出「正文信息偏少」误报（兼容未重启的后台进程）
  const visibleOpenQuestions = useMemo(() => {
    if (!detail) return []
    const hasVisualEvidence = imageAttachments.length > 0 || detail.externalDocs.length > 0
    if (!hasVisualEvidence) return detail.brief.openQuestions
    return detail.brief.openQuestions.filter(
      (q) => !/正文信息偏少|正文较简短|描述字数不足/.test(`${q.question} ${q.reason}`)
    )
  }, [detail, imageAttachments.length])

  const typeMeta = useMemo(() => drawerTypeMeta(activeItem), [activeItem])

  const hasEvidence = imageAttachments.length > 0 || (detail?.externalDocs.length ?? 0) > 0 || fileAttachments.length > 0

  const properties = (
    <aside className="ew-drawer-rail my-scrollbar" aria-label="工单属性与操作">
      <section className="ew-rail-primary-stack" aria-label="工作区">
        <TaskLaunchAction
          subject={launchSubject}
          snapshot={cruxSnapshot ?? undefined}
          companion={companion}
          variant="rail"
          disabled={!detail || Boolean(error) || conflictingSource}
          onSessionLaunched={handleSessionLaunched}
        />

        {linkedSpaceTask && (
          <button
            type="button"
            className="ew-rail-linked-row"
            onClick={() => handleOpenLinkedSpaceTask(linkedSpaceTask.id, linkedSpaceTask.spaceId)}
          >
            <span className="truncate">已关联空间任务 · <span className="font-mono">{linkedSpaceTask.id}</span></span>
            <ArrowUpRight size={12} className="shrink-0" aria-hidden="true" />
          </button>
        )}
      </section>

      <section className="ew-rail-group" aria-label="属性">
        <div className="ew-rail-heading-row">
          <h3 className="ew-rail-heading">属性</h3>
          {propertiesModal && (
            <Tooltip label="关闭属性">
              <button
                type="button"
                className="my-icon-control ew-rail-icon-btn"
                aria-label="关闭属性"
                onClick={() => setPropertiesModal(false)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
        </div>
        <dl className="ew-prop-list">
          {!narrow && <>
            <div className="ew-prop-row is-control">
              <dt>状态</dt>
              <dd>
                <StatusActionDropdown
                  item={activeItem}
                  actions={detail?.actions ?? []}
                  disabled={!detail || conflictingSource || Boolean(error)}
                  onSelectAction={handleSelectAction}
                  onOpenDelivery={() => openDeliveryTab()}
                />
              </dd>
            </div>
            <div className="ew-prop-row is-control">
              <dt>优先级</dt>
              <dd>
                <span className={clsx('inline-flex items-center gap-1.5 text-my-xs', priorityTextClass(activeItem.priority))}>
                  <PriorityIcon priority={activeItem.priority} size={12} />
                  <span>{activeItem.priorityName}</span>
                </span>
              </dd>
            </div>
          </>}
          <div className="ew-prop-row is-control">
            <dt>类型</dt>
            <dd>
              <span className={clsx('inline-flex items-center gap-1.5 text-my-xs ew-type-inline', `is-${typeMeta.tone}`)}>
                <DrawerTypeIcon tone={typeMeta.tone} />
                <span>{typeMeta.label}</span>
              </span>
            </dd>
          </div>
          {extraDetailProps.map((prop) => {
            const isVersionLike = prop.mono || /版本|version|epic/i.test(prop.label)
            return (
              <div key={prop.id} className="ew-prop-row is-control">
                <dt title={prop.label}>{prop.label}</dt>
                <dd className={clsx(isVersionLike && 'font-mono text-my-2xs text-my-primary')}>
                  {prop.value}
                </dd>
              </div>
            )
          })}
          <div className="ew-prop-row">
            <dt>更新于</dt>
            <dd className="tabular-nums text-my-secondary">{formatDateTime(activeItem.updatedAt) || '—'}</dd>
          </div>
        </dl>
      </section>

      {/* 3. 参与人（统一迷你头像，对齐同一 64px 标签列） */}
      <section className="ew-rail-group" aria-label="参与人">
        <h3 className="ew-rail-heading">参与人</h3>
        <dl className="ew-prop-list">
          <div className="ew-prop-row is-control">
            <dt>负责人</dt>
            <dd><DrawerPersonValue name={activeItem.assigneeName} /></dd>
          </div>
          <div className="ew-prop-row is-control">
            <dt>报告人</dt>
            <dd><DrawerPersonValue name={activeItem.reporterName} /></dd>
          </div>
          {extraPeopleProps.map((prop) => (
            <div key={prop.id} className="ew-prop-row is-control">
              <dt title={prop.label}>{prop.label}</dt>
              <dd><DrawerPersonValue name={prop.value} /></dd>
            </div>
          ))}
        </dl>
      </section>
    </aside>
  )

  return (
    <div className="ew-drawer" ref={drawer}>
      {/* 单层静谧顶栏：严格对齐 crux 原生 collab-task-detail-header 与右侧伴随舞台顶栏 */}
      <header className="ew-drawer-header">
        {!hideCloseButton && (
          <Tooltip label="关闭详情 (Esc)">
            <button type="button" className="my-icon-control" aria-label="关闭详情" onClick={onClose}>
              <X size={15} aria-hidden="true" />
            </button>
          </Tooltip>
        )}

        <IntegrationProductIcon provider={source.scope.providerId} size="sm" />
        {activeItem.projectName && (
          <span className="min-w-0 truncate text-my-xs text-my-tertiary">{activeItem.projectName}</span>
        )}
        <Tooltip label={copiedAction === 'key' ? '已复制单号' : `点击复制单号 ${activeItem.ref.displayKey}`} side="bottom">
          <button
            type="button"
            className="ew-header-key-btn"
            aria-label={`复制单号 ${activeItem.ref.displayKey}`}
            onClick={() => copyWithFeedback('key', activeItem.ref.displayKey)}
          >
            <span className="font-mono text-my-sm">{activeItem.ref.displayKey}</span>
            <CopyMorphIcon copied={copiedAction === 'key'} size={11} />
          </button>
        </Tooltip>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {activeItem.ref.url && (
            <Tooltip label={copiedAction === 'url' ? '已复制链接' : '复制工单链接'} side="bottom">
              <button
                type="button"
                className="my-icon-control"
                aria-label="复制工单链接"
                onClick={() => copyWithFeedback('url', activeItem.ref.url)}
              >
                <CopyMorphIcon copied={copiedAction === 'url'} size={14} />
              </button>
            </Tooltip>
          )}
          <Tooltip wrap label="刷新远端状态" side="bottom">
            <button
              type="button"
              className="my-icon-control"
              aria-label="刷新远端状态"
              disabled={refetching}
              onClick={() => void loadDetail(true)}
            >
              <RefreshCw
                size={14}
                className={clsx(refetching && 'animate-spin motion-reduce:animate-none')}
                aria-hidden="true"
              />
            </button>
          </Tooltip>
          {hasIpc && activeItem.ref.url && (
            <Tooltip label={`在 ${plugin.displayName} 中打开`} side="bottom">
              <button
                type="button"
                className="my-icon-control"
                aria-label={`在 ${plugin.displayName} 中打开`}
                onClick={() => void api.openExternal(activeItem.ref.url)}
              >
                <ArrowUpRight size={15} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
          {!companion.isSplit && (
            <Tooltip label={showRail ? '收起属性栏' : '展开属性栏'} side="bottom">
              <button
                type="button"
                className="my-icon-control ew-header-toggle-btn"
                aria-label={showRail ? '收起属性栏' : '展开属性栏'}
                aria-pressed={showRail || propertiesModal}
                onClick={() => narrow ? setPropertiesModal(true) : setPropertiesOpen(v => !v)}
              >
                <PanelRight size={15} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
        </div>
      </header>

      <div className={clsx('ew-drawer-body', !showRail && 'is-single')}>
        <div className="ew-doc-pane">
          <div className="ew-doc-scroll my-scrollbar">
            <article className="ew-doc-article" aria-label="外部工单详情">
              {/* 标题区：与右侧属性栏零重复；仅在右栏收起/分屏时展现紧凑内联元信息行 */}
              <header className="flex flex-col gap-2.5">
                <h2 className="my-text-balance break-words text-my-title font-semibold leading-snug text-my-primary">{activeItem.title}</h2>

                {conflictingSource && <div role="alert" className="text-my-xs text-my-warning-text">工单归属冲突，请核对原任务</div>}
                {!showRail && !propertiesModal && (
                  <div className="collab-inline-meta-bar">
                    <TaskLaunchAction
                      subject={launchSubject}
                      snapshot={cruxSnapshot ?? undefined}
                      companion={companion}
                      variant="inline"
                      disabled={!detail || Boolean(error) || conflictingSource}
                      onSessionLaunched={handleSessionLaunched}
                    />
                    <span className="collab-inline-meta-divider" aria-hidden="true" />
                    <StatusActionDropdown
                      item={activeItem}
                      actions={detail?.actions ?? []}
                      disabled={!detail || conflictingSource || Boolean(error)}
                      compact
                      onSelectAction={handleSelectAction}
                      onOpenDelivery={() => openDeliveryTab()}
                    />
                    <span className="text-my-xs text-my-tertiary">·</span>
                    <span className={clsx('inline-flex shrink-0 items-center gap-1 text-my-xs', priorityTextClass(activeItem.priority))}>
                      <PriorityIcon priority={activeItem.priority} size={12} />
                      <span>{activeItem.priorityName}</span>
                    </span>
                    <span className="max-w-28 truncate text-my-xs text-my-tertiary">· {activeItem.assigneeName}</span>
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

              <LazyStage layout="flow" loading={loading && !detail} contentClassName="flex flex-col gap-5">
              {error && (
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
                      <p className="text-my-xs text-my-tertiary">暂无描述</p>
                    )}

                    {visibleOpenQuestions.length > 0 && (
                      <div className="mt-4 space-y-2">
                        {visibleOpenQuestions.map((item, idx) => (
                          <div key={idx} className="ew-gap-notice">
                            <div className="ew-gap-notice-body">
                              <AlertTriangle size={13} className="mt-0.5 shrink-0 text-my-warning-text" aria-hidden="true" />
                              <p className="min-w-0 flex-1 text-my-xs font-medium text-my-primary" title={item.reason}>
                                {item.question}
                              </p>
                            </div>
                            <div className="ew-gap-notice-actions">
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => copyWithFeedback(`ask-${idx}`, item.draftReply)}
                              >
                                <CopyMorphIcon copied={copiedAction === `ask-${idx}`} size={12} />
                                <span>{copiedAction === `ask-${idx}` ? '已复制' : '复制话术'}</span>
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
                            const thumbError = thumbErrors[att.id]
                            const compactErr = thumbError
                              ? (/4 MiB|上限/.test(thumbError) ? '图片超过预览上限' : '暂无法预览')
                              : null
                            return (
                              <div key={att.id} className="ew-gallery-item">
                                <button
                                  type="button"
                                  className="ew-gallery-trigger"
                                  onClick={() => {
                                    if (thumbError) retryThumb(att.id)
                                    else setLightboxAttachmentId(att.id)
                                  }}
                                >
                                  <div className="ew-gallery-thumb">
                                    {thumbUrl && !thumbError ? (
                                      <img
                                        src={thumbUrl}
                                        alt=""
                                        decoding="async"
                                        className="ew-gallery-img"
                                        onError={() => {
                                          invalidateCachedExternalAttachment(source.scope, detail.item.ref.remoteId, att.id)
                                          setThumbs((prev) => {
                                            if (!prev[att.id]) return prev
                                            const next = { ...prev }
                                            delete next[att.id]
                                            return next
                                          })
                                          setThumbErrors((prev) => ({ ...prev, [att.id]: '图片预览解码失败' }))
                                        }}
                                      />
                                    ) : thumbError ? (
                                      <div className="ew-gallery-placeholder is-error">
                                        <ImageOff size={16} className="text-my-icon-tertiary" aria-hidden="true" />
                                        <span className="ew-gallery-error-label">{compactErr}</span>
                                      </div>
                                    ) : (
                                      <div className="ew-gallery-placeholder is-loading">
                                        <ImageIcon size={16} className="text-my-icon-tertiary" aria-hidden="true" />
                                      </div>
                                    )}
                                    <span className="ew-gallery-zoom-badge" aria-hidden="true">
                                      {thumbError ? <RefreshCw size={11} /> : <Maximize2 size={11} />}
                                      <span>{thumbError ? '点击重试' : '查看大图'}</span>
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
                            提测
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
                                  <span className="shrink-0 rounded-my-base bg-my-layer-3 px-1.5 py-0.5 font-mono text-my-2xs text-my-secondary">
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
                          {showBotComments ? '隐藏系统同步记录' : `查看系统同步记录 (${botCommentCount})`}
                        </button>
                      )}
                    </div>

                    {displayedComments.length === 0 ? (
                      <p className="text-my-xs text-my-tertiary">暂无评论</p>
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
                      <button
                        type="button"
                        className="flex w-full items-center gap-1.5 text-left font-medium text-my-secondary"
                        aria-expanded={warningsOpen}
                        onClick={() => setWarningsOpen((open) => !open)}
                      >
                        <ChevronRight
                          size={12}
                          className="my-disclosure-chevron shrink-0"
                          data-open={warningsOpen || undefined}
                          aria-hidden="true"
                        />
                        <span>远端诊断（{detail.warnings.length}）</span>
                      </button>
                      <DisclosureGrid mode="flow" open={warningsOpen}>
                        <div className="space-y-1 pt-1.5 pl-4">
                          {detail.warnings.map((w, idx) => <p key={idx}>{w}</p>)}
                        </div>
                      </DisclosureGrid>
                    </div>
                  )}
                </>
              )}
              </LazyStage>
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
              placeholder={`添加 ${plugin.displayName} 评论`}
              aria-label={`添加 ${plugin.displayName} 评论`}
              className="ew-composer-input"
            />
            <Tooltip wrap label="发送评论">
              <button
                type="button"
                className="my-icon-control"
                aria-label="发送评论"
                disabled={!detail || !commentText.trim() || sendingComment}
                onClick={() => void handlePostComment()}
              >
                {sendingComment
                  ? <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  : <Send size={14} aria-hidden="true" />}
              </button>
            </Tooltip>
          </div>
        </div>

        {showRail && properties}
      </div>
      <Modal open={propertiesModal} onClose={() => setPropertiesModal(false)} width={360} ariaLabel="工单属性">
        {properties}
      </Modal>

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
        askAgentUnavailableReason={PANEL_READONLY_UNAVAILABLE}
      />
    </div>
  )
}

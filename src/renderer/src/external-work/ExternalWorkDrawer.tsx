import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { clsx } from 'clsx'
import {
  AlertTriangle,
  ArrowUpRight,
  Bug,
  Check,
  CheckSquare,
  ChevronDown,
  GitCommitHorizontal,
  Image as ImageIcon,
  ImageOff,
  Layers,
  Link2,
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
import { PANEL_READONLY_UNAVAILABLE, sameTaskExternalRef, type TaskExecutionSession } from '@shared/task-execution-session'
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
import { useCollaborationPlatform } from '../crux/collaboration-platform-store'
import { useCrux } from '../crux/store'
import { PriorityIcon } from '../my/icons'
import { IntegrationProductIcon } from '../my/pages/integrations/IntegrationProductIcon'
import { Button, Checkbox, CopyMorphIcon, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, Modal, Tooltip } from '../my/ui'
import {
  matchSpacesForExternalItem,
  promoteExternalItemToSpace,
  resolveEffectiveAutoPromote,
  resolveEffectiveJiraMilestones
} from './jira-space-routing'
import { externalLiveKey, useExternalWorkLiveCache } from './live-cache'
import {
  getCachedExternalAttachment,
  invalidateCachedExternalAttachment,
  loadExternalAttachment
} from './attachment-cache'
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
  const cachedEntry = useExternalWorkLiveCache.getState().entries[externalLiveKey(summaryItem.ref)]
  const [detail, setDetail] = useState<ExternalWorkItemDetail | null>(() => cachedEntry?.detail ?? null)
  const [loading, setLoading] = useState(() => !cachedEntry?.detail)
  const [refetching, setRefetching] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [propertiesOpen, setPropertiesOpen] = useState(true)
  const [showAllProps, setShowAllProps] = useState(false)
  const [showBotComments, setShowBotComments] = useState(false)
  const [checkedIds, setCheckedIds] = useState<Record<string, boolean>>({})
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
    if (!mounted.current || activeIssueKey.current !== externalLiveKey(summaryItem.ref)) return
    if (!result.ok) {
      setError(result.error)
    } else if (externalLiveKey(result.data.item.ref) !== activeIssueKey.current) {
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
    const cachedDetail = entry?.detail ?? null
    setDetail(cachedDetail)
    setLoading(!cachedDetail)
    setError(null)
    setCheckedIds({})
    setShowBotComments(false)
    setShowAllProps(false)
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
  const showRail = !companion.isSplit && propertiesOpen
  const cruxSnapshot = useCrux((state) => state.snapshot)
  const pendingOpenSession = useTaskExecutions((state) => state.pendingOpenSession)
  const consumePendingOpenSession = useTaskExecutions((state) => state.consumePendingOpenSession)
  const spaceSettings = useCollaborationPlatform((state) => state.spaceSettings)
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
    const key = `ew-delivery:${externalLiveKey(detail.item.ref)}:${source.scope.connectionRevision}`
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
          task={linkedSpaceTask?.externalRef && externalLiveKey(linkedSpaceTask.externalRef) === externalLiveKey(detail.item.ref) ? linkedSpaceTask : undefined}
          initialActionId={preferredActionId}
          onCompleted={async fresh => {
            if (!mounted.current || activeIssueKey.current !== externalLiveKey(fresh.item.ref)) return
            setDetail(fresh)
            await onItemMutated()
          }}
        />
      )
    })
  }, [companion, detail, linkedSpaceTask, onItemMutated, plugin, source.scope])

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

  return (
    <div className="ew-drawer">
      {/* 单层静谧顶栏：严格对齐 crux 原生 collab-task-detail-header 与右侧伴随舞台顶栏 */}
      <header className="ew-drawer-header">
        {!hideCloseButton && (
          <Tooltip label="关闭详情 (Esc)">
            <Button size="sm" variant="ghost" aria-label="关闭详情" onClick={onClose}>
              <X size={16} />
            </Button>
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
            onClick={() => copyWithFeedback('key', activeItem.ref.displayKey, `已复制单号 ${activeItem.ref.displayKey}`)}
          >
            <span className="font-mono text-my-sm">{activeItem.ref.displayKey}</span>
            <CopyMorphIcon copied={copiedAction === 'key'} size={11} />
          </button>
        </Tooltip>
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
          {activeItem.ref.url && (
            <Tooltip label={copiedAction === 'url' ? '已复制链接' : '复制工单链接'} side="bottom">
              <Button
                size="sm"
                variant="ghost"
                aria-label="复制工单链接"
                onClick={() => copyWithFeedback('url', activeItem.ref.url, '已复制工单链接')}
              >
                {copiedAction === 'url' ? <Check size={14} className="text-my-success-text" /> : <Link2 size={14} />}
              </Button>
            </Tooltip>
          )}
          <Tooltip label="刷新远端状态" side="bottom">
            <Button size="sm" variant="ghost" aria-label="刷新远端状态" disabled={refetching} onClick={() => void loadDetail(true)}>
              <RefreshCw size={14} className={clsx(refetching && 'animate-spin motion-reduce:animate-none')} />
            </Button>
          </Tooltip>
          {hasIpc && activeItem.ref.url && (
            <Tooltip label={`在 ${plugin.displayName} 中打开`} side="bottom">
              <Button size="sm" variant="ghost" aria-label={`在 ${plugin.displayName} 中打开`} onClick={() => void api.openExternal(activeItem.ref.url)}>
                <ArrowUpRight size={15} />
              </Button>
            </Tooltip>
          )}
          {!companion.isSplit && (
            <Tooltip label={propertiesOpen ? '收起属性栏' : '展开属性栏'} side="bottom">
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
                    <span className={clsx('inline-flex items-center gap-1 text-my-xs', priorityTextClass(activeItem.priority))}>
                      <PriorityIcon priority={activeItem.priority} size={12} />
                      <span>{activeItem.priorityName}</span>
                    </span>
                    <span className="text-my-xs text-my-tertiary">· {activeItem.assigneeName}</span>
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

                    {/* 信息缺口轻提示（仅当既无足够正文、又无截图/外链文档且无评论时展示） */}
                    {visibleOpenQuestions.length > 0 && (
                      <div className="mt-4 space-y-2">
                        {visibleOpenQuestions.map((item, idx) => (
                          <div key={idx} className="ew-gap-notice">
                            <div className="ew-gap-notice-body">
                              <AlertTriangle size={13} className="mt-0.5 shrink-0 text-my-warning-text" aria-hidden="true" />
                              <div className="min-w-0 flex-1">
                                <p className="text-my-xs font-medium text-my-primary">{item.question}</p>
                                <p className="mt-0.5 text-my-2xs leading-relaxed text-my-tertiary">{item.reason}</p>
                              </div>
                            </div>
                            <div className="ew-gap-notice-actions">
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

        {/* 右侧 264px 统一平面属性与操作栏（零框中套框、唯一主动作、严格垂直左轴对齐） */}
        {showRail && (
          <aside className="ew-drawer-rail my-scrollbar" aria-label="工单属性与操作">
            {/* 1. 唯一主入口：启动工作区（已关联空间时在下方展示低调直达链接） */}
            <div className="ew-rail-primary-stack">
              <TaskLaunchAction
                subject={launchSubject}
                snapshot={cruxSnapshot ?? undefined}
                companion={companion}
                variant="rail"
                onSessionLaunched={handleSessionLaunched}
              />

              {linkedSpaceTask && (
                <button
                  type="button"
                  className="ew-rail-linked-row"
                  onClick={() => handleOpenLinkedSpaceTask(linkedSpaceTask.id)}
                >
                  <span className="truncate">已关联空间任务 · <span className="font-mono">{linkedSpaceTask.id}</span></span>
                  <ArrowUpRight size={12} className="shrink-0" aria-hidden="true" />
                </button>
              )}
            </div>

            {/* 2. 核心属性（无白框嵌套，直接沉于侧栏表面，版本信息置顶易扫读） */}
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
                <div className="ew-prop-row is-control">
                  <dt>优先级</dt>
                  <dd>
                    <span className={clsx('inline-flex items-center gap-1.5 text-my-xs', priorityTextClass(activeItem.priority))}>
                      <PriorityIcon priority={activeItem.priority} size={12} />
                      <span>{activeItem.priorityName}</span>
                    </span>
                  </dd>
                </div>
                <div className="ew-prop-row is-control">
                  <dt>类型</dt>
                  <dd>
                    <span className={clsx('inline-flex items-center gap-1.5 text-my-xs ew-type-inline', `is-${typeMeta.tone}`)}>
                      <DrawerTypeIcon tone={typeMeta.tone} />
                      <span>{typeMeta.label}</span>
                    </span>
                  </dd>
                </div>
                {(showAllProps ? extraDetailProps : extraDetailProps.slice(0, 4)).map((prop) => {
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
              {extraDetailProps.length > 4 && (
                <button
                  type="button"
                  className="mt-2 text-my-2xs text-my-tertiary hover:text-my-primary"
                  onClick={() => setShowAllProps((prev) => !prev)}
                >
                  {showAllProps ? '收起其余字段' : `展开其余 ${extraDetailProps.length - 4} 项字段`}
                </button>
              )}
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

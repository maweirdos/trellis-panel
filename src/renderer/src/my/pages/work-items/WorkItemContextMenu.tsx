import { clsx } from 'clsx'
import {
  Bot,
  ChevronRight,
  CircleDot,
  Copy,
  ExternalLink,
  Flag,
  GitBranch,
  Star,
  User
} from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type JSX, type MutableRefObject } from 'react'
import { createPortal } from 'react-dom'
import { PriorityIcon, StateGroupIcon } from '@/my/icons'
import { MOTION_POP_EXIT_MS, usePresence } from '@/my/motion'
import type { Issue, Member, Priority, WorkItemState } from '@/my/types'
import { Avatar, DropdownDivider, DropdownHeader, DropdownItem, useGlideHighlight } from '@/my/ui'
import { useApp } from '@/store'
import { useEscLayer } from '@/utils/use-esc-layer'
import {
  canEditWorkItem,
  issueAssigneeIds,
  issueIdentifier,
  useWorkItems,
  useWorkItemsSource
} from './work-items-context'

export type ContextSubKind = 'status' | 'priority' | 'assignee'

export interface WorkItemContextTarget {
  issueId: string
  x: number
  y: number
  directSub?: ContextSubKind
}

const PRIORITIES: readonly Priority[] = ['urgent', 'high', 'medium', 'low', 'none']
const PRIORITY_LABELS: Record<Priority, string> = {
  urgent: '紧急',
  high: '高',
  medium: '中',
  low: '低',
  none: '无'
}

function buildBranchName(identifier: string, title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  const asciiSlug = slug.replace(/[^\x00-\x7f]+/g, '').replace(/-+/g, '-').replace(/^-+|-+$/g, '')
  const base = identifier.toLowerCase().replace(/[^a-z0-9-]+/g, '-')
  return asciiSlug ? `feat/${base}-${asciiSlug}` : `feat/${base}`
}

function clampPosition(x: number, y: number, width: number, height: number): { left: number; top: number } {
  const pad = 8
  const left = Math.min(Math.max(pad, x), Math.max(pad, window.innerWidth - width - pad))
  const top = Math.min(Math.max(pad, y), Math.max(pad, window.innerHeight - height - pad))
  return { left, top }
}

export function WorkItemContextMenu({
  target,
  ident,
  anchorElement,
  onClose,
  onNativeStatusAction
}: {
  target: WorkItemContextTarget | null
  ident: string
  anchorElement: HTMLElement | null
  onClose: () => void
  onNativeStatusAction?: (issueId: string, stateId: string) => void
}): JSX.Element | null {
  const source = useWorkItemsSource()
  const store = useWorkItems()
  const { data, openIssue, updateIssue, favorites, toggleFavorite } = store
  const escId = useId()

  const active = Boolean(target)
  const presence = usePresence(active, MOTION_POP_EXIT_MS)
  const lastTargetRef = useRef<WorkItemContextTarget | null>(null)
  if (target) lastTargetRef.current = target
  const rendered = target ?? lastTargetRef.current

  const mainRef = useRef<HTMLDivElement | null>(null)
  const subRef = useRef<HTMLDivElement | null>(null)
  const subListRef = useRef<HTMLDivElement | null>(null)
  const mainGlideItemRef = useRef<HTMLElement | null>(null)
  const subGlideItemRef = useRef<HTMLElement | null>(null)
  const [hoveredMainKey, setHoveredMainKey] = useState<string | null>(null)
  const [hoveredSubKey, setHoveredSubKey] = useState<string | null>(null)
  const [subOpen, setSubOpen] = useState<{ kind: ContextSubKind; x: number; y: number } | null>(null)
  const [mainPos, setMainPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 })
  const [subPos, setSubPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 })
  const mainGlide = useGlideHighlight(mainRef, mainGlideItemRef, hoveredMainKey, {
    enabled: active && !rendered?.directSub,
    insetX: 6
  })
  const subGlide = useGlideHighlight(subListRef, subGlideItemRef, hoveredSubKey, {
    enabled: active && Boolean(subOpen),
    insetX: 0
  })

  useEscLayer(active, {
    kind: 'modal',
    id: `workitem-ctx-${escId}`,
    onClose
  })

  useEffect(() => {
    if (!target) {
      setSubOpen(null)
      setHoveredMainKey(null)
      setHoveredSubKey(null)
      return
    }
    setHoveredMainKey(null)
    setHoveredSubKey(null)
    if (target.directSub) {
      setSubOpen({ kind: target.directSub, x: target.x, y: target.y })
    } else {
      setSubOpen(null)
    }
  }, [target])

  useLayoutEffect(() => {
    if (!target || target.directSub) return
    const el = mainRef.current
    const width = el?.offsetWidth || 228
    const height = el?.offsetHeight || 260
    setMainPos(clampPosition(target.x, target.y, width, height))
  }, [target])

  useLayoutEffect(() => {
    if (!subOpen) return
    const el = subRef.current
    const width = el?.offsetWidth || 212
    const height = el?.offsetHeight || 220
    setSubPos(clampPosition(subOpen.x, subOpen.y, width, height))
  }, [subOpen])

  useEffect(() => {
    if (!active) return
    const onPointerDown = (event: PointerEvent): void => {
      const node = event.target as Node | null
      if (node && (mainRef.current?.contains(node) || subRef.current?.contains(node))) return
      onClose()
    }
    const onScrollOrResize = (): void => onClose()
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('resize', onScrollOrResize)
    window.addEventListener('scroll', onScrollOrResize, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('resize', onScrollOrResize)
      window.removeEventListener('scroll', onScrollOrResize, true)
    }
  }, [active, onClose])

  if (!presence.mounted || !rendered) return null
  const issue: Issue | undefined = data.issues.find((item) => item.id === rendered.issueId)
  if (!issue) return null

  const portalRoot = anchorElement?.closest<HTMLElement>('.my-root') ?? document.querySelector<HTMLElement>('.my-root')
  if (!portalRoot) return null

  const identifier = issueIdentifier(source, issue, ident)
  const currentState = data.states.find((s) => s.id === issue.stateId)
  const allowedStateIds = source.presentation?.stateIds?.(issue.id)
  const states: WorkItemState[] = data.states
    .filter((s) => !allowedStateIds || allowedStateIds.includes(s.id))
    .sort((a, b) => a.sequence - b.sequence)
  const members: Member[] = source.presentation?.assigneeOptions?.(issue.id) ?? data.members
  const currentAssigneeIds = issueAssigneeIds(source, issue)
  const multiAssignee = source.presentation?.multiAssignee?.(issue.id) ?? false
  const canEditPriority = canEditWorkItem(source, 'priority', issue.id)
  const canEditAssignee = canEditWorkItem(source, 'assigneeId', issue.id)
  const canEditStatus = source.kind === 'native' || (canEditWorkItem(source, 'stateId', issue.id) && states.length > 0)
  const isFav = favorites.includes(issue.id)

  const openSubFromRow = (kind: ContextSubKind, el: HTMLElement): void => {
    const rect = el.getBoundingClientRect()
    const preferRight = rect.right + 4 + 216 <= window.innerWidth
    setHoveredSubKey(null)
    setSubOpen({
      kind,
      x: preferRight ? rect.right + 4 : rect.left - 216,
      y: rect.top - 6
    })
  }

  const copyText = (text: string, title: string): void => {
    void navigator.clipboard?.writeText(text)
      .then(() => useApp.getState().pushToast({ kind: 'success', title, body: text }))
      .catch(() => useApp.getState().pushToast({ kind: 'error', title: '复制失败' }))
    onClose()
  }

  const pickStatus = (state: WorkItemState): void => {
    if (source.kind === 'native') {
      onNativeStatusAction?.(issue.id, state.id)
      onClose()
      return
    }
    if (state.id !== issue.stateId) {
      void updateIssue(issue.id, { stateId: state.id })
      useApp.getState().pushToast({ kind: 'success', title: `${identifier} 状态已更新为「${state.name}」` })
    }
    onClose()
  }

  const pickPriority = (priority: Priority): void => {
    if (priority !== issue.priority) {
      void updateIssue(issue.id, { priority })
      useApp.getState().pushToast({ kind: 'success', title: `${identifier} 优先级已设为「${PRIORITY_LABELS[priority]}」` })
    }
    onClose()
  }

  const pickAssignee = (memberId: string | null): void => {
    if (source.setAssignees) {
      if (memberId === null) {
        void source.setAssignees(issue.id, [])
      } else {
        const next = multiAssignee
          ? currentAssigneeIds.includes(memberId)
            ? currentAssigneeIds.filter((id) => id !== memberId)
            : [...currentAssigneeIds, memberId]
          : [memberId]
        void source.setAssignees(issue.id, next)
      }
    } else {
      void updateIssue(issue.id, { assigneeId: memberId })
    }
    const label = memberId ? members.find((m) => m.id === memberId)?.name ?? '已指派' : '未分配'
    useApp.getState().pushToast({ kind: 'success', title: `${identifier} 负责人已更新为「${label}」` })
    if (!multiAssignee || memberId === null) onClose()
  }

  const menuState = presence.state

  const trackGlide = (
    container: HTMLElement | null,
    eventTarget: EventTarget | null,
    itemRef: MutableRefObject<HTMLElement | null>,
    setKey: (key: string | null) => void
  ): void => {
    const item = (eventTarget as HTMLElement | null)?.closest<HTMLElement>('.my-menu-item:not(:disabled)')
    if (!item || !container || !container.contains(item)) return
    itemRef.current = item
    const explicitKey = item.dataset.glideKey
    if (explicitKey) {
      setKey(explicitKey)
      return
    }
    const items = Array.from(container.querySelectorAll<HTMLElement>('.my-menu-item'))
    const idx = items.indexOf(item)
    setKey(idx >= 0 ? `item:${idx}` : null)
  }

  const showStartAgent = Boolean(
    source.presentation?.onStartAgent &&
    (source.presentation.canStartAgent ? source.presentation.canStartAgent(issue) : true)
  )

  return createPortal(
    <>
      {!rendered.directSub && (
        <div
          ref={mainRef}
          role="menu"
          aria-label={`任务 ${identifier} 快捷操作`}
          data-state={menuState}
          data-glide={mainGlide.visible ? 'true' : undefined}
          onMouseOver={(e) => trackGlide(mainRef.current, e.target, mainGlideItemRef, setHoveredMainKey)}
          onFocusCapture={(e) => trackGlide(mainRef.current, e.target, mainGlideItemRef, setHoveredMainKey)}
          onMouseLeave={() => setHoveredMainKey(null)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHoveredMainKey(null)
          }}
          style={{ position: 'fixed', left: mainPos.left, top: mainPos.top, width: 228 }}
          className="my-menu my-pop-panel my-glide-list"
        >
          <div
            className="my-glide-pill"
            data-visible={mainGlide.visible ? 'true' : undefined}
            data-instant={mainGlide.instant ? 'true' : undefined}
            style={mainGlide.style}
            aria-hidden="true"
          />
          <DropdownHeader>
            <span className="font-mono">{identifier}</span>
          </DropdownHeader>

          <button
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={subOpen?.kind === 'status'}
            disabled={!canEditStatus}
            onMouseEnter={(e) => openSubFromRow('status', e.currentTarget)}
            onClick={(e) => openSubFromRow('status', e.currentTarget)}
            className={clsx('my-menu-item', subOpen?.kind === 'status' && 'bg-my-layer-2-active text-my-primary')}
          >
            <span className="my-menu-icon" aria-hidden="true">
              {currentState ? <StateGroupIcon stateGroup={currentState.group} color={currentState.color} size={13} /> : <CircleDot size={13} />}
            </span>
            <span className="min-w-0 flex-1 truncate">更改状态</span>
            <span className="inline-flex shrink-0 items-center gap-1 text-my-2xs text-my-tertiary">
              <kbd className="my-kbd">S</kbd>
              <ChevronRight size={12} />
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={subOpen?.kind === 'priority'}
            disabled={!canEditPriority}
            onMouseEnter={(e) => openSubFromRow('priority', e.currentTarget)}
            onClick={(e) => openSubFromRow('priority', e.currentTarget)}
            className={clsx('my-menu-item', subOpen?.kind === 'priority' && 'bg-my-layer-2-active text-my-primary')}
          >
            <span className="my-menu-icon" aria-hidden="true">
              <Flag size={13} />
            </span>
            <span className="min-w-0 flex-1 truncate">设置优先级</span>
            <span className="inline-flex shrink-0 items-center gap-1 text-my-2xs text-my-tertiary">
              <kbd className="my-kbd">P</kbd>
              <ChevronRight size={12} />
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={subOpen?.kind === 'assignee'}
            disabled={!canEditAssignee}
            onMouseEnter={(e) => openSubFromRow('assignee', e.currentTarget)}
            onClick={(e) => openSubFromRow('assignee', e.currentTarget)}
            className={clsx('my-menu-item', subOpen?.kind === 'assignee' && 'bg-my-layer-2-active text-my-primary')}
          >
            <span className="my-menu-icon" aria-hidden="true">
              <User size={13} />
            </span>
            <span className="min-w-0 flex-1 truncate">负责人</span>
            <span className="inline-flex shrink-0 items-center gap-1 text-my-2xs text-my-tertiary">
              <kbd className="my-kbd">A</kbd>
              <ChevronRight size={12} />
            </span>
          </button>

          <DropdownDivider />

          {showStartAgent && (
            <DropdownItem
              icon={<Bot size={13} />}
              onClick={() => {
                source.presentation?.onStartAgent?.(issue.id)
                onClose()
              }}
            >
              打开工作区
            </DropdownItem>
          )}

          <DropdownItem
            icon={<ExternalLink size={13} />}
            onClick={() => {
              openIssue(issue.id)
              onClose()
            }}
          >
            打开任务详情
          </DropdownItem>

          {source.capabilities.favorites && (
            <DropdownItem
              icon={<Star size={13} className={isFav ? 'fill-current text-my-warning' : undefined} />}
              onClick={() => {
                toggleFavorite(issue.id)
                onClose()
              }}
            >
              {isFav ? '取消收藏' : '添加到收藏'}
            </DropdownItem>
          )}

          <DropdownDivider />

          <DropdownItem
            icon={<Copy size={13} />}
            trailing={<kbd className="my-kbd">C</kbd>}
            onClick={() => copyText(identifier, '已复制任务编号')}
          >
            复制任务编号
          </DropdownItem>

          <DropdownItem
            icon={<GitBranch size={13} />}
            onClick={() => copyText(buildBranchName(identifier, issue.name), '已复制建议分支名')}
          >
            复制 Git 分支名
          </DropdownItem>
        </div>
      )}

      {subOpen && (
        <div
          ref={subRef}
          role="menu"
          aria-label={subOpen.kind === 'status' ? '选择状态' : subOpen.kind === 'priority' ? '选择优先级' : '选择负责人'}
          data-state={menuState}
          style={{ position: 'fixed', left: subPos.left, top: subPos.top, width: 212 }}
          className="my-menu my-pop-panel"
        >
          <DropdownHeader>
            {subOpen.kind === 'status' ? '更改状态（S）' : subOpen.kind === 'priority' ? '设置优先级（P）' : '负责人（A）'}
          </DropdownHeader>
          <div
            ref={subListRef}
            data-glide={subGlide.visible ? 'true' : undefined}
            onMouseOver={(e) => trackGlide(subListRef.current, e.target, subGlideItemRef, setHoveredSubKey)}
            onFocusCapture={(e) => trackGlide(subListRef.current, e.target, subGlideItemRef, setHoveredSubKey)}
            onMouseLeave={() => setHoveredSubKey(null)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHoveredSubKey(null)
            }}
            className="my-glide-list my-scrollbar flex max-h-64 min-h-0 flex-col gap-0.5"
          >
            <div
              className="my-glide-pill"
              data-visible={subGlide.visible ? 'true' : undefined}
              data-instant={subGlide.instant ? 'true' : undefined}
              style={subGlide.style}
              aria-hidden="true"
            />
            {subOpen.kind === 'status' && states.map((st) => (
              <DropdownItem
                key={st.id}
                selected={st.id === issue.stateId}
                icon={<StateGroupIcon stateGroup={st.group} color={st.color} size={13} />}
                onClick={() => pickStatus(st)}
              >
                {st.name}
              </DropdownItem>
            ))}

            {subOpen.kind === 'priority' && PRIORITIES.map((pr) => (
              <DropdownItem
                key={pr}
                selected={pr === issue.priority}
                icon={<PriorityIcon priority={pr} size={13} />}
                onClick={() => pickPriority(pr)}
              >
                {PRIORITY_LABELS[pr]}
              </DropdownItem>
            ))}

            {subOpen.kind === 'assignee' && (
              <>
                <DropdownItem
                  selected={currentAssigneeIds.length === 0}
                  icon={<User size={13} />}
                  onClick={() => pickAssignee(null)}
                >
                  未分配
                </DropdownItem>
                {members.map((m) => (
                  <DropdownItem
                    key={m.id}
                    selected={currentAssigneeIds.includes(m.id)}
                    icon={<Avatar name={m.name} color={m.avatarColor} size={16} />}
                    onClick={() => pickAssignee(m.id)}
                  >
                    {m.name}
                  </DropdownItem>
                ))}
              </>
            )}
          </div>
        </div>
      )}
    </>,
    portalRoot
  )
}

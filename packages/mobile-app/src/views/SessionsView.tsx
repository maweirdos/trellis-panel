import {
  AlertCircle,
  ChevronDown,
  Loader2,
  MessageSquarePlus,
  Pin,
  RefreshCw,
  Settings,
  ShieldAlert,
} from 'lucide-react'
import { useEffect, useMemo, useRef, type JSX } from 'react'
import { BrandMark } from '@mobile/components/BrandMark'
import { formatRelativeTime, middleTruncate } from '@mobile/lib/format'
import { haptics } from '@mobile/native/bridge'
import { useMobileStore } from '@mobile/store/mobileStore'
import type { MobileThreadFilter, MobileThreadSummary } from '@shared/mobile-gateway'
import { Button, EmptyState, SearchInput } from '@workspace/controls/ui'

const FILTERS: ReadonlyArray<{ readonly id: MobileThreadFilter; readonly label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'awaiting_approval', label: '待审批' },
  { id: 'running', label: '运行中' },
  { id: 'unread', label: '未读' },
]

function SessionRow({
  item,
  onOpen,
}: {
  readonly item: MobileThreadSummary
  readonly onOpen: (threadId: string) => void
}): JSX.Element {
  const awaiting = item.pendingApprovalCount > 0 || item.status === 'awaiting_approval'
  const running = item.status === 'running'
  const errored = item.status === 'error'

  return (
    <button
      type="button"
      className="mobile-session-row"
      data-awaiting-approval={awaiting ? 'true' : undefined}
      onClick={() => onOpen(item.threadId)}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-center gap-1.5">
          {item.unread && <span className="mobile-unread-dot" aria-label="未读" />}
          {item.pinnedAt && (
            <Pin size={12} className="shrink-0 text-my-tertiary" aria-hidden="true" />
          )}
          <span className="my-item-title truncate">{item.title || '未命名对话'}</span>
        </div>

        {item.lastMessagePreview && (
          <div className="truncate text-my-xs text-my-secondary">{item.lastMessagePreview}</div>
        )}

        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <span className="mobile-status-pill">{middleTruncate(item.projectName, 16)}</span>
          {awaiting && (
            <span className="mobile-status-pill" data-tone="warning">
              <ShieldAlert size={11} aria-hidden="true" />
              <span>待审批 {Math.max(1, item.pendingApprovalCount)}</span>
            </span>
          )}
          {running && !awaiting && (
            <span className="mobile-status-pill" data-tone="info">
              <Loader2 size={11} className="animate-spin" aria-hidden="true" />
              <span>执行中</span>
            </span>
          )}
          {(item.status === 'queued' || item.status === 'paused') && (
            <span className="mobile-status-pill">
              {item.status === 'paused' ? '队列已暂停' : '排队中'}
            </span>
          )}
          {item.status === 'pending-reconciliation' && (
            <span className="mobile-status-pill" data-tone="warning">
              <AlertCircle size={11} aria-hidden="true" />
              <span>派发待核对</span>
            </span>
          )}
          {errored && (
            <span className="mobile-status-pill" data-tone="danger">
              <AlertCircle size={11} aria-hidden="true" />
              <span>需关注</span>
            </span>
          )}
          {item.model && (
            <span className="truncate text-my-2xs text-my-tertiary">
              {middleTruncate(item.model, 20)}
            </span>
          )}
        </div>
      </div>

      <div className="flex shrink-0 flex-col items-end justify-between self-stretch py-0.5">
        <span className="text-my-2xs text-my-tertiary tabular-nums">
          {formatRelativeTime(item.updatedAt)}
        </span>
      </div>
    </button>
  )
}

export function SessionsView(): JSX.Element {
  const activeHost = useMobileStore((s) => s.activeHost())
  const wsState = useMobileStore((s) => s.wsState)
  const threads = useMobileStore((s) => s.threads)
  const projects = useMobileStore((s) => s.projects)
  const loadingThreads = useMobileStore((s) => s.loadingThreads)
  const threadFilter = useMobileStore((s) => s.threadFilter)
  const threadSearch = useMobileStore((s) => s.threadSearch)
  const selectedProjectId = useMobileStore((s) => s.selectedProjectId)
  const totalPendingApprovals = useMobileStore((s) => s.totalPendingApprovals)

  const setThreadFilter = useMobileStore((s) => s.setThreadFilter)
  const setThreadSearch = useMobileStore((s) => s.setThreadSearch)
  const setSelectedProjectId = useMobileStore((s) => s.setSelectedProjectId)
  const setHostSheetOpen = useMobileStore((s) => s.setHostSheetOpen)
  const setSettingsSheetOpen = useMobileStore((s) => s.setSettingsSheetOpen)
  const openThread = useMobileStore((s) => s.openThread)
  const startNewThread = useMobileStore((s) => s.startNewThread)
  const refreshThreads = useMobileStore((s) => s.refreshThreads)

  // Debounced server search refresh
  const firstRenderRef = useRef(true)
  useEffect(() => {
    if (firstRenderRef.current) {
      firstRenderRef.current = false
      return
    }
    const timer = window.setTimeout(() => {
      void refreshThreads()
    }, 220)
    return () => window.clearTimeout(timer)
  }, [threadSearch, refreshThreads])

  const { pinnedThreads, regularThreads } = useMemo(() => {
    const pinned: MobileThreadSummary[] = []
    const regular: MobileThreadSummary[] = []
    for (const t of threads) {
      if (t.pinnedAt) pinned.push(t)
      else regular.push(t)
    }
    return { pinnedThreads: pinned, regularThreads: regular }
  }, [threads])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Compact mobile top bar */}
      <header className="mobile-topbar">
        <BrandMark compact size={18} className="shrink-0 text-my-primary" />
        <button
          type="button"
          className="mobile-host-pill min-w-0 flex-1"
          aria-label="切换桌面主机"
          onClick={() => {
            haptics.impactLight()
            setHostSheetOpen(true)
          }}
        >
          <span
            className="mobile-conn-dot"
            data-tone={
              wsState === 'connected'
                ? 'success'
                : wsState === 'revoked'
                  ? 'danger'
                  : wsState === 'connecting' || wsState === 'reconnecting'
                    ? 'warning'
                    : 'muted'
            }
            aria-label={
              wsState === 'connected'
                ? '已连接'
                : wsState === 'revoked'
                  ? '授权已撤销'
                  : wsState === 'connecting' || wsState === 'reconnecting'
                    ? '连接中'
                    : '未连接'
            }
          />
          <span className="min-w-0 flex-1 truncate text-left">
            {activeHost?.hostName ?? '未连接'}
          </span>
          <ChevronDown size={14} className="shrink-0 text-my-tertiary" aria-hidden="true" />
        </button>

        <button
          type="button"
          className="mobile-touch-btn"
          aria-label="外观与设置"
          onClick={() => {
            haptics.impactLight()
            setSettingsSheetOpen(true)
          }}
        >
          <Settings size={18} aria-hidden="true" />
        </button>

        <Button variant="soft" size="sm" onClick={startNewThread}>
          <MessageSquarePlus size={14} aria-hidden="true" />
          <span>新建</span>
        </Button>
      </header>

      {/* Search + filters */}
      <div className="flex flex-none flex-col gap-2 border-b border-my-line bg-my-shell px-3 py-2.5">
        <div className="flex items-center gap-1.5">
          <SearchInput
            value={threadSearch}
            onChange={setThreadSearch}
            placeholder="搜索会话标题或内容…"
            className="min-w-0 flex-1"
          />
          <button
            type="button"
            className="mobile-touch-btn"
            aria-label="刷新会话列表"
            disabled={loadingThreads}
            onClick={() => {
              haptics.impactLight()
              void refreshThreads()
            }}
          >
            <RefreshCw
              size={16}
              className={loadingThreads ? 'animate-spin' : undefined}
              aria-hidden="true"
            />
          </button>
        </div>

        <div className="mobile-chip-strip" role="group" aria-label="会话筛选">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              className="mobile-filter-chip"
              aria-pressed={threadFilter === f.id}
              onClick={() => setThreadFilter(f.id)}
            >
              <span>{f.label}</span>
              {f.id === 'awaiting_approval' && totalPendingApprovals > 0 && (
                <span className="font-mono text-my-2xs text-my-warning-text tabular-nums">
                  {totalPendingApprovals}
                </span>
              )}
            </button>
          ))}
        </div>

        {projects.length > 1 && (
          <div className="mobile-chip-strip" role="group" aria-label="按项目筛选">
            <button
              type="button"
              className="mobile-filter-chip"
              aria-pressed={selectedProjectId === null}
              onClick={() => setSelectedProjectId(null)}
            >
              全部项目
            </button>
            {projects.map((project) => (
              <button
                key={project.projectId}
                type="button"
                className="mobile-filter-chip"
                aria-pressed={selectedProjectId === project.projectId}
                onClick={() => setSelectedProjectId(project.projectId)}
              >
                {middleTruncate(project.name, 18)}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Scrollable session rows */}
      <div className="mobile-scroll-pane px-3 pb-5 pt-2.5">
        {loadingThreads && threads.length === 0 ? (
          <div className="flex items-center justify-center py-14 text-my-sm text-my-tertiary">
            正在同步桌面会话…
          </div>
        ) : threads.length === 0 ? (
          <EmptyState
            title={
              threadSearch || threadFilter !== 'all' || selectedProjectId
                ? '没有符合条件的会话'
                : '暂无桌面会话'
            }
            description={
              threadSearch || threadFilter !== 'all' || selectedProjectId
                ? '试试切换筛选条件或清空搜索关键词。'
                : '在手机上直接向桌面 Agent 发起一条新任务吧。'
            }
            action={
              threadSearch || threadFilter !== 'all' || selectedProjectId ? (
                <Button
                  variant="outline"
                  onClick={() => {
                    setThreadSearch('')
                    setThreadFilter('all')
                    setSelectedProjectId(null)
                  }}
                >
                  重置筛选
                </Button>
              ) : (
                <Button variant="primary" onClick={startNewThread}>
                  <MessageSquarePlus size={15} aria-hidden="true" />
                  <span>开始新对话</span>
                </Button>
              )
            }
          />
        ) : (
          <div className="flex flex-col gap-3">
            {pinnedThreads.length > 0 && (
              <section className="flex flex-col gap-2">
                <div className="mobile-section-label">
                  <span>置顶会话</span>
                  <span className="tabular-nums">{pinnedThreads.length}</span>
                </div>
                {pinnedThreads.map((item) => (
                  <SessionRow key={item.threadId} item={item} onOpen={openThread} />
                ))}
              </section>
            )}

            <section className="flex flex-col gap-2">
              {pinnedThreads.length > 0 && (
                <div className="mobile-section-label">
                  <span>最近对话</span>
                  <span className="tabular-nums">{regularThreads.length}</span>
                </div>
              )}
              {regularThreads.map((item) => (
                <SessionRow key={item.threadId} item={item} onOpen={openThread} />
              ))}
            </section>
          </div>
        )}
      </div>
    </div>
  )
}

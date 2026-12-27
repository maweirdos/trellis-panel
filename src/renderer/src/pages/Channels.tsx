import { clsx } from 'clsx'
import {
  ArrowDown,
  RefreshCw,
  Send,
  Plus,
  Trash2,
  Play,
  Users,
  Loader2,
  Timer,
  RadioTower,
  X
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { api, hasIpc } from '@/api'
import { confirmDialog, promptDialog } from '@/components/Dialogs'
import { MarkdownView } from '@/components/MarkdownView'
import { Select } from '@/components/Select'
import { FeedbackNotice, summarizeFeedbackMessage } from '@/my/FeedbackNotice'
import { ContextSidebarPane } from '@/my/layout/ContextRegion'
import { ModuleLinks } from '@/my/layout/ModuleLinks'
import { PageContent, PageSection } from '@/my/layout/PageLayout'
import { prefersReducedMotion, usePresence } from '@/my/motion'
import { useMy } from '@/my/store'
import {
  Button, DisclosureGrid, EmptyState, LazyStage, Modal, ModalPresence, NumberTicker, Segmented,
  ShimmerText, useFlipList, useRetainedValue
} from '@/my/ui'
import { useApp } from '@/store'
import { fmtIso } from '@/utils/format'
import { useInteractionActive, useInteractionSignal } from '@/utils/interaction-scope'
import { errorMessage, errorText } from '@shared/errors'
import type { ChannelEvent, ChannelSummary } from '@shared/types'

type ChannelActionArgs = [command: 'create' | 'spawn' | 'interrupt' | 'rm', name: string, ...options: string[]]
type ChannelOutput = { channelId: string; text: string } | { createdName: string; text: string }

function channelId(channel: ChannelSummary): string {
  return `${channel.bucket}/${channel.name}`
}

function ChannelStream({ children }: { children: ReactNode }): JSX.Element {
  const streamRef = useRef<HTMLDivElement>(null)
  const followedTop = useRef(0)
  const [following, setFollowing] = useState(true)
  const jump = usePresence(!following)

  // 事件流仅保留最近 40 条。内容换行和输出面板收放也会改变底部位置。
  useLayoutEffect(() => {
    const stream = streamRef.current
    const content = stream?.firstElementChild
    if (!stream || !content) return
    const follow = (): void => {
      const bottom = stream.scrollHeight - stream.clientHeight
      if (following) {
        followedTop.current = bottom
        stream.scrollTop = bottom
      } else if (bottom - stream.scrollTop <= 1) {
        setFollowing(true)
      }
    }
    follow()
    const observer = new ResizeObserver(follow)
    observer.observe(stream)
    observer.observe(content)
    return () => observer.disconnect()
  }, [following])

  const jumpToLatest = (): void => {
    const stream = streamRef.current
    if (!stream) return
    const distance = stream.scrollHeight - stream.clientHeight - stream.scrollTop
    stream.focus({ preventScroll: true })
    stream.scrollTo({
      top: stream.scrollHeight,
      behavior: prefersReducedMotion() || distance > stream.clientHeight ? 'instant' : 'smooth'
    })
  }

  return (
    <div className="my-subview-stage relative flex min-h-0 flex-1 flex-col">
      <div
        ref={streamRef}
        className={clsx('my-scrollbar min-h-0 flex-1 overscroll-contain', following && '[overflow-anchor:none]')}
        role="region"
        aria-label="频道事件"
        tabIndex={0}
        onScroll={({ currentTarget }) => {
          const distance = currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop
          // 输出区展开时，上一帧的跟底事件会在下一帧布局后到达。只有主动上翻才解除跟随。
          if (distance <= 1) setFollowing(true)
          else if (currentTarget.scrollTop < followedTop.current - 1) setFollowing(false)
        }}
      >
        <PageContent variant="centered">{children}</PageContent>
      </div>
      {jump.mounted && (
        <div className="my-jump-pill absolute bottom-3 right-4" data-state={jump.state}
          aria-hidden={following || undefined} ref={(node) => { node?.toggleAttribute('inert', following) }}>
          <Button variant="soft" size="sm" onClick={jumpToLatest} aria-label="回到最新消息" title="回到最新消息">
            <ArrowDown size={14} />
          </Button>
        </div>
      )}
    </div>
  )
}

export function ChannelsPage(): JSX.Element {
  const root = useApp((s) => s.snapshot?.meta.root)
  return <ChannelWorkspace key={root} />
}

function ChannelWorkspace(): JSX.Element {
  const snapshot = useApp((s) => s.snapshot)
  const sidebarCollapsed = useMy((s) => s.sidebarCollapsed)
  const pushToast = useApp((s) => s.pushToast)
  const interactive = useInteractionActive()
  const signal = useInteractionSignal()
  const [channels, setChannels] = useState<ChannelSummary[] | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [scopeFilter, setScopeFilter] = useState<'project' | 'all'>('project')
  const [activeName, setActiveName] = useState<string | null>(null)
  const [input, setInput] = useState('')
  const [action, setAction] = useState<string | null>(null)
  const busy = action !== null
  const [actionOutput, setActionOutput] = useState<ChannelOutput | null>(null)
  const [createError, setCreateError] = useState<ReturnType<typeof summarizeFeedbackMessage> | null>(null)
  const createNotice = useRetainedValue(createError)
  const listRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<HTMLInputElement>(null)
  const generation = useRef(0)
  const mounted = useRef(false)
  const loading = hasIpc && !channels && !error

  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const reload = useCallback(async (manual = false): Promise<void> => {
    if (!hasIpc || !mounted.current || signal?.aborted) return
    const ticket = ++generation.current
    if (manual) setRefreshing(true)
    try {
      const res = await api.channelList()
      if (!mounted.current || generation.current !== ticket) return
      if (!res.ok || !res.channels) throw new Error(res.error || '读取频道失败')
      const next = res.channels
      setChannels(next)
      // 创建接口只返回输出。等本项目的频道出现在列表中，再用实际 bucket 和名称确认归属。
      setActionOutput((current) => {
        if (!current || 'channelId' in current) return current
        const created = next.find((channel) => channel.scope === 'project' && channel.name === current.createdName)
        return created ? { channelId: channelId(created), text: current.text } : current
      })
      // 列表按最新事件重新排序时，保留当前频道和阅读位置。
      setActiveName((id) => {
        if (next.some((channel) => channelId(channel) === id)) return id
        return next.length ? channelId(next[0]) : null
      })
      setError(null)
    } catch (err) {
      if (mounted.current && generation.current === ticket) setError(errorText(err, '读取频道失败'))
    } finally {
      if (mounted.current && generation.current === ticket) setRefreshing(false)
    }
  }, [signal])

  useEffect(() => {
    if (!hasIpc || !interactive) return
    let timer: number
    let stopped = false
    const poll = async (): Promise<void> => {
      await reload()
      if (!stopped) timer = window.setTimeout(poll, 3000)
    }
    void poll()
    return () => {
      stopped = true
      window.clearTimeout(timer)
      generation.current++
    }
  }, [interactive, reload])

  const visible = useMemo(
    () => channels?.filter((c) => scopeFilter === 'all' || c.scope === 'project') ?? [],
    [channels, scopeFilter]
  )
  const active = visible.find((c) => channelId(c) === activeName) ?? visible[0] ?? null
  const activeOutput = active && actionOutput && 'channelId' in actionOutput && actionOutput.channelId === channelId(active)
    ? actionOutput.text
    : null
  const output = useRetainedValue(activeOutput)
  const outputLines = useMemo(() => output?.split('\n', 41).length ?? 0, [output])
  const order = useMemo(() => visible.length <= 40 ? JSON.stringify(visible.map(channelId)) : '', [visible])
  useFlipList(listRef, order, { enabled: interactive && !sidebarCollapsed && Boolean(order) })

  const send = async (): Promise<void> => {
    if (busy || !active || !input.trim()) return
    setAction('send')
    try {
      const res = await api.channelSend(active.name, input.trim())
      if (!mounted.current) return
      if (!res.ok) throw new Error(res.error || '发送失败')
      setInput((current) => current === input ? '' : current)
      pushToast({ kind: 'success', title: '已发送', body: active.name })
      void reload()
    } catch (err) {
      if (mounted.current) pushToast({ kind: 'error', title: '发送失败', body: errorMessage(err) })
    } finally {
      if (mounted.current) setAction(null)
    }
  }

  const runAction = async (args: ChannelActionArgs, label: string): Promise<boolean> => {
    if (busy || !mounted.current || signal?.aborted) return false
    const [command, name] = args
    setAction(command)
    setActionOutput(null)
    try {
      const res = await api.channelAction(args)
      if (!mounted.current) return false
      if (!res.ok) throw new Error(res.error || `${label}失败`)
      if (res.output) {
        if (command === 'create') setActionOutput({ createdName: name, text: res.output })
        else if (active) setActionOutput({ channelId: channelId(active), text: res.output })
      }
      pushToast({ kind: 'success', title: label })
      void reload()
      return true
    } catch (err) {
      if (!mounted.current) return false
      if (command === 'create') setCreateError(summarizeFeedbackMessage(errorMessage(err)))
      else pushToast({ kind: 'error', title: `${label}失败`, body: errorMessage(err) })
      return false
    } finally {
      if (mounted.current) setAction(null)
    }
  }

  const [createOpen, setCreateOpen] = useState(false)
  const [channelName, setChannelName] = useState('')
  const [channelType, setChannelType] = useState<'chat' | 'forum'>('chat')
  const createChannel = async (): Promise<void> => {
    const name = channelName.trim()
    if (!name || busy) return
    setCreateError(null)
    const created = await runAction(['create', name, '--type', channelType, '--by', 'panel-ui'], '创建频道')
    if (created) {
      setCreateOpen(false)
      setChannelName('')
      setChannelType('chat')
    }
  }

  const spawnWorker = async (): Promise<void> => {
    if (!active) return
    const provider = await promptDialog({ title: '启动 worker', label: '提供方（claude / codex）', defaultValue: 'codex' })
    if (provider === null || !mounted.current || signal?.aborted) return
    const as = await promptDialog({ title: '启动 worker', label: 'worker 名称', defaultValue: `${provider}-worker` })
    if (as === null) return
    await runAction(
      ['spawn', active.name, '--provider', provider, '--as', as, '--cwd', '.', '--timeout', '30m'],
      '启动 worker'
    )
  }

  const removeChannel = async (channel: ChannelSummary): Promise<void> => {
    const ok = await confirmDialog({
      title: `删除频道「${channel.name}」？`,
      message: '事件日志将被移除。',
      confirmText: '删除',
      danger: true
    }, signal)
    if (!ok) return
    await runAction(['rm', channel.name], '删除频道')
  }

  const threadGroups = useMemo(() => {
    if (!active || active.type !== 'forum') return null
    const map = new Map<string, ChannelEvent[]>()
    for (const e of [...active.events].reverse()) {
      const key = e.thread ?? '(无线程)'
      const list = map.get(key) ?? []
      list.push(e)
      map.set(key, list)
    }
    return map
  }, [active])

  /* 任务派发台（R8）：面板作为发起方，把任务/需求派给 AI worker */
  const [dispatchOpen, setDispatchOpen] = useState(false)
  const [dispatchTask, setDispatchTask] = useState('')
  const [dispatchText, setDispatchText] = useState('')
  const [dispatching, setDispatching] = useState(false)

  const doDispatch = async (): Promise<void> => {
    if (dispatching) return
    if (!dispatchTask && !dispatchText.trim()) {
      pushToast({ kind: 'error', title: '请选择任务或填写需求描述' })
      return
    }
    setDispatching(true)
    try {
      const res = await api.channelDispatch({
        taskDir: dispatchTask || undefined,
        text: dispatchText.trim() || undefined
      })
      if (!mounted.current) return
      if (res.ok && res.channel) {
        pushToast({ kind: 'success', title: '已派发', body: res.channel })
        setDispatchOpen(false)
        setDispatchTask('')
        setDispatchText('')
        void reload()
      } else {
        pushToast({ kind: 'error', title: '派发失败', body: res.error })
      }
    } catch (err) {
      if (mounted.current) pushToast({ kind: 'error', title: '派发失败', body: errorMessage(err) })
    } finally {
      if (mounted.current) setDispatching(false)
    }
  }

  return (
    <div className="relative flex h-full min-h-0 min-w-0">
      <ContextSidebarPane ariaLabel="频道列表" hideUpdateDock>
        <ModuleLinks domain="agents" />
        <div className="shrink-0 space-y-2 border-b border-my-line px-3 py-2">
          <div className="flex flex-wrap items-center gap-1">
            <Segmented value={scopeFilter} size="sm" ariaLabel="频道范围">
              <button type="button" className="my-segment my-segment-label" aria-pressed={scopeFilter === 'project'} onClick={() => setScopeFilter('project')}>本项目</button>
              <button type="button" className="my-segment my-segment-label" aria-pressed={scopeFilter === 'all'} onClick={() => setScopeFilter('all')}>全部</button>
            </Segmented>
            {channels && <NumberTicker className="text-my-xs text-my-tertiary" value={visible.length} />}
            <button type="button" className="my-icon-control ml-auto" aria-label="刷新" title="刷新"
              disabled={!hasIpc || loading || refreshing} aria-busy={refreshing} onClick={() => void reload(true)}>
              <RefreshCw size={13} className={refreshing ? 'motion-safe:animate-spin' : undefined} style={{ animationDelay: 'var(--my-motion-loading-delay)' }} />
            </button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-1">
            <Button variant="ghost" size="sm" disabled={!hasIpc} onClick={() => setDispatchOpen(true)}>
              <Send size={13} /> 派活给 AI
            </Button>
            <Button variant="soft" size="sm" disabled={!hasIpc || busy} onClick={() => setCreateOpen(true)}>
              <Plus size={13} /> 新建
            </Button>
          </div>
        </div>

        <div ref={listRef} className="my-scrollbar min-h-0 flex-1 overscroll-contain p-2">
          {error && active && <div role="alert" className="mb-2 break-words text-my-xs text-my-danger-text">{error}</div>}
          {visible.map((channel) => {
            const id = channelId(channel)
            const selected = active === channel
            const names = channel.participants.slice(0, 3).join(', ')
            return (
              <button
                type="button"
                key={id}
                data-flip-id={id}
                aria-pressed={selected}
                onClick={() => setActiveName(id)}
                className={clsx('my-nav-item mb-0.5 block w-full rounded-my-base px-2 py-2 text-left active:duration-press', selected && 'is-selected')}
              >
                <span className="flex items-center gap-1.5">
                  <span className="my-item-title min-w-0 flex-1 truncate font-mono" title={channel.name}>{channel.name}</span>
                  {channel.scope === 'global' && <span className="my-chip shrink-0 bg-my-layer-2 text-my-secondary" title={channel.bucket}>全局</span>}
                  <span className="my-chip shrink-0 bg-my-layer-2 text-my-tertiary">{channel.type}</span>
                </span>
                <span className="my-item-description mt-1 flex min-w-0 items-center gap-1 tabular-nums">
                  <Users size={11} className="shrink-0" />
                  <span className="min-w-0 truncate" title={channel.participants.join(', ')}>{names}</span>
                  {channel.participants.length > 3 && <span className="shrink-0">+{channel.participants.length - 3}</span>}
                  <span className="ml-auto shrink-0">{channel.eventCount} 事件</span>
                </span>
                {channel.lastEventAt && <span className="my-item-description mt-0.5 block text-right tabular-nums">{fmtIso(channel.lastEventAt)}</span>}
              </button>
            )
          })}
        </div>
      </ContextSidebarPane>

      {/* 右列：事件流 */}
      <LazyStage loading={loading} variant="page" label="正在读取频道" animateOnlyAfterLoad>
      {active ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="my-page-toolbar-row">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="my-item-title truncate font-mono" title={active.name}>{active.name}</span>
              <span className="my-chip min-w-0 max-w-[50%] bg-my-layer-2 text-my-tertiary" title={active.bucket}>
                <span className="truncate">{active.bucket}</span>
              </span>
            </div>
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              <Button variant="ghost" size="sm" onClick={spawnWorker} disabled={busy} aria-busy={action === 'spawn'}>
                <Play size={12} /> 启动 worker
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void runAction(['interrupt', active.name, '--as', 'panel-ui'], '软中断')}
                disabled={busy}
                aria-busy={action === 'interrupt'}
              >
                <Timer size={11} /> 中断
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void removeChannel(active)}
                disabled={busy}
                className="text-my-danger-text"
                title="删除频道"
                aria-label="删除频道"
                aria-busy={action === 'rm'}
              >
                <Trash2 size={12} />
              </Button>
            </div>
          </div>

          {/* forum 线程概览 */}
          {threadGroups && (
            <div className="flex shrink-0 gap-1.5 overflow-x-auto overscroll-x-contain border-b border-my-line px-my-page py-2">
              {[...threadGroups.entries()].map(([thread, evs]) => (
                <span key={thread} className="my-chip shrink-0 bg-my-info-subtle text-my-info-text">
                  {thread} · {evs.length}
                </span>
              ))}
            </div>
          )}

          <ChannelStream key={channelId(active)}>
            {(() => {
            // 对话视图 v3（产品化）：系统事件转人话、按 worker 回合折叠、
            // output 增量拼接为实时打字气泡。后端 newest-first → 反转为时间正序。
            type MsgEvent = ChannelEvent & { text: string }
            type ChatItem =
              | { type: 'msg'; e: MsgEvent; mine: boolean }
              | { type: 'status'; text: string; tone: 'plain' | 'ok' | 'warn' | 'error'; ts?: string }
              | { type: 'live'; by: string; text: string; steps: number }

            const HUMAN = ['panel', 'panel-ui', 'main']
            const who = (by: string): string => {
              if (by === 'panel' || by === 'panel-ui') return '面板'
              if (by === 'main') return '操作者'
              return by
            }
            const workerOf = (by: string): string => (by.startsWith('supervisor:') ? by.slice('supervisor:'.length) : by)

            type Turn = { steps: number; text: string; warn?: string }
            const turns = new Map<string, Turn>()
            const items: ChatItem[] = []

            for (const e of [...active.events].reverse()) {
              const d = (e as unknown as { detail?: { kind?: string; message?: string; text_delta?: string } }).detail
              switch (e.kind) {
                case 'create':
                  items.push({ type: 'status', text: '频道已创建', tone: 'plain', ts: e.ts })
                  break
                case 'spawned': {
                  const w = (e as unknown as { as?: string }).as ?? workerOf(e.by)
                  items.push({ type: 'status', text: `已启动 worker「${w}」`, tone: 'plain', ts: e.ts })
                  break
                }
                case 'message': {
                  if (!e.text) break
                  turns.delete(e.by)
                  items.push({ type: 'msg', e: { ...e, text: e.text }, mine: HUMAN.includes(e.by) })
                  break
                }
                case 'turn_started': {
                  if (!turns.has(e.by)) turns.set(e.by, { steps: 0, text: '' })
                  break
                }
                case 'progress': {
                  let t = turns.get(e.by)
                  if (!t) {
                    t = { steps: 0, text: '' }
                    turns.set(e.by, t)
                  }
                  t.steps += 1
                  if (d?.kind === 'output' && typeof d.text_delta === 'string') t.text += d.text_delta
                  if (d?.kind === 'warning' && d.message) t.warn = d.message
                  break
                }
                case 'turn_finished': {
                  const t = turns.get(e.by)
                  turns.delete(e.by)
                  const outcome = (e as unknown as { outcome?: string }).outcome
                  if (outcome && outcome !== 'done') {
                    items.push({ type: 'status', text: `「${who(e.by)}」处理失败${t?.warn ? `：${t.warn.slice(0, 120)}` : ''}`, tone: 'error', ts: e.ts })
                  } else if (t && t.steps > 0) {
                    items.push({ type: 'status', text: `「${who(e.by)}」完成（${t.steps} 步）`, tone: 'ok', ts: e.ts })
                  }
                  break
                }
                case 'done':
                  break // 回合完成已由 turn_finished 表达
                case 'killed': {
                  const w = workerOf(e.by)
                  const t = turns.get(w)
                  turns.delete(w)
                  if (t && t.text) {
                    items.push({
                      type: 'msg',
                      e: { ...e, kind: 'message', by: w, text: `${t.text}\n\n…（worker 被清理，以上为未完成的输出）` } as MsgEvent,
                      mine: false
                    })
                  } else {
                    items.push({ type: 'status', text: `worker「${w}」已清理（闲置超时或手动终止）`, tone: 'plain', ts: e.ts })
                  }
                  break
                }
                case 'undeliverable':
                  items.push({ type: 'status', text: '消息未送达：目标 worker 已退出——重新启动 worker 后可重发', tone: 'warn', ts: e.ts })
                  break
                case 'supervisor_warning':
                  break // 折叠进对应回合；独立超时预警不单列
                default:
                  break
              }
            }
            // 尚未收尾的回合 → 实时打字气泡（轮询持续刷新 text）
            for (const [w, t] of turns) {
              if (t.text || t.steps > 0) items.push({ type: 'live', by: w, text: t.text, steps: t.steps })
            }

            return items.map((item, i) => {
              if (item.type === 'msg') {
                const e = item.e
                return (
                  <div key={e.seq ? `m${e.seq}-${e.ts}-${e.by}` : `unsequenced-${i}`} className={clsx('mb-3 flex', item.mine ? 'justify-end' : 'justify-start')}>
                    <div className="max-w-[85%] min-w-0">
                      <div className={clsx('mb-0.5 flex items-baseline gap-2 text-my-2xs text-my-placeholder', item.mine && 'justify-end')}>
                        <span className="font-medium text-my-secondary">{item.mine ? who(e.by) : `worker「${e.by}」`}</span>
                        <span>{e.ts ? fmtIso(e.ts) : ''}</span>
                      </div>
                      <div
                        className={clsx(
                          'rounded-my-base border px-3 py-2 text-my-sm leading-5 text-my-primary',
                          item.mine ? 'border-my-line-accent-subtle bg-my-accent-subtle' : 'border-my-line bg-my-layer-2'
                        )}
                      >
                        {e.text.length > 6000 ? (
                          <pre className="whitespace-pre-wrap break-words font-sans">{`${e.text.slice(0, 6000)}\n…（超长截断）`}</pre>
                        ) : (
                          <MarkdownView content={e.text} />
                        )}
                      </div>
                    </div>
                  </div>
                )
              }
              if (item.type === 'live') {
                return (
                  <div key={`live${item.by}`} className="my-stream-reveal mb-3 flex justify-start">
                    <div className="max-w-[85%] min-w-0">
                      <div className="mb-0.5 flex items-baseline gap-2 text-my-2xs text-my-placeholder">
                        <span className="font-medium text-my-secondary">worker「{item.by}」</span>
                        <span className="inline-flex items-center gap-1 text-my-secondary">
                          <ShimmerText active={interactive}>正在回复</ShimmerText>
                          <NumberTicker value={item.steps} /> 步
                        </span>
                      </div>
                      <div className="rounded-my-base border border-my-line bg-my-layer-2 px-3 py-2 text-my-sm leading-5 text-my-primary">
                        <pre className="whitespace-pre-wrap break-words font-sans">{item.text.slice(-2000) || '…'}</pre>
                      </div>
                    </div>
                  </div>
                )
              }
              return (
                <div key={`s${i}`} className="mb-1 flex items-center gap-2 text-my-2xs text-my-placeholder">
                  <span
                    className={clsx(
                      'h-1 w-1 shrink-0 rounded-full',
                      item.tone === 'error' ? 'bg-my-danger' : item.tone === 'warn' ? 'bg-my-warning' : item.tone === 'ok' ? 'bg-my-accent' : 'bg-my-placeholder'
                    )}
                  />
                  <span className={clsx(item.tone === 'error' && 'text-my-danger-text', item.tone === 'warn' && 'text-my-warning-text')}>{item.text}</span>
                  {item.ts && <span className="ml-auto shrink-0">{fmtIso(item.ts)}</span>}
                </div>
              )
            })
            })()}
            {active.events.length === 0 && <div className="py-10 text-center text-my-xs text-my-tertiary">暂无事件</div>}
          </ChannelStream>

          <DisclosureGrid
            key={`output-${channelId(active)}`}
            mode="flow"
            open={Boolean(activeOutput)}
            animated={outputLines <= 40}
            className="shrink-0"
          >
            <div className="my-scrollbar mx-4 mb-2 max-h-28 overscroll-contain rounded-my-base border border-my-line bg-my-canvas p-2.5">
              <div className="mb-1 flex items-center justify-between">
                <span className="text-my-xs text-my-tertiary">执行输出</span>
                <button type="button" onClick={() => {
                  setActionOutput(null)
                  composerRef.current?.focus({ preventScroll: true })
                }} className="my-icon-control" aria-label="关闭输出">
                  <X size={11} />
                </button>
              </div>
              <pre className="whitespace-pre-wrap break-all font-mono text-my-xs leading-4 text-my-secondary">{output}</pre>
            </div>
          </DisclosureGrid>

          <div className="shrink-0 border-t border-my-line">
          <PageSection variant="centered" className="my-page-composer flex items-center gap-2">
            <input
              ref={composerRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void send()
              }}
              placeholder={`发送到 ${active.name}…`}
              aria-label={`发送到 ${active.name}`}
              className="my-input min-w-0 flex-1"
            />
            <Button variant="primary" onClick={() => void send()} disabled={busy || !input.trim()} aria-busy={action === 'send'}>
              {action === 'send' ? <span className="my-page-loading-indicator"><Loader2 size={12} className="motion-safe:animate-spin" /></span> : <Send size={12} />} 发送
            </Button>
          </PageSection>
          </div>
        </div>
      ) : error ? (
        <EmptyState title="读取频道失败" description={error} action={
          <Button variant="outline" size="sm" disabled={refreshing} onClick={() => void reload(true)}>重试</Button>
        } />
      ) : (
        <EmptyState title={hasIpc ? '暂无频道' : '桌面功能不可用'} action={
          hasIpc && sidebarCollapsed && <Button variant="soft" size="sm" disabled={busy} onClick={() => setCreateOpen(true)}><Plus size={13} />新建频道</Button>
        } />
      )}
      </LazyStage>

      <ModalPresence value={createOpen && { name: channelName, type: channelType }}>
        {(draft) => (
          <Modal open onClose={() => { if (!busy) setCreateOpen(false) }} placement="center" width={420} ariaLabel="新建频道">
            <form className="flex max-h-[inherit] flex-col" onSubmit={(event) => {
              event.preventDefault()
              void createChannel()
            }}>
              <header className="flex shrink-0 items-center gap-2 border-b border-my-line px-5 py-3">
                <h2 className="text-my-sm font-medium text-my-primary">新建频道</h2>
                <button type="button" className="my-icon-control ml-auto" disabled={busy} aria-label="关闭" onClick={() => setCreateOpen(false)}>
                  <X size={15} />
                </button>
              </header>
              <div className="my-scrollbar min-h-0 space-y-3.5 overscroll-contain p-5">
                <label className="block">
                  <span className="my-item-title mb-1.5 block">频道名称</span>
                  <input autoFocus required disabled={busy} className="my-input w-full" value={draft.name}
                    onChange={(event) => {
                      setChannelName(event.target.value)
                      setCreateError(null)
                    }} />
                </label>
                <Segmented value={draft.type} ariaLabel="频道类型">
                  <button type="button" className="my-segment my-segment-label" disabled={busy}
                    aria-pressed={draft.type === 'chat'} onClick={() => setChannelType('chat')}>普通频道</button>
                  <button type="button" className="my-segment my-segment-label" disabled={busy}
                    aria-pressed={draft.type === 'forum'} onClick={() => setChannelType('forum')}>线程看板</button>
                </Segmented>
                <DisclosureGrid open={Boolean(createError)} mode="flow">
                  <FeedbackNotice variant="inline" title={createNotice?.summary || '创建频道失败'} diagnostic={createNotice?.diagnostic} />
                </DisclosureGrid>
              </div>
              <footer className="flex shrink-0 justify-end gap-2 border-t border-my-line px-5 py-3">
                <Button variant="ghost" onClick={() => setCreateOpen(false)} disabled={busy}>取消</Button>
                <Button variant="primary" type="submit" aria-busy={action === 'create'} disabled={busy || !draft.name.trim()}>
                  {createError ? '重试' : '创建'}
                </Button>
              </footer>
            </form>
          </Modal>
        )}
      </ModalPresence>

      <ModalPresence value={dispatchOpen && { task: dispatchTask, text: dispatchText }}>
        {(draft) => (
          <Modal open onClose={() => { if (!dispatching) setDispatchOpen(false) }} placement="center" width={520} ariaLabel="派活给 AI">
            <div className="flex max-h-[inherit] flex-col">
              <header className="flex shrink-0 items-center gap-2 border-b border-my-line px-5 py-3">
                <RadioTower size={15} className="text-my-icon-secondary" />
                <h2 className="text-my-sm font-medium text-my-primary">派活给 AI</h2>
                <button type="button" className="my-icon-control ml-auto" aria-label="关闭" disabled={dispatching} onClick={() => setDispatchOpen(false)}>
                  <X size={15} />
                </button>
              </header>
              <div className="my-scrollbar min-h-0 space-y-3.5 overscroll-contain p-5">
                <div>
                  <label htmlFor="channel-task" className="my-item-title mb-1.5 block">看板任务（可选）</label>
                  <Select id="channel-task" ariaLabel="看板任务" value={draft.task} onChange={setDispatchTask} disabled={dispatching} className="w-full" options={[
                    { value: '', label: '仅派发需求' },
                    ...(snapshot?.tasks ?? []).map((task) => ({ value: task.dirName, label: `${task.record?.title ?? task.dirName}（${task.record?.status ?? ''}）` }))
                  ]} />
                </div>
                <label className="block">
                  <span className="my-item-title mb-1.5 block">{draft.task ? '补充说明（可选）' : '需求 *'}</span>
                  <textarea
                    value={draft.text}
                    disabled={dispatching}
                    required={!draft.task}
                    onChange={(event) => setDispatchText(event.target.value)}
                    rows={3}
                    className="my-input w-full resize-y"
                  />
                </label>
              </div>
              <footer className="flex shrink-0 items-center gap-2 border-t border-my-line px-5 py-3">
                <span className="ml-auto min-w-0 truncate text-my-xs text-my-tertiary">{snapshot?.meta.name}</span>
                <Button variant="ghost" onClick={() => setDispatchOpen(false)} disabled={dispatching}>取消</Button>
                <Button variant="primary" onClick={() => void doDispatch()} aria-busy={dispatching} disabled={dispatching || (!draft.task && !draft.text.trim())}>
                  {dispatching ? <span className="my-page-loading-indicator"><Loader2 size={12} className="motion-safe:animate-spin" /></span> : <Send size={12} />}
                  {dispatching ? '正在派发' : '立即派发'}
                </Button>
              </footer>
            </div>
          </Modal>
        )}
      </ModalPresence>
    </div>
  )
}

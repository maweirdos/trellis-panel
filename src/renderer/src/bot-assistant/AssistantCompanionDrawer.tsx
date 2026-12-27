import './assistant.css'
import { AlertCircle, ArrowLeft, Eye, Hand, Play, Plus, RefreshCw, Settings2, Square, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type JSX } from 'react'
import { PersonalPreferencesContent } from '@/conversation-workbench/PersonalPreferencesPanel'
import { MOTION_EXIT_MS, usePresence } from '@/my/motion'
import { Button, EmptyState, LazyStage, NumberTicker, SummaryDisclosure, Switch } from '@/my/ui'
import { InteractionScope, useInteractionGuard } from '@/utils/interaction-scope'
import type { BotSchedule } from '@shared/bot-domain'
import { isActivePreflight, PreflightReviewList } from './PreflightReviewList'
import type { UsePersonalAssistantState } from './usePersonalAssistant'

export type AssistantDrawerTab = 'activity' | 'settings'

interface AssistantCompanionDrawerProps {
  readonly open: boolean
  readonly activeTab: AssistantDrawerTab
  readonly onTabChange: (tab: AssistantDrawerTab) => void
  readonly onClose: () => void
  readonly onSelectThread?: (threadId: string) => void
  readonly onPrefillDraft?: (text: string) => void
  readonly assistant: UsePersonalAssistantState
}

function formatDeadlineCountdown(iso: string | null): string {
  if (!iso) return '计时中'
  const diffMin = Math.round((Date.parse(iso) - Date.now()) / 60_000)
  if (!Number.isFinite(diffMin)) return '计时中'
  if (diffMin <= 0) return '即将结束'
  if (diffMin < 60) return `剩 ${diffMin} 分`
  return `剩 ${(diffMin / 60).toFixed(1)} 小时`
}

function scheduleStatusText(item: BotSchedule): string {
  switch (item.status) {
    case 'idle': return '盯梢中'
    case 'running': return '核对中'
    case 'fired': return '已提醒'
    case 'expired': return '已结束'
    case 'paused_budget': return '已暂停'
  }
}

export function AssistantCompanionDrawer({
  open,
  activeTab,
  onTabChange,
  onClose,
  onSelectThread,
  onPrefillDraft,
  assistant,
}: AssistantCompanionDrawerProps): JSX.Element | null {
  const [drilledFromActivity, setDrilledFromActivity] = useState(false)
  const presence = usePresence(open, MOTION_EXIT_MS)
  const canInteract = useInteractionGuard()
  const headingRef = useRef<HTMLHeadingElement>(null)

  useLayoutEffect(() => {
    if (!presence.mounted) {
      setDrilledFromActivity(false)
      return
    }
    if (open && canInteract() && document.activeElement?.matches('button:focus-visible')) {
      headingRef.current?.focus({ preventScroll: true })
    }
  }, [open, presence.mounted, canInteract])

  if (!presence.mounted) return null
  const snap = assistant.snapshot
  const needsYou = snap?.needsYou ?? []
  const adoptedRoutes = snap?.adoptedRoutes ?? []
  const schedules = snap?.schedules ?? []
  const activeWatches = schedules.filter(item => item.status === 'idle' || item.status === 'running')
  const recentWatches = activeWatches.length > 0 ? activeWatches : schedules.slice(0, 2)
  const dailyBriefEnabled = snap?.dailyBrief.enabled ?? false
  const imMirrorEnabled = snap?.imMirrorEnabled ?? false
  const imChannels = snap?.imChannels ?? []
  const mirroredDmEntries = snap?.mirroredDmEntries ?? []
  const preflights = snap?.preflights ?? []
  const activePreflightCount = preflights.filter(isActivePreflight).length
  const pendingCount = needsYou.length + activePreflightCount
  const hasAnyActivity = pendingCount > 0 || adoptedRoutes.length > 0 || recentWatches.length > 0

  const handlePrefillWatch = (): void => {
    onClose()
    onPrefillDraft?.('帮我盯一下 ')
  }

  const content = (
    <div key={activeTab} className="bot-assistant-scroll my-subview-stage my-scrollbar space-y-4 p-3">
      {activeTab === 'activity' ? (
        !snap ? (
          <p role="status" className="text-my-xs text-my-secondary">{assistant.error || '动态暂不可用'}</p>
        ) : !hasAnyActivity ? (
          <EmptyState
            size="compact"
            title="暂无动态"
            action={onPrefillDraft && (
              <Button size="sm" variant="soft" onClick={handlePrefillWatch}>
                <Plus size={12} aria-hidden="true" />
                <span>添加盯梢</span>
              </Button>
            )}
          />
        ) : (
          <>
            {pendingCount > 0 && (
              <section aria-label="待你拍板" className="space-y-2">
                <div className="flex items-center justify-between px-0.5">
                  <h3 className="text-my-xs font-medium text-my-tertiary">待你拍板</h3>
                  <span className="text-my-xs tabular-nums text-my-tertiary">
                    <NumberTicker value={pendingCount} />
                  </span>
                </div>
                <PreflightReviewList
                  preflights={preflights}
                  busy={assistant.busy}
                  onRefresh={assistant.refreshPreflight}
                  onAdopt={assistant.adoptPreflight}
                  onDiscard={assistant.discardPreflight}
                  onCancel={assistant.cancelPreflight}
                />
                {needsYou.map(item => (
                  <div key={item.itemId} className="space-y-2 rounded-my-base border border-my-line bg-my-panel p-3">
                    <div className="min-w-0 space-y-0.5">
                      <p className="my-item-title flex items-center gap-1.5">
                        <AlertCircle size={13} className="shrink-0 text-my-warning-text" aria-hidden="true" />
                        <span className="truncate">{item.title}</span>
                      </p>
                      {item.summary && (
                        <p className="my-item-description whitespace-pre-wrap">{item.summary}</p>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {item.options.slice(0, 2).map((opt, idx) => {
                        const decision =
                          opt === '我来接手' || opt === '留给我处理' || opt === '拒绝'
                            ? 'decline'
                            : opt === '查看原因' || opt === '查看记录'
                              ? 'answer'
                              : 'accept'
                        return (
                          <Button
                            key={opt}
                            size="sm"
                            variant={idx === 0 ? 'soft' : 'ghost'}
                            disabled={assistant.busy}
                            onClick={() => {
                              void assistant.respondNeedsYou({
                                itemId: item.itemId,
                                decision,
                                selectedOption: opt,
                              }).then((ok) => {
                                if (ok && decision === 'answer' && item.threadId && onSelectThread) {
                                  onSelectThread(item.threadId)
                                }
                              })
                            }}
                          >
                            {opt}
                          </Button>
                        )
                      })}
                      {item.threadId && onSelectThread && (
                        <Button size="sm" variant="ghost" onClick={() => onSelectThread(item.threadId!)}>
                          打开原对话
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </section>
            )}

            {adoptedRoutes.length > 0 && (
              <section aria-label="托管推进中" className="space-y-2">
                <div className="flex items-center justify-between px-0.5">
                  <h3 className="text-my-xs font-medium text-my-tertiary">托管推进中</h3>
                  <NumberTicker className="text-my-xs text-my-tertiary" value={adoptedRoutes.length} />
                </div>
                {adoptedRoutes.map(route => (
                  <div key={route.routeId} className="space-y-2 rounded-my-base border border-my-line bg-my-panel p-3">
                    <div className="min-w-0">
                      <p className="my-item-title truncate">{route.threadTitle ?? `对话 ${route.threadId.slice(0, 8)}`}</p>
                      <p className="my-item-description tabular-nums">
                        {route.adoptedState === 'paused_needs_you'
                          ? '已暂停，等你拍板'
                          : route.adoptedState === 'waiting_active_turn'
                            ? '等待当前回复结束'
                            : `正在推进 · 第 ${route.autonomousTurnsUsed}/${route.maxAutonomousTurns} 轮`}
                      </p>
                    </div>
                    {route.objective && (
                      <p className="line-clamp-2 text-my-xs text-my-secondary">{route.objective}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-1.5">
                      {onSelectThread && (
                        <Button size="sm" variant="ghost" onClick={() => onSelectThread(route.threadId)}>
                          切回对话
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={assistant.busy}
                        onClick={() => void assistant.takeOverThread({
                          threadId: route.threadId,
                          expectedLeaseGeneration: route.leaseGeneration,
                        })}
                      >
                        <Hand size={12} aria-hidden="true" />
                        <span>我来接手</span>
                      </Button>
                    </div>
                  </div>
                ))}
              </section>
            )}

            {recentWatches.length > 0 && (
              <section aria-label="盯梢与提醒" className="space-y-2">
                <div className="flex items-center justify-between px-0.5">
                  <h3 className="text-my-xs font-medium text-my-tertiary">盯梢与提醒</h3>
                  {onPrefillDraft && (
                    <Button size="sm" variant="ghost" onClick={handlePrefillWatch}>
                      <Plus size={12} aria-hidden="true" />
                      <span>再盯一项</span>
                    </Button>
                  )}
                </div>
                {recentWatches.map(item => {
                  const activeWatch = item.status === 'idle' || item.status === 'running'
                  return (
                    <div key={item.scheduleId} className="space-y-1.5 rounded-my-base border border-my-line bg-my-panel p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="my-item-title flex min-w-0 items-center gap-1.5">
                          <Eye size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                          <span className="truncate">{item.title}</span>
                        </span>
                        <span className="shrink-0 text-my-xs text-my-tertiary tabular-nums">
                          {activeWatch ? formatDeadlineCountdown(item.deadlineAt) : scheduleStatusText(item)}
                        </span>
                      </div>
                      {activeWatch && (
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={assistant.busy}
                            onClick={() => void assistant.triggerSchedule(item.scheduleId)}
                          >
                            <Play size={11} aria-hidden="true" />
                            <span>核对一次</span>
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={assistant.busy}
                            onClick={() => void assistant.cancelWatch(item.scheduleId)}
                          >
                            <Square size={11} aria-hidden="true" />
                            <span>停止</span>
                          </Button>
                        </div>
                      )}
                    </div>
                  )
                })}
              </section>
            )}

            {onPrefillDraft && recentWatches.length === 0 && (
              <div className="pt-1">
                <Button size="sm" variant="ghost" className="w-full justify-center" onClick={handlePrefillWatch}>
                  <Plus size={12} aria-hidden="true" />
                  <span>添加盯梢</span>
                </Button>
              </div>
            )}
          </>
        )
      ) : (
        <div className="space-y-4">
          <section aria-label="日常节律" className="space-y-1.5">
            <h3 className="px-0.5 text-my-xs font-medium text-my-tertiary">日常节律</h3>
            <div className="divide-y divide-my-line rounded-my-base border border-my-line bg-my-panel">
              <div className="flex items-center justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="my-item-title">每日只读摘要</p>
                </div>
                <Switch
                  label="开启或关闭每日只读摘要"
                  checked={dailyBriefEnabled}
                  disabled={assistant.busy}
                  onChange={(checked) => void assistant.toggleDailyBrief(checked)}
                />
              </div>
            </div>
          </section>

          <section aria-label="外部通道" className="space-y-1.5">
            <h3 className="px-0.5 text-my-xs font-medium text-my-tertiary">外部通道</h3>
            <div className="divide-y divide-my-line rounded-my-base border border-my-line bg-my-panel">
              <div className="flex items-center justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="my-item-title">同步飞书 / 钉钉私聊问答</p>
                </div>
                <Switch
                  label="同步飞书 / 钉钉私聊问答"
                  checked={imMirrorEnabled}
                  disabled={assistant.busy}
                  onChange={(checked) => void assistant.setImMirror(checked)}
                />
              </div>
              {imChannels.length > 0 && (
                <div className="space-y-1.5 px-3 py-2">
                  {imChannels.map(ch => (
                    <div key={`${ch.channel}:${ch.connectionId}`} className="flex items-center justify-between gap-2 text-my-xs">
                      <span className="truncate text-my-secondary">
                        {ch.channel === 'feishu' ? '飞书' : '钉钉'} · {ch.label}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1.5 text-my-tertiary tabular-nums">
                        <span
                          aria-hidden="true"
                          className="bot-attention-dot"
                          data-tone={ch.connected ? 'success' : ch.enabled ? 'warning' : 'neutral'}
                        />
                        <span>{ch.connected ? '在线' : ch.enabled ? '重连中' : '未启用'}</span>
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {imMirrorEnabled && mirroredDmEntries.length > 0 && (
                <div className="px-3 py-2">
                  <SummaryDisclosure summary={`最近外部私聊（${mirroredDmEntries.slice(0, 4).length}）`}>
                    <div className="space-y-1.5">
                      {mirroredDmEntries.slice(0, 4).map(entry => (
                        <div key={entry.id} className="rounded-my-base border border-my-line bg-my-panel-header px-2.5 py-1.5 text-my-xs">
                          <p className="line-clamp-1 font-medium text-my-primary">{entry.question}</p>
                          <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap text-my-secondary">{entry.answer}</p>
                        </div>
                      ))}
                    </div>
                  </SummaryDisclosure>
                </div>
              )}
            </div>
          </section>

          <section aria-label="个人习惯" className="space-y-1.5">
            <PersonalPreferencesContent inDrawer />
          </section>
        </div>
      )}
    </div>
  )

  return (
    <div
      ref={(node) => { node?.toggleAttribute('inert', !open) }}
      className="bot-assistant-region"
      data-state={presence.state}
      aria-hidden={!open || undefined}
    >
      <InteractionScope active={open}>
        <aside className="bot-assistant-drawer" aria-label={activeTab === 'settings' ? 'CruxBot 偏好' : 'CruxBot 动态'}>
          <header className="flex h-my-header shrink-0 items-center justify-between gap-2 border-b border-my-line px-3">
            <h2 ref={headingRef} tabIndex={-1} className="my-item-title min-w-0 truncate font-medium text-my-primary">
              {activeTab === 'settings' ? 'CruxBot 偏好' : '动态'}
            </h2>

            <div className="flex shrink-0 items-center gap-0.5">
              {activeTab === 'activity' && (
                <button
                  type="button"
                  className="my-icon-control"
                  title="同步最新状态"
                  aria-label="同步最新状态"
                  disabled={assistant.loading}
                  onClick={() => void assistant.refresh()}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                </button>
              )}
              {(activeTab === 'activity' || drilledFromActivity) && (
                <button
                  type="button"
                  className="my-icon-control"
                  title={activeTab === 'activity' ? 'CruxBot 偏好' : '返回动态'}
                  aria-label={activeTab === 'activity' ? 'CruxBot 偏好' : '返回动态'}
                  onClick={() => {
                    setDrilledFromActivity(activeTab === 'activity')
                    onTabChange(activeTab === 'activity' ? 'settings' : 'activity')
                  }}
                >
                  {activeTab === 'activity' ? <Settings2 size={14} aria-hidden="true" /> : <ArrowLeft size={14} aria-hidden="true" />}
                </button>
              )}
              <button
                type="button"
                className="my-icon-control"
                title="收起"
                aria-label="收起"
                onClick={onClose}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </header>
          <LazyStage
            variant="subview"
            label={activeTab === 'activity' ? '载入动态' : '载入偏好'}
            loading={!snap && assistant.loading}
            animateOnlyAfterLoad
          >
            {content}
          </LazyStage>
        </aside>
      </InteractionScope>
    </div>
  )
}

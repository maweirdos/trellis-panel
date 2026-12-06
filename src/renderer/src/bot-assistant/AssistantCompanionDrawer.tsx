import { useState, type JSX } from 'react'
import { AlertCircle, Clock, Eye, Hand, Play, Plus, RefreshCw, ShieldCheck, Square, X } from 'lucide-react'
import type { BotSchedule } from '../../../shared/bot-domain'
import { PersonalPreferencesContent } from '../conversation-workbench/PersonalPreferencesPanel'
import { Button, Switch, Tabs } from '../my/ui'
import { isActivePreflight, PreflightReviewList } from './PreflightReviewList'
import type { UsePersonalAssistantState } from './usePersonalAssistant'
import './assistant.css'

export type AssistantDrawerTab = 'needsYou' | 'adopted' | 'watches' | 'habits'

interface AssistantCompanionDrawerProps {
  readonly open: boolean
  readonly activeTab: AssistantDrawerTab
  readonly onTabChange: (tab: AssistantDrawerTab) => void
  readonly onClose: () => void
  readonly onSelectThread?: (threadId: string) => void
  readonly assistant: UsePersonalAssistantState
}

function formatDeadlineCountdown(iso: string | null): string {
  if (!iso) return '不限时长'
  const diffMin = Math.round((Date.parse(iso) - Date.now()) / 60_000)
  if (!Number.isFinite(diffMin)) return '计时中'
  if (diffMin <= 0) return '即将到期'
  if (diffMin < 60) return `剩 ${diffMin} 分钟`
  return `剩 ${(diffMin / 60).toFixed(1)} 小时`
}

function scheduleStatusText(item: BotSchedule): string {
  switch (item.status) {
    case 'idle': return '盯梢中'
    case 'running': return '核对中'
    case 'fired': return '已通知并结束'
    case 'expired': return '已结束'
    case 'paused_budget': return '额度暂停'
  }
}

export function AssistantCompanionDrawer({
  open,
  activeTab,
  onTabChange,
  onClose,
  onSelectThread,
  assistant,
}: AssistantCompanionDrawerProps): JSX.Element | null {
  const [creatingWatch, setCreatingWatch] = useState(false)
  const [watchTarget, setWatchTarget] = useState('')
  const [watchKind, setWatchKind] = useState<'ci_finished' | 'pr_updated'>('ci_finished')
  const [ttlMinutes, setTtlMinutes] = useState(120)

  if (!open) return null
  const snap = assistant.snapshot
  const needsYou = snap?.needsYou ?? []
  const adoptedRoutes = snap?.adoptedRoutes ?? []
  const schedules = snap?.schedules ?? []
  const dailyBriefEnabled = snap?.dailyBrief.enabled ?? false
  const imMirrorEnabled = snap?.imMirrorEnabled ?? false
  const imChannels = snap?.imChannels ?? []
  const mirroredDmEntries = snap?.mirroredDmEntries ?? []
  const preflights = snap?.preflights ?? []
  const activePreflightCount = preflights.filter(isActivePreflight).length
  const budget = snap?.budget

  const handleCreateWatch = async (): Promise<void> => {
    const target = watchTarget.trim()
    if (!target || assistant.busy) return
    const title = `盯 ${target}${watchKind === 'ci_finished' ? ' 检查' : ''}`.slice(0, 120)
    const created = await assistant.createWatch({
      title,
      waitEventKind: watchKind,
      waitTargetRef: target,
      ttlMinutes,
    })
    if (created) {
      setWatchTarget('')
      setCreatingWatch(false)
    }
  }

  return (
    <aside className="bot-assistant-drawer" aria-label="小助手伴随工作台">
      <div className="flex items-center justify-between border-b border-my-line px-3 py-2.5">
        <div className="min-w-0">
          <h2 className="my-item-title truncate">小助手工作台</h2>
          <p className="my-item-description truncate">待拍板、托管进度、一次性盯梢与习惯</p>
        </div>
        <button type="button" className="my-icon-control shrink-0" aria-label="收起工作台" onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      <div className="border-b border-my-line px-2 py-1.5">
        <Tabs<AssistantDrawerTab>
          ariaLabel="工作台分组"
          active={activeTab}
          onChange={onTabChange}
          tabs={[
            { id: 'needsYou', label: '待拍板', count: needsYou.length + activePreflightCount },
            { id: 'adopted', label: '托管中', count: adoptedRoutes.length },
            { id: 'watches', label: '盯梢中', count: schedules.filter(s => s.status === 'idle' || s.status === 'running').length },
            { id: 'habits', label: '个人习惯' },
          ]}
        />
      </div>

      {assistant.error && (
        <div role="alert" className="mx-3 mt-2 rounded-my-base border border-my-line bg-my-layer-2 px-3 py-2 text-my-xs text-my-danger-text">
          {assistant.error}
        </div>
      )}

      <div className="bot-assistant-scroll my-scrollbar space-y-3 p-3">
        {activeTab === 'needsYou' && (
          <div className="space-y-2.5">
            <PreflightReviewList
              preflights={preflights}
              busy={assistant.busy}
              onRefresh={assistant.refreshPreflight}
              onAdopt={assistant.adoptPreflight}
              onDiscard={assistant.discardPreflight}
              onCancel={assistant.cancelPreflight}
            />
            {needsYou.length === 0 && activePreflightCount === 0 ? (
              <div className="rounded-my-base border border-my-line bg-my-layer-2 p-3 text-my-xs text-my-secondary">
                目前没有需要你拍板的事。遇上高风险指令、编译卡点、手机隔离预做或中断核对时，会统一收在这里等你确认。
              </div>
            ) : (
              needsYou.map(item => (
                <div key={item.itemId} className="space-y-2 rounded-my-base border border-my-line bg-my-layer-2 p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <p className="my-item-title flex items-center gap-1.5">
                        <AlertCircle size={13} className="shrink-0 text-my-warning-text" aria-hidden="true" />
                        <span className="truncate">{item.title}</span>
                      </p>
                      <p className="my-item-description whitespace-pre-wrap">{item.summary}</p>
                    </div>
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
                      <Button size="sm" variant="ghost" onClick={() => onSelectThread(item.threadId)}>
                        打开原对话
                      </Button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {activeTab === 'adopted' && (
          <div className="space-y-2.5">
            {adoptedRoutes.length === 0 ? (
              <div className="rounded-my-base border border-my-line bg-my-layer-2 p-3 text-my-xs text-my-secondary">
                暂时没有交由小助手接续跑的对话。在任意正在排查的对话顶栏点「交给小助手」，离开开会前就能让它跑完收尾。
              </div>
            ) : (
              adoptedRoutes.map(route => (
                <div key={route.routeId} className="space-y-2 rounded-my-base border border-my-line bg-my-layer-2 p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="my-item-title truncate">{route.threadTitle ?? `对话 ${route.threadId.slice(0, 8)}`}</p>
                      <p className="my-item-description tabular-nums">
                        {route.adoptedState === 'paused_needs_you'
                          ? '已暂停，等你拍板'
                          : route.adoptedState === 'waiting_active_turn'
                            ? '等待当前生成结束后自动接力'
                            : `正在推进 · 第 ${route.autonomousTurnsUsed}/${route.maxAutonomousTurns} 轮`}
                      </p>
                    </div>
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
              ))
            )}
          </div>
        )}

        {activeTab === 'watches' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-layer-2 px-3 py-2.5">
              <div className="min-w-0">
                <p className="my-item-title">每日只读摘要</p>
                <p className="my-item-description">工作日 08:50 只读汇总阻塞与打回（默认关）</p>
              </div>
              <Switch
                label="开启或关闭每日只读摘要"
                checked={dailyBriefEnabled}
                disabled={assistant.busy}
                onChange={(checked) => void assistant.toggleDailyBrief(checked)}
              />
            </div>

            <div className="space-y-2 rounded-my-base border border-my-line bg-my-layer-2 px-3 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="my-item-title">飞书/钉钉本人私聊镜像</p>
                  <p className="my-item-description">仅同步你绑定账号在外部私聊查询的脱敏只读问答</p>
                </div>
                <Switch
                  label="开启或关闭外部私聊镜像"
                  checked={imMirrorEnabled}
                  disabled={assistant.busy}
                  onChange={(checked) => void assistant.setImMirror(checked)}
                />
              </div>
              {imChannels.length === 0 ? (
                <p className="text-my-xs text-my-tertiary">
                  当前尚未启用飞书或钉钉群值守机器人；启用后群里 @ 我会先给 👀 再等 4 秒合并消息。
                </p>
              ) : (
                <div className="space-y-1 border-t border-my-line pt-1.5">
                  {imChannels.map(ch => (
                    <div key={`${ch.channel}:${ch.connectionId}`} className="flex items-center justify-between gap-2 text-my-xs">
                      <span className="truncate text-my-secondary">
                        {ch.channel === 'feishu' ? '飞书' : '钉钉'} · {ch.label}
                      </span>
                      <span className="shrink-0 text-my-tertiary tabular-nums">
                        {ch.connected ? '在线' : ch.enabled ? '重连中' : '已停用'}
                        {ch.mutedTopicCount > 0 ? ` · ${ch.mutedTopicCount} 静音` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {imMirrorEnabled && mirroredDmEntries.length > 0 && (
                <div className="space-y-1.5 border-t border-my-line pt-1.5">
                  {mirroredDmEntries.slice(0, 4).map(entry => (
                    <div key={entry.id} className="rounded-my-base border border-my-line bg-my-layer-1 px-2.5 py-1.5 text-my-xs">
                      <div className="flex items-center justify-between gap-2 text-my-tertiary">
                        <span>{entry.channel === 'feishu' ? '飞书私聊' : '钉钉私聊'} · {entry.senderLabel}</span>
                      </div>
                      <p className="mt-0.5 line-clamp-1 font-medium text-my-primary">{entry.question}</p>
                      <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap text-my-secondary">{entry.answer}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-my-xs font-medium text-my-secondary">一次性盯梢（出结果自动结束）</span>
                {!creatingWatch && (
                  <Button size="sm" variant="ghost" disabled={assistant.busy} onClick={() => setCreatingWatch(true)}>
                    <Plus size={12} aria-hidden="true" />
                    <span>新建盯梢</span>
                  </Button>
                )}
              </div>

              {creatingWatch && (
                <div className="space-y-2 rounded-my-base border border-my-line bg-my-layer-2 p-3">
                  <input
                    className="my-input w-full"
                    value={watchTarget}
                    maxLength={200}
                    placeholder="例如：PR #42 或 main 构建检查"
                    aria-label="盯梢对象"
                    onChange={event => setWatchTarget(event.target.value)}
                  />
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      size="sm"
                      variant={watchKind === 'ci_finished' ? 'soft' : 'ghost'}
                      onClick={() => setWatchKind('ci_finished')}
                    >
                      流水线/CI 检查
                    </Button>
                    <Button
                      size="sm"
                      variant={watchKind === 'pr_updated' ? 'soft' : 'ghost'}
                      onClick={() => setWatchKind('pr_updated')}
                    >
                      PR/MR 更新
                    </Button>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-my-xs text-my-tertiary tabular-nums">超时自动停止：{ttlMinutes} 分钟</span>
                    <div className="flex gap-1">
                      {[60, 120, 240].map(mins => (
                        <Button
                          key={mins}
                          size="sm"
                          variant={ttlMinutes === mins ? 'surface' : 'ghost'}
                          onClick={() => setTtlMinutes(mins)}
                        >
                          <span className="tabular-nums">{mins / 60}h</span>
                        </Button>
                      ))}
                    </div>
                  </div>
                  <div className="flex justify-end gap-1.5">
                    <Button size="sm" variant="ghost" onClick={() => setCreatingWatch(false)}>取消</Button>
                    <Button size="sm" variant="primary" disabled={assistant.busy || !watchTarget.trim()} onClick={() => void handleCreateWatch()}>
                      <Eye size={12} aria-hidden="true" />
                      <span>开始盯梢</span>
                    </Button>
                  </div>
                </div>
              )}

              {schedules.length === 0 ? (
                <p className="rounded-my-base border border-my-line bg-my-layer-2 p-3 text-my-xs text-my-secondary">
                  还没有在盯的任务。直接在聊天里说“帮我盯一下 PR #42 的检查”就能快捷挂上；人在电脑前 90 秒内不会发外部消息重复打扰。
                </p>
              ) : (
                schedules.map(item => {
                  const activeWatch = item.status === 'idle' || item.status === 'running'
                  return (
                    <div key={item.scheduleId} className="space-y-1.5 rounded-my-base border border-my-line bg-my-layer-2 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="my-item-title truncate">{item.title}</span>
                        <span className="shrink-0 text-my-xs text-my-tertiary tabular-nums">
                          {activeWatch ? formatDeadlineCountdown(item.deadlineAt) : scheduleStatusText(item)}
                        </span>
                      </div>
                      {item.waitTargetRef && (
                        <p className="my-item-description truncate">{item.waitTargetRef}</p>
                      )}
                      {activeWatch && (
                        <div className="flex items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={assistant.busy}
                            onClick={() => void assistant.triggerSchedule(item.scheduleId)}
                          >
                            <Play size={12} aria-hidden="true" />
                            <span>立即检查</span>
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
                })
              )}
            </div>
          </div>
        )}

        {activeTab === 'habits' && (
          <PersonalPreferencesContent inDrawer />
        )}
      </div>

      <div className="border-t border-my-line bg-my-layer-1 px-3 py-2 text-my-xs text-my-tertiary">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1 text-my-secondary">
            <ShieldCheck size={13} className="text-my-success-text" aria-hidden="true" />
            <span>默认只读 · 桌面活跃免双端打扰</span>
          </span>
          <button
            type="button"
            className="my-icon-control"
            title="刷新小助手状态"
            aria-label="刷新小助手状态"
            disabled={assistant.loading}
            onClick={() => void assistant.refresh()}
          >
            <RefreshCw size={12} aria-hidden="true" />
          </button>
        </div>
        {budget && (
          <div className="mt-1 flex items-center justify-between gap-2 tabular-nums">
            <span className={budget.level === 'paused100' ? 'text-my-danger-text' : budget.level === 'warn80' ? 'text-my-warning-text' : ''}>
              {budget.level === 'paused100'
                ? '本月自动唤醒已达上限（人工接手仍可用）'
                : budget.level === 'warn80'
                  ? `本月小助手用量已达 ${Math.min(100, Math.round(budget.ratio * 100))}%`
                  : `本月用量 ${Math.min(100, Math.round(budget.ratio * 100))}%`}
            </span>
            <span className="inline-flex items-center gap-1">
              <Clock size={11} aria-hidden="true" />
              <span>{snap?.recentNotifications[0]?.desktopSuppressedExternal ? '当前在桌面（仅弹桌面提醒）' : '实时守候中'}</span>
            </span>
          </div>
        )}
      </div>
    </aside>
  )
}

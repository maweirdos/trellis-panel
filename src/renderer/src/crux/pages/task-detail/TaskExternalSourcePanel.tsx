import { clsx } from 'clsx'
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronRight,
  GitCommitHorizontal,
  Image as ImageIcon,
  ImageOff,
  Maximize2,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Send
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { statusOf, useCrux } from '@/crux/store'
import { openExternalWorkItemInMyTasks } from '@/external-work'
import { ExternalDeliveryPanel } from '@/external-work/ExternalCompanionPanels'
import { ExternalImageLightbox } from '@/external-work/ExternalImageViewer'
import {
  getCachedExternalAttachment,
  invalidateCachedExternalAttachment,
  loadExternalAttachment
} from '@/external-work/attachment-cache'
import { formatDateTime } from '@/external-work/format'
import {
  resolveTargetCruxStatusId
} from '@/external-work/jira-space-routing'
import { externalLiveKey, useExternalWorkLiveCache } from '@/external-work/live-cache'
import { getExternalWorkPlugin } from '@/external-work/registry'
import { refreshSingleLinkedTask, resolveSourceForExternalRef } from '@/external-work/useActiveExternalRefresh'
import { useExternalWorkSources } from '@/external-work/useExternalWorkSources'
import { IntegrationProductIcon } from '@/my/pages/integrations/IntegrationProductIcon'
import { Button, DisclosureGrid, Modal, Tooltip } from '@/my/ui'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import { hasExternalWorkApi } from '@shared/external-work'

export interface TaskExternalSourcePanelProps {
  task: CruxTask
  snapshot: CruxSnapshot
  disabled?: boolean
}

/**
 * 空间任务详情内的外部工单融合面板（方案 C+）：
 * 直接展示 Jira 实时状态、测试打回提醒、原图附件缩略图、GitLab 提交摘要与最新评论，
 * 并支持原地一键「提交测试 / 回写 Jira」并同步对齐空间任务状态，避免在两个页面间反复切换。
 */
export function TaskExternalSourcePanel({
  task,
  snapshot,
  disabled = false
}: TaskExternalSourcePanelProps): JSX.Element | null {
  const ref = task.externalRef
  const { sources } = useExternalWorkSources()
  const liveKey = ref ? externalLiveKey(ref) : ''
  const cached = useExternalWorkLiveCache((s) => (liveKey ? s.entries[liveKey] : undefined))
  const checking = useExternalWorkLiveCache((s) => (liveKey ? Boolean(s.checkingKeys[liveKey]) : false))
  const dismissBounce = useExternalWorkLiveCache((s) => s.dismissBounce)
  const clearBounce = useExternalWorkLiveCache((s) => s.clearBounce)

  const [expanded, setExpanded] = useState(true)
  const [deliveryOpen, setDeliveryOpen] = useState(false)
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const [failedThumbs, setFailedThumbs] = useState<Record<string, boolean>>({})
  const [lightboxAttachmentId, setLightboxAttachmentId] = useState<string | null>(null)
  const [syncingStatus, setSyncingStatus] = useState(false)

  const scope = useMemo(
    () => (ref ? resolveSourceForExternalRef(sources, ref) : null),
    [ref, sources]
  )
  const liveEntry = scope && cached?.item.ref.connectionRevision === scope.connectionRevision ? cached : undefined
  const requested = useRef<string>()
  const plugin = useMemo(
    () => (ref ? getExternalWorkPlugin(ref.providerId) : null),
    [ref]
  )

  const handleRefresh = useCallback(async () => {
    if (!ref || sources.length === 0) return
    await refreshSingleLinkedTask(task, sources, { notifyOnBounce: false })
  }, [ref, sources, task])

  // 打开带 externalRef 的空间任务时，如本地尚未拉取详情则轻刷一次
  useEffect(() => {
    if (!ref || !scope || liveEntry?.detail || checking) return
    const ticket = JSON.stringify([liveKey, scope.connectionRevision])
    if (requested.current === ticket) return
    requested.current = ticket
    void refreshSingleLinkedTask(task, sources, { notifyOnBounce: false })
  }, [checking, liveEntry?.detail, liveKey, ref, scope, sources, task])

  const detail = liveEntry?.detail
  const imageAttachments = useMemo(
    () => detail?.attachments.filter((att) => att.isImage && att.downloadable) ?? [],
    [detail?.attachments]
  )

  // 共享 Blob 缓存 + 单飞去重拉取前 6 张原工单截图缩略图
  useEffect(() => {
    if (!scope || !detail || !hasIpc || !hasExternalWorkApi(api.externalWork)) return
    const previewTargets = imageAttachments.slice(0, 6)
    if (previewTargets.length === 0) return
    let cancelled = false
    const immediate: Record<string, string> = {}
    const pending: typeof previewTargets = []
    for (const att of previewTargets) {
      const hit = getCachedExternalAttachment(scope, detail.item.ref.remoteId, att.id)
      if (hit) immediate[att.id] = hit.url
      else pending.push(att)
    }
    if (Object.keys(immediate).length > 0) {
      setThumbs((prev) => ({ ...immediate, ...prev }))
    }
    for (const att of pending) {
      void loadExternalAttachment(scope, detail.item.ref.remoteId, att.id).then((res) => {
        if (cancelled || !res.ok) return
        setThumbs((prev) => (prev[att.id] ? prev : { ...prev, [att.id]: res.data.url }))
      }).catch(() => undefined)
    }
    return () => { cancelled = true }
  }, [detail, imageAttachments, scope])

  const handleReopenToInProgress = async (): Promise<void> => {
    if (disabled || syncingStatus) return
    const inProgressId = resolveTargetCruxStatusId(snapshot, task.spaceId, 'in_progress')
    if (!inProgressId) return
    setSyncingStatus(true)
    try {
      const res = await useCrux.getState().run('恢复进行中', () =>
        api.crux.updateTask({ id: task.id, patch: { statusId: inProgressId } })
      )
      if (res?.ok && liveKey) {
        clearBounce(liveKey)
      }
    } finally {
      setSyncingStatus(false)
    }
  }

  const recentComments = useMemo(() => {
    if (!detail) return []
    const botIds = new Set((detail.codeActivities ?? []).map((act) => act.id.replace(/^code-/, '')))
    return detail.comments.filter((c) => !botIds.has(c.id)).slice(-3).reverse()
  }, [detail])

  if (!ref) return null

  const providerLabel = ref.providerId === 'jira' ? 'Jira' : ref.providerId.toUpperCase()
  const curStatus = statusOf(snapshot, task.statusId)
  const activeBounce = liveEntry?.bounce && !liveEntry.bounce.dismissed ? liveEntry.bounce : null

  return (
    <section
      aria-label={`${providerLabel} 原工单融合信息`}
      className="space-y-2.5 rounded-my-base border border-my-line bg-my-layer-1 p-3.5"
    >
      {/* 测试打回醒目提醒（遵守 DESIGN.md：无左侧彩条，使用克制的语义柔底 + 语义图标） */}
      {activeBounce && (
        <div
          role="alert"
          className="flex flex-wrap items-start gap-2.5 rounded-my-base bg-my-warning-subtle px-3 py-2.5 text-my-xs text-my-warning-text"
        >
          <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="font-medium text-my-primary">
              收到 {providerLabel} 远端打回：{activeBounce.fromStatus} → {activeBounce.toStatus}
            </p>
            {activeBounce.latestComment && (
              <p className="line-clamp-2 text-my-xs text-my-secondary">
                {activeBounce.latestComment.author}：{activeBounce.latestComment.body}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {!task.workflow && !task.jiraIssues?.length && curStatus?.category !== 'in_progress' && !disabled && (
              <Button size="sm" variant="surface" disabled={syncingStatus} onClick={() => void handleReopenToInProgress()}>
                <RotateCcw size={12} />
                <span>切回进行中</span>
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => dismissBounce(liveKey)}>
              知道了
            </Button>
          </div>
        </div>
      )}

      {/* 顶部标题与动作栏 */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <ChevronRight
            size={13}
            className={clsx('shrink-0 text-my-icon-tertiary transition-transform duration-150', expanded && 'rotate-90')}
          />
          <IntegrationProductIcon provider={ref.providerId} size="sm" />
          <span className="my-item-title shrink-0">{providerLabel} 融合视图</span>
          <span className="shrink-0 font-mono text-my-xs text-my-secondary">{ref.displayKey}</span>
          {liveEntry?.item ? (
            <span className="my-chip border border-my-line text-my-secondary">
              {liveEntry.item.statusName}
            </span>
          ) : checking ? (
            <span className="text-my-2xs text-my-tertiary">同步中…</span>
          ) : null}
          {liveEntry?.lastCheckedAt && !checking && (
            <span className="hidden text-my-2xs tabular-nums text-my-tertiary sm:inline">
              · {formatDateTime(liveEntry.lastCheckedAt)}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1">
          <Tooltip label="轻刷此工单最新状态与评论">
            <Button size="sm" variant="ghost" disabled={checking || !scope} onClick={() => void handleRefresh()}>
              <RefreshCw size={12} className={clsx(checking && 'animate-spin motion-reduce:animate-none')} />
              <span>刷新</span>
            </Button>
          </Tooltip>
          {scope && detail && plugin && (
            <Button size="sm" variant="soft" disabled={disabled} onClick={() => setDeliveryOpen(true)}>
              <Send size={12} />
              <span>{activeBounce ? '继续修复' : '提测与记录'}</span>
            </Button>
          )}
          <Tooltip label="在「我的任务」打开完整外部工单视图">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => openExternalWorkItemInMyTasks({
                providerId: ref.providerId,
                connectionId: ref.connectionId,
                instanceId: ref.instanceId,
                remoteId: ref.remoteId,
                displayKey: ref.displayKey
              })}
            >
              <span>完整视图</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* 融合内容：原图缩略图 + GitLab 提交 + 最新评论 */}
      <DisclosureGrid open={expanded}>
        <div className="space-y-3 border-t border-my-line pt-3">
          {!scope ? (
            <p className="text-my-xs text-my-tertiary">
              未找到已启用的 {providerLabel} 连接，请检查「应用集成」以查看实时状态与原工单附件。
            </p>
          ) : liveEntry?.error && !detail ? (
            <p className="text-my-xs text-my-danger-text">{liveEntry.error}</p>
          ) : !detail ? (
            <p className="text-my-xs text-my-tertiary">
              {checking ? `正在读取 ${ref.displayKey} 的截图、提交与评论…` : '点击右上角「刷新」加载原工单附件与最新评论。'}
            </p>
          ) : (
            <>
              {/* 关键元信息摘要行 */}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-my-2xs text-my-tertiary">
                <span>负责人：{detail.item.assigneeName}</span>
                <span>报告人：{detail.item.reporterName}</span>
                {detail.item.versions.length > 0 && (
                  <span className="font-mono">版本：{detail.item.versions.join('、')}</span>
                )}
                {Array.isArray(detail.item.providerMeta?.components) && detail.item.providerMeta.components.length > 0 && (
                  <span>组件：{(detail.item.providerMeta.components as string[]).join('、')}</span>
                )}
              </div>

              {/* 原工单图片附件缩略图 */}
              {imageAttachments.length > 0 && (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-my-2xs text-my-tertiary">
                    <ImageIcon size={11} aria-hidden="true" />
                    <span>原工单截图（{imageAttachments.length}）</span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {imageAttachments.slice(0, 4).map((att) => {
                      const src = thumbs[att.id]
                      return (
                        <button
                          key={att.id}
                          type="button"
                          onClick={() => setLightboxAttachmentId(att.id)}
                          className="group relative flex h-16 w-24 items-center justify-center overflow-hidden rounded-my-base border border-my-line bg-my-canvas transition-colors hover:border-my-line-strong"
                          title={`查看大图：${att.filename}`}
                        >
                          {src && !failedThumbs[att.id] ? (
                            <img
                              src={src}
                              alt=""
                              decoding="async"
                              className="h-full w-full object-cover"
                              onError={() => {
                                if (scope && detail) invalidateCachedExternalAttachment(scope, detail.item.ref.remoteId, att.id)
                                setFailedThumbs((prev) => ({ ...prev, [att.id]: true }))
                              }}
                            />
                          ) : failedThumbs[att.id] ? (
                            <ImageOff size={14} className="text-my-icon-tertiary" aria-hidden="true" />
                          ) : (
                            <ImageIcon size={14} className="text-my-icon-tertiary" aria-hidden="true" />
                          )}
                          <span className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-my-backdrop px-1 py-0.5 text-my-2xs text-my-on-color opacity-0 transition-opacity group-hover:opacity-100">
                            <Maximize2 size={9} />
                            <span>查看</span>
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}

              {/* GitLab / 代码提交摘要 */}
              {detail.codeActivities.length > 0 && (
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5 text-my-2xs text-my-tertiary">
                    <GitCommitHorizontal size={11} aria-hidden="true" />
                    <span>关联代码提交（{detail.codeActivities.length}）</span>
                  </div>
                  <div className="divide-y divide-my-line rounded-my-base border border-my-line bg-my-canvas">
                    {detail.codeActivities.slice(0, 3).map((act) => (
                      <div key={act.id} className="flex items-center gap-2 px-2.5 py-1.5 text-my-xs">
                        <span className="shrink-0 font-mono text-my-2xs text-my-secondary">{act.refLabel}</span>
                        <span className="min-w-0 flex-1 truncate text-my-primary">{act.message || act.summary}</span>
                        {hasIpc && (
                          <button
                            type="button"
                            className="shrink-0 text-my-2xs text-my-tertiary hover:text-my-primary"
                            onClick={() => void api.openExternal(act.url)}
                            aria-label={`打开提交 ${act.refLabel}`}
                          >
                            <ArrowUpRight size={12} />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 最新远端人工评论 */}
              {recentComments.length > 0 && (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-my-2xs text-my-tertiary">
                    <MessageSquare size={11} aria-hidden="true" />
                    <span>最新 {providerLabel} 评论（近 {recentComments.length} 条）</span>
                  </div>
                  <div className="space-y-1.5">
                    {recentComments.map((c) => (
                      <div key={c.id} className="rounded-my-base border border-my-line bg-my-canvas px-2.5 py-2 text-my-xs">
                        <div className="flex items-center justify-between gap-2 text-my-2xs text-my-tertiary">
                          <span className="font-medium text-my-secondary">{c.author}</span>
                          <time className="tabular-nums">{formatDateTime(c.updatedAt ?? c.createdAt) || '—'}</time>
                        </div>
                        <p className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-my-primary">
                          {c.body || '(空评论)'}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {imageAttachments.length === 0 && detail.codeActivities.length === 0 && recentComments.length === 0 && (
                <p className="text-my-xs text-my-tertiary">
                  原工单暂无图片附件、关联提交或评论。
                </p>
              )}
            </>
          )}
        </div>
      </DisclosureGrid>

      <Modal
        open={deliveryOpen && Boolean(scope && detail && plugin)}
        onClose={() => setDeliveryOpen(false)}
        width={540}
        placement="center"
        ariaLabel={`提测与回写 ${ref.displayKey}`}
      >
        {deliveryOpen && scope && detail && plugin && (
          <div className="max-h-[var(--my-modal-max-height)] overflow-y-auto p-1 my-scrollbar">
            <ExternalDeliveryPanel
              scope={scope}
              detail={detail}
              plugin={plugin}
              task={task}
              onNavigate={() => setDeliveryOpen(false)}
              onCompleted={() => setDeliveryOpen(false)}
            />
          </div>
        )}
      </Modal>

      {/* 原工单全屏灯箱看图 */}
      {scope && detail && (
        <ExternalImageLightbox
          open={Boolean(lightboxAttachmentId)}
          scope={scope}
          remoteId={detail.item.ref.remoteId}
          displayKey={detail.item.ref.displayKey}
          issueUrl={detail.item.ref.url}
          attachments={imageAttachments}
          initialAttachmentId={lightboxAttachmentId}
          cachedThumbs={thumbs}
          onClose={() => setLightboxAttachmentId(null)}
        />
      )}
    </section>
  )
}

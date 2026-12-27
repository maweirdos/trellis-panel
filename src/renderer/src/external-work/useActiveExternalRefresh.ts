import { useCallback, useEffect, useRef } from 'react'
import { api, hasIpc } from '@/api'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { statusOf, useCrux } from '@/crux/store'
import { useApp } from '@/store'
import type { CruxTask } from '@shared/crux'
import { hasExternalWorkApi, type ExternalWorkScope } from '@shared/external-work'
import { issueProjectChanged, sameTask, sameWorkspace } from './delivery-task'
import {
  detectExternalBounce,
  resolveEffectiveAutoReopen,
  resolveEffectiveJiraMilestones,
  resolveTargetCruxStatusId
} from './jira-space-routing'
import { externalLiveKey, useExternalWorkLiveCache, type ExternalBounceAlert } from './live-cache'
import type { ExternalWorkSourceDescriptor } from './types'
import { useExternalWorkSources } from './useExternalWorkSources'

const SWEEP_INTERVAL_MS = 3 * 60_000
const MIN_FOCUS_GAP_MS = 60_000
const MAX_ACTIVE_PER_SWEEP = 12

export function resolveSourceForExternalRef(
  sources: readonly ExternalWorkSourceDescriptor[],
  ref: NonNullable<CruxTask['externalRef']>
): ExternalWorkScope | null {
  return sources.find(({ scope }) => scope.providerId === ref.providerId &&
    scope.connectionId === ref.connectionId && scope.instanceId === ref.instanceId &&
    (ref.connectionRevision === undefined || ref.connectionRevision === scope.connectionRevision))?.scope ?? null
}

/** 轻量刷新单条关联了外部工单的空间任务（不做全量同步，只查这一条）。 */
export async function refreshSingleLinkedTask(
  task: CruxTask,
  sources: readonly ExternalWorkSourceDescriptor[],
  options: { notifyOnBounce?: boolean } = {}
): Promise<boolean> {
  const ref = task.externalRef
  if (!ref || !hasIpc || !hasExternalWorkApi(api.externalWork)) return false
  const scope = resolveSourceForExternalRef(sources, ref)
  if (!scope) return false

  const cache = useExternalWorkLiveCache.getState()
  const key = externalLiveKey(ref)
  const origin = useCrux.getState().workspaceContext
  const current = (): boolean => {
    const state = useCrux.getState()
    return sameWorkspace(state.workspaceContext, origin) && Boolean(state.snapshot?.tasks.some(row =>
      sameTask(row, task) && row.updatedAt === task.updatedAt && row.externalRef && externalLiveKey(row.externalRef) === key))
  }
  if (cache.checkingKeys[key]) return false

  cache.setChecking(key, true)
  try {
    const res = await api.externalWork.getItem({
      ...scope,
      remoteId: ref.remoteId,
      displayKey: ref.displayKey
    })
    if (!current()) return false
    if (!res.ok) {
      useExternalWorkLiveCache.getState().recordError(key, res.error)
      return false
    }

    const detail = res.data
    if (externalLiveKey(detail.item.ref) !== key || detail.item.ref.connectionRevision !== scope.connectionRevision ||
        issueProjectChanged(task, detail.item.ref)) return false
    const prevCheckpoint = useExternalWorkLiveCache.getState().checkpoints[key]
    const platformState = useCollaborationPlatform.getState()
    const effectiveMilestones = resolveEffectiveJiraMilestones(
      platformState.jiraGlobalDefaults,
      platformState.getSpaceJiraMapping(task.spaceId)
    )
    const bounceCheck = detectExternalBounce(prevCheckpoint, detail.item, effectiveMilestones)
    const latestComment = detail.comments.length > 0 ? detail.comments[detail.comments.length - 1] : undefined
    let bounceAlert: ExternalBounceAlert | null | undefined = undefined

    if (bounceCheck.bounced) {
      bounceAlert = {
        detectedAt: Date.now(),
        fromStatus: bounceCheck.fromStatus,
        toStatus: bounceCheck.toStatus,
        ...(latestComment
          ? {
              latestComment: {
                author: latestComment.author,
                body: latestComment.body.slice(0, 240),
                at: latestComment.updatedAt ?? latestComment.createdAt
              }
            }
          : {})
      }
    } else if (detail.item.statusCategory === 'review' || detail.item.statusCategory === 'done') {
      bounceAlert = null
    }

    useExternalWorkLiveCache.getState().recordSnapshot(key, {
      item: detail.item,
      detail,
      bounce: bounceAlert
    })

    if (bounceCheck.bounced) {
      const crux = useCrux.getState()
      const snapshot = crux.snapshot
      const platform = useCollaborationPlatform.getState()
      const mapping = platform.getSpaceJiraMapping(task.spaceId)
      const autoReopen = resolveEffectiveAutoReopen(platform.jiraGlobalDefaults, mapping)

      // 若开启自动回流且当前任务在待验收/已完成，自动切回空间「进行中」状态
      if (autoReopen && snapshot && !task.workflow && !task.jiraIssues?.length) {
        const curStatus = statusOf(snapshot, task.statusId)
        if (curStatus && (curStatus.category === 'in_review' || curStatus.category === 'done')) {
          const inProgressId = resolveTargetCruxStatusId(snapshot, task.spaceId, 'in_progress')
          if (inProgressId && inProgressId !== task.statusId) {
            await crux.run('远端打回 · 恢复进行中', () => {
              if (!current()) throw new Error('任务已变化，请重新核对')
              return api.crux.updateTask({ id: task.id, patch: { statusId: inProgressId } })
            })
          }
        }
      }

      if (options.notifyOnBounce !== false) {
        useApp.getState().pushToast({
          kind: 'warn',
          title: `测试打回 · ${ref.displayKey}（${task.id}）`,
          body: latestComment
            ? `${latestComment.author}：${latestComment.body.slice(0, 96)}`
            : `远端状态从「${bounceCheck.fromStatus}」回退至「${bounceCheck.toStatus}」`,
          action: {
            label: '打开任务',
            onClick: () => {
              const state = useCrux.getState()
              if (!sameWorkspace(state.workspaceContext, origin) || !state.snapshot?.tasks.some(row => sameTask(row, task))) return
              state.setCurrentSpace(task.spaceId)
              state.setModule('tasks')
              useApp.getState().setPage('crux')
              state.openTask(task.id)
            }
          }
        })
      }
    }

    return true
  } catch {
    return false
  } finally {
    useExternalWorkLiveCache.getState().setChecking(key, false)
  }
}

/**
 * 方案 C+ 活跃单轻量保鲜：
 * 仅针对「已升格且未关闭」的活跃关联任务做按需轻刷（绝不全量同步历史工单）。
 */
export function useActiveExternalRefresh(active: boolean): {
  refreshNow: () => Promise<void>
} {
  const { sources } = useExternalWorkSources()
  const watchActiveIssues = useCollaborationPlatform((s) => s.jiraGlobalDefaults.watchActiveIssues)
  const sourcesRef = useRef(sources)
  sourcesRef.current = sources
  const lastSweepAtRef = useRef(0)
  const sweepingRef = useRef(false)

  const runSweep = useCallback(async (force = false): Promise<void> => {
    if (!hasIpc || !hasExternalWorkApi(api.externalWork)) return
    if (sweepingRef.current) return
    if (!force && Date.now() - lastSweepAtRef.current < MIN_FOCUS_GAP_MS) return
    const currentSources = sourcesRef.current
    if (currentSources.length === 0) return

    const snapshot = useCrux.getState().snapshot
    if (!snapshot) return

    const activeSpaceIds = new Set(snapshot.spaces.filter((sp) => !sp.archived).map((sp) => sp.id))
    const activeLinkedTasks = snapshot.tasks
      .filter((task) => {
        if (!task.externalRef || !activeSpaceIds.has(task.spaceId)) return false
        const status = statusOf(snapshot, task.statusId)
        return status?.category !== 'done' && status?.category !== 'cancelled'
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_ACTIVE_PER_SWEEP)

    if (activeLinkedTasks.length === 0) return

    sweepingRef.current = true
    lastSweepAtRef.current = Date.now()
    try {
      // 串行轻刷，避免短时间并发打爆公司内网 Jira
      for (const task of activeLinkedTasks) {
        if (document.hidden && !force) break
        await refreshSingleLinkedTask(task, currentSources, { notifyOnBounce: true })
      }
    } finally {
      sweepingRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!active || !watchActiveIssues || sources.length === 0) return
    const initialTimer = window.setTimeout(() => {
      if (!document.hidden) void runSweep(false)
    }, 8_000)

    const intervalTimer = window.setInterval(() => {
      if (!document.hidden) void runSweep(false)
    }, SWEEP_INTERVAL_MS)

    const onVisible = (): void => {
      if (!document.hidden) void runSweep(false)
    }
    window.addEventListener('focus', onVisible)
    document.addEventListener('visibilitychange', onVisible)

    return () => {
      window.clearTimeout(initialTimer)
      window.clearInterval(intervalTimer)
      window.removeEventListener('focus', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [active, watchActiveIssues, sources.length, runSweep])

  return { refreshNow: () => runSweep(true) }
}

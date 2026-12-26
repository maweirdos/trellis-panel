import './conversation-enhancements.css'
import { Folder } from 'lucide-react'
import { useMemo, type JSX, type ReactNode } from 'react'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { resolveRuntimeInstanceId, useLocalExecutionSlot } from '@/crux/local-execution-slot'
import { projectRootKey } from '@/my/navigation'
import { useMy } from '@/my/store'
import { Dropdown, Tooltip, useSmoothValue } from '@/my/ui'
import { QUOTA_ISSUE_LABEL } from '@/pages/settings/usage/quota-issue'
import { useApp } from '@/store'
import { ComposerUsageLimitsView, useComposerUsageLimits } from './ComposerUsageLimits'
import { CacheMeter, SpeedMeter } from './ComposerUsageMeters'
import { latestRun, useThreadUsage } from './threadUsage'
import { isActiveRun, type ConversationThreadProjection } from './useConversationThread'

export interface ComposerTelemetryBarProps {
  readonly root: string
  readonly source?: 'code' | 'native' | 'work' | 'task'
  readonly projection?: ConversationThreadProjection
  readonly activeProvider?: string
  /** 任务执行顶栏已展示当前仓库时隐藏底栏重复目录项。 */
  readonly hideDirectory?: boolean
  readonly contextControl?: ReactNode
}

function mapPrimaryRuntimeToQuotaId(runtimeId: string | undefined): string | null {
  if (!runtimeId) return null
  const normalized = runtimeId.trim().toLowerCase()
  if (normalized === 'codex') return 'codex'
  if (normalized === 'claude' || normalized === 'claude-code') return 'claude'
  if (normalized === 'antigravity') return 'antigravity'
  return null
}

const UUID_LIKE_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,})$/i
const INTERNAL_DIR_NAMES = new Set(['worktrees', 'worktree', 'sessions', 'workspaces', 'workspace', 'work', 'runs', 'tmp', 'temp'])

function folderBasename(path: string): string {
  const cleaned = path.trim().replace(/[\\/]+$/, '')
  if (!cleaned) return ''
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] || cleaned
}

function resolveFriendlyDirectory(
  root: string,
  source: ComposerTelemetryBarProps['source'],
  matchedRepoRoot: string | null,
): { readonly label: string; readonly tooltip: string } | null {
  const trimmed = root.trim()
  if (!trimmed) return null

  if (matchedRepoRoot) {
    const repoName = folderBasename(matchedRepoRoot)
    if (repoName && !UUID_LIKE_RE.test(repoName)) {
      return {
        label: repoName,
        tooltip: `隔离工作目录 · ${trimmed}`,
      }
    }
  }

  if (source === 'work') {
    return {
      label: '默认工作目录',
      tooltip: `Crux 默认托管目录 · ${trimmed}`,
    }
  }

  const base = folderBasename(trimmed)
  if (!base) return null
  if (!UUID_LIKE_RE.test(base)) {
    return { label: base, tooltip: trimmed }
  }

  // 目录尾段是 UUID（如隔离 worktree 或托管会话目录）：向上回溯真实项目名，否则回退为「默认工作目录」
  const segments = trimmed.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean)
  for (let i = segments.length - 2; i >= 0; i -= 1) {
    const seg = segments[i] ?? ''
    if (!seg || seg.endsWith(':') || UUID_LIKE_RE.test(seg) || INTERNAL_DIR_NAMES.has(seg.toLowerCase())) {
      continue
    }
    if (seg.toLowerCase() === 'crux' || seg.toLowerCase() === 'roaming' || seg.toLowerCase() === 'appdata') {
      break
    }
    return { label: seg, tooltip: `隔离工作目录 · ${trimmed}` }
  }

  return {
    label: '默认工作目录',
    tooltip: `Crux 默认工作目录 · ${trimmed}`,
  }
}

export function ComposerTelemetryBar({
  root,
  source,
  projection,
  activeProvider,
  hideDirectory = false,
  contextControl,
}: ComposerTelemetryBarProps): JSX.Element | null {
  const usageLimits = useComposerUsageLimits(activeProvider)
  const taskSessions = useTaskExecutions((state) => state.sessions)
  const defaultSlot = useLocalExecutionSlot((state) => state.defaultSlot)
  const railQuotaProviderId = mapPrimaryRuntimeToQuotaId(
    resolveRuntimeInstanceId(defaultSlot.runtimeKind, defaultSlot.runtimeId),
  )
  const usage = useThreadUsage(projection?.runs)
  const running = Boolean(projection?.activeRun)
  const activeRun = projection && latestRun(projection.runs, run => run.status !== 'queued' && isActiveRun(run))
  const speedRun = activeRun ?? usage?.run

  const matchedRepoRoot = useMemo(() => {
    const targetKey = projectRootKey(root)
    if (!targetKey) return null
    for (const session of taskSessions) {
      if (projectRootKey(session.workspace.worktreePath) === targetKey && session.workspace.repoRoot) {
        return session.workspace.repoRoot
      }
      for (const child of session.workspace.childWorktrees ?? []) {
        if (projectRootKey(child.worktreePath) === targetKey && session.workspace.repoRoot) {
          return session.workspace.repoRoot
        }
      }
    }
    return null
  }, [root, taskSessions])

  const folderInfo = useMemo(
    () => (hideDirectory ? null : resolveFriendlyDirectory(root, source, matchedRepoRoot)),
    [hideDirectory, root, source, matchedRepoRoot],
  )
  const primaryWin = usageLimits.primaryWindow
  const primaryRemPct = primaryWin?.remainingPercent ?? null
  // 左侧一级栏已展示主力订阅配额时，健康态不再在底栏重复占一行；进入预警/告急或切换至非主力渠道时就地提示
  const redundantHealthyQuota = Boolean(
    railQuotaProviderId
    && usageLimits.providerId === railQuotaProviderId
    && usageLimits.tone === 'steady',
  )
  const quotaIssue = usageLimits.issue ? `${usageLimits.providerLabel ?? '账号'} ${QUOTA_ISSUE_LABEL[usageLimits.issue]}` : null
  const showQuota = quotaIssue !== null || Boolean(primaryWin && primaryRemPct !== null && !redundantHealthyQuota)
  const smoothPrimaryPct = useSmoothValue(primaryRemPct ?? 0, { disabled: !showQuota })
  if (!speedRun && !usage && !showQuota && !folderInfo && !contextControl) return null

  return (
    <div className="composer-telemetry-bar" aria-label="会话目录与用量">
      <div className="composer-telemetry-left">
        {folderInfo && (
          <Tooltip label={folderInfo.tooltip} wrap>
            <span className="composer-telemetry-folder">
              <Folder size={12} aria-hidden="true" />
              <span className="truncate">{folderInfo.label}</span>
            </span>
          </Tooltip>
        )}
      </div>

      <div className="composer-telemetry-right">
        {speedRun && <SpeedMeter key={speedRun.id} run={speedRun} running={Boolean(activeRun)} />}
        {usage && <CacheMeter usage={usage} running={running} />}

        {/* 官方剩余配额胶囊（与左侧栏圆环及配额页 100% 同口径、同四档语义色） */}
        {showQuota && (
          <Dropdown
            placement="top"
            align="right"
            width={364}
            gap={8}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                className="composer-telemetry-btn"
                data-tone={usageLimits.tone}
                data-issue={usageLimits.issue}
                aria-expanded={open}
                aria-label={quotaIssue ?? `${usageLimits.providerLabel ?? '账号'} ${primaryWin?.label ?? ''} 剩余 ${Math.round(primaryRemPct ?? 0)}%`}
                onClick={toggle}
              >
                {quotaIssue ?? <>
                  <span className="composer-quota-mini-track" aria-hidden="true">
                    <span
                      className="composer-quota-mini-fill"
                      data-tone={usageLimits.tone}
                      style={{ width: `${Math.max(4, Math.min(100, smoothPrimaryPct))}%` }}
                    />
                  </span>
                  <span className="tabular-nums">
                    {primaryWin?.shortLabel} 剩 {Math.round(primaryRemPct ?? 0)}%
                  </span>
                </>}
              </button>
            )}
          >
            {(close) => (
              <ComposerUsageLimitsView
                state={usageLimits}
                onOpenFullUsage={() => {
                  close()
                  useMy.getState().requestUsageTab('quotas')
                  useMy.getState().setSettingsView('usage')
                  useApp.getState().setPage('settings')
                }}
              />
            )}
          </Dropdown>
        )}
        {contextControl}
      </div>
    </div>
  )
}

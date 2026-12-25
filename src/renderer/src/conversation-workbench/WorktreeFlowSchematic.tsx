import { useEffect, useState, type JSX } from 'react'
import type {
  WorkspaceDeliveryFlowState,
  WorkspaceDeliveryHoverPreview,
} from '@workspace/workspace-host'

export interface WorktreeFlowSchematicProps {
  readonly state: WorkspaceDeliveryFlowState
  readonly hoverPreview: WorkspaceDeliveryHoverPreview | null
  readonly hasChanges: boolean
}

/**
 * 隔离副本三地标因果流向图（副本 -> 本地 -> 远端）：
 * 坐标严格居中对称（46 / 140 / 234），100% 消费 Crux --my-git-lane-* 令牌；
 * 初见或切状态演练 1 遍后静驻终态，悬停主按钮或浮层下拉项时温和循环预演目标落点。
 */
export function WorktreeFlowSchematic({
  state,
  hoverPreview,
  hasChanges,
}: WorktreeFlowSchematicProps): JSX.Element {
  const [selfHovered, setSelfHovered] = useState(false)
  const [playNonce, setPlayNonce] = useState(0)

  useEffect(() => {
    setPlayNonce(prev => prev + 1)
  }, [state, hasChanges])

  const effectiveHover = hoverPreview ?? (
    selfHovered && (state === 'ready_adopt' || state === 'adopted' || state === 'conflict' || state === 'branch_mismatch')
      ? (state === 'adopted' ? 'push' : state === 'conflict' || state === 'branch_mismatch' ? 'conflict' : 'adopt')
      : null
  )

  const isHoverLoop = Boolean(effectiveHover)
  const animMode = isHoverLoop ? 'hover' : 'once'

  if (!hasChanges && state === 'clean') {
    return (
      <div className="cwp-schematic" aria-hidden="true">
        <svg className="cwp-schematic-svg" viewBox="0 0 280 40" fill="none">
          <line x1="14" y1="18" x2="266" y2="18" stroke="var(--my-border-strong)" strokeWidth="1.5" strokeLinecap="round" />
          <circle cx="140" cy="18" r="3.4" fill="var(--my-bg-elevated)" stroke="var(--my-txt-tertiary)" strokeWidth="1.6" />
          <circle cx="234" cy="18" r="3" fill="var(--my-bg-elevated)" stroke="var(--my-border-strong)" strokeWidth="1.5" />
          <text x="140" y="36" textAnchor="middle" className="cwp-sch-label">本地</text>
          <text x="234" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="dim">远端</text>
        </svg>
      </div>
    )
  }

  // 悬停「直接提交并推送」或「创建 Merge Request」时，实时点亮整条 副本 -> 本地 -> 远端/MR 路径
  if (effectiveHover === 'direct_push' || effectiveHover === 'mr') {
    const remoteLabel = effectiveHover === 'mr' ? 'MR' : '远端'
    return (
      <div
        className="cwp-schematic"
        data-anim="hover"
        data-previewing="true"
        aria-hidden="true"
        onMouseEnter={() => setSelfHovered(true)}
        onMouseLeave={() => setSelfHovered(false)}
      >
        <svg key={`direct:${effectiveHover}`} className="cwp-schematic-svg" viewBox="0 0 280 40" fill="none">
          <line x1="14" y1="20" x2="140" y2="20" stroke="var(--my-border-strong)" strokeWidth="1.5" strokeLinecap="round" />
          <path
            d="M 18 20 C 26 20, 28 8, 38 8 L 96 8 C 114 8, 122 20, 140 20 L 234 20"
            stroke="var(--my-git-lane-0)"
            strokeWidth="1.75"
            strokeDasharray="3.5 3"
            strokeLinecap="round"
            fill="none"
          />
          <path
            className="cwp-sch-comet"
            d="M 46 8 L 96 8 C 114 8, 122 20, 140 20 L 234 20"
            stroke="var(--my-git-lane-0)"
            strokeWidth="2.4"
            strokeLinecap="round"
            fill="none"
          />
          <circle cx="18" cy="20" r="2.2" fill="var(--my-border-strong)" />
          <circle cx="46" cy="8" r="3.2" fill="var(--my-git-lane-1)" />
          <circle cx="140" cy="20" r="3.2" fill="var(--my-bg-elevated)" stroke="var(--my-git-lane-0)" strokeWidth="1.8" />
          <circle className="cwp-sch-pulse" cx="234" cy="20" r="4.2" stroke="var(--my-git-lane-0)" strokeWidth="1.5" fill="none" />
          <circle cx="234" cy="20" r="3.6" fill="var(--my-bg-elevated)" stroke="var(--my-git-lane-0)" strokeWidth="2" />
          <text x="46" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="worktree">副本</text>
          <text x="140" y="36" textAnchor="middle" className="cwp-sch-label">本地</text>
          <text x="234" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="target">{remoteLabel}</text>
        </svg>
      </div>
    )
  }

  return (
    <div
      className="cwp-schematic"
      data-anim={
        state === 'ready_adopt' || state === 'adopted'
          ? animMode
          : isHoverLoop && (state === 'conflict' || state === 'branch_mismatch')
            ? 'hover'
            : undefined
      }
      data-previewing={isHoverLoop ? 'true' : undefined}
      aria-hidden="true"
      onMouseEnter={() => setSelfHovered(true)}
      onMouseLeave={() => setSelfHovered(false)}
    >
      <svg key={`${state}:${playNonce}:${isHoverLoop ? 'h' : 'i'}`} className="cwp-schematic-svg" viewBox="0 0 280 40" fill="none">
        {state === 'ready_adopt' && (
          <>
            <line x1="140" y1="20" x2="266" y2="20" stroke="var(--my-border-strong)" strokeWidth="1.35" strokeDasharray="2.5 3.5" strokeLinecap="round" />
            <line x1="14" y1="20" x2="140" y2="20" stroke="var(--my-git-lane-0)" strokeWidth="1.7" strokeLinecap="round" />
            <path
              d="M 18 20 C 26 20, 28 8, 38 8 L 96 8 C 114 8, 122 20, 140 20"
              stroke="var(--my-git-lane-1)"
              strokeWidth="1.75"
              strokeDasharray="3.5 3"
              strokeLinecap="round"
              fill="none"
            />
            <path
              className="cwp-sch-comet"
              d="M 46 8 L 96 8 C 114 8, 122 20, 140 20"
              stroke="var(--my-git-lane-1)"
              strokeWidth="2.4"
              strokeLinecap="round"
              fill="none"
            />
            <circle cx="18" cy="20" r="2.3" fill="var(--my-git-lane-0)" />
            <circle cx="46" cy="8" r="3.2" fill="var(--my-git-lane-1)" />
            <circle className="cwp-sch-pulse" cx="140" cy="20" r="4.2" stroke="var(--my-git-lane-1)" strokeWidth="1.5" fill="none" />
            <circle cx="140" cy="20" r="3.6" fill="var(--my-bg-elevated)" stroke="var(--my-git-lane-0)" strokeWidth="2" />
            <circle cx="234" cy="20" r="3" fill="var(--my-bg-elevated)" stroke="var(--my-border-strong)" strokeWidth="1.5" />
            <text x="46" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="worktree">副本</text>
            <text x="140" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="target">本地</text>
            <text x="234" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="dim">远端</text>
          </>
        )}

        {(state === 'conflict' || state === 'branch_mismatch') && (
          <>
            <line x1="140" y1="20" x2="266" y2="20" stroke="var(--my-border-strong)" strokeWidth="1.35" strokeDasharray="2.5 3.5" strokeLinecap="round" />
            <line x1="14" y1="20" x2="130" y2="20" stroke="var(--my-git-lane-0)" strokeWidth="1.7" strokeLinecap="round" />
            <path
              d="M 18 20 C 26 20, 28 8, 38 8 L 96 8 C 110 8, 120 13, 130 17"
              stroke="var(--my-git-lane-1)"
              strokeWidth="1.75"
              strokeLinecap="round"
              fill="none"
            />
            <circle className="cwp-sch-pulse" cx="140" cy="20" r="5.5" stroke="var(--my-git-lane-2)" strokeWidth="1.4" fill="none" />
            <circle cx="140" cy="20" r="5.8" fill="var(--my-bg-danger-subtle)" stroke="var(--my-git-lane-2)" strokeWidth="1.5" />
            <path d="M137.6 17.6 L142.4 22.4 M142.4 17.6 L137.6 22.4" stroke="var(--my-git-lane-2)" strokeWidth="1.6" strokeLinecap="round" />
            <circle cx="18" cy="20" r="2.3" fill="var(--my-git-lane-0)" />
            <circle cx="46" cy="8" r="3.2" fill="var(--my-git-lane-1)" />
            <circle cx="234" cy="20" r="3" fill="var(--my-bg-elevated)" stroke="var(--my-border-strong)" strokeWidth="1.5" />
            <text x="46" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="worktree">副本</text>
            <text x="140" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="danger">
              {state === 'branch_mismatch' ? '分支不符' : '冲突'}
            </text>
            <text x="234" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="dim">远端</text>
          </>
        )}

        {state === 'check_failed' && (
          <>
            <line x1="140" y1="20" x2="266" y2="20" stroke="var(--my-border-strong)" strokeWidth="1.35" strokeDasharray="2.5 3.5" strokeLinecap="round" />
            <line x1="14" y1="20" x2="140" y2="20" stroke="var(--my-git-lane-3)" strokeWidth="1.75" strokeLinecap="round" />
            <path
              d="M 18 20 C 26 20, 28 8, 38 8 L 96 8 C 114 8, 122 20, 140 20"
              stroke="var(--my-git-lane-3)"
              strokeWidth="1.45"
              opacity="0.52"
              strokeLinecap="round"
              fill="none"
            />
            <circle cx="46" cy="8" r="2.5" fill="var(--my-git-lane-3)" opacity="0.62" />
            <circle cx="140" cy="20" r="3.8" fill="var(--my-git-lane-3)" />
            <circle cx="234" cy="20" r="3" fill="var(--my-bg-elevated)" stroke="var(--my-border-strong)" strokeWidth="1.5" />
            <text x="46" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="dim">副本</text>
            <text x="140" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="done">本地</text>
            <text x="234" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="dim">远端</text>
          </>
        )}

        {(state === 'adopted' || state === 'direct_dirty') && (
          <>
            <line x1="14" y1="20" x2="140" y2="20" stroke="var(--my-git-lane-3)" strokeWidth="1.8" strokeLinecap="round" />
            {state === 'adopted' && (
              <>
                <path
                  d="M 18 20 C 26 20, 28 8, 38 8 L 96 8 C 114 8, 122 20, 140 20"
                  stroke="var(--my-git-lane-3)"
                  strokeWidth="1.45"
                  opacity="0.46"
                  strokeLinecap="round"
                  fill="none"
                />
                <circle cx="46" cy="8" r="2.5" fill="var(--my-git-lane-3)" opacity="0.58" />
              </>
            )}
            <line x1="140" y1="20" x2="234" y2="20" stroke="var(--my-git-lane-0)" strokeWidth="1.75" strokeDasharray="3.5 3" strokeLinecap="round" />
            <line x1="234" y1="20" x2="266" y2="20" stroke="var(--my-border-strong)" strokeWidth="1.35" opacity="0.45" strokeLinecap="round" />
            <path className="cwp-sch-comet" d="M 140 20 L 234 20" stroke="var(--my-git-lane-0)" strokeWidth="2.5" strokeLinecap="round" fill="none" />
            <circle cx="140" cy="20" r="3.6" fill="var(--my-git-lane-3)" />
            <circle className="cwp-sch-pulse" cx="234" cy="20" r="4.2" stroke="var(--my-git-lane-0)" strokeWidth="1.5" fill="none" />
            <circle cx="234" cy="20" r="3.6" fill="var(--my-bg-elevated)" stroke="var(--my-git-lane-0)" strokeWidth="2" />
            <text x="46" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="dim">副本</text>
            <text x="140" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="done">本地</text>
            <text x="234" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="target">远端</text>
          </>
        )}

        {state === 'delivered' && (
          <>
            <line x1="14" y1="20" x2="266" y2="20" stroke="var(--my-git-lane-3)" strokeWidth="1.75" opacity="0.35" strokeLinecap="round" />
            <line x1="14" y1="20" x2="234" y2="20" stroke="var(--my-git-lane-3)" strokeWidth="1.8" strokeLinecap="round" />
            <path
              d="M 18 20 C 26 20, 28 8, 38 8 L 96 8 C 114 8, 122 20, 140 20"
              stroke="var(--my-git-lane-3)"
              strokeWidth="1.4"
              opacity="0.38"
              strokeLinecap="round"
              fill="none"
            />
            <circle cx="46" cy="8" r="2.4" fill="var(--my-git-lane-3)" opacity="0.52" />
            <circle cx="140" cy="20" r="3.2" fill="var(--my-git-lane-3)" />
            <circle cx="234" cy="20" r="3.8" fill="var(--my-git-lane-3)" />
            <text x="46" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="dim">副本</text>
            <text x="140" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="done">本地</text>
            <text x="234" y="36" textAnchor="middle" className="cwp-sch-label" data-tone="done">远端</text>
          </>
        )}
      </svg>
    </div>
  )
}

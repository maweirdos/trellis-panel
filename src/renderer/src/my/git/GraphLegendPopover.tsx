import { HelpCircle } from 'lucide-react'
import { useId, type JSX } from 'react'
import { Dropdown, Tooltip } from '@/my/ui'

/** Visual legend matching all seven commit-graph node semantics. */
export function GraphLegendPopover(): JSX.Element {
  const gradId = useId()

  return (
    <Dropdown
      align="right"
      placement="bottom"
      gap={6}
      trigger={({ open, toggle }) => (
        <Tooltip label="图谱符号说明">
          <button
            type="button"
            className="my-icon-control my-git-header-icon-btn"
            aria-label="图谱符号说明"
            aria-expanded={open}
            aria-haspopup="dialog"
            onClick={toggle}
          >
            <HelpCircle size={14} aria-hidden="true" />
          </button>
        </Tooltip>
      )}
    >
      {() => (
        <div role="dialog" aria-label="提交图谱符号说明" className="my-git-legend-popover">
          <div className="my-git-legend-title">图谱图例</div>
          <div className="my-git-legend-diagram">
            <svg width="46" height="272" viewBox="0 0 46 272" className="shrink-0" aria-hidden="true">
              <defs>
                <linearGradient id={gradId} x1="0" y1="226" x2="0" y2="268" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="var(--my-git-lane-0)" stopOpacity="1" />
                  <stop offset="100%" stopColor="var(--my-git-lane-0)" stopOpacity="0" />
                </linearGradient>
              </defs>

              {/* 1. Uncommitted -> Head dashed */}
              <line x1="16" y1="25" x2="16" y2="41" stroke="var(--my-git-lane-0)" strokeWidth="1.6" strokeDasharray="3 3" strokeLinecap="round" />
              <circle cx="16" cy="16" r="6" fill="none" stroke="var(--my-git-lane-0)" strokeWidth="1.6" strokeDasharray="2.8 2.4" />

              {/* 2. Head -> Merge */}
              <line x1="16" y1="59" x2="16" y2="75" stroke="var(--my-git-lane-0)" strokeWidth="1.7" strokeLinecap="round" />
              <circle cx="16" cy="50" r="5.8" fill="var(--my-bg-elevated)" stroke="var(--my-git-lane-0)" strokeWidth="2.5" />

              {/* 3. Merge -> Branch point main line + orange side loop */}
              <line x1="16" y1="93" x2="16" y2="143" stroke="var(--my-git-lane-0)" strokeWidth="1.7" strokeLinecap="round" />
              <path d="M16 93 C16 105 34 101 34 111.5" fill="none" stroke="var(--my-git-lane-1)" strokeWidth="1.6" strokeLinecap="round" />
              <path d="M34 124.5 C34 135 16 131 16 143" fill="none" stroke="var(--my-git-lane-1)" strokeWidth="1.6" strokeLinecap="round" />
              <circle cx="16" cy="84" r="7" fill="var(--my-git-lane-0-halo)" />
              <circle cx="16" cy="84" r="3.2" fill="var(--my-git-lane-0)" />

              {/* 4. Branch commit (orange) */}
              <circle cx="34" cy="118" r="3.4" fill="var(--my-git-lane-1)" />

              {/* 5. Branch point -> Coral branch -> Branch point */}
              <circle cx="16" cy="152" r="7" fill="var(--my-git-lane-0-halo)" />
              <circle cx="16" cy="152" r="3.2" fill="var(--my-git-lane-0)" />
              <line x1="16" y1="161" x2="16" y2="209" stroke="var(--my-git-lane-0)" strokeWidth="1.7" strokeLinecap="round" />
              <path d="M16 161 C16 171 34 168 34 179.5" fill="none" stroke="var(--my-git-lane-2)" strokeWidth="1.6" strokeLinecap="round" />
              <circle cx="34" cy="186" r="3.4" fill="var(--my-git-lane-2)" />
              <path d="M34 192.5 C34 203 16 200 16 209" fill="none" stroke="var(--my-git-lane-2)" strokeWidth="1.6" strokeLinecap="round" />

              {/* 6. Collapsed numeric node */}
              <circle cx="16" cy="220" r="9" fill="var(--my-git-collapsed-bg)" stroke="var(--my-git-collapsed-border)" strokeWidth="1" />
              <text x="16" y="220.5" textAnchor="middle" dominantBaseline="central" fontSize="9.5" fontWeight="500" fill="var(--my-git-collapsed-text)">12</text>

              {/* 7. Earlier history fade */}
              <line x1="16" y1="232" x2="16" y2="268" stroke={`url(#${gradId})`} strokeWidth="1.7" strokeLinecap="round" />
            </svg>

            <ul className="my-git-legend-labels">
              <li className="text-my-tertiary">未提交更改</li>
              <li className="text-my-primary">当前 HEAD</li>
              <li className="text-my-primary">合并提交</li>
              <li className="flex items-center gap-2 text-my-secondary">
                <span>分支提交</span>
                <span className="my-git-branch-pill" data-lane-color="1">feature-a</span>
              </li>
              <li className="text-my-primary">分叉 / 汇合点</li>
              <li className="flex items-center gap-2 text-my-secondary">
                <span>分支提交</span>
                <span className="my-git-branch-pill" data-lane-color="2">feature-b</span>
              </li>
              <li className="text-my-primary">已折叠提交</li>
              <li className="text-my-tertiary">更早历史</li>
            </ul>
          </div>
        </div>
      )}
    </Dropdown>
  )
}

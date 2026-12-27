import { memo, type JSX } from 'react'

export type JiraLinkageRule = 'promote' | 'watch' | 'bounce'

export interface JiraLinkageFlowProps {
  readonly promoteEnabled: boolean
  readonly watchEnabled: boolean
  readonly bounceEnabled: boolean
  readonly focusedRule: JiraLinkageRule | null
  readonly onHoverRule: (rule: JiraLinkageRule | null) => void
  readonly instanceLabel?: string
}

/**
 * Jira 全局联动因果拓扑图：
 * 100% 消费 Crux 语义色与圆角令牌，无卡通插画与循环蚂蚁线。
 * 遵循混合播放节奏：切换规则时单次播放 1 遍推进并静驻终态；悬停/聚焦某条规则时温和凸显对应因果路径。
 */
export const JiraLinkageFlow = memo(function JiraLinkageFlow({
  promoteEnabled,
  watchEnabled,
  bounceEnabled,
  focusedRule,
  onHoverRule,
  instanceLabel
}: JiraLinkageFlowProps): JSX.Element {
  const dimPromote = focusedRule !== null && focusedRule !== 'promote'
  const dimWatch = focusedRule !== null && focusedRule !== 'watch'
  const dimBounce = focusedRule !== null && focusedRule !== 'bounce'
  const dimJiraNode = focusedRule === 'bounce'
  const dimReviewNode = focusedRule === 'promote' || focusedRule === 'watch'

  return (
    <div
      className="jira-flow-stage"
      onMouseLeave={() => onHoverRule(null)}
    >
      <svg
        className="jira-flow-svg"
        viewBox="0 0 760 136"
        role="img"
        aria-label={`Jira 联动流程：开发升格${promoteEnabled ? '已启用' : '已关闭'}，活跃保鲜${watchEnabled ? '已启用' : '已关闭'}，打回回流${bounceEnabled ? '已启用' : '已关闭'}`}
      >
        {/* 规则 3：测试打回 → 回流进行中（顶部回流弧线，留足文字呼吸间距） */}
        <g onMouseEnter={() => onHoverRule('bounce')}>
          <text
            x="534"
            y="14"
            textAnchor="middle"
            className="jira-flow-edge-tag"
            data-active={bounceEnabled || undefined}
            data-focused={focusedRule === 'bounce' || undefined}
            data-dimmed={dimBounce || undefined}
          >
            测试打回 · 回流进行中
          </text>
          <path
            d="M 672 44 C 630 18, 442 18, 392 42"
            pathLength={100}
            className="jira-flow-edge"
            data-tone="bounce"
            data-enabled={bounceEnabled ? 'true' : 'false'}
            data-dimmed={dimBounce || undefined}
            data-breathing={focusedRule === 'bounce' ? 'true' : undefined}
          />
          <path
            d="M 398 34 L 390 43 L 402 43"
            className="jira-flow-edge"
            data-tone="bounce"
            data-enabled={bounceEnabled ? 'true' : 'false'}
            data-dimmed={dimBounce || undefined}
          />
        </g>

        {/* 规则 1：Jira 工单 → 空间任务（主升格通道） */}
        <g onMouseEnter={() => onHoverRule('promote')}>
          <text
            x="212"
            y="68"
            textAnchor="middle"
            className="jira-flow-edge-tag"
            data-active={promoteEnabled || undefined}
            data-focused={focusedRule === 'promote' || undefined}
            data-dimmed={dimPromote || undefined}
          >
            开始开发
          </text>
          <path
            d="M 174 79 L 248 79"
            pathLength={100}
            className="jira-flow-edge"
            data-tone="promote"
            data-enabled={promoteEnabled ? 'true' : 'false'}
            data-dimmed={dimPromote || undefined}
            data-breathing={focusedRule === 'promote' ? 'true' : undefined}
          />
          <path
            d="M 242 74 L 250 79 L 242 84"
            className="jira-flow-edge"
            data-tone="promote"
            data-enabled={promoteEnabled ? 'true' : 'false'}
            data-dimmed={dimPromote || undefined}
          />
        </g>

        {/* 常规提交通道：空间任务 → 待验收 */}
        <text
          x="556"
          y="68"
          textAnchor="middle"
          className="jira-flow-edge-tag"
          data-dimmed={focusedRule === 'promote' || focusedRule === 'watch' || undefined}
        >
          提测
        </text>
        <path
          d="M 522 79 L 590 79"
          className="jira-flow-edge"
          data-enabled="true"
          data-dimmed={focusedRule === 'promote' || focusedRule === 'watch' || undefined}
        />
        <path
          d="M 584 74 L 592 79 L 584 84"
          className="jira-flow-edge"
          data-enabled="true"
          data-dimmed={focusedRule === 'promote' || focusedRule === 'watch' || undefined}
        />

        {/* 节点 1：Jira 工单 */}
        <g
          className="jira-flow-node"
          onMouseEnter={() => onHoverRule('promote')}
          data-focused={focusedRule === 'promote' || undefined}
          data-dimmed={dimJiraNode || undefined}
        >
          <rect x="8" y="45" width="164" height="68" rx="10" className="jira-flow-node-box" />
          <text x="24" y="70" className="jira-flow-node-label">Jira 工单</text>
          <foreignObject x="24" y="80" width="136" height="28">
            <span className="jira-flow-node-sub block truncate text-my-tertiary" title={instanceLabel}>{instanceLabel || 'Jira 实例'}</span>
          </foreignObject>
        </g>

        {/* 节点 2：空间任务（内置无穿线 3 里程碑微轨 + 底部活跃保鲜轨道） */}
        <g
          className="jira-flow-node"
          data-focused={focusedRule !== null || undefined}
          onMouseEnter={() => onHoverRule('watch')}
        >
          <rect x="252" y="43" width="268" height="72" rx="10" className="jira-flow-node-box" />
          <text x="268" y="70" className="jira-flow-node-label">空间任务</text>
          <text
            x="504"
            y="70"
            textAnchor="end"
            className="jira-flow-edge-tag"
            data-active={watchEnabled || undefined}
            data-focused={focusedRule === 'watch' || undefined}
            data-dimmed={dimWatch || undefined}
          >
            {watchEnabled ? '轻量保鲜 · 开' : '保鲜关闭'}
          </text>

          {/* 3 里程碑干净横向微轨：点与标签互不穿线 */}
          <circle cx="272" cy="95" r="3.2" className="jira-flow-stage-dot-todo" />
          <text x="281" y="100" className="jira-flow-node-sub">待处理</text>
          <line x1="335" y1="95" x2="346" y2="95" className="jira-flow-inner-link" />
          <circle cx="355" cy="95" r="3.2" className="jira-flow-stage-dot-progress" />
          <text x="364" y="100" className="jira-flow-node-sub">进行中</text>
          <line x1="418" y1="95" x2="430" y2="95" className="jira-flow-inner-link" />
          <circle cx="439" cy="95" r="3.2" className="jira-flow-stage-dot-review" />
          <text x="448" y="100" className="jira-flow-node-sub">待验收</text>

          {/* 规则 2：活跃任务轻量保鲜（底部平滑同步弧） */}
          <path
            d="M 326 121 C 366 130, 406 130, 446 121"
            pathLength={100}
            className="jira-flow-orbit"
            data-enabled={watchEnabled ? 'true' : 'false'}
            data-dimmed={dimWatch || undefined}
            data-breathing={focusedRule === 'watch' ? 'true' : undefined}
          />
        </g>

        {/* 节点 3：待验收 */}
        <g
          className="jira-flow-node"
          data-focused={focusedRule === 'bounce' || undefined}
          data-dimmed={dimReviewNode || undefined}
          onMouseEnter={() => onHoverRule('bounce')}
        >
          <rect x="594" y="45" width="158" height="68" rx="10" className="jira-flow-node-box" />
          <circle cx="612" cy="65" r="3.5" className="jira-flow-stage-dot-review" />
          <text x="622" y="70" className="jira-flow-node-label">待验收</text>
          <text x="610" y="100" className="jira-flow-node-sub">Jira 状态同步</text>
        </g>
      </svg>
    </div>
  )
})

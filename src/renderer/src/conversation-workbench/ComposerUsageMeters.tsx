import './composer-usage-meters.css'
import { Gauge, Timer } from 'lucide-react'
import type { JSX } from 'react'
import { Dropdown, NumberTicker } from '@/my/ui'
import { formatCompactTokens } from '@/pages/settings/usage/format'
import { promptCachePhase, requestSpeed, sumRequests, type PromptCacheExpiry } from '@shared/conversation/model-requests'
import type { ConversationRun } from './threadProjectionModel'
import { formatCountdown, formatRate, formatShare, formatSpan, useSecondsUntil, useTurnSpeed, type ThreadUsage } from './threadUsage'

const clockFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
const CACHE_ARC = 'M6 32a26 26 0 0 1 52 0'

export function SpeedMeter({ run, running }: { readonly run: ConversationRun; readonly running: boolean }): JSX.Element | null {
  const speed = useTurnSpeed(run, running)
  if (speed.rate === null && !running) return null
  const rate = speed.rate === null ? '—' : `${speed.approximate ? '~' : ''}${formatRate(speed.rate)}`
  const requests = run.requests ?? []
  const latest = requests.at(-1)
  const speeds = requests.flatMap(request => requestSpeed(request) ?? []).slice(-12)
  const peak = Math.max(...speeds.map(item => item.rate))
  return (
    <Dropdown
      placement="top"
      align="right"
      width={256}
      gap={8}
      trigger={({ open, toggle }) => (
        <button type="button" className="composer-telemetry-btn" data-live={running ? 'true' : undefined}
          aria-expanded={open} aria-label={`本轮输出速度 ${rate} tok/s`} onClick={toggle}>
          <Gauge size={12} aria-hidden="true" />
          <span className="tabular-nums">{rate} tok/s</span>
        </button>
      )}
    >
      {() => (
        <div className="composer-meter-popover">
          <span className="composer-meter-title">本轮输出速度</span>
          <div className="composer-meter-value tabular-nums">
            <strong><NumberTicker value={rate} /></strong>
            <span>tok/s</span>
          </div>
          {speeds.length > 1 && (
            <div className="composer-speed-bars" role="img" aria-label={`本轮最近 ${speeds.length} 次请求的速度`}>
              {speeds.map((item, index) => (
                <span key={index} className="composer-speed-bar"
                  data-latest={index === speeds.length - 1 ? 'true' : undefined}
                  data-approximate={item.approximate ? 'true' : undefined}
                  style={{ height: `${Math.max(10, item.rate / peak * 100)}%` }} />
              ))}
            </div>
          )}
          {latest && <dl className="composer-meter-rows tabular-nums">
            <dt>本轮输出</dt>
            <dd>{formatCompactTokens(sumRequests(requests).outputTokens)} · {requests.length} 次请求</dd>
            {latest.firstOutputAt !== undefined && <>
              <dt>首字等待</dt>
              <dd>{formatSpan(latest.firstOutputAt - latest.sentAt)}</dd>
            </>}
          </dl>}
        </div>
      )}
    </Dropdown>
  )
}

function CachePopover({ usage, cache }: { readonly usage: ThreadUsage; readonly cache: PromptCacheExpiry }): JSX.Element {
  const now = useSecondsUntil(cache.expiresAt)
  const left = Math.max(0, cache.expiresAt - now)
  const phase = promptCachePhase(cache, now)
  const { totals } = usage
  const lastShare = sumRequests([usage.latest]).hitShare
  const fresh = totals.cachedInputTokens === null ? null
    : Math.max(0, totals.inputTokens - totals.cachedInputTokens - (totals.cacheWriteTokens ?? 0))
  return (
    <div className="composer-meter-popover" data-phase={phase}>
      <svg className="composer-cache-arc" viewBox="0 0 64 36" aria-hidden="true">
        <path d={CACHE_ARC} pathLength={100} className="composer-cache-arc-track" />
        {left > 0 && <path d={CACHE_ARC} pathLength={100} className="composer-cache-arc-fill"
          strokeDasharray={`${left / cache.ttlMs * 100} 100`} />}
      </svg>
      <span className="composer-meter-title">提示词缓存</span>
      <div className="composer-meter-value tabular-nums">
        <strong>{phase === 'expired' ? '已过期' : formatCountdown(left)}</strong>
        <span>{phase === 'expired' ? '需重新写入' : '已缓存'} {formatCompactTokens(cache.tokens)}</span>
      </div>
      <dl className="composer-meter-rows tabular-nums">
        <dt>本轮命中</dt>
        <dd>{formatShare(totals.hitShare)}</dd>
        {totals.requests > 1 && <>
          <dt>最近一次</dt>
          <dd>{formatShare(lastShare)}</dd>
        </>}
        {totals.cachedInputTokens !== null && <>
          <dt>缓存读取</dt>
          <dd>{formatCompactTokens(totals.cachedInputTokens)}</dd>
        </>}
        {totals.cacheWriteTokens !== null && <>
          <dt>缓存写入</dt>
          <dd>{formatCompactTokens(totals.cacheWriteTokens)}</dd>
        </>}
        {fresh !== null && <>
          <dt>未缓存输入</dt>
          <dd>{formatCompactTokens(fresh)}</dd>
        </>}
      </dl>
      <div className="composer-meter-foot tabular-nums">
        <span>上次使用 {clockFormat.format(cache.usedAt)}</span>
        <span>有效期 {cache.ttlMs >= 3_600_000 ? `${cache.ttlMs / 3_600_000} 小时` : `${cache.ttlMs / 60_000} 分钟`}</span>
      </div>
    </div>
  )
}

function CacheCountdown({ cache, running }: { readonly cache: PromptCacheExpiry; readonly running: boolean }): JSX.Element {
  const now = useSecondsUntil(cache.expiresAt)
  const phase = promptCachePhase(cache, now)
  return (
    // 回合进行中会持续续期，临近到期不构成提醒
    <span className="composer-cache-countdown" data-phase={running && phase === 'ending' ? 'warm' : phase}>
      <Timer size={12} aria-hidden="true" />
      <span className="tabular-nums">{phase === 'expired' ? '缓存已过期' : formatCountdown(cache.expiresAt - now)}</span>
    </span>
  )
}

export function CacheMeter({ usage, running }: { readonly usage: ThreadUsage; readonly running: boolean }): JSX.Element | null {
  const { cache } = usage
  if (!cache) return null
  return (
    <Dropdown
      placement="top"
      align="right"
      width={256}
      gap={8}
      trigger={({ open, toggle }) => (
        <button type="button" className="composer-telemetry-btn" aria-expanded={open} aria-label="提示词缓存剩余时间" onClick={toggle}>
          <CacheCountdown cache={cache} running={running} />
        </button>
      )}
    >
      {() => <CachePopover usage={usage} cache={cache} />}
    </Dropdown>
  )
}

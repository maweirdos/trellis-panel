import type { JSX } from 'react'

export function routeAgo(at: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - at) / 60_000))
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`
  return minutes < 43_200 ? `${Math.floor(minutes / 1440)} 天前` : new Date(at).toLocaleDateString('zh-CN')
}

export function RouteStat({ additions, deletions }: { readonly additions: number; readonly deletions: number }): JSX.Element | null {
  if (additions + deletions === 0) return null
  return (
    <span className="cwr-stat tabular-nums">
      {additions > 0 && <span className="is-added">+{additions}</span>}
      {deletions > 0 && <span className="is-removed">−{deletions}</span>}
    </span>
  )
}

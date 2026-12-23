import { memo, useEffect, useState, type JSX } from 'react'
import { MOTION_LOADING_DELAY_MS } from '@/my/motion'
import { SkeletonBlock, SkeletonGroup } from '@/my/ui'

const CODE_SKELETON_LINES: readonly { readonly indent: number; readonly width: string }[] = [
  { indent: 0, width: '34%' },
  { indent: 16, width: '62%' },
  { indent: 16, width: '48%' },
  { indent: 32, width: '74%' },
  { indent: 32, width: '56%' },
  { indent: 16, width: '41%' },
  { indent: 0, width: '28%' },
  { indent: 16, width: '66%' },
  { indent: 16, width: '52%' },
]

export const CodeLoadingSkeleton = memo(function CodeLoadingSkeleton({
  label = '正在读取代码',
}: {
  readonly label?: string
}): JSX.Element {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), MOTION_LOADING_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [])

  if (!visible) {
    return <div className="conversation-code-skeleton-hold" role="status" aria-label={label} />
  }

  return (
    <SkeletonGroup className="conversation-code-skeleton" aria-label={label}>
      {CODE_SKELETON_LINES.map((line, index) => (
        <div key={index} className="conversation-code-skeleton-row">
          <SkeletonBlock width={22} height={11} className="conversation-code-skeleton-gutter" />
          <div className="conversation-code-skeleton-line" style={{ paddingInlineStart: line.indent }}>
            <SkeletonBlock width={line.width} height={11} />
          </div>
        </div>
      ))}
    </SkeletonGroup>
  )
})

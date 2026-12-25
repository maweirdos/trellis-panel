import { clsx } from 'clsx'
import type { CSSProperties, JSX } from 'react'
import compactMarkUrl from '@brand/mark-compact.svg?url'
import markUrl from '@brand/mark.svg?url'

export function BrandMark({
  size = 20,
  compact = size <= 24,
  className,
}: {
  readonly size?: number
  readonly compact?: boolean
  readonly className?: string
}): JSX.Element {
  const src = compact ? compactMarkUrl : markUrl
  const style: CSSProperties = {
    width: size,
    height: size,
    maskImage: `url("${src}")`,
    WebkitMaskImage: `url("${src}")`,
  }
  return <span aria-hidden="true" className={clsx('my-brand-mark', className)} style={style} />
}

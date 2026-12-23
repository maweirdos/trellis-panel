import { File as PierreFile, type FileContents, type FileOptions, type SelectedLineRange } from '@pierre/diffs/react'
import { memo, useEffect, useMemo, useRef, type JSX } from 'react'
import { useMy } from '@/my/store'
import { themeColorScheme } from '@shared/theme'
import { READABLE_CODE_DARK_THEME, READABLE_DIFF_THEME } from './readableDiffTheme'

const PIERRE_SOURCE_CSS = `
  :host {
    --diffs-bg: var(--my-bg-canvas);
    --diffs-font-size: var(--my-text-xs);
    --diffs-line-height: 1.58;
    --diffs-font-family: var(--my-font-mono);
    --diffs-gap-inline: 10px;
    --diffs-gap-block: 6px;
  }
`

function hashSourceSuffix(contents: string): string {
  let acc = contents.length
  const step = Math.max(1, Math.floor(contents.length / 32))
  for (let i = 0; i < contents.length; i += step) {
    acc = ((acc << 5) - acc + contents.charCodeAt(i)) | 0
  }
  return `${contents.length}:${acc >>> 0}`
}

export interface SourceCodePreviewProps {
  readonly path: string
  readonly contents: string
  readonly wrapLines?: boolean
  readonly focusLine?: number
  readonly selected?: boolean
  readonly cachePrefix?: string
  readonly ariaLabel?: string
}

export const SourceCodePreview = memo(function SourceCodePreview({
  path,
  contents,
  wrapLines = true,
  focusLine,
  selected = true,
  cachePrefix = 'source',
  ariaLabel,
}: SourceCodePreviewProps): JSX.Element {
  const theme = themeColorScheme(useMy(state => state.theme))
  const hostRef = useRef<HTMLDivElement | null>(null)

  const file = useMemo<FileContents>(() => ({
    name: path,
    contents,
    cacheKey: `${cachePrefix}:${path}:${hashSourceSuffix(contents)}`,
  }), [cachePrefix, contents, path])

  const options = useMemo<FileOptions<undefined, undefined>>(() => ({
    disableFileHeader: true,
    disableLineNumbers: false,
    overflow: wrapLines ? 'wrap' : 'scroll',
    theme: { light: READABLE_DIFF_THEME, dark: READABLE_CODE_DARK_THEME },
    themeType: theme,
    preferredHighlighter: 'shiki-js',
    unsafeCSS: PIERRE_SOURCE_CSS,
  }), [theme, wrapLines])

  const selectedLines = useMemo<SelectedLineRange | null>(
    () => (focusLine !== undefined && focusLine > 0 ? { start: focusLine, end: focusLine } : null),
    [focusLine],
  )

  useEffect(() => {
    if (!selected || focusLine === undefined || focusLine < 1 || !contents) return
    const host = hostRef.current
    if (!host) return

    let disposed = false
    let scrolled = false
    let observer: MutationObserver | null = null
    let shadowObserver: MutationObserver | null = null

    const tryScroll = (): boolean => {
      if (disposed || scrolled) return true
      const container = host.querySelector('diffs-container')
      const shadow = container?.shadowRoot
      if (!shadow) return false
      const targetLine = shadow.querySelector<HTMLElement>(`[data-line="${focusLine}"]`)
      if (!targetLine) return false
      scrolled = true
      targetLine.scrollIntoView({ block: 'center', inline: 'nearest' })
      observer?.disconnect()
      shadowObserver?.disconnect()
      return true
    }

    const observeShadow = (): void => {
      if (tryScroll()) return
      const container = host.querySelector('diffs-container')
      if (container?.shadowRoot && !shadowObserver) {
        shadowObserver = new MutationObserver(() => { tryScroll() })
        shadowObserver.observe(container.shadowRoot, { childList: true, subtree: true })
      }
    }

    const frame = requestAnimationFrame(observeShadow)
    observer = new MutationObserver(observeShadow)
    observer.observe(host, { childList: true, subtree: true })
    const timer = window.setTimeout(() => {
      tryScroll()
      observer?.disconnect()
      shadowObserver?.disconnect()
    }, 1500)

    return () => {
      disposed = true
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
      observer?.disconnect()
      shadowObserver?.disconnect()
    }
  }, [contents, focusLine, path, selected])

  if (contents.length === 0) {
    return <div className="conversation-diff-card-state">空文件</div>
  }

  return (
    <div
      ref={hostRef}
      className="conversation-diff-pierre-wrap conversation-source-pierre-wrap"
      role="region"
      tabIndex={0}
      aria-label={ariaLabel ?? (focusLine ? `${path}，第 ${focusLine} 行` : path)}
    >
      <PierreFile file={file} options={options} selectedLines={selectedLines} />
    </div>
  )
})

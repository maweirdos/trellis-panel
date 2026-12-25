import { parsePatchFiles, processFile, type FileDiffMetadata } from '@pierre/diffs'
import { FileDiff, type FileDiffOptions } from '@pierre/diffs/react'
import { ChevronRight, ExternalLink, Layers } from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react'
import { UnifiedDiff } from '@/my/git/UnifiedDiff'
import { MOTION_DISCLOSURE_MS, usePresence } from '@/my/motion'
import { useMy } from '@/my/store'
import { DisclosureGrid } from '@/my/ui'
import { themeColorScheme } from '@shared/theme'
import { CodeLoadingSkeleton } from './CodeLoadingSkeleton'
import { READABLE_CODE_DARK_THEME, READABLE_DIFF_THEME } from './readableDiffTheme'
import { splitDisplayFilePath } from './turnChangedFiles'

export type DiffViewLayout = 'unified' | 'split'
export type DiffFileStatusKind = 'added' | 'modified' | 'deleted' | 'renamed'

const STATUS_BADGE: Record<DiffFileStatusKind, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
}

const PIERRE_SURFACE_CSS = `
  :host {
    --diffs-bg: var(--my-bg-canvas);
    --diffs-font-size: var(--my-text-xs);
    --diffs-line-height: 1.55;
    --diffs-font-family: var(--my-font-mono);
    --diffs-gap-inline: 10px;
    --diffs-gap-block: 6px;
  }
`

function hashCacheSuffix(patch: string): string {
  let acc = patch.length
  const step = Math.max(1, Math.floor(patch.length / 32))
  for (let i = 0; i < patch.length; i += step) {
    acc = ((acc << 5) - acc + patch.charCodeAt(i)) | 0
  }
  return `${patch.length}:${acc >>> 0}`
}

function parseDiffMetadata(patch: string, name: string, fileKey: string): FileDiffMetadata[] {
  const trimmed = patch.trim()
  if (!trimmed) return []
  const suffix = hashCacheSuffix(trimmed)
  try {
    if (!trimmed.startsWith('@@ ')) {
      return parsePatchFiles(patch, { throwOnError: true }).flatMap((entry, entryIdx) =>
        entry.files.map((file, fileIdx) => ({
          ...file,
          cacheKey: `${fileKey}:${entryIdx}:${fileIdx}:${suffix}`,
        })),
      )
    }
    const file = processFile(`diff --git a/file b/file\n${trimmed}`, { throwOnError: true })
    return file?.hunks.length ? [{ ...file, name, cacheKey: `${fileKey}:0:${suffix}` }] : []
  } catch {
    return []
  }
}

export interface DiffCodeCardProps {
  readonly fileKey: string
  readonly path: string
  readonly status: DiffFileStatusKind
  readonly additions: number
  readonly deletions: number
  readonly diff?: string
  readonly binary?: boolean
  readonly truncated?: boolean
  readonly loading?: boolean
  readonly error?: string
  readonly badge?: string
  readonly isArtifact?: boolean
  readonly collapsible?: boolean
  readonly hideHeader?: boolean
  readonly expanded: boolean
  readonly focused?: boolean
  readonly layout: DiffViewLayout
  readonly wrapLines: boolean
  readonly scrollRootRef?: RefObject<HTMLDivElement | null>
  readonly onToggle: (fileKey: string) => void
  readonly onEnsureLoaded?: (fileKey: string) => void
  readonly onOpenFile?: (path: string) => void
  readonly onRetry?: (fileKey: string) => void
  readonly headerActions?: ReactNode
  readonly onRegisterEl?: (fileKey: string, el: HTMLElement | null) => void
}

export const DiffCodeCard = memo(function DiffCodeCard({
  fileKey,
  path,
  status,
  additions,
  deletions,
  diff = '',
  binary = false,
  truncated = false,
  loading = false,
  error,
  badge,
  isArtifact = false,
  collapsible = true,
  hideHeader = false,
  expanded,
  focused = false,
  layout,
  wrapLines,
  scrollRootRef,
  onToggle,
  onEnsureLoaded,
  onOpenFile,
  onRetry,
  headerActions,
  onRegisterEl,
}: DiffCodeCardProps): JSX.Element {
  const theme = themeColorScheme(useMy(state => state.theme))
  const { fileName, compactDirectory } = useMemo(() => splitDisplayFilePath(path), [path])
  const articleRef = useRef<HTMLElement | null>(null)
  const [nearViewport, setNearViewport] = useState(focused)

  const setRef = useCallback((el: HTMLElement | null) => {
    articleRef.current = el
    onRegisterEl?.(fileKey, el)
  }, [fileKey, onRegisterEl])

  useEffect(() => {
    if (focused) setNearViewport(true)
  }, [focused])

  useEffect(() => {
    if (!expanded || nearViewport) return
    const node = articleRef.current
    if (!node || typeof IntersectionObserver !== 'function') {
      setNearViewport(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some(entry => entry.isIntersecting)) {
          setNearViewport(true)
          observer.disconnect()
        }
      },
      {
        root: scrollRootRef?.current ?? null,
        rootMargin: '420px 0px',
        threshold: 0,
      },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [expanded, nearViewport, scrollRootRef])

  useEffect(() => {
    if (expanded && nearViewport) {
      onEnsureLoaded?.(fileKey)
    }
  }, [expanded, fileKey, nearViewport, onEnsureLoaded])

  const isBinary = binary || (additions === 0 && deletions === 0 && /^Binary files /m.test(diff))
  const approxLines = additions + deletions
  const shouldAnimateDisclosure = approxLines <= 40
  const bodyPresence = usePresence(expanded, shouldAnimateDisclosure ? MOTION_DISCLOSURE_MS : 0)

  const parsedFiles = useMemo(
    () => (bodyPresence.mounted && nearViewport && !loading && !binary && diff ? parseDiffMetadata(diff, path, fileKey) : []),
    [bodyPresence.mounted, nearViewport, loading, binary, diff, path, fileKey],
  )

  const pierreOptions = useMemo<FileDiffOptions<undefined, undefined>>(() => ({
    diffStyle: layout,
    diffIndicators: 'classic',
    disableFileHeader: true,
    lineDiffType: 'word-alt',
    overflow: wrapLines ? 'wrap' : 'scroll',
    theme: { light: READABLE_DIFF_THEME, dark: READABLE_CODE_DARK_THEME },
    themeType: theme,
    preferredHighlighter: 'shiki-js',
    unsafeCSS: PIERRE_SURFACE_CSS,
  }), [layout, wrapLines, theme])

  return (
    <article
      ref={setRef}
      data-diff-file-key={fileKey}
      data-expanded={expanded ? 'true' : 'false'}
      data-focused={focused ? 'true' : undefined}
      data-single={!collapsible ? 'true' : undefined}
      data-headless={hideHeader ? 'true' : undefined}
      className="conversation-diff-section"
    >
      {!hideHeader && (
      <header className="conversation-diff-section-head">
        {collapsible ? (
          <button
            type="button"
            className="conversation-diff-section-toggle"
            aria-expanded={expanded}
            title={path}
            onClick={() => onToggle(fileKey)}
          >
            <ChevronRight
              size={12}
              className="conversation-diff-card-chevron"
              data-open={expanded ? 'true' : 'false'}
              aria-hidden="true"
            />
            {isArtifact ? (
              <Layers size={12} className="conversation-changed-file-icon" aria-hidden="true" />
            ) : (
              <span className="conversation-diff-status-code" data-kind={status} aria-hidden="true">
                {STATUS_BADGE[status]}
              </span>
            )}
            <span className="conversation-diff-section-name">{fileName}</span>
            {compactDirectory && (
              <span className="conversation-diff-section-dir">{compactDirectory}</span>
            )}
            {badge && <span className="conversation-diff-section-badge">{badge}</span>}
          </button>
        ) : (
          <div className="conversation-diff-section-static" title={path}>
            {isArtifact ? (
              <Layers size={12} className="conversation-changed-file-icon" aria-hidden="true" />
            ) : (
              <span className="conversation-diff-status-code" data-kind={status} aria-hidden="true">
                {STATUS_BADGE[status]}
              </span>
            )}
            <span className="conversation-diff-section-name">{fileName}</span>
            {compactDirectory && (
              <span className="conversation-diff-section-dir">{compactDirectory}</span>
            )}
            {badge && <span className="conversation-diff-section-badge">{badge}</span>}
          </div>
        )}

        <div className="conversation-diff-section-right">
          {(additions > 0 || deletions > 0) && (
            <span className="conversation-changed-flat-stats tabular-nums">
              {additions > 0 && <span className="is-added">+{additions}</span>}
              {deletions > 0 && <span className="is-removed">−{deletions}</span>}
            </span>
          )}
          {headerActions}
          {onOpenFile && status !== 'deleted' && !isArtifact && (
            <button
              type="button"
              className="my-icon-control conversation-diff-section-open"
              title={`打开源文件 ${path}`}
              aria-label={`打开源文件 ${path}`}
              onClick={() => onOpenFile(path)}
            >
              <ExternalLink size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      </header>
      )}

      <DisclosureGrid mode="flow" open={expanded} animated={shouldAnimateDisclosure}>
        {bodyPresence.mounted && (
          <div className="conversation-diff-section-body">
            {!nearViewport || loading ? (
              <CodeLoadingSkeleton label="正在读取代码差异" />
            ) : error ? (
              <div className="conversation-diff-card-state is-error" role="alert">
                <span>{error}</span>
                {onRetry && (
                  <button type="button" className="conversation-diff-card-retry" onClick={() => onRetry(fileKey)}>
                    重试
                  </button>
                )}
              </div>
            ) : isBinary ? (
              <div className="conversation-diff-card-state">二进制文件</div>
            ) : parsedFiles.length > 0 ? (
              <div className="conversation-diff-pierre-wrap" role="region" tabIndex={0} aria-label={`${path} 代码差异`}>
                {parsedFiles.map((file, idx) => (
                  <FileDiff key={`${file.name}:${idx}`} fileDiff={file} options={pierreOptions} />
                ))}
                {truncated && (
                  <div className="conversation-diff-card-truncated" role="status">已达预览上限</div>
                )}
              </div>
            ) : diff.trim() ? (
              <div className="conversation-diff-fallback-wrap">
                <UnifiedDiff
                  hideStatsBar
                  value={{
                    diff,
                    added: additions,
                    removed: deletions,
                    binary: false,
                    truncated,
                  }}
                />
              </div>
            ) : (
              <div className="conversation-diff-card-state">无文本差异</div>
            )}
          </div>
        )}
      </DisclosureGrid>
    </article>
  )
})

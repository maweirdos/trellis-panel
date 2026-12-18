import { parsePatchFiles, processFile, type FileDiffMetadata } from '@pierre/diffs'
import { FileDiff, type FileDiffOptions } from '@pierre/diffs/react'
import { ChevronRight, ExternalLink, FileCode, Layers, Loader2 } from 'lucide-react'
import { memo, useMemo, type JSX, type ReactNode } from 'react'
import { UnifiedDiff } from '@/my/git/UnifiedDiff'
import { useMy } from '@/my/store'
import { themeColorScheme } from '@shared/theme'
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
  }
`

function parseDiffMetadata(patch: string, name: string): FileDiffMetadata[] {
  const trimmed = patch.trim()
  if (!trimmed) return []
  try {
    if (!trimmed.startsWith('@@ ')) {
      return parsePatchFiles(patch, { throwOnError: true }).flatMap(entry => entry.files)
    }
    const file = processFile(`diff --git a/file b/file\n${trimmed}`, { throwOnError: true })
    return file?.hunks.length ? [{ ...file, name }] : []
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
  readonly expanded: boolean
  readonly focused?: boolean
  readonly layout: DiffViewLayout
  readonly onToggle: () => void
  readonly onOpenFile?: () => void
  readonly onRetry?: () => void
  readonly headerActions?: ReactNode
  readonly cardRef?: (el: HTMLElement | null) => void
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
  expanded,
  focused = false,
  layout,
  onToggle,
  onOpenFile,
  onRetry,
  headerActions,
  cardRef,
}: DiffCodeCardProps): JSX.Element {
  const theme = themeColorScheme(useMy(state => state.theme))
  const { fileName, compactDirectory } = useMemo(() => splitDisplayFilePath(path), [path])

  const parsedFiles = useMemo(
    () => (expanded && !loading && !binary && diff ? parseDiffMetadata(diff, path) : []),
    [expanded, loading, binary, diff, path],
  )

  const pierreOptions = useMemo<FileDiffOptions<undefined, undefined>>(() => ({
    diffStyle: layout,
    diffIndicators: 'bars',
    disableFileHeader: true,
    lineDiffType: 'word-alt',
    overflow: 'scroll',
    theme: { light: READABLE_DIFF_THEME, dark: READABLE_CODE_DARK_THEME },
    themeType: theme,
    preferredHighlighter: 'shiki-js',
    unsafeCSS: PIERRE_SURFACE_CSS,
  }), [layout, theme])

  const isBinary = binary || (additions === 0 && deletions === 0 && /^Binary files /m.test(diff))

  return (
    <article
      ref={cardRef}
      data-diff-file-key={fileKey}
      data-expanded={expanded ? 'true' : 'false'}
      data-focused={focused ? 'true' : undefined}
      className="conversation-diff-card"
    >
      <header className="conversation-diff-card-head">
        <button
          type="button"
          className="conversation-diff-card-toggle"
          aria-expanded={expanded}
          title={path}
          onClick={onToggle}
        >
          <ChevronRight
            size={13}
            className="conversation-diff-card-chevron"
            data-open={expanded ? 'true' : 'false'}
            aria-hidden="true"
          />
          <span className="conversation-changed-file-status" data-kind={status} aria-hidden="true">
            {STATUS_BADGE[status]}
          </span>
          {isArtifact ? (
            <Layers size={13} className="conversation-changed-file-icon" aria-hidden="true" />
          ) : (
            <FileCode size={13} className="conversation-changed-file-icon" aria-hidden="true" />
          )}
          <span className="conversation-diff-card-name">{fileName}</span>
          {compactDirectory && (
            <span className="conversation-diff-card-dir">{compactDirectory}</span>
          )}
          {badge && <span className="conversation-diff-card-badge">{badge}</span>}
        </button>

        <div className="conversation-diff-card-right">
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
              className="my-icon-control conversation-diff-card-icon-btn"
              title={`打开源文件 ${path}`}
              aria-label={`打开源文件 ${path}`}
              onClick={onOpenFile}
            >
              <ExternalLink size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      </header>

      {expanded && (
        <div className="conversation-diff-card-body">
          {loading ? (
            <div className="conversation-diff-card-state" role="status">
              <Loader2 size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
              <span>读取差异…</span>
            </div>
          ) : error ? (
            <div className="conversation-diff-card-state is-error" role="alert">
              <span>{error}</span>
              {onRetry && (
                <button type="button" className="conversation-diff-card-retry" onClick={onRetry}>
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
    </article>
  )
})

import { useMemo, useState, type JSX } from 'react'
import { ChevronRight, FileCode } from 'lucide-react'
import { parsePatchFiles, processFile, type FileDiffMetadata } from '@pierre/diffs'
import { FileDiff, type FileDiffOptions } from '@pierre/diffs/react'
import type { ConversationProjectedWorkItem } from '../../../shared/conversation/command-runtime'
import { UnifiedDiff } from '../my/git/UnifiedDiff'
import { useMy } from '../my/store'
import { DisclosureGrid } from '../my/ui'
import { themeColorScheme } from '@shared/theme'
import { READABLE_DIFF_THEME } from './readableDiffTheme'
import { countTurnPatch } from './turnChangedFiles'

type FileChangeItem = Extract<ConversationProjectedWorkItem, { readonly type: 'file_change' }>

const DIFF_SURFACE_CSS = `
  :host { --diffs-bg: var(--my-bg-canvas); }
  [data-diffs-header="default"] {
    min-height: 2rem;
    padding-inline: 0.5rem 0.75rem;
    font-size: var(--my-text-xs);
    line-height: 1rem;
  }
  [data-diffs-header="default"] :is([data-additions-count], [data-deletions-count]) {
    font-size: var(--my-text-2xs);
  }
`

function parseTurnFileDiffs(patch: string, name: string): FileDiffMetadata[] {
  try {
    const text = patch.trimStart()
    if (!text.startsWith('@@ ')) {
      return parsePatchFiles(patch, { throwOnError: true }).flatMap(entry => entry.files)
    }
    const file = processFile(`diff --git a/file b/file\n${text}`, { throwOnError: true })
    return file?.hunks.length ? [{ ...file, name }] : []
  } catch {
    return []
  }
}

function formatCompactFileLabel(paths: readonly string[]): string {
  if (paths.length === 0) return '已修改文件'
  const primary = paths[0].replace(/\\/g, '/')
  const parts = primary.split('/').filter(Boolean)
  const shortPrimary = parts.length <= 3 ? primary : `…/${parts.slice(-3).join('/')}`
  return paths.length > 1 ? `${shortPrimary} 等 ${paths.length} 个文件` : shortPrimary
}

export function ConversationTurnFileChange({ item }: { readonly item: FileChangeItem }): JSX.Element {
  const [open, setOpen] = useState(false)
  const theme = themeColorScheme(useMy((state) => state.theme))
  const { diffStr, fileName } = item
  const paths = useMemo(
    () => (item.changes?.length ? item.changes.map(change => change.path) : [fileName]).filter(Boolean),
    [item.changes, fileName],
  )
  const counts = useMemo(() => countTurnPatch(item), [item])
  const files = useMemo(() => (open && diffStr ? parseTurnFileDiffs(diffStr, fileName) : []), [open, diffStr, fileName])
  const options = useMemo<FileDiffOptions<undefined, undefined>>(() => ({
    diffStyle: 'unified',
    diffIndicators: 'bars',
    theme: { light: READABLE_DIFF_THEME, dark: 'pierre-dark' },
    themeType: theme,
    preferredHighlighter: 'shiki-js',
    unsafeCSS: DIFF_SURFACE_CSS,
  }), [theme])

  const label = formatCompactFileLabel(paths)
  const fullPathTitle = paths.join('\n')

  return (
    <div className="conversation-turn-file-disclosure" data-open={open ? 'true' : 'false'}>
      <button
        type="button"
        className="conversation-turn-file-trigger"
        data-transcript-disclosure
        aria-expanded={open}
        title={fullPathTitle}
        onClick={() => setOpen(current => !current)}
      >
        <FileCode size={13} className="conversation-turn-file-icon" aria-hidden="true" />
        <span className="conversation-turn-file-label">{label}</span>
        {(counts.added > 0 || counts.removed > 0) && (
          <span className="conversation-turn-file-stats tabular-nums">
            {counts.added > 0 && <span className="is-added">+{counts.added}</span>}
            {counts.removed > 0 && <span className="is-removed">−{counts.removed}</span>}
          </span>
        )}
        <ChevronRight
          size={12}
          className="conversation-turn-file-chevron"
          data-open={open ? 'true' : 'false'}
          aria-hidden="true"
        />
      </button>

      <DisclosureGrid open={open} mode="reveal">
        {open && (
          <div className="conversation-turn-file-panel">
            {files.length > 0 ? (
              <div className="conversation-turn-file-diff" role="region" tabIndex={0} aria-label="文件差异">
                {files.map((file, index) => <FileDiff key={`${file.name}:${index}`} fileDiff={file} options={options} />)}
              </div>
            ) : (
              <section className="conversation-turn-file-fallback" aria-label="更改的文件">
                <ul>{paths.map((path, index) => <li key={`${path}:${index}`}>{path}</li>)}</ul>
                {diffStr
                  ? <UnifiedDiff value={{
                      diff: diffStr,
                      ...counts,
                      binary: false,
                      truncated: false,
                    }} />
                  : <p className="my-item-description">无文本差异</p>}
              </section>
            )}
          </div>
        )}
      </DisclosureGrid>
    </div>
  )
}

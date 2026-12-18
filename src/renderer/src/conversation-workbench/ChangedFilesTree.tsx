import './conversation-enhancements.css'
import { ChevronDown, Diff, ExternalLink, FileCode, Undo2 } from 'lucide-react'
import { useMemo, useState, type JSX } from 'react'
import { DisclosureGrid } from '@/my/ui'
import {
  extractRunChangedFiles,
  splitDisplayFilePath,
  type TurnChangedFileEntry,
} from './turnChangedFiles'

export {
  extractRunChangedFiles,
  type TurnChangedFileEntry,
}

const INITIAL_VISIBLE_COUNT = 4

const STATUS_BADGE: Record<TurnChangedFileEntry['kind'], string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
}

export interface ChangedFilesTreeProps {
  readonly runId: string
  readonly files: readonly TurnChangedFileEntry[]
  readonly onOpenTurnDiff?: (runId: string, filePath?: string) => void
  readonly onOpenFile?: (path: string) => void
  readonly onRollbackRun?: (runId: string, boundary: 'before' | 'after') => void
}

export function ChangedFilesTree({
  runId,
  files,
  onOpenTurnDiff,
  onOpenFile,
  onRollbackRun,
}: ChangedFilesTreeProps): JSX.Element | null {
  const [showAll, setShowAll] = useState(false)
  const totals = useMemo(
    () => files.reduce(
      (acc, file) => ({ additions: acc.additions + file.additions, deletions: acc.deletions + file.deletions }),
      { additions: 0, deletions: 0 },
    ),
    [files],
  )

  if (files.length === 0) return null

  const primaryFiles = files.slice(0, INITIAL_VISIBLE_COUNT)
  const overflowFiles = files.slice(INITIAL_VISIBLE_COUNT)

  const renderFileRow = (file: TurnChangedFileEntry): JSX.Element => {
    const { fileName, compactDirectory } = splitDisplayFilePath(file.path)
    const canOpenDiff = Boolean(onOpenTurnDiff)
    const canOpenSource = Boolean(onOpenFile && file.kind !== 'deleted')
    const primaryClick = canOpenDiff
      ? () => onOpenTurnDiff?.(runId, file.path)
      : canOpenSource
        ? () => onOpenFile?.(file.path)
        : undefined
    return (
      <li key={`file:${file.path}`} className="conversation-changed-flat-item">
        <button
          type="button"
          className="conversation-changed-flat-row"
          disabled={!primaryClick}
          title={file.path}
          onClick={primaryClick}
        >
          <span
            className="conversation-changed-file-status"
            data-kind={file.kind}
            aria-hidden="true"
          >
            {STATUS_BADGE[file.kind]}
          </span>
          <FileCode size={13} className="conversation-changed-file-icon" aria-hidden="true" />
          <span className="conversation-changed-file-name">{fileName}</span>
          {compactDirectory && (
            <span className="conversation-changed-file-dir">{compactDirectory}</span>
          )}
          {(file.additions > 0 || file.deletions > 0) && (
            <span className="conversation-changed-flat-stats tabular-nums">
              {file.additions > 0 && <span className="is-added">+{file.additions}</span>}
              {file.deletions > 0 && <span className="is-removed">−{file.deletions}</span>}
            </span>
          )}
        </button>
        {canOpenSource && canOpenDiff && (
          <button
            type="button"
            className="my-icon-control conversation-changed-file-open"
            title={`打开源文件 ${file.path}`}
            aria-label={`打开源文件 ${file.path}`}
            onClick={() => onOpenFile?.(file.path)}
          >
            <ExternalLink size={12} aria-hidden="true" />
          </button>
        )}
      </li>
    )
  }

  return (
    <section className="conversation-changed-card" aria-label={`已编辑 ${files.length} 个文件`}>
      <header className="conversation-changed-card-head">
        <div className="conversation-changed-card-meta">
          <span className="conversation-changed-card-icon" aria-hidden="true">
            <Diff size={15} />
          </span>
          <div className="conversation-changed-card-summary">
            <span className="conversation-changed-card-title tabular-nums">
              {files.length === 1
                ? `已编辑 ${splitDisplayFilePath(files[0].path).fileName}`
                : `已编辑 ${files.length} 个文件`}
            </span>
            {(totals.additions > 0 || totals.deletions > 0) && (
              <span className="conversation-changed-card-totals tabular-nums">
                {totals.additions > 0 && <span className="is-added">+{totals.additions}</span>}
                {totals.deletions > 0 && <span className="is-removed">−{totals.deletions}</span>}
              </span>
            )}
          </div>
        </div>
        <div className="conversation-changed-card-actions">
          {onRollbackRun && (
            <button
              type="button"
              className="conversation-changed-card-ghost-btn"
              onClick={() => onRollbackRun(runId, 'before')}
            >
              <span>撤销</span>
              <Undo2 size={12} aria-hidden="true" />
            </button>
          )}
          {onOpenTurnDiff && (
            <button
              type="button"
              className="conversation-changed-card-outline-btn"
              onClick={() => onOpenTurnDiff(runId)}
            >
              查看变更
            </button>
          )}
        </div>
      </header>

      <div className="conversation-changed-card-body">
        <ul className="conversation-changed-flat-list">
          {primaryFiles.map(renderFileRow)}
        </ul>

        {overflowFiles.length > 0 && (
          <>
            <DisclosureGrid open={showAll} mode="reveal">
              {showAll && (
                <ul className="conversation-changed-flat-list conversation-changed-flat-overflow">
                  {overflowFiles.map(renderFileRow)}
                </ul>
              )}
            </DisclosureGrid>
            <button
              type="button"
              className="conversation-changed-card-more"
              data-transcript-disclosure
              aria-expanded={showAll}
              onClick={() => setShowAll(current => !current)}
            >
              <span className="tabular-nums">
                {showAll ? '收起文件列表' : `展开其余 ${overflowFiles.length} 个文件`}
              </span>
              <ChevronDown
                size={12}
                className="conversation-changed-card-more-chevron"
                data-open={showAll ? 'true' : 'false'}
                aria-hidden="true"
              />
            </button>
          </>
        )}
      </div>
    </section>
  )
}

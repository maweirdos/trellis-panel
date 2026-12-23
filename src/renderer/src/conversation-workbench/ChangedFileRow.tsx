import './changed-file-row.css'
import type { JSX, ReactNode } from 'react'
import { splitDisplayFilePath } from './turnChangedFiles'

export type ChangedFileRowStatus = 'added' | 'modified' | 'deleted' | 'renamed'
export type ChangedFileRowLetter = 'A' | 'M' | 'D' | 'R' | 'U'

const DEFAULT_STATUS_LETTER: Record<ChangedFileRowStatus, ChangedFileRowLetter> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
}

export interface ChangedFileRowProps {
  readonly path: string
  readonly status: ChangedFileRowStatus
  readonly statusLetter?: ChangedFileRowLetter
  readonly additions: number
  readonly deletions: number
  readonly active?: boolean
  readonly onSelect: () => void
  readonly trailingAction?: ReactNode
  readonly rowRef?: (el: HTMLDivElement | null) => void
}

/**
 * 统一的双行变更文件列表项：
 * 第一行展示状态字母 + 完整文件名 + 右对齐增删行统计，第二行缩进展示精简目录；
 * 右侧工作区与 Diff 审查弹窗左栏共用同一组件与视觉语法，避免重复实现和边距错位。
 */
export function ChangedFileRow({
  path,
  status,
  statusLetter,
  additions,
  deletions,
  active = false,
  onSelect,
  trailingAction,
  rowRef,
}: ChangedFileRowProps): JSX.Element {
  const { fileName, compactDirectory } = splitDisplayFilePath(path)
  const letter = statusLetter ?? DEFAULT_STATUS_LETTER[status]

  return (
    <div
      ref={rowRef}
      className="cfr-item"
      data-active={active ? 'true' : undefined}
      data-has-action={trailingAction ? 'true' : undefined}
    >
      <button
        type="button"
        className="cfr-btn"
        aria-current={active ? 'true' : undefined}
        title={path}
        onClick={onSelect}
      >
        <span className="cfr-top">
          <span className="cfr-status" data-kind={status} aria-hidden="true">
            {letter}
          </span>
          <span className="cfr-name">{fileName}</span>
          {(additions > 0 || deletions > 0) && (
            <span className="cfr-stats tabular-nums">
              {additions > 0 && <span className="is-added">+{additions}</span>}
              {deletions > 0 && <span className="is-removed">−{deletions}</span>}
            </span>
          )}
        </span>
        {compactDirectory && (
          <span className="cfr-dir">{compactDirectory}</span>
        )}
      </button>
      {trailingAction && <div className="cfr-action">{trailingAction}</div>}
    </div>
  )
}

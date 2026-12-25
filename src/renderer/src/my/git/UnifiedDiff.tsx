import { MessageSquarePlus, Trash2 } from 'lucide-react'
import { useMemo, useState, type JSX } from 'react'
import { Button } from '@/my/ui'
import { computeInlineLineDiffs, InlineDiffText } from './inline-diff'
import { patchRows } from './patch'

type TextDiff = { diff: string; added: number; removed: number; binary: boolean; truncated: boolean }

export interface DiffInlineComment {
  lineKey: string
  lineLabel: string
  body: string
}

const BOILERPLATE_META_PREFIXES = [
  'diff --git ',
  'index ',
  '--- ',
  '+++ ',
  'new file mode ',
  'deleted file mode ',
  'old mode ',
  'new mode '
]

function isBoilerplateMeta(text: string): boolean {
  return BOILERPLATE_META_PREFIXES.some((prefix) => text.startsWith(prefix))
}

export function UnifiedDiff({
  value,
  comments,
  hideStatsBar = false,
  hideGitHeader = true,
  fillHeight = false,
  onSaveComment,
  onDeleteComment
}: {
  value: TextDiff
  comments?: Readonly<Record<string, DiffInlineComment>>
  hideStatsBar?: boolean
  hideGitHeader?: boolean
  fillHeight?: boolean
  onSaveComment?: (comment: DiffInlineComment) => void
  onDeleteComment?: (lineKey: string) => void
}): JSX.Element {
  const [draftKey, setDraftKey] = useState<string | null>(null)
  const [draftText, setDraftText] = useState('')
  const commentable = Boolean(onSaveComment)

  const { rows, inlineSegments } = useMemo(() => {
    const raw = patchRows(value.diff)
    const parsed = hideGitHeader
      ? raw.filter((row) => !(row.kind === 'meta' && isBoilerplateMeta(row.text)))
      : raw
    const segments = computeInlineLineDiffs(
      parsed.map((row) => ({
        kind: row.kind === 'add' ? 'add' : row.kind === 'remove' ? 'remove' : 'other',
        text: row.kind === 'add' || row.kind === 'remove' ? row.text.slice(1) : row.text
      }))
    )
    return { rows: parsed, inlineSegments: segments }
  }, [value.diff, hideGitHeader])

  const submitComment = (lineKey: string, lineLabel: string): void => {
    const body = draftText.trim()
    if (body && onSaveComment) onSaveComment({ lineKey, lineLabel, body })
    setDraftKey(null)
    setDraftText('')
  }

  return (
    <div className={fillHeight ? 'my-git-diff-wrap is-fill' : 'min-w-0'}>
      {!hideStatsBar && (
        <div className="mb-1.5 flex items-center gap-1.5 font-mono text-my-2xs tabular-nums">
          {value.binary ? (
            <span className="text-my-tertiary">二进制文件，不展示文本差异</span>
          ) : (
            <>
              <span className="rounded-my-full bg-my-success-subtle px-1.5 py-0.5 text-my-success-text">+{value.added}</span>
              <span className="rounded-my-full bg-my-danger-subtle px-1.5 py-0.5 text-my-danger-text">−{value.removed}</span>
            </>
          )}
        </div>
      )}
      {hideStatsBar && value.binary && (
        <p className="mb-2 text-my-xs text-my-tertiary">二进制文件，不展示文本差异</p>
      )}
      {value.truncated && <p className="mb-2 text-my-xs text-my-warning-text" role="status">差异达到读取上限，以下内容不完整。</p>}
      {!value.binary && (rows.length > 0 ? (
        <div className="my-git-diff my-scrollbar" tabIndex={0} role="region" aria-label="文本差异，左侧为原行号，右侧为新行号">
          <div className="my-git-diff-content">
            {rows.map((row, i) => {
              const prefix = row.kind === 'add' || row.kind === 'remove' ? row.text.slice(0, 1) : ''
              const content = prefix ? row.text.slice(1) : row.text
              const segments = inlineSegments[i]
              const canAnnotateRow = commentable && (row.kind === 'add' || row.kind === 'remove' || row.kind === 'context')
              const lineKey = `${row.a ?? ''}:${row.b ?? ''}:${i}`
              const lineLabel = row.b !== null ? `L${row.b}` : row.a !== null ? `原 L${row.a}` : `行 ${i + 1}`
              const existing = comments?.[lineKey]
              const isDraft = draftKey === lineKey
              return (
                <div key={i}>
                  <div className={`my-git-diff-row my-git-diff-${row.kind}${canAnnotateRow ? ' has-action' : ''}`}>
                    <span className="my-git-line-number" aria-label={row.a === null ? undefined : `原行 ${row.a}`}>{row.a}</span>
                    <span className="my-git-line-number" aria-label={row.b === null ? undefined : `新行 ${row.b}`}>{row.b}</span>
                    <code>
                      {prefix}
                      {row.kind === 'add' || row.kind === 'remove' ? (
                        <InlineDiffText segments={segments} fallback={content || ' '} tone={row.kind} />
                      ) : (
                        row.text || ' '
                      )}
                    </code>
                    {canAnnotateRow && (
                      <button
                        type="button"
                        className="my-git-diff-note-trigger"
                        aria-label={`在 ${lineLabel} 添加审阅批注`}
                        title="添加行内审阅批注"
                        onClick={() => {
                          setDraftKey(lineKey)
                          setDraftText(existing?.body ?? '')
                        }}
                      >
                        <MessageSquarePlus size={12} />
                        <span>批注</span>
                      </button>
                    )}
                  </div>
                  {existing && !isDraft && (
                    <div className="my-git-diff-comment">
                      <span className="font-mono text-my-2xs text-my-tertiary">{existing.lineLabel}</span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-my-xs text-my-primary">{existing.body}</span>
                      {onDeleteComment && (
                        <button
                          type="button"
                          aria-label={`删除 ${existing.lineLabel} 批注`}
                          onClick={() => onDeleteComment(lineKey)}
                          className="my-icon-control text-my-icon-tertiary hover:text-my-danger-text"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  )}
                  {isDraft && (
                    <div className="my-git-diff-comment is-editor">
                      {/* eslint-disable-next-line jsx-a11y/no-autofocus */}
                      <input
                        autoFocus
                        value={draftText}
                        onChange={(e) => setDraftText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            submitComment(lineKey, lineLabel)
                          } else if (e.key === 'Escape') {
                            e.preventDefault()
                            e.stopPropagation()
                            setDraftKey(null)
                            setDraftText('')
                          }
                        }}
                        placeholder={`针对 ${lineLabel} 写下修改意见，回车保存…`}
                        className="my-input h-7 flex-1 text-my-xs"
                      />
                      <Button size="sm" variant="ghost" onClick={() => { setDraftKey(null); setDraftText('') }}>取消</Button>
                      <Button size="sm" variant="primary" disabled={!draftText.trim()} onClick={() => submitComment(lineKey, lineLabel)}>保存</Button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      ) : <p className="text-my-sm text-my-tertiary">无文本差异内容（可能仅文件名、权限或类型发生变化）。</p>)}
    </div>
  )
}

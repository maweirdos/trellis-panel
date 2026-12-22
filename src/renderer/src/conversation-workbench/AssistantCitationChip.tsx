import './assistant-citation.css'
import { Popover } from '@base-ui/react/popover'
import { ArrowUpRight, LoaderCircle, Pencil, X } from 'lucide-react'
import { useRef, useState } from 'react'
import { Button } from '@/my/ui'
import { useInteractionActive } from '@/utils/interaction-scope'
import { ASSISTANT_CITATION_MAX_COMMENT_LENGTH } from '@shared/conversation/assistantCitationFields'
import { assistantCitationLabel } from '@shared/conversation/assistantCitationText'
import type { AssistantCitation } from '@shared/conversation/assistantCitations'

export type OpenAssistantCitation = (citation: AssistantCitation) => Promise<boolean>

function CitationExcerpt({ citation }: { readonly citation: AssistantCitation }) {
  return <blockquote dir="auto">{citation.text}</blockquote>
}

export function AssistantCitationCommentEditor({ citation, onSave, onCancel }: {
  readonly citation: AssistantCitation
  readonly onSave: (comment: string) => void
  readonly onCancel: () => void
}) {
  const [comment, setComment] = useState(citation.comment ?? '')
  return <div className="conversation-citation-comment">
    <CitationExcerpt citation={citation} />
    <textarea aria-label="引用备注" placeholder="想补充什么？" autoFocus rows={2} dir="auto" value={comment}
      maxLength={ASSISTANT_CITATION_MAX_COMMENT_LENGTH} onChange={event => setComment(event.target.value)}
      onKeyDown={event => {
        if (event.key !== 'Enter' || !event.ctrlKey || event.nativeEvent.isComposing || event.keyCode === 229) return
        event.preventDefault()
        onSave(comment)
      }} />
    <div className="conversation-citation-popup-actions">
      <Button type="button" size="sm" variant="ghost" onClick={onCancel}>取消</Button>
      <Button type="button" size="sm" onClick={() => onSave(comment)}>保存备注</Button>
    </div>
  </div>
}

export function AssistantCitationChip({ citation, onSave, onRemove, onOpenSource, sent = false }: {
  readonly citation: AssistantCitation
  readonly onSave?: (comment: string) => void
  readonly onRemove?: () => void
  readonly onOpenSource?: OpenAssistantCitation
  readonly sent?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [missing, setMissing] = useState(false)
  const [finding, setFinding] = useState(false)
  const findRequest = useRef<symbol | null>(null)
  const anchor = useRef<HTMLButtonElement>(null)
  const active = useInteractionActive()
  const label = assistantCitationLabel(citation)
  const portalRoot = anchor.current?.closest<HTMLElement>('.my-modal-panel') ?? anchor.current?.closest<HTMLElement>('.my-root')
  const setPopupOpen = (next: boolean): void => {
    if (!next) {
      findRequest.current = null
      setEditing(false)
      setMissing(false)
      setFinding(false)
    }
    setOpen(next)
  }
  const findSource = async (openOnMissing = false): Promise<void> => {
    if (!onOpenSource || findRequest.current) return
    const request = Symbol()
    findRequest.current = request
    setMissing(false)
    setFinding(true)
    const found = await onOpenSource(citation).catch(() => false)
    if (findRequest.current !== request) return
    findRequest.current = null
    setFinding(false)
    if (found) setPopupOpen(false)
    else {
      setMissing(true)
      if (openOnMissing) setOpen(true)
    }
  }

  const showFloatingActions = sent ? Boolean(onOpenSource) : Boolean(onRemove)

  return (
    <div
      className={sent ? 'conversation-quote-block is-sent' : 'conversation-quote-block is-composer'}
      data-open={open ? 'true' : undefined}
    >
      <Popover.Root open={active && open} onOpenChange={setPopupOpen}>
        <Popover.Trigger
          ref={anchor}
          type="button"
          data-assistant-citation-chip="true"
          data-kind="citation"
          className={sent ? 'conversation-response-citation' : 'conversation-citation-chip'}
          aria-label={`查看引用：${label}`}
          onMouseDown={event => { if (!sent) event.preventDefault() }}
        >
          <span className="conversation-quote-content">
            <span className="conversation-quote-text" dir="auto">{citation.text}</span>
            {citation.comment && (
              <span className="conversation-quote-comment" dir="auto">{citation.comment}</span>
            )}
          </span>
        </Popover.Trigger>
        {portalRoot && <Popover.Portal container={portalRoot}>
          <Popover.Positioner side="top" sideOffset={8} align="start" className="conversation-citation-positioner">
            <Popover.Popup aria-label="引用来源" className="conversation-citation-popup">
              {editing && onSave ? <AssistantCitationCommentEditor citation={citation}
                onCancel={() => setEditing(false)} onSave={comment => { onSave(comment); setEditing(false) }} />
                : <>
                  <CitationExcerpt citation={citation} />
                  {citation.comment && <p dir="auto" className="conversation-citation-note">{citation.comment}</p>}
                  {(onOpenSource || onSave || onRemove) && <div className="conversation-citation-popup-actions">
                    {onSave && <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(true)}>
                      <Pencil size={13} aria-hidden="true" />{citation.comment ? '编辑备注' : '添加备注'}
                    </Button>}
                    {onOpenSource && <Button type="button" size="sm" variant="ghost" aria-disabled={finding} aria-busy={finding}
                      onClick={() => void findSource()}><ArrowUpRight size={13} aria-hidden="true" />
                      {finding ? '正在查找原文…' : '查看原文'}
                    </Button>}
                    {onRemove && <Button type="button" size="sm" variant="ghost" onClick={() => {
                      setPopupOpen(false)
                      onRemove()
                    }}>
                      <X size={13} aria-hidden="true" />移除
                    </Button>}
                  </div>}
                  {missing && <p className="my-item-description" role="status">找不到可访问的原文。</p>}
                </>}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>}
      </Popover.Root>
      {showFloatingActions && (
        <span className="conversation-quote-actions">
          {sent && onOpenSource && (
            <button
              type="button"
              className="conversation-quote-action-btn"
              title="查看原文"
              aria-label="查看原文"
              disabled={finding}
              onClick={event => {
                event.stopPropagation()
                void findSource(true)
              }}
            >
              {finding
                ? <LoaderCircle size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                : <ArrowUpRight size={13} aria-hidden="true" />}
            </button>
          )}
          {!sent && onRemove && (
            <button
              type="button"
              className="conversation-quote-action-btn"
              title="移除引用"
              aria-label="移除引用"
              onMouseDown={event => event.preventDefault()}
              onClick={event => {
                event.stopPropagation()
                onRemove()
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </span>
      )}
    </div>
  )
}

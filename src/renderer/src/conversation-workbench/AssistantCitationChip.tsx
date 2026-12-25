import './assistant-citation.css'
import { ArrowUpRight, LoaderCircle, Quote, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { assistantCitationLabel } from '@shared/conversation/assistantCitationText'
import type { AssistantCitation } from '@shared/conversation/assistantCitations'

export type OpenAssistantCitation = (citation: AssistantCitation) => Promise<boolean>

export function formatCompactQuoteText(text: string): string {
  return text
    .split(/\r?\n/u)
    .map(line => line.replace(/[ \t]+/gu, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

export function AssistantCitationChip({ citation, onRemove, onOpenSource, sent = false }: {
  readonly citation: AssistantCitation
  readonly onRemove?: () => void
  readonly onOpenSource?: OpenAssistantCitation
  readonly sent?: boolean
}) {
  const [missing, setMissing] = useState(false)
  const [finding, setFinding] = useState(false)
  const findRequest = useRef<symbol | null>(null)
  const label = assistantCitationLabel(citation)
  const previewText = formatCompactQuoteText(citation.text) || citation.text.trim()

  useEffect(() => () => {
    findRequest.current = null
  }, [])

  const findSource = async (): Promise<void> => {
    if (!onOpenSource || findRequest.current) return
    const request = Symbol()
    findRequest.current = request
    setMissing(false)
    setFinding(true)
    const found = await onOpenSource(citation).catch(() => false)
    if (findRequest.current !== request) return
    findRequest.current = null
    setFinding(false)
    if (!found) setMissing(true)
  }

  if (!sent) {
    return (
      <div
        className="conversation-quote-block is-composer"
        data-assistant-citation-chip="true"
        data-kind="citation"
      >
        <Quote size={12} className="conversation-quote-icon" aria-hidden="true" />
        <span className="conversation-quote-content">
          <span className="conversation-quote-text" dir="auto">{previewText}</span>
          {citation.comment && (
            <span className="conversation-quote-comment" dir="auto">{citation.comment}</span>
          )}
        </span>
        {onRemove && (
          <button
            type="button"
            className="conversation-quote-action-btn"
            title="移除引用"
            aria-label={`移除引用：${label}`}
            onMouseDown={event => event.preventDefault()}
            onClick={event => {
              event.stopPropagation()
              onRemove()
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="conversation-quote-block is-sent">
      {onOpenSource ? (
        <button
          type="button"
          data-assistant-citation-chip="true"
          data-kind="citation"
          className="conversation-response-citation"
          title="查看原文"
          aria-label={`查看原文：${label}`}
          aria-busy={finding || undefined}
          disabled={finding}
          onClick={() => void findSource()}
        >
          <Quote size={12} className="conversation-quote-icon" aria-hidden="true" />
          <span className="conversation-quote-content">
            <span className="conversation-quote-text" dir="auto">{previewText}</span>
            {citation.comment && (
              <span className="conversation-quote-comment" dir="auto">{citation.comment}</span>
            )}
          </span>
          <span className="conversation-quote-jump" aria-hidden="true">
            {finding
              ? <LoaderCircle size={12} className="animate-spin motion-reduce:animate-none" />
              : <ArrowUpRight size={12} />}
          </span>
        </button>
      ) : (
        <div
          data-assistant-citation-chip="true"
          data-kind="citation"
          className="conversation-quote-static"
        >
          <Quote size={12} className="conversation-quote-icon" aria-hidden="true" />
          <span className="conversation-quote-content">
            <span className="conversation-quote-text" dir="auto">{previewText}</span>
            {citation.comment && (
              <span className="conversation-quote-comment" dir="auto">{citation.comment}</span>
            )}
          </span>
        </div>
      )}
      {missing && (
        <p className="conversation-quote-missing" role="status">找不到可访问的原文。</p>
      )}
    </div>
  )
}

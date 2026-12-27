import { clsx } from 'clsx'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { useLayoutEffect, useId, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import { MOTION_EXIT_MS, usePresence } from '@/my/motion'
import { Tooltip } from '@/my/ui'
import { useEscLayer } from '@/utils/use-esc-layer'

export interface TerminalFindOptions {
  readonly caseSensitive: boolean
  readonly regex: boolean
  readonly wholeWord: boolean
}

export interface TerminalFindBarProps {
  readonly open: boolean
  readonly query: string
  readonly matchIndex: number
  readonly matchCount: number
  readonly options: TerminalFindOptions
  readonly onQueryChange: (query: string) => void
  readonly onOptionsChange: (patch: Partial<TerminalFindOptions>) => void
  readonly onNext: () => void
  readonly onPrev: () => void
  readonly onClose: () => void
}

/**
 * Floating inline search bar for the active terminal pane (Ctrl+F).
 * Uses `usePresence` for 160ms spring enter / 130ms exit, registers an `overlay`
 * Escape layer so Esc closes search before reaching the PTY, and guards CJK IME.
 */
export function TerminalFindBar({
  open,
  query,
  matchIndex,
  matchCount,
  options,
  onQueryChange,
  onOptionsChange,
  onNext,
  onPrev,
  onClose,
}: TerminalFindBarProps): JSX.Element | null {
  const presence = usePresence(open, MOTION_EXIT_MS)
  const escId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const composingRef = useRef(false)
  const [noMatchAttempt, setNoMatchAttempt] = useState(0)

  useEscLayer(open, {
    kind: 'overlay',
    id: `terminal-find-${escId}`,
    onClose,
  })

  useLayoutEffect(() => {
    composingRef.current = false
    if (!open || !presence.mounted) return
    inputRef.current?.focus({ preventScroll: true })
    inputRef.current?.select()
  }, [open, presence.mounted])

  useLayoutEffect(() => {
    setNoMatchAttempt(0)
  }, [open, query, matchCount, options.caseSensitive, options.regex, options.wholeWord])

  if (!presence.mounted) return null

  const trimmed = query.trim()
  const hasQuery = trimmed.length > 0
  const noMatches = hasQuery && matchCount === 0
  const counterText = hasQuery
    ? (matchCount > 0 && matchIndex >= 0 ? `${matchIndex + 1} / ${matchCount}` : `0 / ${matchCount}`)
    : ''

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === 'Escape') event.stopPropagation()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      if (noMatches) {
        if (!event.repeat) setNoMatchAttempt(value => value + 1)
        return
      }
      if (event.shiftKey) onPrev()
      else onNext()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
  }

  return (
    <div
      role="search"
      aria-label="在终端中查找"
      data-state={presence.state}
      ref={element => { element?.toggleAttribute('inert', !open) }}
      aria-hidden={!open || undefined}
      data-terminal-find-bar="true"
      className="my-terminal-find-bar"
    >
      <Search size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
      <input
        ref={inputRef}
        type="search"
        value={query}
        placeholder="查找…"
        aria-label="在终端中查找"
        data-focus-ring="none"
        className="my-terminal-find-input my-focus-none"
        onCompositionStart={() => { composingRef.current = true }}
        onCompositionEnd={() => { composingRef.current = false }}
        onKeyDown={handleKeyDown}
        onChange={(event) => onQueryChange(event.target.value.slice(0, 200))}
      />
      {counterText && (
        <span
          key={noMatchAttempt}
          className={clsx('my-terminal-find-counter', noMatches && noMatchAttempt > 0 && 'my-shake')}
          data-empty={noMatches ? 'true' : undefined}
          aria-live="polite"
        >
          {counterText}
        </span>
      )}
      <Tooltip label="区分大小写">
        <button
          type="button"
          className="my-icon-control my-terminal-find-toggle"
          aria-label="区分大小写"
          aria-pressed={options.caseSensitive}
          onClick={() => onOptionsChange({ caseSensitive: !options.caseSensitive })}
        >
          Aa
        </button>
      </Tooltip>
      <Tooltip label="正则表达式">
        <button
          type="button"
          className="my-icon-control my-terminal-find-toggle"
          aria-label="正则表达式"
          aria-pressed={options.regex}
          onClick={() => onOptionsChange({ regex: !options.regex })}
        >
          .*
        </button>
      </Tooltip>
      <Tooltip label="全词匹配">
        <button
          type="button"
          className="my-icon-control my-terminal-find-toggle"
          aria-label="全词匹配"
          aria-pressed={options.wholeWord}
          onClick={() => onOptionsChange({ wholeWord: !options.wholeWord })}
        >
          W
        </button>
      </Tooltip>
      <span className="my-toolbar-divider" aria-hidden="true" />
      <Tooltip label="上一个匹配 (Shift+Enter)">
        <button
          type="button"
          className="my-icon-control my-terminal-find-toggle"
          aria-label="上一个匹配"
          disabled={!hasQuery || matchCount === 0}
          onClick={onPrev}
        >
          <ChevronUp size={13} aria-hidden="true" />
        </button>
      </Tooltip>
      <Tooltip label="下一个匹配 (Enter)">
        <button
          type="button"
          className="my-icon-control my-terminal-find-toggle"
          aria-label="下一个匹配"
          disabled={!hasQuery || matchCount === 0}
          onClick={onNext}
        >
          <ChevronDown size={13} aria-hidden="true" />
        </button>
      </Tooltip>
      <Tooltip label="关闭查找 (Esc)">
        <button
          type="button"
          className="my-icon-control my-terminal-find-toggle"
          aria-label="关闭查找"
          onClick={onClose}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  )
}

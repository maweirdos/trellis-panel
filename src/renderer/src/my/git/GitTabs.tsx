import { clsx } from 'clsx'
import { useLayoutEffect, useRef, useState, type CSSProperties, type JSX, type KeyboardEvent as ReactKeyboardEvent } from 'react'

export type GitTab = 'workspace' | 'history'

const LABEL: Record<GitTab, string> = { workspace: '改动', history: '历史' }
const TABS: readonly GitTab[] = ['workspace', 'history']

/** The two sides of a repository: what is being worked on, and what was committed. */
export function GitTabs({ active, counts, onChange, onWarm }: {
  readonly active: GitTab
  readonly counts: Readonly<Partial<Record<GitTab, number | null>>>
  readonly onChange: (next: GitTab) => void
  /** The pointer or focus reached a tab that is not open. */
  readonly onWarm?: (tab: GitTab) => void
}): JSX.Element {
  const trackRef = useRef<HTMLDivElement>(null)
  const previous = useRef(active)
  const [pill, setPill] = useState({ x: 0, w: 0, ready: false, instant: true })

  useLayoutEffect(() => {
    const track = trackRef.current
    // The control that switched the tab may be gone with the page it was on; focus then goes to the tab.
    if (active !== previous.current && document.activeElement === document.body && track && !track.closest('[hidden], [inert]')) {
      track.querySelector<HTMLElement>('[aria-selected="true"]')?.focus({ preventScroll: true })
    }
    previous.current = active
  }, [active])

  useLayoutEffect(() => {
    const track = trackRef.current
    if (!track) return
    const sync = (resized: boolean): void => {
      const selected = track.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      if (!selected) return
      const { offsetLeft: x, offsetWidth: w } = selected
      setPill(prev => (prev.ready && prev.x === x && prev.w === w ? prev : { x, w, ready: true, instant: resized || !prev.ready }))
    }
    sync(false)
    const observer = new ResizeObserver(() => sync(true))
    observer.observe(track)
    for (const tab of track.querySelectorAll('[role="tab"]')) observer.observe(tab)
    return () => observer.disconnect()
  }, [active])

  const walk = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next = event.key === 'Home' ? TABS[0] : event.key === 'End' ? TABS[1] : TABS[1 - TABS.indexOf(active)]
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[TABS.indexOf(next)].focus({ preventScroll: true })
    onChange(next)
  }

  return (
    <div ref={trackRef} className="my-tabs-track my-git-view-tabs" role="tablist" aria-label="Git" onKeyDown={walk}>
      <span
        className="my-tabs-indicator" data-ready={pill.ready || undefined} data-instant={pill.instant || undefined}
        style={{ '--my-tab-x': `${pill.x}px`, '--my-tab-w': `${pill.w}px` } as CSSProperties} aria-hidden="true"
      />
      {TABS.map(tab => {
        const count = counts[tab]
        const warm = (): void => { if (tab !== active) onWarm?.(tab) }
        return (
          <button
            key={tab} type="button" role="tab" aria-selected={active === tab} tabIndex={active === tab ? 0 : -1}
            className={clsx('my-control my-control-sm my-git-view-tab', active === tab && 'is-active')}
            onPointerEnter={warm} onFocus={warm} onClick={() => onChange(tab)}
          >
            <span>{LABEL[tab]}</span>
            {Boolean(count) && <span className="my-git-tab-count tabular-nums">{count!.toLocaleString()}</span>}
          </button>
        )
      })}
    </div>
  )
}

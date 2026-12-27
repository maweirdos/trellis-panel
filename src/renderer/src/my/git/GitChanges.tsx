import { useLayoutEffect, useRef, useState, type JSX } from 'react'
import { GitFileDiff } from './GitDiff'
import type { GitProps } from './GitParts'
import { GitWork } from './GitWork'

const SPLIT_FROM = 720

/** The changes page of a repository: the work on the left, the chosen file beside it when there is room. */
export function GitChanges({ view, entry, actions, onOpenHistory }: GitProps & { readonly onOpenHistory: (commit?: string) => void }): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const [wide, setWide] = useState(true)
  const [path, setPath] = useState<string | null>(null)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const measure = (): void => setWide(node.clientWidth >= SPLIT_FROM)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const file = view.files.find(item => item.path === path) ?? view.chosen[0] ?? view.files[0]
  const split = wide && Boolean(file)
  return (
    <div ref={ref} className="cwr-split" data-split={split || undefined}>
      <div className="cwr-split-work">
        <GitWork view={view} entry={entry} actions={actions} beside={wide ? { path: file?.path ?? null, onOpen: setPath } : null} onOpenHistory={onOpenHistory} />
      </div>
      {split && (
        <div key={file.path} className="cwr-split-diff my-scrollbar">
          <GitFileDiff file={file} revision={view.snapshot?.revision ?? ''} read={actions.readDiff} header />
        </div>
      )}
    </div>
  )
}

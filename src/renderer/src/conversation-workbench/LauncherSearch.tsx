import { ExternalLink, FileCode, Search, X } from 'lucide-react'
import { useEffect, useId, useState, type JSX, type KeyboardEvent, type ReactNode } from 'react'
import { api } from '@/api'
import { conversationError } from './conversation-error'
import { splitDisplayFilePath } from './turnChangedFiles'

const TYPING_MS = 120

function addressOf(text: string): string | null {
  if (!/^https?:\/\/\S+$/i.test(text)) return null
  return URL.canParse(text) ? text : null
}

/** Finds a file by name and opens it; an address opens in the browser. `children` gives way to the results. */
export function LauncherSearch({ search, onOpenFile, children }: {
  readonly search: (query: string) => Promise<readonly string[]>
  readonly onOpenFile: (path: string) => void
  readonly children: ReactNode
}): JSX.Element {
  const id = useId()
  const [text, setText] = useState('')
  const [found, setFound] = useState<{ readonly query: string; readonly paths: readonly string[]; readonly error?: string } | null>(null)
  const [at, setAt] = useState(0)
  const query = text.trim()
  const address = addressOf(query)

  useEffect(() => {
    setAt(0)
    if (!query || address) { setFound(null); return }
    let current = true
    const timer = window.setTimeout(() => {
      search(query).then(
        paths => { if (current) setFound({ query, paths }) },
        (error: unknown) => { if (current) setFound({ query, paths: [], error: conversationError(error) }) },
      )
    }, TYPING_MS)
    return () => { current = false; window.clearTimeout(timer) }
  }, [address, query, search])

  const rows = address ? [address] : found?.paths ?? []
  const open = (value: string): void => { if (address) void api.openExternal?.(value); else onOpenFile(value) }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape' && text) { event.preventDefault(); event.stopPropagation(); setText(''); return }
    if (rows.length === 0) return
    if (event.key === 'Enter') { event.preventDefault(); open(rows[at] ?? rows[0]); return }
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (!step) return
    event.preventDefault()
    const next = (at + step + rows.length) % rows.length
    setAt(next)
    document.getElementById(`${id}-${next}`)?.scrollIntoView({ block: 'nearest' })
  }

  return (
    <>
      <label className="cwl-search">
        <Search size={16} aria-hidden="true" />
        <input
          type="text" role="combobox" data-focus-ring="none" value={text} placeholder="搜索文件或输入网址" aria-label="搜索文件或输入网址" aria-autocomplete="list"
          aria-expanded={rows.length > 0} aria-controls={`${id}-list`} aria-activedescendant={rows.length > 0 ? `${id}-${at}` : undefined}
          onChange={event => setText(event.target.value)} onKeyDown={onKeyDown}
        />
        {text && <button type="button" className="my-icon-control" aria-label="清除" onClick={() => setText('')}><X size={13} aria-hidden="true" /></button>}
      </label>
      {!query ? children : (
        <div className="cwl-results my-scrollbar" id={`${id}-list`} role="listbox" aria-label="搜索结果" aria-busy={!address && found?.query !== query}>
          {rows.map((value, index) => {
            const { fileName, compactDirectory } = splitDisplayFilePath(value)
            return (
              <button
                key={value} id={`${id}-${index}`} type="button" role="option" tabIndex={-1} aria-selected={index === at} className="cwl-result" title={value}
                onPointerMove={() => setAt(index)} onClick={() => open(value)}
              >
                {address ? <ExternalLink size={14} aria-hidden="true" /> : <FileCode size={14} aria-hidden="true" />}
                <span className="truncate">{address ?? fileName}</span>
                {!address && <small className="truncate">{compactDirectory}</small>}
              </button>
            )
          })}
          {found && rows.length === 0 && <p className="cwl-none" role={found.error ? 'alert' : 'status'}>{found.error ?? '没有匹配的文件'}</p>}
        </div>
      )}
    </>
  )
}

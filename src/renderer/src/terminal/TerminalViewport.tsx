import '@xterm/xterm/css/xterm.css'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search'
import { SerializeAddon } from '@xterm/addon-serialize'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal } from '@xterm/xterm'
import { useEffect, useRef, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { prefersReducedMotion } from '@/my/motion'
import { isAutomatedTerminalInput, TERMINAL_MIN_COLS, TERMINAL_MIN_ROWS } from '@shared/terminal'
import { createTerminalFileLinkProvider, type TerminalFileLinkHit } from './file-link-provider'
import {
  formatTerminalQuoteBlock,
  registerTerminalViewportHandle,
  subscribeTerminalSessionData,
  unregisterTerminalViewportHandle,
  useTerminalStore,
  type TerminalPaneModel,
} from './store'
import {
  findThemeRoot,
  observeTerminalAppearance,
  resolveTerminalAppearance,
  type ResolvedSearchDecorations,
} from './theme'
import { terminalWebglPool } from './webgl-pool'
import { TerminalWriteBatcher } from './write-batcher'

const RESIZE_DEBOUNCE_MS = 60
const MAX_QUOTE_LINES = 80
const MAX_QUOTE_CHARS = 8_000
let nextClientAttachRevision = 0

function resolveLinkPath(rawPath: string, cwd: string): string {
  if (/^[a-zA-Z]:[\\/]/u.test(rawPath) || rawPath.startsWith('\\\\') || rawPath.startsWith('/')) {
    return rawPath
  }
  const base = cwd.replace(/[\\/]+$/u, '')
  if (!base) return rawPath
  const normalizedRel = rawPath.replace(/^\.[\\/]/u, '')
  const sep = base.includes('\\') ? '\\' : '/'
  return `${base}${sep}${normalizedRel.replace(/[\\/]/gu, sep)}`
}

function readRecentOutput(terminal: Terminal): string {
  const buffer = terminal.buffer.active
  const total = buffer.length
  const start = Math.max(0, total - MAX_QUOTE_LINES)
  const lines: string[] = []
  for (let i = start; i < total; i += 1) {
    const line = buffer.getLine(i)
    if (!line) continue
    lines.push(line.translateToString(true))
  }
  while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop()
  const joined = lines.join('\n')
  return joined.length > MAX_QUOTE_CHARS ? joined.slice(-MAX_QUOTE_CHARS) : joined
}

export interface TerminalViewportProps {
  readonly pane: TerminalPaneModel
  readonly visible: boolean
  readonly focused: boolean
  readonly onFocus: () => void
  readonly onDimensions?: (cols: number, rows: number) => void
}

export function TerminalViewport({
  pane,
  visible,
  focused,
  onFocus,
  onDimensions,
}: TerminalViewportProps): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const searchAddonRef = useRef<SearchAddon | null>(null)
  const searchDecorationsRef = useRef<ResolvedSearchDecorations | null>(null)
  const sessionIdRef = useRef<string | null>(pane.sessionId)
  const paneRef = useRef<TerminalPaneModel>(pane)
  const visibleRef = useRef(visible)
  const focusedRef = useRef(focused)
  const onFocusRef = useRef(onFocus)
  const onDimensionsRef = useRef(onDimensions)
  const resizeTimerRef = useRef<number | null>(null)
  const lastSentSizeRef = useRef<{ cols: number; rows: number } | null>(null)
  const fittedRef = useRef(false)
  const attachedRef = useRef(false)

  sessionIdRef.current = pane.sessionId
  paneRef.current = pane
  visibleRef.current = visible
  focusedRef.current = focused
  onFocusRef.current = onFocus
  onDimensionsRef.current = onDimensions

  // Mount xterm.js instance once per pane lifecycle; keep warm across hide/reopen.
  useEffect(() => {
    const container = hostRef.current
    if (!container) return

    const themeRoot = findThemeRoot(container)
    const initialAppearance = resolveTerminalAppearance(themeRoot)
    searchDecorationsRef.current = initialAppearance.search

    const terminal = new Terminal({
      allowProposedApi: true,
      cursorBlink: !prefersReducedMotion(),
      cursorStyle: 'bar',
      cursorInactiveStyle: 'outline',
      customGlyphs: true,
      rescaleOverlappingGlyphs: true,
      minimumContrastRatio: 4.5,
      scrollback: 5000,
      smoothScrollDuration: 0,
      fontFamily: initialAppearance.typography.fontFamily,
      fontSize: initialAppearance.typography.fontSize,
      lineHeight: initialAppearance.typography.lineHeight,
      fontWeight: initialAppearance.typography.fontWeight,
      fontWeightBold: initialAppearance.typography.fontWeightBold,
      letterSpacing: initialAppearance.typography.letterSpacing,
      theme: initialAppearance.theme,
    })

    const fitAddon = new FitAddon()
    const searchAddon = new SearchAddon()
    const serializeAddon = new SerializeAddon()
    const unicode11Addon = new Unicode11Addon()
    const webLinksAddon = new WebLinksAddon((_event, uri) => {
      if (hasIpc && typeof api.openExternal === 'function') {
        void api.openExternal(uri).catch(() => undefined)
      } else {
        window.open(uri, '_blank', 'noopener,noreferrer')
      }
    })

    terminal.loadAddon(fitAddon)
    terminal.loadAddon(searchAddon)
    terminal.loadAddon(serializeAddon)
    terminal.loadAddon(unicode11Addon)
    terminal.loadAddon(webLinksAddon)
    try {
      terminal.unicode.activeVersion = '11'
    } catch {
      // Keep default unicode version if addon version activation is unsupported.
    }

    const fileLinkDisposable = terminal.registerLinkProvider(
      createTerminalFileLinkProvider(terminal, (hit: TerminalFileLinkHit) => {
        const resolvedPath = resolveLinkPath(hit.rawPath, paneRef.current.cwd)
        if (hasIpc && typeof api.openInEditor === 'function') {
          void api.openInEditor(resolvedPath).catch(() => undefined)
        }
      }),
    )

    terminal.open(container)
    terminalRef.current = terminal
    fitAddonRef.current = fitAddon
    searchAddonRef.current = searchAddon

    const commitFitAndResize = (immediate = false): void => {
      if (!visibleRef.current) return
      const rect = container.getBoundingClientRect()
      if (rect.width < 24 || rect.height < 24) return
      try {
        fitAddon.fit()
      } catch {
        return
      }
      const cols = terminal.cols
      const rows = terminal.rows
      if (cols < TERMINAL_MIN_COLS || rows < TERMINAL_MIN_ROWS) return
      fittedRef.current = true
      onDimensionsRef.current?.(cols, rows)
      useTerminalStore.getState().updatePaneDimensions(pane.paneId, cols, rows)

      // Never send resize before attach() finishes replaying snapshot; prevents Windows ConPTY
      // from emitting stale-row redraws that scroll the prompt off the top of shorter bottom docks.
      if (!attachedRef.current) return

      const sendResize = (): void => {
        const activeSessionId = sessionIdRef.current
        if (!activeSessionId || !hasIpc || !api.terminal || !fittedRef.current) return
        const prev = lastSentSizeRef.current
        if (prev && prev.cols === cols && prev.rows === rows) return
        lastSentSizeRef.current = { cols, rows }
        void api.terminal.resize({ sessionId: activeSessionId, cols, rows }).catch(() => undefined)
      }

      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current)
        resizeTimerRef.current = null
      }
      if (immediate) sendResize()
      else {
        resizeTimerRef.current = window.setTimeout(() => {
          resizeTimerRef.current = null
          sendResize()
        }, RESIZE_DEBOUNCE_MS)
      }
    }

    const dataDisposable = terminal.onData((data) => {
      const activeSessionId = sessionIdRef.current
      if (!activeSessionId || !hasIpc || !api.terminal) return
      if (!isAutomatedTerminalInput(data)) {
        useTerminalStore.getState().markPaneUserActivity(pane.paneId)
      }
      void api.terminal.write({ sessionId: activeSessionId, data }).catch(() => undefined)
    })

    const resultsDisposable = searchAddon.onDidChangeResults((event) => {
      if (!focusedRef.current) return
      useTerminalStore.getState().updateSearch({
        matchIndex: event.resultIndex,
        matchCount: event.resultCount,
      })
    })

    const selectionDisposable = terminal.onSelectionChange(() => {
      if (!focusedRef.current) return
      useTerminalStore.getState().setSelectionText(pane.paneId, terminal.getSelection())
    })

    const buildSearchOptions = (
      opts: { caseSensitive: boolean; regex: boolean; wholeWord: boolean },
    ): ISearchOptions => ({
      caseSensitive: opts.caseSensitive,
      regex: opts.regex,
      wholeWord: opts.wholeWord,
      decorations: searchDecorationsRef.current ?? undefined,
    })

    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true
      const mod = event.ctrlKey || event.metaKey
      const key = event.key.toLowerCase()

      // Global toggle shortcut Ctrl+`: let window listener handle dock toggle.
      if (mod && !event.altKey && (event.code === 'Backquote' || event.key === '`')) {
        return false
      }

      // Terminal-first Escape: close inline find bar if open, otherwise keep \x1b inside PTY
      // without bubbling into global dispatchEscKey() and dismissing background workspace panels.
      if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (useTerminalStore.getState().findOpen) {
          event.preventDefault()
          event.stopPropagation()
          useTerminalStore.getState().setFindOpen(false)
          return false
        }
        if (!document.querySelector('[aria-modal="true"], .my-menu')) {
          event.stopPropagation()
        }
        return true
      }

      // Ctrl+F -> open inline TerminalFindBar.
      if (mod && !event.shiftKey && !event.altKey && key === 'f') {
        event.preventDefault()
        useTerminalStore.getState().setFindOpen(true)
        return false
      }

      // Ctrl+Shift+L -> quote selection or recent output into active conversation composer.
      if (mod && event.shiftKey && !event.altKey && key === 'l') {
        event.preventDefault()
        const bridge = useTerminalStore.getState().activeComposerBridge
        if (bridge) {
          const selection = terminal.getSelection()
          const raw = selection || readRecentOutput(terminal)
          const formatted = formatTerminalQuoteBlock(raw, paneRef.current)
          if (formatted) bridge.insertQuote(formatted, { focusComposer: true })
        }
        return false
      }

      // Ctrl+Shift+5 -> split pane horizontally.
      if (mod && event.shiftKey && !event.altKey && (event.code === 'Digit5' || event.key === '%')) {
        event.preventDefault()
        void useTerminalStore.getState().splitPane(pane.paneId, 'horizontal')
        return false
      }

      // Smart Ctrl+C: copy when selection exists; otherwise pass SIGINT (\x03) to PTY.
      if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && key === 'c') {
        if (terminal.hasSelection()) {
          const selected = terminal.getSelection()
          if (selected) void navigator.clipboard.writeText(selected).catch(() => undefined)
          terminal.clearSelection()
          event.preventDefault()
          return false
        }
        return true
      }

      // Ctrl+Shift+C -> always copy selection.
      if (mod && event.shiftKey && !event.altKey && key === 'c') {
        const selected = terminal.getSelection()
        if (selected) void navigator.clipboard.writeText(selected).catch(() => undefined)
        event.preventDefault()
        return false
      }

      // Ctrl+V / Ctrl+Shift+V -> paste text cleanly via xterm paste().
      if (mod && !event.altKey && key === 'v') {
        event.preventDefault()
        void navigator.clipboard.readText().then((text) => {
          if (text) terminal.paste(text)
        }).catch(() => undefined)
        return false
      }

      return true
    })

    const stopAppearanceObserver = observeTerminalAppearance(themeRoot, (next) => {
      searchDecorationsRef.current = next.search
      terminal.options.theme = next.theme
      terminal.options.fontFamily = next.typography.fontFamily
      terminal.options.fontSize = next.typography.fontSize
      terminal.options.lineHeight = next.typography.lineHeight
      terminal.options.cursorBlink = !prefersReducedMotion()
      terminalWebglPool.clearTextureAtlas(pane.paneId, terminal)
      commitFitAndResize(false)
    })

    const resizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => commitFitAndResize(false))
      : null
    resizeObserver?.observe(container)

    const viewportHandle = {
      focus: () => {
        terminal.focus()
        terminalWebglPool.touch(pane.paneId, terminal)
      },
      fit: () => commitFitAndResize(true),
      clear: () => {
        terminal.clear()
      },
      getSelection: () => terminal.getSelection(),
      getQuotePayload: () => {
        const selection = terminal.getSelection()
        if (selection.trim()) return { text: selection, fromSelection: true }
        return { text: readRecentOutput(terminal), fromSelection: false }
      },
      findNext: (query: string, opts: { caseSensitive: boolean; regex: boolean; wholeWord: boolean }) => {
        if (!query.trim()) {
          searchAddon.clearDecorations()
          return false
        }
        return searchAddon.findNext(query, buildSearchOptions(opts))
      },
      findPrevious: (query: string, opts: { caseSensitive: boolean; regex: boolean; wholeWord: boolean }) => {
        if (!query.trim()) {
          searchAddon.clearDecorations()
          return false
        }
        return searchAddon.findPrevious(query, buildSearchOptions(opts))
      },
      clearSearch: () => {
        searchAddon.clearDecorations()
        terminal.clearSelection()
      },
    }
    registerTerminalViewportHandle(pane.paneId, viewportHandle)

    if (visibleRef.current) {
      terminalWebglPool.acquire(pane.paneId, terminal)
      commitFitAndResize(false)
      window.requestAnimationFrame(() => commitFitAndResize(true))
    }

    return () => {
      unregisterTerminalViewportHandle(pane.paneId, viewportHandle)
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current)
        resizeTimerRef.current = null
      }
      resizeObserver?.disconnect()
      stopAppearanceObserver()
      dataDisposable.dispose()
      resultsDisposable.dispose()
      selectionDisposable.dispose()
      fileLinkDisposable.dispose()
      terminalWebglPool.release(pane.paneId, terminal)
      terminal.dispose()
      terminalRef.current = null
      fitAddonRef.current = null
      searchAddonRef.current = null
      fittedRef.current = false
      attachedRef.current = false
    }
  }, [pane.paneId])

  // Manage WebGL pool ownership and fit whenever pane visibility flips (tab switch / dock hide).
  useEffect(() => {
    const terminal = terminalRef.current
    const fitAddon = fitAddonRef.current
    const container = hostRef.current
    if (!terminal || !fitAddon || !container) return

    if (!visible) {
      terminalWebglPool.release(pane.paneId, terminal)
      return
    }

    terminalWebglPool.acquire(pane.paneId, terminal)
    const frame = window.requestAnimationFrame(() => {
      const rect = container.getBoundingClientRect()
      if (rect.width < 24 || rect.height < 24) return
      try {
        fitAddon.fit()
      } catch {
        return
      }
      const cols = terminal.cols
      const rows = terminal.rows
      if (cols >= TERMINAL_MIN_COLS && rows >= TERMINAL_MIN_ROWS) {
        fittedRef.current = true
        useTerminalStore.getState().updatePaneDimensions(pane.paneId, cols, rows)
        const activeSessionId = sessionIdRef.current
        if (attachedRef.current && activeSessionId && hasIpc && api.terminal) {
          const prev = lastSentSizeRef.current
          if (!prev || prev.cols !== cols || prev.rows !== rows) {
            lastSentSizeRef.current = { cols, rows }
            void api.terminal.resize({ sessionId: activeSessionId, cols, rows }).catch(() => undefined)
          }
        }
      }
      if (focusedRef.current) terminal.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [pane.paneId, visible])

  // Attach to PTY session, replay snapshot cleanly, and stream coalesced chunks with ACK flow control.
  useEffect(() => {
    const sessionId = pane.sessionId
    const terminal = terminalRef.current
    if (!sessionId || !terminal || !hasIpc || !api.terminal) return

    let disposed = false
    let replayed = false
    let replaySeq = 0
    let authoritativeRevision: number | null = null
    attachedRef.current = false
    lastSentSizeRef.current = null
    const bufferedBeforeAttach: Array<{
      readonly data: string
      readonly seq: number
      readonly byteLength: number
      readonly attachRevision?: number
    }> = []

    const batcher = new TerminalWriteBatcher({
      write: (payload, onDone) => {
        if (disposed) return
        terminal.write(payload, onDone)
      },
      onAck: (bytes) => {
        if (disposed || !hasIpc || !api.terminal) return
        void api.terminal.ack({ sessionId, bytes }).catch(() => undefined)
      },
    })
    const batchRevision = batcher.beginRevision()
    const requestedRevision = ++nextClientAttachRevision

    const unsubscribeData = subscribeTerminalSessionData(sessionId, (event) => {
      if (disposed) return
      if (!replayed) {
        bufferedBeforeAttach.push({
          data: event.data,
          seq: event.seq,
          byteLength: event.byteLength,
          attachRevision: event.attachRevision,
        })
        return
      }
      if (authoritativeRevision !== null && event.attachRevision !== undefined && event.attachRevision !== authoritativeRevision) {
        return
      }
      if (event.seq <= replaySeq) return
      replaySeq = event.seq
      batcher.enqueue(event.data, event.byteLength, batchRevision)
    })

    void api.terminal.attach({ sessionId, attachRevision: requestedRevision }).then((result) => {
      if (disposed) {
        if (result.ok && hasIpc && api.terminal) {
          void api.terminal.detach({ sessionId, attachRevision: result.data.attachRevision }).catch(() => undefined)
        }
        return
      }
      if (!result.ok) {
        replayed = true
        return
      }
      authoritativeRevision = result.data.attachRevision
      replaySeq = result.data.seq

      // Fit to real container dimensions BEFORE replaying snapshot and resizing ConPTY
      // so Windows ConPTY redraws match the actual viewport row count without scrolling prompt off-screen.
      const container = hostRef.current
      const fitAddon = fitAddonRef.current
      if (visibleRef.current && container && fitAddon) {
        const rect = container.getBoundingClientRect()
        if (rect.width >= 24 && rect.height >= 24) {
          try {
            fitAddon.fit()
            if (terminal.cols >= TERMINAL_MIN_COLS && terminal.rows >= TERMINAL_MIN_ROWS) {
              fittedRef.current = true
              useTerminalStore.getState().updatePaneDimensions(pane.paneId, terminal.cols, terminal.rows)
            }
          } catch {
            // Keep existing fitted state if transient layout error occurs.
          }
        }
      }

      const finishAttach = (): void => {
        if (disposed) return
        replayed = true
        attachedRef.current = true
        for (const item of bufferedBeforeAttach) {
          if (item.attachRevision !== undefined && item.attachRevision !== authoritativeRevision) continue
          if (item.seq > replaySeq) {
            replaySeq = item.seq
            batcher.enqueue(item.data, item.byteLength, batchRevision)
          }
        }
        bufferedBeforeAttach.length = 0

        terminalWebglPool.clearTextureAtlas(pane.paneId, terminal)
        terminal.refresh(0, Math.max(0, terminal.rows - 1))

        if (visibleRef.current && fittedRef.current) {
          const cols = terminal.cols
          const rows = terminal.rows
          if (cols >= TERMINAL_MIN_COLS && rows >= TERMINAL_MIN_ROWS) {
            const sessionMatchesSize = result.data.session.cols === cols && result.data.session.rows === rows
            lastSentSizeRef.current = { cols, rows }
            if (!sessionMatchesSize) {
              void api.terminal!.resize({ sessionId, cols, rows }).catch(() => undefined)
            }
          }
        }
      }

      terminal.reset()
      if (result.data.snapshot) {
        terminal.write(result.data.snapshot, finishAttach)
      } else {
        finishAttach()
      }
    }).catch(() => {
      replayed = true
      attachedRef.current = true
    })

    return () => {
      disposed = true
      attachedRef.current = false
      unsubscribeData()
      batcher.dispose()
      if (hasIpc && api.terminal) {
        void api.terminal.detach({ sessionId, attachRevision: authoritativeRevision ?? requestedRevision }).catch(() => undefined)
      }
    }
  }, [pane.paneId, pane.sessionId, pane.generation])

  return (
    <div
      ref={hostRef}
      className="my-terminal-viewport"
      data-terminal-surface="true"
      onPointerDown={() => {
        onFocusRef.current()
        terminalWebglPool.touch(pane.paneId, terminalRef.current ?? undefined)
      }}
    />
  )
}

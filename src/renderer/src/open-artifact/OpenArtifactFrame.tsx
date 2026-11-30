import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { ArrowLeft, ExternalLink, Layers, LoaderCircle, Pencil, RefreshCw, Trash2 } from 'lucide-react'
import { embedArtifact, type EmbeddedArtifact } from '@open-artifact/harness-kit/embed'
import { OPEN_ARTIFACT_TYPE_CATALOG } from '../../../shared/open-artifact'
import { api, hasIpc } from '../api'
import { Button, ModalPresence } from '../my/ui'
import { OpenArtifactRenameModal } from './OpenArtifactManageModals'
import './open-artifact.css'

export interface OpenArtifactResolvedInfo {
  readonly artifactId: string
  readonly url: string
  readonly title: string
  readonly viewUrl: string
  readonly artifactType?: string
}

export interface OpenArtifactNativeComment {
  readonly id: string
  readonly index: number
  readonly label: string
  readonly text: string
}

export interface OpenArtifactFrameHandle {
  readonly openRename: () => void
  readonly reload: () => void
  readonly openExternal: () => void
  readonly setCommentMode: (active: boolean) => void
  readonly markPendingCommentsSent: (threadIds?: readonly string[]) => void
  readonly fitCanvas: () => void
  readonly commentMode: boolean
  readonly openCommentCount: number
  readonly pendingComments: readonly OpenArtifactNativeComment[]
  readonly canRename: boolean
  readonly canOpenExternal: boolean
  readonly typeLabel: string
}

export interface OpenArtifactViewportInsets {
  readonly left: number
  readonly right: number
}

export interface OpenArtifactAskSelection {
  readonly artifactId: string
  readonly artifactTitle: string
  readonly editorType: string
  readonly target: string
}

export interface OpenArtifactFrameProps {
  readonly artifactId: string
  readonly title: string
  readonly artifactType?: string
  readonly viewUrl: string
  readonly threadId?: string
  readonly showBack?: boolean
  readonly embeddedInTab?: boolean
  readonly allowRename?: boolean
  readonly onBack?: () => void
  readonly onRenamed?: (nextTitle: string) => void
  readonly onRequestDelete?: () => void
  readonly onResolved?: (info: OpenArtifactResolvedInfo) => void
  readonly onPromptFromPage?: (prompt: string) => void
  readonly onSelectAskContext?: (selection: OpenArtifactAskSelection) => void
  readonly onViewportInsetsChange?: (insets: OpenArtifactViewportInsets) => void
  readonly onOpenExternal?: (url: string) => void
  readonly onActionsChange?: (handle: OpenArtifactFrameHandle | null) => void
}

function currentHostTheme(): { readonly scheme: 'dark' | 'light'; readonly accent: string } {
  const dark = document.documentElement.classList.contains('dark')
  return {
    scheme: dark ? 'dark' : 'light',
    accent: dark ? '#d8d8d8' : '#141414'
  }
}

function typeShortLabel(typeId?: string): string {
  if (!typeId || typeId === 'artifact') return '交互产物'
  return OPEN_ARTIFACT_TYPE_CATALOG.find((item) => item.id === typeId)?.shortLabel ?? typeId
}

function isLoopbackHttpUrl(url: string): boolean {
  return /^http:\/\/(?:127\.0\.0\.1|localhost):\d+\//i.test(url)
}

function isLoopbackOrigin(origin: string): boolean {
  return /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/i.test(origin)
}

function buildEmbeddedShellUrl(rawUrl: string, hideShellToolbar: boolean): string {
  if (!rawUrl || !hideShellToolbar) return rawUrl
  try {
    const parsed = new URL(rawUrl)
    parsed.searchParams.set('toolbar', '0')
    return parsed.toString()
  } catch {
    return rawUrl
  }
}

export function OpenArtifactFrame({
  artifactId,
  title,
  artifactType,
  viewUrl,
  threadId,
  showBack = false,
  embeddedInTab = false,
  allowRename = true,
  onBack,
  onRenamed,
  onRequestDelete,
  onResolved,
  onPromptFromPage,
  onSelectAskContext,
  onViewportInsetsChange,
  onOpenExternal,
  onActionsChange
}: OpenArtifactFrameProps): JSX.Element {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const embeddedRef = useRef<EmbeddedArtifact | null>(null)
  const editorOriginRef = useRef<string>('')
  const onPromptRef = useRef(onPromptFromPage)
  onPromptRef.current = onPromptFromPage
  const onSelectAskContextRef = useRef(onSelectAskContext)
  onSelectAskContextRef.current = onSelectAskContext
  const onViewportInsetsRef = useRef(onViewportInsetsChange)
  onViewportInsetsRef.current = onViewportInsetsChange
  const onOpenExternalRef = useRef(onOpenExternal)
  onOpenExternalRef.current = onOpenExternal
  const onResolvedRef = useRef(onResolved)
  onResolvedRef.current = onResolved
  const onActionsChangeRef = useRef(onActionsChange)
  onActionsChangeRef.current = onActionsChange

  const [reloadNonce, setReloadNonce] = useState(0)
  const [resolving, setResolving] = useState(Boolean(hasIpc && api.openArtifact && artifactId))
  const [resolvedUrl, setResolvedUrl] = useState<string>(() => (hasIpc && api.openArtifact && artifactId ? '' : viewUrl))
  const [ready, setReady] = useState(false)
  const [liveTitle, setLiveTitle] = useState(title)
  const [liveType, setLiveType] = useState(artifactType)
  const [error, setError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [commentMode, setCommentModeState] = useState(false)
  const [openCommentCount, setOpenCommentCount] = useState(0)
  const [pendingComments, setPendingComments] = useState<readonly OpenArtifactNativeComment[]>([])

  useEffect(() => {
    setLiveTitle(title)
    if (artifactType && artifactType !== 'artifact') setLiveType(artifactType)
  }, [title, artifactType])

  // Always resolve the live daemon URL on mount / artifact switch / manual reload
  // so persisted right-panel surfaces survive app restarts and port changes.
  useEffect(() => {
    let cancelled = false
    if (!hasIpc || !api.openArtifact || !artifactId) {
      setResolvedUrl(viewUrl)
      setResolving(false)
      return
    }
    setResolving(true)
    setError(null)
    setReady(false)
    void api.openArtifact.open({
      urlOrId: artifactId,
      ...(threadId ? { threadId } : {})
    }).then((res) => {
      if (cancelled) return
      if (!res.ok) {
        setError(res.error || '无法连接到本机 Open Artifact 服务，请点击重试。')
        setResolvedUrl('')
        setResolving(false)
        return
      }
      const nextUrl = res.artifact.viewUrl
      const nextTitle = res.artifact.title || title
      const nextType = res.artifact.type && res.artifact.type !== 'artifact' ? res.artifact.type : artifactType
      setResolvedUrl(nextUrl)
      setLiveTitle(nextTitle)
      if (nextType) setLiveType(nextType)
      setResolving(false)
      if (
        nextUrl !== viewUrl
        || nextTitle !== title
        || (nextType && nextType !== artifactType)
      ) {
        onResolvedRef.current?.({
          artifactId: res.artifact.id,
          url: res.artifact.url,
          title: nextTitle,
          viewUrl: nextUrl,
          ...(nextType ? { artifactType: nextType } : {})
        })
      }
    }).catch((err: unknown) => {
      if (cancelled) return
      setError(err instanceof Error ? err.message : '无法连接到本机 Open Artifact 服务，请点击重试。')
      setResolvedUrl('')
      setResolving(false)
    })
    return () => {
      cancelled = true
    }
  }, [artifactId, threadId, reloadNonce])

  const safeRawUrl = isLoopbackHttpUrl(resolvedUrl) ? resolvedUrl : ''
  const safeIframeSrc = buildEmbeddedShellUrl(safeRawUrl, embeddedInTab)
  const liveTitleRef = useRef(liveTitle)
  liveTitleRef.current = liveTitle

  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe || !safeIframeSrc) return
    setReady(false)
    setError(null)
    let shellOrigin = ''
    try {
      shellOrigin = new URL(safeIframeSrc).origin
    } catch {
      shellOrigin = ''
    }
    const view = embedArtifact(iframe, {
      url: safeIframeSrc,
      agentName: 'Crux',
      harness: 'crux',
      toolbar: true,
      switcher: true,
      theme: currentHostTheme(),
      onReady: (info) => {
        setReady(true)
        setError(null)
        if (info.title) setLiveTitle(info.title)
        if (info.type) setLiveType(info.type)
      },
      onNewSession: ({ prompt }) => {
        if (prompt.trim()) onPromptRef.current?.(prompt)
      },
      onCommentSent: ({ text }) => {
        if (text.trim()) onPromptRef.current?.(text)
      },
      onOpenExternal: (externalUrl) => {
        if (onOpenExternalRef.current) onOpenExternalRef.current(externalUrl)
        else window.open(externalUrl, '_blank', 'noopener,noreferrer')
      },
      onError: (err) => {
        setError(err instanceof Error ? err.message : '加载产物画布失败')
      }
    })
    embeddedRef.current = view

    const isFromThisFrame = (source: MessageEventSource | null): boolean => {
      const frameWindow = iframe.contentWindow
      if (!source || !frameWindow) return false
      if (source === frameWindow) return true
      try {
        let cursor = source as Window | null
        for (let depth = 0; depth < 4 && cursor; depth += 1) {
          const parent = cursor.parent
          if (!parent || parent === cursor) break
          if (parent === frameWindow) return true
          cursor = parent
        }
      } catch {
        return false
      }
      return false
    }

    const onBridgeMessage = (event: MessageEvent): void => {
      if (!isFromThisFrame(event.source)) return
      const validOrigin = (shellOrigin && event.origin === shellOrigin) || isLoopbackOrigin(event.origin)
      if (!validOrigin) return
      const data = event.data as {
        cruxArtifactBridge?: unknown
        kind?: unknown
        editorType?: unknown
        target?: unknown
        left?: unknown
        right?: unknown
        commentMode?: unknown
        openCount?: unknown
        pendingComments?: unknown
      } | null
      if (!data || data.cruxArtifactBridge !== true) return
      if (event.origin && event.origin !== shellOrigin) {
        editorOriginRef.current = event.origin
      }
      if (data.kind === 'ask_selection') {
        const target = typeof data.target === 'string' && data.target.trim() ? data.target.trim().slice(0, 160) : '当前画布'
        const editorType = typeof data.editorType === 'string' ? data.editorType : 'design'
        onSelectAskContextRef.current?.({
          artifactId,
          artifactTitle: liveTitleRef.current || title,
          editorType,
          target,
        })
      } else if (data.kind === 'viewport_insets') {
        const left = typeof data.left === 'number' && Number.isFinite(data.left) ? Math.max(0, Math.round(data.left)) : 0
        const right = typeof data.right === 'number' && Number.isFinite(data.right) ? Math.max(0, Math.round(data.right)) : 0
        onViewportInsetsRef.current?.({ left, right })
      } else if (data.kind === 'native_comments_state') {
        if (typeof data.commentMode === 'boolean') setCommentModeState(data.commentMode)
        if (typeof data.openCount === 'number' && Number.isFinite(data.openCount)) {
          setOpenCommentCount(Math.max(0, Math.round(data.openCount)))
        }
        if (Array.isArray(data.pendingComments)) {
          const parsed: OpenArtifactNativeComment[] = []
          for (const raw of data.pendingComments) {
            if (!raw || typeof raw !== 'object') continue
            const rec = raw as Record<string, unknown>
            const id = typeof rec['id'] === 'string' ? rec['id'].trim() : ''
            const text = typeof rec['text'] === 'string' ? rec['text'].trim() : ''
            if (!id || !text) continue
            parsed.push({
              id,
              index: typeof rec['index'] === 'number' ? rec['index'] : parsed.length + 1,
              label: typeof rec['label'] === 'string' && rec['label'].trim() ? rec['label'].trim() : '画布区域',
              text,
            })
          }
          setPendingComments(parsed)
        }
      }
    }
    window.addEventListener('message', onBridgeMessage)

    const observer = new MutationObserver(() => {
      view.setTheme(currentHostTheme())
    })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-my-theme'] })

    const fallbackTimer = window.setTimeout(() => {
      setReady(true)
    }, 1500)

    return () => {
      window.removeEventListener('message', onBridgeMessage)
      window.clearTimeout(fallbackTimer)
      observer.disconnect()
      view.destroy()
      embeddedRef.current = null
      editorOriginRef.current = ''
      setCommentModeState(false)
      setOpenCommentCount(0)
      setPendingComments([])
      onViewportInsetsRef.current?.({ left: 0, right: 0 })
    }
  }, [artifactId, safeIframeSrc, reloadNonce, title])

  const sendHostCommand = useCallback((payload: Record<string, unknown>) => {
    const iframe = iframeRef.current
    if (!iframe || !safeIframeSrc) return
    let targetOrigin = ''
    try {
      targetOrigin = new URL(safeIframeSrc).origin
    } catch {
      return
    }
    const frameWindow = iframe.contentWindow
    if (!frameWindow) return
    const message = { cruxHostCommand: true, ...payload }
    try {
      frameWindow.postMessage(message, targetOrigin)
    } catch {
      // Ignore postMessage failures when iframe is navigating
    }
    const childOrigin = editorOriginRef.current || '*'
    try {
      for (let i = 0; i < frameWindow.frames.length; i += 1) {
        try {
          frameWindow.frames[i]?.postMessage(message, childOrigin)
        } catch {
          // Ignore individual nested frame messaging errors
        }
      }
    } catch {
      // Ignore cross-origin frame list errors
    }
  }, [safeIframeSrc])

  const setCommentMode = useCallback((active: boolean) => {
    setCommentModeState(active)
    sendHostCommand({ kind: 'set_comment_mode', active })
  }, [sendHostCommand])

  const markPendingCommentsSent = useCallback((threadIds?: readonly string[]) => {
    if (threadIds && threadIds.length > 0) {
      const idSet = new Set(threadIds)
      setPendingComments((current) => current.filter((item) => !idSet.has(item.id)))
      sendHostCommand({ kind: 'mark_native_comments_sent', threadIds: [...threadIds] })
    } else {
      setPendingComments([])
      sendHostCommand({ kind: 'mark_native_comments_sent' })
    }
  }, [sendHostCommand])

  const fitCanvas = useCallback(() => {
    sendHostCommand({ kind: 'fit_canvas' })
  }, [sendHostCommand])

  const openExternal = useCallback(() => {
    const targetUrl = safeRawUrl || viewUrl
    if (!targetUrl) return
    if (onOpenExternalRef.current) onOpenExternalRef.current(targetUrl)
    else if (hasIpc && api.openExternal) void api.openExternal(targetUrl)
    else window.open(targetUrl, '_blank', 'noopener,noreferrer')
  }, [safeRawUrl, viewUrl])

  const reloadFrame = useCallback(() => {
    setReloadNonce((n) => n + 1)
  }, [])

  const openRenameModal = useCallback(() => {
    setRenaming(true)
  }, [])

  const canRename = allowRename && hasIpc && Boolean(api.openArtifact?.rename) && Boolean(artifactId)
  const canOpenExternal = Boolean(safeRawUrl)
  const typeLabel = typeShortLabel(liveType)

  useEffect(() => {
    onActionsChangeRef.current?.({
      openRename: openRenameModal,
      reload: reloadFrame,
      openExternal,
      setCommentMode,
      markPendingCommentsSent,
      fitCanvas,
      commentMode,
      openCommentCount,
      pendingComments,
      canRename,
      canOpenExternal,
      typeLabel,
    })
    return () => {
      onActionsChangeRef.current?.(null)
    }
  }, [
    canOpenExternal,
    canRename,
    commentMode,
    fitCanvas,
    markPendingCommentsSent,
    openCommentCount,
    openExternal,
    openRenameModal,
    pendingComments,
    reloadFrame,
    setCommentMode,
    typeLabel,
  ])

  return (
    <div className="oa-frame-root" data-artifact-id={artifactId}>
      {!embeddedInTab && (
        <div className="oa-frame-header">
          {showBack && onBack && (
            <Button size="sm" variant="ghost" onClick={onBack} aria-label="返回列表">
              <ArrowLeft size={14} aria-hidden="true" />
              返回
            </Button>
          )}
          <div className="oa-frame-title-group">
            <span className="my-chip oa-frame-type-chip">
              <Layers size={12} aria-hidden="true" />
              <span>{typeLabel}</span>
            </span>
            <span className="my-item-title oa-frame-title" title={liveTitle}>{liveTitle}</span>
          </div>
          <div className="oa-frame-actions">
            {canRename && (
              <button
                type="button"
                className="my-icon-control"
                title="重命名产物标题"
                aria-label="重命名产物标题"
                onClick={openRenameModal}
              >
                <Pencil size={14} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="my-icon-control"
              title="刷新产物画布"
              aria-label="刷新产物画布"
              onClick={reloadFrame}
            >
              <RefreshCw size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="my-icon-control"
              title="在系统浏览器中打开"
              aria-label="在系统浏览器中打开"
              disabled={!canOpenExternal}
              onClick={openExternal}
            >
              <ExternalLink size={14} aria-hidden="true" />
            </button>
            {onRequestDelete && (
              <button
                type="button"
                className="my-icon-control"
                title="删除产物"
                aria-label="删除产物"
                onClick={onRequestDelete}
              >
                <Trash2 size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="oa-frame-stage">
        {safeIframeSrc && (
          <iframe
            key={`${safeIframeSrc}:${reloadNonce}`}
            ref={iframeRef}
            name="open-artifact-shell"
            title={liveTitle}
            src={safeIframeSrc}
            className="oa-frame-iframe"
            allow="clipboard-read; clipboard-write"
            onLoad={() => setReady(true)}
            onError={() => setError('无法连接到本机 Open Artifact 画布服务，请点击重试。')}
          />
        )}
        {(resolving || (!ready && safeIframeSrc)) && !error && (
          <div className="oa-frame-overlay" role="status">
            <LoaderCircle size={20} className="animate-spin motion-reduce:animate-none text-my-secondary" aria-hidden="true" />
            <span className="my-item-description">
              {resolving ? '正在连接本机 Open Artifact 服务…' : '正在加载 Open Artifact 交互画布…'}
            </span>
          </div>
        )}
        {!resolving && !safeIframeSrc && !error && (
          <div className="oa-frame-overlay" role="status">
            <span className="my-item-title">未获取到本机画布地址</span>
            <span className="my-item-description">Open Artifact 服务可能已重启或端口已变更，请重新连接。</span>
            <Button size="sm" variant="outline" onClick={() => setReloadNonce((n) => n + 1)}>
              重新连接
            </Button>
          </div>
        )}
        {error && (
          <div className="oa-frame-overlay" role="alert">
            <span className="my-item-title">未能加载产物画布</span>
            <span className="my-item-description">{error}</span>
            <Button size="sm" variant="outline" onClick={() => setReloadNonce((n) => n + 1)}>
              重试加载
            </Button>
          </div>
        )}
      </div>

      <ModalPresence value={renaming}>
        {() => (
          <OpenArtifactRenameModal
            artifactId={artifactId}
            currentTitle={liveTitle}
            onClose={() => setRenaming(false)}
            onRenamed={(nextTitle) => {
              setRenaming(false)
              setLiveTitle(nextTitle)
              onRenamed?.(nextTitle)
              if (safeRawUrl) {
                onResolvedRef.current?.({
                  artifactId,
                  url: `open-artifact://artifact/${artifactId}`,
                  title: nextTitle,
                  viewUrl: safeRawUrl,
                  ...(liveType ? { artifactType: liveType } : {})
                })
              }
            }}
          />
        )}
      </ModalPresence>
    </div>
  )
}

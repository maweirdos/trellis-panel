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

export interface OpenArtifactFrameProps {
  readonly artifactId: string
  readonly title: string
  readonly artifactType?: string
  readonly viewUrl: string
  readonly threadId?: string
  readonly showBack?: boolean
  readonly allowRename?: boolean
  readonly onBack?: () => void
  readonly onRenamed?: (nextTitle: string) => void
  readonly onRequestDelete?: () => void
  readonly onResolved?: (info: OpenArtifactResolvedInfo) => void
  readonly onPromptFromPage?: (prompt: string) => void
  readonly onOpenExternal?: (url: string) => void
}

function currentScheme(): 'dark' | 'light' {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

function typeShortLabel(typeId?: string): string {
  if (!typeId || typeId === 'artifact') return '交互产物'
  return OPEN_ARTIFACT_TYPE_CATALOG.find((item) => item.id === typeId)?.shortLabel ?? typeId
}

function isLoopbackHttpUrl(url: string): boolean {
  return /^http:\/\/(?:127\.0\.0\.1|localhost):\d+\//i.test(url)
}

export function OpenArtifactFrame({
  artifactId,
  title,
  artifactType,
  viewUrl,
  threadId,
  showBack = false,
  allowRename = true,
  onBack,
  onRenamed,
  onRequestDelete,
  onResolved,
  onPromptFromPage,
  onOpenExternal
}: OpenArtifactFrameProps): JSX.Element {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const embeddedRef = useRef<EmbeddedArtifact | null>(null)
  const onPromptRef = useRef(onPromptFromPage)
  onPromptRef.current = onPromptFromPage
  const onOpenExternalRef = useRef(onOpenExternal)
  onOpenExternalRef.current = onOpenExternal
  const onResolvedRef = useRef(onResolved)
  onResolvedRef.current = onResolved

  const [reloadNonce, setReloadNonce] = useState(0)
  const [resolving, setResolving] = useState(Boolean(hasIpc && api.openArtifact && artifactId))
  const [resolvedUrl, setResolvedUrl] = useState<string>(() => (hasIpc && api.openArtifact && artifactId ? '' : viewUrl))
  const [ready, setReady] = useState(false)
  const [liveTitle, setLiveTitle] = useState(title)
  const [liveType, setLiveType] = useState(artifactType)
  const [error, setError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState(false)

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

  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe || !resolvedUrl || !isLoopbackHttpUrl(resolvedUrl)) return
    setReady(false)
    setError(null)
    const view = embedArtifact(iframe, {
      url: resolvedUrl,
      agentName: 'Crux',
      harness: 'crux',
      toolbar: true,
      switcher: true,
      theme: { scheme: currentScheme() },
      onReady: (info) => {
        setReady(true)
        setError(null)
        if (info.title) setLiveTitle(info.title)
        if (info.type) setLiveType(info.type)
      },
      onNewSession: ({ prompt }) => {
        if (prompt.trim()) onPromptRef.current?.(prompt)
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

    const observer = new MutationObserver(() => {
      view.setTheme({ scheme: currentScheme() })
    })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-my-theme'] })

    const fallbackTimer = window.setTimeout(() => {
      setReady(true)
    }, 1500)

    return () => {
      window.clearTimeout(fallbackTimer)
      observer.disconnect()
      view.destroy()
      embeddedRef.current = null
    }
  }, [resolvedUrl, reloadNonce])

  const openExternal = useCallback(() => {
    const targetUrl = resolvedUrl || viewUrl
    if (!targetUrl) return
    if (onOpenExternalRef.current) onOpenExternalRef.current(targetUrl)
    else if (hasIpc && api.openExternal) void api.openExternal(targetUrl)
    else window.open(targetUrl, '_blank', 'noopener,noreferrer')
  }, [resolvedUrl, viewUrl])

  const safeIframeSrc = isLoopbackHttpUrl(resolvedUrl) ? resolvedUrl : ''
  const canRename = allowRename && hasIpc && Boolean(api.openArtifact?.rename) && Boolean(artifactId)

  return (
    <div className="oa-frame-root" data-artifact-id={artifactId}>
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
            <span>{typeShortLabel(liveType)}</span>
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
              onClick={() => setRenaming(true)}
            >
              <Pencil size={14} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="my-icon-control"
            title="刷新产物画布"
            aria-label="刷新产物画布"
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            <RefreshCw size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="my-icon-control"
            title="在系统浏览器中打开"
            aria-label="在系统浏览器中打开"
            disabled={!safeIframeSrc}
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
              if (safeIframeSrc) {
                onResolvedRef.current?.({
                  artifactId,
                  url: `open-artifact://artifact/${artifactId}`,
                  title: nextTitle,
                  viewUrl: safeIframeSrc,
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

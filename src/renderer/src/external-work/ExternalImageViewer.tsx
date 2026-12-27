import './external-work.css'
import { clsx } from 'clsx'
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Maximize,
  Minus,
  Plus,
  RotateCcw,
  Sparkles,
  X
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type PointerEvent as ReactPointerEvent } from 'react'
import { api, hasIpc } from '@/api'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { Button, LazyStage, Modal, Tooltip } from '@/my/ui'
import { useInteractionActive } from '@/utils/interaction-scope'
import {
  type ExternalWorkAttachment,
  type ExternalWorkScope
} from '@shared/external-work'
import {
  getCachedExternalAttachment,
  invalidateCachedExternalAttachment,
  loadExternalAttachment
} from './attachment-cache'
import { formatAttachmentSize, formatDateTime } from './format'

function clampScale(value: number): number {
  return Math.max(0.2, Math.min(4, Number(value.toFixed(3))))
}

function computeFitScale(container: { w: number; h: number }, natural: { w: number; h: number }): number {
  if (container.w <= 0 || container.h <= 0 || natural.w <= 0 || natural.h <= 0) return 1
  const pad = 40
  const availW = Math.max(120, container.w - pad)
  const availH = Math.max(120, container.h - pad)
  return Math.min(1, availW / natural.w, availH / natural.h)
}

function clampOffset(
  offset: { x: number; y: number },
  container: { w: number; h: number },
  natural: { w: number; h: number },
  scale: number
): { x: number; y: number } {
  const scaledW = natural.w * scale
  const scaledH = natural.h * scale
  const maxX = scaledW > container.w ? (scaledW - container.w) / 2 + 48 : 0
  const maxY = scaledH > container.h ? (scaledH - container.h) / 2 + 48 : 0
  return {
    x: Math.max(-maxX, Math.min(maxX, offset.x)),
    y: Math.max(-maxY, Math.min(maxY, offset.y))
  }
}

interface ZoomableImageCanvasProps {
  src: string
  alt: string
  onNaturalSize: (size: { w: number; h: number }) => void
  onLoadError: () => void
}

/**
 * 桌面级可缩放、可拖拽平移画布：
 * - 默认自适应完整居中，绝不出现左上角裁切或大面积空白
 * - 支持滚轮缩放（20% ~ 400%）、双击快速切换原图/适应、放大后鼠标按住平滑拖拽平移
 */
function ZoomableImageCanvas({
  src,
  alt,
  onNaturalSize,
  onLoadError
}: ZoomableImageCanvasProps): JSX.Element {
  const viewportRef = useRef<HTMLDivElement>(null)
  const [container, setContainer] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const [mode, setMode] = useState<'fit' | 'custom'>('fit')
  const [customScale, setCustomScale] = useState<number>(1)
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)

  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
  } | null>(null)

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const sync = (): void => {
      setContainer({ w: el.clientWidth, h: el.clientHeight })
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const fitScale = useMemo(
    () => (natural ? computeFitScale(container, natural) : 1),
    [container, natural]
  )
  const scale = mode === 'fit' ? fitScale : customScale
  const canPan = Boolean(natural && (natural.w * scale > container.w + 2 || natural.h * scale > container.h + 2))

  // 窗口尺寸或缩放改变时自动约束偏移，防止图片漂移到视口外
  useEffect(() => {
    if (!natural) return
    if (mode === 'fit') {
      setOffset({ x: 0, y: 0 })
      return
    }
    setOffset((prev) => clampOffset(prev, container, natural, scale))
  }, [container, natural, scale, mode])

  const applyScale = useCallback((nextScale: number): void => {
    const clamped = clampScale(nextScale)
    setMode('custom')
    setCustomScale(clamped)
    if (natural) {
      setOffset((prev) => clampOffset(prev, container, natural, clamped))
    }
  }, [container, natural])

  const resetFit = useCallback((): void => {
    setMode('fit')
    setOffset({ x: 0, y: 0 })
  }, [])

  const toggleDoubleClickZoom = useCallback((): void => {
    if (!natural) return
    if (mode === 'fit' || scale < 0.96) {
      const target = fitScale >= 0.96 ? 1.8 : 1
      setMode('custom')
      setCustomScale(target)
      setOffset({ x: 0, y: 0 })
    } else {
      resetFit()
    }
  }, [fitScale, mode, natural, resetFit, scale])

  // 非被动 wheel 监听，支持直接滚轮平滑缩放
  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const handleWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const factor = event.deltaY < 0 ? 1.14 : 1 / 1.14
      const base = mode === 'fit' ? fitScale : customScale
      applyScale(base * factor)
    }
    el.addEventListener('wheel', handleWheel, { passive: false })
    return () => el.removeEventListener('wheel', handleWheel)
  }, [applyScale, customScale, fitScale, mode])

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || !canPan) return
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: offset.x,
      originY: offset.y
    }
    setDragging(true)
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId || !natural) return
    const next = {
      x: drag.originX + (event.clientX - drag.startX),
      y: drag.originY + (event.clientY - drag.startY)
    }
    setOffset(clampOffset(next, container, natural, scale))
  }

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const percent = Math.round(scale * 100)

  return (
    <div className="ew-viewer-canvas-wrap">
      <div
        ref={viewportRef}
        className={clsx('ew-viewer-viewport', canPan && (dragging ? 'is-grabbing' : 'is-grabbable'))}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        onDoubleClick={toggleDoubleClickZoom}
      >
        <img
          src={src}
          alt={alt}
          draggable={false}
          decoding="async"
          onLoad={(event) => {
            const img = event.currentTarget
            const measured = { w: img.naturalWidth, h: img.naturalHeight }
            if (viewportRef.current) {
              setContainer({ w: viewportRef.current.clientWidth, h: viewportRef.current.clientHeight })
            }
            setNatural(measured)
            onNaturalSize(measured)
          }}
          onError={onLoadError}
          className={clsx('ew-viewer-img', !natural && 'opacity-0')}
          style={natural ? {
            width: `${natural.w}px`,
            height: `${natural.h}px`,
            transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`
          } : undefined}
        />
      </div>

      {/* 底部极简悬浮缩放胶囊，不与顶部栏叠罗汉 */}
      <div className="ew-viewer-controls" role="toolbar" aria-label="图片缩放控制">
        <Tooltip label="缩小">
          <button
            type="button"
            className="ew-viewer-ctrl-btn"
            aria-label="缩小图片"
            disabled={scale <= 0.21}
            onClick={() => applyScale(scale / 1.25)}
          >
            <Minus size={13} />
          </button>
        </Tooltip>
        <span className="ew-viewer-percent tabular-nums">{percent}%</span>
        <Tooltip label="放大">
          <button
            type="button"
            className="ew-viewer-ctrl-btn"
            aria-label="放大图片"
            disabled={scale >= 3.99}
            onClick={() => applyScale(scale * 1.25)}
          >
            <Plus size={13} />
          </button>
        </Tooltip>
        <span className="ew-viewer-sep" aria-hidden="true" />
        <button
          type="button"
          className="ew-viewer-text-btn"
          aria-pressed={mode === 'fit'}
          onClick={resetFit}
        >
          <RotateCcw size={11} aria-hidden="true" />
          <span>适应窗口</span>
        </button>
        <button
          type="button"
          className="ew-viewer-text-btn"
          aria-pressed={mode === 'custom' && Math.abs(scale - 1) < 0.02}
          onClick={() => {
            setMode('custom')
            setCustomScale(1)
            setOffset({ x: 0, y: 0 })
          }}
        >
          <Maximize size={11} aria-hidden="true" />
          <span>1:1 原图</span>
        </button>
      </div>
    </div>
  )
}

type ImageResult = { url: string; size: number | null } | { error: string }

function AttachmentImage({ scope, remoteId, attachment, thumbnail, onMeasure }: {
  scope: ExternalWorkScope
  remoteId: string
  attachment: ExternalWorkAttachment
  thumbnail: string | undefined
  onMeasure: (size: { w: number; h: number; bytes: number | null }) => void
}): JSX.Element {
  const active = useInteractionActive()
  const [result, setResult] = useState<ImageResult | null>(() => {
    const cached = getCachedExternalAttachment(scope, remoteId, attachment.id)
    return cached ?? (thumbnail ? { url: thumbnail, size: attachment.size } : null)
  })

  useEffect(() => {
    if (!active || result) return
    let current = true
    void loadExternalAttachment(scope, remoteId, attachment.id).then(reply => {
      if (current) setResult(reply.ok ? reply.data : { error: reply.error })
    })
    return () => { current = false }
  }, [active, result, scope, remoteId, attachment.id])

  return (
    <LazyStage loading={!result} variant="page" label="加载原图" className="isolate">
      {result && ('error' in result ? (
        <div className="ew-centered-state flex-1 px-16">
          <FeedbackNotice
            title="图片加载失败"
            description={result.error}
            actions={<Button size="sm" variant="outline" onClick={event => {
              event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true })
              setResult(null)
            }}>重试加载</Button>}
          />
        </div>
      ) : (
        <ZoomableImageCanvas
          src={result.url}
          alt={attachment.filename}
          onNaturalSize={size => onMeasure({ ...size, bytes: result.size })}
          onLoadError={() => {
            invalidateCachedExternalAttachment(scope, remoteId, attachment.id)
            setResult({ error: '图片无法解码' })
          }}
        />
      ))}
    </LazyStage>
  )
}

export interface ExternalImageLightboxProps {
  open: boolean
  scope: ExternalWorkScope
  remoteId: string
  displayKey: string
  issueUrl: string
  attachments: readonly ExternalWorkAttachment[]
  initialAttachmentId: string | null
  cachedThumbs: Readonly<Record<string, string>>
  onClose: () => void
  askAgentUnavailableReason?: string
}

/** 全屏居中图片灯箱：默认复用 crux 原生 Modal 传送门与 Esc 分层栈，看图丝滑不挤分屏。 */
export function ExternalImageLightbox({
  open,
  scope,
  remoteId,
  displayKey,
  issueUrl,
  attachments,
  initialAttachmentId,
  cachedThumbs,
  onClose,
  askAgentUnavailableReason
}: ExternalImageLightboxProps): JSX.Element {
  const [activeId, setActiveId] = useState<string | null>(initialAttachmentId)
  const [measured, setMeasured] = useState<{ key: string; w: number; h: number; bytes: number | null }>()
  const shell = useRef<HTMLDivElement>(null)
  const interactive = useInteractionActive()
  const owner = JSON.stringify([scope.providerId, scope.connectionId, scope.connectionRevision, scope.instanceId, remoteId])
  const activeIndex = Math.max(0, attachments.findIndex(attachment => attachment.id === activeId))
  const current = attachments[activeIndex]
  const imageKey = JSON.stringify([owner, current?.id])
  const naturalSize = measured?.key === imageKey ? measured : undefined

  useLayoutEffect(() => {
    if (open) {
      setActiveId(initialAttachmentId)
      setMeasured(undefined)
    }
  }, [open, initialAttachmentId, owner])

  const nextId = attachments.length > 1 ? attachments[(activeIndex + 1) % attachments.length].id : null
  useEffect(() => {
    if (!interactive || !open || !nextId) return
    void loadExternalAttachment(scope, remoteId, nextId)
  }, [interactive, open, nextId, scope, remoteId])

  const navigate = useCallback((step: number): void => {
    setActiveId(id => {
      const index = Math.max(0, attachments.findIndex(attachment => attachment.id === id))
      return attachments[(index + step + attachments.length) % attachments.length].id
    })
  }, [attachments])

  useEffect(() => {
    if (!interactive || !open || attachments.length <= 1) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      const dialog = shell.current?.closest<HTMLElement>('[role="dialog"]')
      if (!(event.target instanceof Element) || !dialog?.contains(event.target)) return
      event.preventDefault()
      if (event.target.closest('.my-lazy-stage')) dialog.focus({ preventScroll: true })
      navigate(event.key === 'ArrowLeft' ? -1 : 1)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [interactive, open, attachments.length, navigate])

  return (
    <Modal
      open={open && Boolean(current)}
      onClose={onClose}
      placement="center"
      width="min(1200px, 92vw)"
      ariaLabel={current ? `查看截图 ${current.filename}` : '查看截图'}
    >
      {current && (
        <div ref={shell} className="ew-lightbox-shell">
          <header className="ew-lightbox-header">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="truncate text-my-sm font-medium text-my-primary" aria-live="polite">{current.filename}</span>
              <span className="ew-lightbox-metadata min-w-0 truncate text-my-2xs text-my-tertiary">
                {[
                  current.author,
                  formatAttachmentSize(naturalSize?.bytes ?? current.size),
                  naturalSize ? `${naturalSize.w} × ${naturalSize.h}` : null,
                  formatDateTime(current.createdAt)
                ].filter(Boolean).join(' · ')}
              </span>
              {attachments.length > 1 && (
                <span className="my-chip shrink-0 tabular-nums">{activeIndex + 1} / {attachments.length}</span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {askAgentUnavailableReason && (
                <Tooltip label={askAgentUnavailableReason} wrap>
                  <Button size="sm" variant="ghost" aria-disabled="true" aria-label={`引用问 Agent，${askAgentUnavailableReason}`}>
                    <Sparkles size={12} />引用问 Agent
                  </Button>
                </Tooltip>
              )}
              {hasIpc && issueUrl && (
                <Tooltip label={`在源系统打开 ${displayKey}`}>
                  <Button size="sm" variant="ghost" aria-label="在源系统打开" onClick={() => void api.openExternal(issueUrl)}>
                    <ArrowUpRight size={14} />
                  </Button>
                </Tooltip>
              )}
              <Tooltip label="关闭 (Esc)">
                <Button size="sm" variant="ghost" aria-label="关闭截图查看器" onClick={onClose}>
                  <X size={15} />
                </Button>
              </Tooltip>
            </div>
          </header>

          <div className="ew-lightbox-stage">
            <AttachmentImage
              key={imageKey}
              scope={scope}
              remoteId={remoteId}
              attachment={current}
              thumbnail={cachedThumbs[current.id]}
              onMeasure={size => setMeasured({ key: imageKey, ...size })}
            />

            {attachments.length > 1 && (
              <>
                <button
                  type="button"
                  aria-label="上一张截图"
                  className="ew-lightbox-nav is-prev"
                  onClick={() => navigate(-1)}
                >
                  <ChevronLeft size={18} />
                </button>
                <button
                  type="button"
                  aria-label="下一张截图"
                  className="ew-lightbox-nav is-next"
                  onClick={() => navigate(1)}
                >
                  <ChevronRight size={18} />
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </Modal>
  )
}

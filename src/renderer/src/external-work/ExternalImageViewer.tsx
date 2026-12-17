import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type PointerEvent as ReactPointerEvent } from 'react'
import { clsx } from 'clsx'
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Maximize,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  X
} from 'lucide-react'
import {
  type ExternalWorkAttachment,
  type ExternalWorkScope
} from '@shared/external-work'
import { api, hasIpc } from '../api'
import { Button, Modal, Tooltip } from '../my/ui'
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

export interface ZoomableImageCanvasProps {
  src: string
  alt: string
  onNaturalSize?: (size: { w: number; h: number }) => void
  onLoadError?: () => void
}

/**
 * 桌面级可缩放、可拖拽平移画布：
 * - 默认自适应完整居中，绝不出现左上角裁切或大面积空白
 * - 支持滚轮缩放（20% ~ 400%）、双击快速切换原图/适应、放大后鼠标按住平滑拖拽平移
 */
export function ZoomableImageCanvas({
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

  // 切换图片时恢复适应窗口与居中位置
  useEffect(() => {
    setNatural(null)
    setMode('fit')
    setCustomScale(1)
    setOffset({ x: 0, y: 0 })
  }, [src])

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const sync = (): void => {
      const rect = el.getBoundingClientRect()
      setContainer({ w: rect.width, h: rect.height })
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
              const rect = viewportRef.current.getBoundingClientRect()
              setContainer({ w: rect.width, h: rect.height })
            }
            setNatural(measured)
            onNaturalSize?.(measured)
          }}
          onError={() => onLoadError?.()}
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
          className={clsx('ew-viewer-text-btn', mode === 'fit' && 'is-active')}
          onClick={resetFit}
        >
          <RotateCcw size={11} aria-hidden="true" />
          <span>适应窗口</span>
        </button>
        <button
          type="button"
          className={clsx('ew-viewer-text-btn', mode === 'custom' && Math.abs(scale - 1) < 0.02 && 'is-active')}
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
  const [loadedMap, setLoadedMap] = useState<Record<string, { dataUrl: string; size: number }>>({})
  const [loadingId, setLoadingId] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null)

  useEffect(() => {
    if (open) {
      setActiveId(initialAttachmentId ?? attachments[0]?.id ?? null)
      setErrorMsg(null)
    }
  }, [open, initialAttachmentId, attachments])

  const activeIndex = useMemo(() => {
    if (attachments.length === 0) return -1
    const found = attachments.findIndex((att) => att.id === activeId)
    return found >= 0 ? found : 0
  }, [attachments, activeId])

  const current = activeIndex >= 0 ? attachments[activeIndex] : null
  const sharedHit = current ? getCachedExternalAttachment(scope, remoteId, current.id) : null
  const currentDataUrl = current ? (loadedMap[current.id]?.dataUrl ?? sharedHit?.url ?? cachedThumbs[current.id] ?? null) : null

  const fetchAttachment = useCallback(async (att: ExternalWorkAttachment, force = false): Promise<void> => {
    if (force) {
      invalidateCachedExternalAttachment(scope, remoteId, att.id)
      setLoadedMap((prev) => {
        if (!prev[att.id]) return prev
        const next = { ...prev }
        delete next[att.id]
        return next
      })
    }
    setLoadingId(att.id)
    setErrorMsg(null)
    const result = await loadExternalAttachment(scope, remoteId, att.id)
    setLoadingId((prev) => (prev === att.id ? null : prev))
    if (!result.ok) {
      setErrorMsg(result.error)
      return
    }
    setLoadedMap((prev) => ({
      ...prev,
      [att.id]: { dataUrl: result.data.url, size: result.data.size }
    }))
  }, [remoteId, scope])

  useEffect(() => {
    if (!open || !current) return
    setNaturalSize(null)
    if (currentDataUrl) {
      setErrorMsg(null)
    } else {
      void fetchAttachment(current)
    }
    // 静默预拉下一张图片，切换多图灯箱可零等待
    if (attachments.length > 1 && activeIndex >= 0) {
      const nextAtt = attachments[(activeIndex + 1) % attachments.length]
      if (nextAtt && nextAtt.id !== current.id && !getCachedExternalAttachment(scope, remoteId, nextAtt.id)) {
        void loadExternalAttachment(scope, remoteId, nextAtt.id)
      }
    }
  }, [open, current, currentDataUrl, fetchAttachment, attachments, activeIndex, scope, remoteId])

  const goPrev = useCallback((): void => {
    if (attachments.length <= 1 || activeIndex < 0) return
    const prev = attachments[(activeIndex - 1 + attachments.length) % attachments.length]
    setActiveId(prev.id)
  }, [activeIndex, attachments])

  const goNext = useCallback((): void => {
    if (attachments.length <= 1 || activeIndex < 0) return
    const next = attachments[(activeIndex + 1) % attachments.length]
    setActiveId(next.id)
  }, [activeIndex, attachments])

  useEffect(() => {
    if (!open || attachments.length <= 1) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        goPrev()
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        goNext()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, attachments.length, goPrev, goNext])

  return (
    <Modal
      open={open && Boolean(current)}
      onClose={onClose}
      placement="center"
      width="min(1200px, 92vw)"
      ariaLabel={current ? `查看截图 ${current.filename}` : '查看截图'}
    >
      {current && (
        <div className="ew-lightbox-shell">
          <header className="ew-lightbox-header">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="truncate text-my-sm font-medium text-my-primary">{current.filename}</span>
              <span className="hidden shrink-0 text-my-2xs text-my-tertiary sm:inline">
                {[
                  current.author,
                  formatAttachmentSize(loadedMap[current.id]?.size ?? current.size),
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
            {loadingId === current.id && !currentDataUrl ? (
              <div className="ew-centered-state" role="status">
                <Loader2 size={20} className="animate-spin motion-reduce:animate-none text-my-icon-secondary" />
                <span className="text-my-xs text-my-tertiary">正在加载原图…</span>
              </div>
            ) : errorMsg ? (
              <div className="ew-centered-state" role="alert">
                <AlertTriangle size={20} className="text-my-warning-text" />
                <p className="max-w-sm text-my-sm text-my-secondary">{errorMsg}</p>
                <Button size="sm" variant="outline" onClick={() => void fetchAttachment(current, true)}>
                  <RefreshCw size={12} />重试加载
                </Button>
              </div>
            ) : currentDataUrl ? (
              <ZoomableImageCanvas
                src={currentDataUrl}
                alt={current.filename}
                onNaturalSize={setNaturalSize}
                onLoadError={() => {
                  invalidateCachedExternalAttachment(scope, remoteId, current.id)
                  setLoadedMap((prev) => {
                    if (!prev[current.id]) return prev
                    const next = { ...prev }
                    delete next[current.id]
                    return next
                  })
                  setErrorMsg('图片内容无法正常解码显示，请重试加载或前往原工单查看。')
                }}
              />
            ) : null}

            {attachments.length > 1 && (
              <>
                <button
                  type="button"
                  aria-label="上一张截图"
                  className="ew-lightbox-nav is-prev"
                  onClick={goPrev}
                >
                  <ChevronLeft size={18} />
                </button>
                <button
                  type="button"
                  aria-label="下一张截图"
                  className="ew-lightbox-nav is-next"
                  onClick={goNext}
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

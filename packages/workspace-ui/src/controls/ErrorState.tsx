import { clsx } from 'clsx'
import { Check, ChevronRight, Copy, Loader2, RefreshCw } from 'lucide-react'
import { useId, useState, type CSSProperties, type JSX, type ReactNode } from 'react'
import { CRUX_GRID_QUADRANTS, CRUX_LOGO_CORE_PIXELS, CRUX_LOGO_ZONES } from './brand-geometry'
import { useCopyFeedback } from './use-copy-feedback'

const MAX_DIAGNOSTIC_LENGTH = 32_768
const REDACTED = '[已脱敏]'

export type ErrorStateTone = 'error' | 'warning'
export type ErrorStateLayout = 'card' | 'page' | 'compact'

export function sanitizeErrorDiagnostic(value: string): string {
  const sanitized = value
    .replace(/(\bhttps?:\/\/)[^/\s:@]+:[^/@\s]+@/gi, `$1${REDACTED}@`)
    .replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{12,}\b/g, REDACTED)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED)
    .replace(/^(\s*(?:set-cookie|cookie):\s*)[^\r\n]+/gim, `$1${REDACTED}`)
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret|token)(["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`|[^\s,;&}\]\n]+)/gi,
      (_match, key: string, separator: string) => `${key}${separator}${REDACTED}`,
    )
  return sanitized.length > MAX_DIAGNOSTIC_LENGTH
    ? `${sanitized.slice(0, MAX_DIAGNOSTIC_LENGTH)}\n\n诊断信息过长，已截断。`
    : sanitized
}

export interface BrandErrorMarkProps {
  /** 像素宽高，默认 36；<22 时自动切换为高清晰四象限微点阵 */
  readonly size?: number
  readonly tone?: ErrorStateTone
  readonly variant?: 'auto' | 'logo' | 'grid'
  readonly className?: string
  readonly label?: string
}

/**
 * 全局 Crux 品牌 Logo 异常微标：
 * 与 BrandLoader 共享同一官方 112×112 像素几何，外圈四象限采用轻盈散开复位动效，
 * 中心四枚观测核心像素以语义色双拍静息律动，克制优雅且在减弱动效下完整保留静态识别度。
 */
export function BrandErrorMark({
  size = 36,
  tone = 'error',
  variant = 'auto',
  className,
  label,
}: BrandErrorMarkProps): JSX.Element {
  const extent = Number.isFinite(size) ? Math.max(16, Math.round(size)) : 36
  const resolvedVariant = variant === 'auto' ? (extent < 22 ? 'grid' : 'logo') : variant

  return (
    <span
      className={clsx('my-brand-error', className)}
      data-tone={tone}
      data-variant={resolvedVariant}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      style={{ width: extent, height: extent }}
    >
      <svg
        viewBox="0 0 112 112"
        width={extent}
        height={extent}
        fill="currentColor"
        aria-hidden="true"
        focusable="false"
        shapeRendering={extent <= 20 ? 'crispEdges' : 'geometricPrecision'}
      >
        {resolvedVariant === 'logo' ? (
          <>
            {CRUX_LOGO_ZONES.map((zone, zoneIdx) => (
              <g
                key={zone.id}
                className="my-brand-error-zone"
                style={{
                  '--my-err-delay': `calc(${zoneIdx} * var(--my-motion-press))`,
                  '--my-err-dx': `${zone.driftX}px`,
                  '--my-err-dy': `${zone.driftY}px`,
                } as CSSProperties}
              >
                {zone.pixels.map(([x, y], idx) => (
                  <rect key={idx} x={x} y={y} width={7.8} height={7.8} rx={1.5} />
                ))}
              </g>
            ))}
            <g className="my-brand-error-core">
              {CRUX_LOGO_CORE_PIXELS.map(([x, y], idx) => (
                <rect key={idx} x={x} y={y} width={7.8} height={7.8} rx={1.5} />
              ))}
            </g>
          </>
        ) : (
          CRUX_GRID_QUADRANTS.map((quad, quadIdx) => (
            <g
              key={quad.id}
              className={quad.id === 'ne' ? 'my-brand-error-core' : 'my-brand-error-zone'}
              style={{
                '--my-err-delay': `calc(${quadIdx} * var(--my-motion-press))`,
                '--my-err-dx': `${quad.driftX}px`,
                '--my-err-dy': `${quad.driftY}px`,
              } as CSSProperties}
            >
              <rect x={quad.x} y={quad.y} width={13.8} height={13.8} rx={2.4} />
              <rect x={quad.x + 16.2} y={quad.y} width={13.8} height={13.8} rx={2.4} />
              <rect x={quad.x} y={quad.y + 16.2} width={13.8} height={13.8} rx={2.4} />
              <rect x={quad.x + 16.2} y={quad.y + 16.2} width={13.8} height={13.8} rx={2.4} />
            </g>
          ))
        )}
      </svg>
    </span>
  )
}

export interface ErrorStateAction {
  readonly label: string
  readonly onClick: () => void
  readonly loading?: boolean
  readonly disabled?: boolean
}

export interface ErrorStateProps {
  readonly title?: ReactNode
  readonly description?: ReactNode
  readonly badge?: string
  readonly diagnostic?: string
  readonly tone?: ErrorStateTone
  readonly layout?: ErrorStateLayout
  readonly primaryAction?: ErrorStateAction
  readonly secondaryAction?: ErrorStateAction
  readonly actions?: ReactNode
  readonly className?: string
}

/**
 * 全局统一的品牌 Logo 错误展示组件：
 * - `layout="card"`：中性浮层卡片 + 品牌微标底座 + 柔光涟漪 + 可折叠诊断日志，适合页面内联告警或加载降级；
 * - `layout="page"`：居中通透画布态，与 LoadingState / PageLoading 形成对称视觉体系；
 * - `layout="compact"`：紧凑单行卡片，适合侧栏与嵌入式小面板。
 */
export function ErrorState({
  title = '暂时无法显示内容',
  description,
  badge,
  diagnostic,
  tone = 'error',
  layout = 'card',
  primaryAction,
  secondaryAction,
  actions,
  className,
}: ErrorStateProps): JSX.Element {
  const headingId = useId()
  const diagId = `${headingId}-diag`
  const [expanded, setExpanded] = useState(false)
  const cleanDiagnostic = diagnostic?.trim() ? sanitizeErrorDiagnostic(diagnostic.trim()) : undefined
  const copy = useCopyFeedback(cleanDiagnostic ?? '')

  const markSize = layout === 'page' ? 48 : layout === 'compact' ? 22 : 34
  const hasActions = Boolean(primaryAction || secondaryAction || actions || cleanDiagnostic)

  const renderPrimaryBtn = primaryAction ? (
    <button
      type="button"
      className="my-control my-control-sm my-button-soft"
      disabled={primaryAction.disabled || primaryAction.loading}
      onClick={primaryAction.onClick}
    >
      {primaryAction.loading && (
        <RefreshCw size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
      )}
      <span>{primaryAction.label}</span>
    </button>
  ) : null

  const renderSecondaryBtn = secondaryAction ? (
    <button
      type="button"
      className="my-control my-control-sm my-button-outline"
      disabled={secondaryAction.disabled || secondaryAction.loading}
      onClick={secondaryAction.onClick}
    >
      <span>{secondaryAction.label}</span>
    </button>
  ) : null

  const renderDiagToggle = cleanDiagnostic ? (
    <button
      type="button"
      className="my-control my-control-sm my-button-ghost my-error-state-detail-toggle"
      aria-expanded={expanded}
      aria-controls={diagId}
      onClick={() => setExpanded((prev) => !prev)}
    >
      <ChevronRight
        size={12}
        className={clsx('my-error-state-chevron', expanded && 'is-open')}
        aria-hidden="true"
      />
      <span>{expanded ? '收起详情' : '技术详情'}</span>
    </button>
  ) : null

  const diagnosticDrawer = cleanDiagnostic ? (
    <div
      id={diagId}
      className="my-error-diagnostic-drawer"
      data-open={expanded ? 'true' : 'false'}
      aria-hidden={!expanded || undefined}
    >
      <div className="my-error-diagnostic-inner">
        <div className="my-error-diagnostic-box">
          <div className="my-error-diagnostic-head">
            <span className="my-error-diagnostic-label">诊断详情</span>
            <button
              type="button"
              className="my-error-copy-btn"
              disabled={copy.status === 'copying'}
              onClick={() => void copy.copy(cleanDiagnostic)}
            >
              {copy.status === 'copying' ? (
                <Loader2 size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : copy.status === 'copied' ? (
                <Check size={12} aria-hidden="true" />
              ) : (
                <Copy size={12} aria-hidden="true" />
              )}
              <span>{copy.status === 'copied' ? '已复制' : '复制'}</span>
            </button>
          </div>
          <pre className="my-error-diagnostic-pre my-scrollbar" tabIndex={expanded ? 0 : -1}>
            {cleanDiagnostic}
          </pre>
        </div>
      </div>
    </div>
  ) : null

  if (layout === 'page') {
    return (
      <section
        className={clsx('my-error-state', className)}
        data-layout="page"
        data-tone={tone}
        role="alert"
        aria-labelledby={headingId}
      >
        <div className="my-error-state-aura" aria-hidden="true">
          <span className="my-error-state-ripple" />
          <div className="my-error-state-pedestal is-page">
            <BrandErrorMark size={markSize} tone={tone} variant="logo" />
          </div>
        </div>

        <div className="my-error-state-copy is-centered">
          <div className="my-error-state-head is-centered">
            <h3 id={headingId} className="my-error-state-title">{title}</h3>
            {badge && <span className="my-error-state-badge">{badge}</span>}
          </div>
          {description && <p className="my-error-state-desc">{description}</p>}
        </div>

        {hasActions && (
          <div className="my-error-state-actions is-centered">
            {renderPrimaryBtn}
            {renderSecondaryBtn}
            {actions}
            {renderDiagToggle}
          </div>
        )}

        {diagnosticDrawer && <div className="my-error-state-page-diag">{diagnosticDrawer}</div>}
      </section>
    )
  }

  return (
    <article
      className={clsx('my-error-state', className)}
      data-layout={layout}
      data-tone={tone}
      role="alert"
      aria-labelledby={headingId}
    >
      <div className="my-error-state-main">
        <div className="my-error-state-pedestal" aria-hidden="true">
          <span className="my-error-state-ripple" />
          <BrandErrorMark size={markSize} tone={tone} variant={layout === 'compact' ? 'grid' : 'logo'} />
        </div>

        <div className="my-error-state-copy">
          <div className="my-error-state-head">
            <h3 id={headingId} className="my-error-state-title">{title}</h3>
            {badge && <span className="my-error-state-badge">{badge}</span>}
          </div>
          {description && <p className="my-error-state-desc">{description}</p>}
        </div>

        {hasActions && (
          <div className="my-error-state-actions">
            {renderDiagToggle}
            {renderSecondaryBtn}
            {renderPrimaryBtn}
            {actions}
          </div>
        )}
      </div>

      {diagnosticDrawer}
    </article>
  )
}

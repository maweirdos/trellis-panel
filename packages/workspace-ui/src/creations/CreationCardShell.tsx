import type { JSX, RefObject } from 'react'

export type CreationCardBadgeTone =
  | 'design'
  | 'document'
  | 'slides'
  | 'chart'
  | 'prototype'
  | 'whiteboard'
  | 'neutral'

export function badgeToneForArtifactType(typeId: string): CreationCardBadgeTone {
  switch (typeId) {
    case 'design':
    case 'design-system':
    case 'motion':
      return 'design'
    case 'slides':
      return 'slides'
    case 'whiteboard':
      return 'whiteboard'
    case 'sheets':
    case 'data':
      return 'chart'
    case 'page':
    case 'docs':
      return 'document'
    default:
      return 'neutral'
  }
}

export function CreationCardShell({
  title,
  description,
  openLabel,
  icon,
  badgeTone = 'neutral',
  stage,
  actions,
  menuOpen = false,
  onOpen,
  cardRef
}: {
  readonly title: string
  readonly description: string
  readonly openLabel?: string
  readonly icon: JSX.Element
  readonly badgeTone?: CreationCardBadgeTone
  readonly stage: JSX.Element
  readonly actions?: JSX.Element
  readonly menuOpen?: boolean
  readonly onOpen: () => void
  readonly cardRef?: RefObject<HTMLElement>
}): JSX.Element {
  return (
    <article
      ref={cardRef}
      className="design-library-card"
      data-menu-open={menuOpen ? 'true' : undefined}
    >
      <button
        type="button"
        className="creation-card-open-trigger"
        aria-label={openLabel ?? `打开「${title}」`}
        onClick={onOpen}
      />
      <div className="creation-card-stage" aria-hidden="true">
        {stage}
      </div>
      <div className="design-library-caption">
        <div className={`creation-icon-badge creation-icon-badge--${badgeTone}`} aria-hidden="true">
          {icon}
        </div>
        <div className="design-library-caption-text">
          <div className="my-item-title creation-truncate" title={title}>{title}</div>
          <div className="my-item-description creation-truncate" title={description}>{description}</div>
        </div>
        {actions && <div className="creation-card-actions">{actions}</div>}
      </div>
    </article>
  )
}

function schematicVariant(kind: string): 'web' | 'slides' | 'docs' | 'data' | 'board' {
  switch (kind) {
    case 'slides':
      return 'slides'
    case 'docs':
    case 'document':
      return 'docs'
    case 'sheets':
    case 'data':
    case 'chart':
      return 'data'
    case 'whiteboard':
      return 'board'
    default:
      return 'web'
  }
}

export function CreationStageSchematic({
  kind,
  tone,
  hint
}: {
  readonly kind: string
  readonly tone?: CreationCardBadgeTone
  readonly hint?: string
}): JSX.Element {
  const variant = schematicVariant(kind)
  const resolvedTone = tone ?? badgeToneForArtifactType(kind)

  return (
    <div className={`creation-schematic creation-schematic--${resolvedTone}`}>
      <div className="creation-schematic-sheet">
        {variant === 'web' && (
          <div className="creation-schematic-web">
            <div className="creation-schematic-bar">
              <span className="creation-schematic-accent" />
              <span className="creation-schematic-pill" />
            </div>
            <div className="creation-schematic-hero" />
            <div className="creation-schematic-split">
              <div className="creation-schematic-block" />
              <div className="creation-schematic-block" />
            </div>
          </div>
        )}
        {variant === 'slides' && (
          <div className="creation-schematic-slides">
            <span className="creation-schematic-accent" />
            <div className="creation-schematic-slide-title" />
            <div className="creation-schematic-slide-sub" />
            <div className="creation-schematic-hero" />
          </div>
        )}
        {variant === 'docs' && (
          <div className="creation-schematic-docs">
            <span className="creation-schematic-accent" />
            <div className="creation-schematic-line creation-schematic-line--lg" />
            <div className="creation-schematic-line" />
            <div className="creation-schematic-line creation-schematic-line--md" />
            <div className="creation-schematic-line creation-schematic-line--sm" />
          </div>
        )}
        {variant === 'data' && (
          <div className="creation-schematic-data">
            <div className="creation-schematic-bars">
              <span style={{ height: '38%' }} />
              <span style={{ height: '64%' }} />
              <span className="is-accent" style={{ height: '86%' }} />
              <span style={{ height: '54%' }} />
              <span style={{ height: '72%' }} />
            </div>
            <div className="creation-schematic-line creation-schematic-line--sm" />
          </div>
        )}
        {variant === 'board' && (
          <div className="creation-schematic-board">
            <div className="creation-schematic-node creation-schematic-node--a" />
            <div className="creation-schematic-node creation-schematic-node--b is-accent" />
            <div className="creation-schematic-node creation-schematic-node--c" />
          </div>
        )}
      </div>
      {hint && <span className="creation-schematic-hint">{hint}</span>}
    </div>
  )
}

import { useState, type JSX } from 'react'
import {
  ArrowUpRight,
  BarChart3,
  Clapperboard,
  ExternalLink,
  FileText,
  Globe,
  Layers,
  LayoutGrid,
  MoreHorizontal,
  Palette,
  Pencil,
  Presentation,
  Table2,
  Trash2
} from 'lucide-react'
import { OPEN_ARTIFACT_TYPE_CATALOG, type OpenArtifactSummary } from '../../../shared/open-artifact'
import { Dropdown, DropdownDivider, DropdownItem } from '../my/ui'
import './open-artifact.css'

function iconForArtifactType(typeId: string) {
  switch (typeId) {
    case 'docs': return FileText
    case 'slides': return Presentation
    case 'whiteboard': return LayoutGrid
    case 'design': return Globe
    case 'design-system': return Palette
    case 'sheets': return Table2
    case 'data': return BarChart3
    case 'motion': return Clapperboard
    default: return Layers
  }
}

function labelForArtifactType(typeId: string, fallback: string): string {
  return OPEN_ARTIFACT_TYPE_CATALOG.find((item) => item.id === typeId)?.label ?? fallback
}

function formatRelative(iso: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const diff = Math.max(0, Date.now() - ts)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  return new Date(ts).toLocaleDateString()
}

function ArtifactActionMenu({
  title,
  triggerClassName,
  onOpen,
  onRename,
  onOpenExternal,
  onDelete,
  onOpenChange
}: {
  readonly title: string
  readonly triggerClassName: string
  readonly onOpen: () => void
  readonly onRename?: () => void
  readonly onOpenExternal?: () => void
  readonly onDelete?: () => void
  readonly onOpenChange?: (open: boolean) => void
}): JSX.Element {
  return (
    <Dropdown
      align="right"
      onOpenChange={onOpenChange}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className={triggerClassName}
          title={`管理「${title}」`}
          aria-label={`更多操作：${title}`}
          aria-expanded={open}
          onClick={(event) => {
            event.stopPropagation()
            toggle()
          }}
        >
          <MoreHorizontal size={15} aria-hidden="true" />
        </button>
      )}
    >
      {(close) => (
        <>
          <DropdownItem
            icon={<ArrowUpRight size={14} />}
            onClick={() => {
              close()
              onOpen()
            }}
          >
            打开画布
          </DropdownItem>
          {onRename && (
            <DropdownItem
              icon={<Pencil size={14} />}
              onClick={() => {
                close()
                onRename()
              }}
            >
              编辑标题
            </DropdownItem>
          )}
          {onOpenExternal && (
            <DropdownItem
              icon={<ExternalLink size={14} />}
              onClick={() => {
                close()
                onOpenExternal()
              }}
            >
              在系统浏览器中打开
            </DropdownItem>
          )}
          {onDelete && (
            <>
              <DropdownDivider />
              <DropdownItem
                danger
                icon={<Trash2 size={14} />}
                onClick={() => {
                  close()
                  onDelete()
                }}
              >
                删除产物
              </DropdownItem>
            </>
          )}
        </>
      )}
    </Dropdown>
  )
}

export function OpenArtifactCard({
  item,
  layout,
  onOpen,
  onRename,
  onOpenExternal,
  onDelete
}: {
  readonly item: OpenArtifactSummary
  readonly layout: 'grid' | 'list'
  readonly onOpen: () => void
  readonly onRename?: () => void
  readonly onOpenExternal?: () => void
  readonly onDelete?: () => void
}): JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false)
  const Icon = iconForArtifactType(item.type)
  const typeLabel = labelForArtifactType(item.type, item.typeTitle)
  const relative = formatRelative(item.updatedAt)
  const hasActions = Boolean(onRename || onOpenExternal || onDelete)

  if (layout === 'list') {
    return (
      <div className="oa-list-row">
        <button type="button" className="oa-list-row-main" onClick={onOpen}>
          <div className="creation-icon-badge creation-icon-badge--document" aria-hidden="true">
            <Icon size={14} />
          </div>
          <span className="creation-list-title">
            <span className="my-item-title creation-truncate">{item.title}</span>
            <span className="my-item-description creation-truncate">{`/artifacts · ${relative}`}</span>
          </span>
          <span className="creation-list-kind creation-meta">{typeLabel}</span>
          <span className="creation-list-revision creation-meta">
            {item.publicUrl ? '已同步至服务器' : '本机保存'}
          </span>
          <span className="creation-list-date creation-meta">
            更新于 {Number.isFinite(Date.parse(item.updatedAt)) ? new Date(item.updatedAt).toLocaleDateString() : '-'}
          </span>
        </button>
        <div className="oa-list-row-actions">
          {hasActions && (
            <ArtifactActionMenu
              title={item.title}
              triggerClassName="my-icon-control"
              onOpen={onOpen}
              onRename={onRename}
              onOpenExternal={onOpenExternal}
              onDelete={onDelete}
            />
          )}
          <button
            type="button"
            className="my-icon-control"
            aria-label={`打开「${item.title}」`}
            onClick={onOpen}
          >
            <ArrowUpRight className="creation-list-arrow" size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="oa-card-host">
      <article
        className="design-library-card"
        onClick={onOpen}
        role="button"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onOpen()
          }
        }}
      >
        <div className="design-library-artboard-wrapper">
          <div className="design-library-artboard-sheet">
            <div className="design-card-placeholder" aria-hidden="true">
              <div className="flex flex-col items-center justify-center gap-2 text-my-tertiary">
                <Icon size={24} />
                <span className="text-my-xs">{typeLabel}</span>
              </div>
            </div>
          </div>
        </div>
        <div className="design-library-caption">
          <div className="creation-icon-badge creation-icon-badge--document" aria-hidden="true">
            <Icon size={14} />
          </div>
          <div className="design-library-caption-text">
            <div className="my-item-title creation-truncate" title={item.title}>{item.title}</div>
            <div className="my-item-description creation-truncate">{`${typeLabel} · ${relative}`}</div>
          </div>
        </div>
      </article>
      {hasActions && (
        <div className="oa-card-menu-anchor" data-menu-open={menuOpen ? 'true' : undefined}>
          <ArtifactActionMenu
            title={item.title}
            triggerClassName="oa-card-menu-btn"
            onOpen={onOpen}
            onRename={onRename}
            onOpenExternal={onOpenExternal}
            onDelete={onDelete}
            onOpenChange={setMenuOpen}
          />
        </div>
      )}
    </div>
  )
}

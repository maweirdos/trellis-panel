import { useEffect, useState, type JSX } from 'react'
import { ArrowUpRight, ExternalLink, FileText, GitCommitHorizontal, Globe, Lock } from 'lucide-react'
import {
  hasExternalWorkLinkResolver,
  type ExternalDocReference,
  type ExternalLinkPreview
} from '@shared/external-work'
import { api, hasIpc } from '../api'
import { useApp } from '../store'
import { IntegrationProductIcon } from '../my/pages/integrations/IntegrationProductIcon'
import { Tooltip } from '../my/ui'
import { ByteBoundedLruCache, registerHiddenCacheCleaner } from '../utils/memory-hygiene'

const cardCache = new ByteBoundedLruCache<string, ExternalLinkPreview>({
  maxEntries: 64,
  maxBytes: 4 * 1024 * 1024,
  maxItemBytes: 512 * 1024,
  estimateBytes: (url, item) => (url.length + (item.title?.length ?? 0) + (item.excerpt?.length ?? 0) + (item.imageUrl?.length ?? 0) + (item.faviconUrl?.length ?? 0)) * 2 + 256
})

registerHiddenCacheCleaner('external-link-card-cache', () => {
  cardCache.clear()
})

function formatShortDate(ms: number | null | undefined): string {
  if (!ms) return ''
  return new Date(ms).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
}

function fallbackSiteName(doc: ExternalDocReference): string {
  switch (doc.provider) {
    case 'feishu': return '飞书知识库'
    case 'dingtalk': return '钉钉文档'
    case 'yuque': return '语雀文档'
    case 'confluence': return 'Confluence'
    default: {
      try { return new URL(doc.url).hostname.replace(/^www\./i, '') } catch { return '外部链接' }
    }
  }
}

export interface ExternalLinkSummaryCardProps {
  doc: ExternalDocReference
  onPreview: (doc: ExternalDocReference, preview: ExternalLinkPreview | null) => void
}

/**
 * 图 4 风格统一外链摘要卡：
 * - 自动在后台调用守护进程 resolveLink(mode='card') 解析飞书/GitLab/网页元信息
 * - 顶部：来源图标 + 站点/产品名 + 日期 + 外部打开按钮
 * - 主体：可选封面缩略图 + 可点击标题 + 2~3 行真实摘要 + 未授权时的一键授权引导
 */
export function ExternalLinkSummaryCard({
  doc,
  onPreview
}: ExternalLinkSummaryCardProps): JSX.Element {
  const [preview, setPreview] = useState<ExternalLinkPreview | null>(() => {
    const cached = cardCache.get(doc.url)
    return cached.hit ? cached.value : null
  })
  const [loading, setLoading] = useState<boolean>(() => !cardCache.has(doc.url))

  useEffect(() => {
    const cached = cardCache.get(doc.url)
    if (cached.hit) {
      setPreview(cached.value)
      setLoading(false)
      return
    }
    if (!hasIpc || !hasExternalWorkLinkResolver(api.externalWork)) {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void api.externalWork.resolveLink({ url: doc.url, mode: 'card' }).then((res) => {
      if (cancelled) return
      if (res.ok) {
        if (res.data.status !== 'needs_auth') cardCache.set(doc.url, res.data)
        setPreview(res.data)
      }
      setLoading(false)
    }).catch(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [doc.url])

  const siteName = preview?.siteName || fallbackSiteName(doc)
  const title = preview?.title || doc.title
  const excerpt = preview?.excerpt || (loading ? '正在获取链接摘要…' : '')
  const dateText = formatShortDate(preview?.updatedAt ?? doc.sourceAt)

  const renderSourceIcon = (): JSX.Element => {
    if (preview?.source === 'feishu' || doc.provider === 'feishu') {
      return <IntegrationProductIcon provider="feishu" size="sm" />
    }
    if (preview?.source === 'gitlab') {
      return <IntegrationProductIcon provider="gitlab" size="sm" />
    }
    if (preview?.faviconUrl) {
      return <img src={preview.faviconUrl} alt="" className="ew-link-favicon" />
    }
    if (preview?.kind === 'commit' || preview?.kind === 'mr') {
      return <GitCommitHorizontal size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
    }
    if (doc.provider !== 'generic') {
      return <FileText size={13} className="shrink-0 text-my-info-text" aria-hidden="true" />
    }
    return <Globe size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
  }

  return (
    <article className="ew-link-card">
      <div className="ew-link-card-head">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {renderSourceIcon()}
          <span className="truncate text-my-2xs text-my-tertiary">{siteName}</span>
          {dateText && <span className="shrink-0 text-my-2xs tabular-nums text-my-tertiary">· {dateText}</span>}
          {preview?.status === 'needs_auth' && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-my-base bg-my-layer-2 px-1.5 py-0.5 text-my-2xs text-my-tertiary">
              <Lock size={10} aria-hidden="true" />
              <span>待授权</span>
            </span>
          )}
        </div>
        {hasIpc && (
          <Tooltip label="在外部浏览器打开">
            <button
              type="button"
              aria-label={`在浏览器中打开 ${title}`}
              className="ew-icon-btn shrink-0"
              onClick={(event) => {
                event.stopPropagation()
                void api.openExternal(doc.url)
              }}
            >
              <ArrowUpRight size={13} />
            </button>
          </Tooltip>
        )}
      </div>

      <div className="ew-link-card-body">
        {preview?.imageUrl && (
          <button
            type="button"
            className="ew-link-card-cover-btn"
            onClick={() => onPreview(doc, preview)}
            aria-label={`预览 ${title}`}
          >
            <img src={preview.imageUrl} alt="" className="ew-link-card-cover" />
          </button>
        )}

        <div className="min-w-0 flex-1">
          <button
            type="button"
            className="ew-link-card-title"
            onClick={() => onPreview(doc, preview)}
          >
            <ExternalLink size={12} className="mt-0.5 shrink-0 opacity-70" aria-hidden="true" />
            <span className="line-clamp-2 text-left">{title}</span>
          </button>

          {excerpt && (
            <p className="mt-1 line-clamp-3 text-my-xs leading-relaxed text-my-secondary">
              {excerpt}
            </p>
          )}

          {preview?.status === 'needs_auth' && preview.needsIntegrationProvider && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="text-my-2xs text-my-info-text hover:underline"
                onClick={() => useApp.getState().setPage('integrations')}
              >
                前往「应用集成」完成授权，开启应用内全文预览 →
              </button>
            </div>
          )}
        </div>
      </div>
    </article>
  )
}

import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ComponentProps, type JSX } from 'react'
import { clsx } from 'clsx'
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FileText,
  GitCommitHorizontal,
  Loader2,
  Lock,
  RefreshCw,
  Sparkles
} from 'lucide-react'
import {
  hasExternalWorkLinkResolver,
  type ExternalCodeActivity,
  type ExternalDocReference,
  type ExternalLinkDiffFile,
  type ExternalLinkPreview,
  type ExternalWorkAttachment,
  type ExternalWorkScope
} from '@shared/external-work'
import { api, hasIpc } from '../api'
import { MarkdownView } from '../components/MarkdownView'
import { useApp } from '../store'
import { IntegrationProductIcon } from '../my/pages/integrations/IntegrationProductIcon'
import { Button } from '../my/ui'
import { ZoomableImageCanvas } from './ExternalImageViewer'
import {
  getCachedExternalAttachment,
  invalidateCachedExternalAttachment,
  loadExternalAttachment
} from './attachment-cache'
import { formatDateTime } from './format'

const DOC_PROVIDER_LABELS: Record<ExternalDocReference['provider'], string> = {
  feishu: '飞书云文档',
  dingtalk: '钉钉文档',
  yuque: '语雀文档',
  confluence: 'Confluence',
  generic: '外部文档'
}

/** 伴随舞台侧栏看图面板（无重复二层顶栏，直接使用可滚轮缩放、可拖拽平移画布）。 */
export function ExternalAttachmentPreview({
  scope,
  remoteId,
  displayKey,
  issueUrl,
  attachment,
  onReferenceToAgent
}: {
  scope: ExternalWorkScope
  remoteId: string
  displayKey: string
  issueUrl: string
  attachment: ExternalWorkAttachment
  onReferenceToAgent: (draftText: string) => void
}): JSX.Element {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; dataUrl: string; size: number; mimeType: string }
    | { status: 'error'; message: string }
  >(() => {
    const hit = getCachedExternalAttachment(scope, remoteId, attachment.id)
    return hit
      ? { status: 'ready', dataUrl: hit.url, size: hit.size, mimeType: hit.mimeType }
      : { status: 'loading' }
  })
  const mounted = useRef(true)

  const load = useCallback(async (force = false) => {
    if (force) {
      invalidateCachedExternalAttachment(scope, remoteId, attachment.id)
    } else {
      const hit = getCachedExternalAttachment(scope, remoteId, attachment.id)
      if (hit) {
        setState({ status: 'ready', dataUrl: hit.url, size: hit.size, mimeType: hit.mimeType })
        return
      }
    }
    setState({ status: 'loading' })
    const result = await loadExternalAttachment(scope, remoteId, attachment.id)
    if (!mounted.current) return
    if (!result.ok) {
      setState({ status: 'error', message: result.error })
      return
    }
    setState({
      status: 'ready',
      dataUrl: result.data.url,
      size: result.data.size,
      mimeType: result.data.mimeType
    })
  }, [scope, remoteId, attachment.id])

  useEffect(() => {
    mounted.current = true
    void load()
    return () => { mounted.current = false }
  }, [load])

  return (
    <div className="ew-companion-panel">
      <div className="ew-companion-image-host">
        {state.status === 'loading' && (
          <div className="ew-centered-state" role="status">
            <Loader2 size={18} className="animate-spin motion-reduce:animate-none text-my-icon-secondary" />
            <span className="text-my-xs text-my-tertiary">正在加载原图…</span>
          </div>
        )}
        {state.status === 'error' && (
          <div className="ew-centered-state" role="alert">
            <AlertTriangle size={18} className="text-my-warning-text" />
            <p className="max-w-sm text-my-sm text-my-secondary">{state.message}</p>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => void load(true)}>
                <RefreshCw size={12} />重试拉取
              </Button>
              {hasIpc && issueUrl && (
                <Button size="sm" variant="ghost" onClick={() => void api.openExternal(issueUrl)}>
                  <ArrowUpRight size={12} />打开原工单
                </Button>
              )}
            </div>
          </div>
        )}
        {state.status === 'ready' && (
          <>
            <ZoomableImageCanvas
              src={state.dataUrl}
              alt={attachment.filename}
              onLoadError={() => {
                invalidateCachedExternalAttachment(scope, remoteId, attachment.id)
                setState({ status: 'error', message: '图片内容无法正常解码显示，请重试拉取或在原工单中查看。' })
              }}
            />
            <div className="ew-companion-floating-action">
              <Button
                size="sm"
                variant="surface"
                onClick={() => onReferenceToAgent(`请结合工单 ${displayKey} 的截图附件「${attachment.filename}」帮我分析问题原因与对应页面代码：`)}
              >
                <Sparkles size={12} />
                <span>引用问 Agent</span>
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** 伴随舞台原位文档阅读器：已授权飞书/GitLab Markdown 直接全篇渲染，并支持把全文一键带给 Agent。 */
export function ExternalDocPreview({
  displayKey,
  doc,
  initialPreview,
  onReferenceToAgent
}: {
  displayKey: string
  doc: ExternalDocReference
  initialPreview?: ExternalLinkPreview | null
  onReferenceToAgent: (draftText: string) => void
}): JSX.Element {
  const [preview, setPreview] = useState<ExternalLinkPreview | null>(initialPreview ?? null)
  const [loading, setLoading] = useState(true)
  const [copied, setCopied] = useState(false)
  const mounted = useRef(true)
  const providerLabel = DOC_PROVIDER_LABELS[doc.provider]

  const loadFull = useCallback(async () => {
    if (!hasIpc || !hasExternalWorkLinkResolver(api.externalWork)) {
      setLoading(false)
      return
    }
    setLoading(true)
    const res = await api.externalWork.resolveLink({ url: doc.url, mode: 'full' })
    if (!mounted.current) return
    if (res.ok) setPreview(res.data)
    setLoading(false)
  }, [doc.url])

  useEffect(() => {
    mounted.current = true
    void loadFull()
    return () => { mounted.current = false }
  }, [loadFull])

  const copyLink = (): void => {
    void navigator.clipboard.writeText(doc.url).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
      useApp.getState().pushToast({ kind: 'success', title: '已复制文档链接' })
    }).catch(() => undefined)
  }

  const displayTitle = preview?.title || doc.title
  const fullMarkdown = preview?.contentMarkdown?.trim() || ''

  const handleSendToAgent = (): void => {
    if (fullMarkdown) {
      const snippet = fullMarkdown.slice(0, 6000)
      onReferenceToAgent(
        `请结合工单 ${displayKey} 关联的文档「${displayTitle}」（${doc.url}）帮我梳理核心需求口径与代码改动方案：\n\n---\n${snippet}${fullMarkdown.length > 6000 ? '\n...(文档较长已截断)' : ''}`
      )
      return
    }
    onReferenceToAgent(`请结合工单 ${displayKey} 关联的${providerLabel}「${displayTitle}」（${doc.url}）帮我梳理核心需求口径与实现要点：`)
  }

  return (
    <div className="ew-companion-panel">
      <div className="ew-doc-stage my-scrollbar">
        <div className="mx-auto flex w-full max-w-[72ch] flex-col gap-4">
          {/* 顶部文档身份与一键动作条（克制排布，零二层顶栏） */}
          <header className="flex flex-col gap-2.5 border-b border-my-line pb-4">
            <div className="flex flex-wrap items-center gap-2 text-my-2xs text-my-tertiary">
              {doc.provider === 'feishu' || preview?.source === 'feishu' ? (
                <IntegrationProductIcon provider="feishu" size="sm" />
              ) : preview?.source === 'gitlab' ? (
                <IntegrationProductIcon provider="gitlab" size="sm" />
              ) : (
                <FileText size={13} className="text-my-info-text" />
              )}
              <span>{preview?.siteName || providerLabel}</span>
              {(preview?.updatedAt ?? doc.sourceAt) && (
                <span>· 更新于 {formatDateTime(preview?.updatedAt ?? doc.sourceAt)}</span>
              )}
            </div>
            <h2 className="text-my-title font-semibold leading-snug text-my-primary">{displayTitle}</h2>
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <Button size="sm" variant="primary" onClick={handleSendToAgent}>
                <Sparkles size={12} />
                <span>{fullMarkdown ? '带文档全文问 Agent' : '交给 Agent 分析'}</span>
              </Button>
              {hasIpc && (
                <Button size="sm" variant="outline" onClick={() => void api.openExternal(doc.url)}>
                  <ArrowUpRight size={12} />
                  <span>浏览器打开</span>
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={copyLink}>
                {copied ? <Check size={12} /> : <Copy size={12} />}
                <span>{copied ? '已复制' : '复制链接'}</span>
              </Button>
              <Button size="sm" variant="ghost" disabled={loading} onClick={() => void loadFull()}>
                <RefreshCw size={12} className={clsx(loading && 'animate-spin motion-reduce:animate-none')} />
                <span>刷新</span>
              </Button>
            </div>
          </header>

          {loading && !fullMarkdown && (
            <div className="ew-centered-state py-10" role="status">
              <Loader2 size={18} className="animate-spin motion-reduce:animate-none text-my-icon-secondary" />
              <span className="text-my-xs text-my-tertiary">正在拉取文档内容…</span>
            </div>
          )}

          {!loading && fullMarkdown && (
            <article className="my-chat-prose ew-markdown-body">
              <MarkdownView content={fullMarkdown} />
            </article>
          )}

          {!loading && !fullMarkdown && (
            <div className="ew-doc-card">
              {preview?.imageUrl && (
                <img src={preview.imageUrl} alt="" className="max-h-52 w-full rounded-my-base object-cover" />
              )}
              <div className="space-y-1.5">
                {preview?.status === 'needs_auth' && (
                  <p className="flex items-center gap-1.5 text-my-xs font-medium text-my-warning-text">
                    <Lock size={13} />
                    <span>尚未获得文档读取授权</span>
                  </p>
                )}
                <p className="text-my-sm leading-relaxed text-my-secondary">
                  {preview?.excerpt || '该链接暂不支持应用内全文提取，你可以点击上方按钮在浏览器中阅读或交给 Agent 协助处理。'}
                </p>
                <p className="break-all font-mono text-my-2xs text-my-tertiary">{doc.url}</p>
              </div>
              {preview?.needsIntegrationProvider && (
                <div className="flex items-center gap-2 border-t border-my-line pt-3">
                  <Button size="sm" variant="soft" onClick={() => useApp.getState().setPage('integrations')}>
                    前往「应用集成」完成授权
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function DiffFileSection({ file, defaultOpen }: { file: ExternalLinkDiffFile; defaultOpen: boolean }): JSX.Element {
  const [open, setOpen] = useState(defaultOpen)
  const displayPath = file.renamedFile && file.oldPath !== file.newPath
    ? `${file.oldPath} → ${file.newPath}`
    : (file.newPath || file.oldPath)
  const badge = file.newFile ? '新增' : file.deletedFile ? '删除' : file.renamedFile ? '重命名' : null

  return (
    <section className="ew-diff-file">
      <button
        type="button"
        aria-expanded={open}
        className="ew-diff-file-head"
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown size={13} className="shrink-0 text-my-icon-tertiary" /> : <ChevronRight size={13} className="shrink-0 text-my-icon-tertiary" />}
        <FileCode2 size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-left font-mono text-my-xs text-my-primary">{displayPath}</span>
        {badge && <span className="my-chip shrink-0">{badge}</span>}
        <span className="shrink-0 font-mono text-my-2xs tabular-nums text-my-success-text">+{file.additions}</span>
        <span className="shrink-0 font-mono text-my-2xs tabular-nums text-my-danger-text">-{file.deletions}</span>
      </button>

      {open && (
        <div className="ew-diff-code my-scrollbar">
          {file.diff ? (
            file.diff.split('\n').map((line, idx) => {
              const kind = line.startsWith('@@')
                ? 'is-hunk'
                : line.startsWith('+') && !line.startsWith('+++')
                  ? 'is-add'
                  : line.startsWith('-') && !line.startsWith('---')
                    ? 'is-del'
                    : ''
              return (
                <div key={idx} className={clsx('ew-diff-line', kind)}>
                  {line || ' '}
                </div>
              )
            })
          ) : (
            <p className="px-3 py-2 text-my-2xs text-my-tertiary">（二进制文件或空变更，无文本差异）</p>
          )}
        </div>
      )}
    </section>
  )
}

/** 伴随舞台 GitLab 提交 / MR 原位代码 Diff 查看器（复用已授权 GitLab read_api 凭据）。 */
export function ExternalGitLabDiffPanel({
  displayKey,
  activity,
  onReferenceToAgent
}: {
  displayKey: string
  activity: ExternalCodeActivity
  onReferenceToAgent: (draftText: string) => void
}): JSX.Element {
  const [preview, setPreview] = useState<ExternalLinkPreview | null>(null)
  const [loading, setLoading] = useState(true)
  const mounted = useRef(true)

  const load = useCallback(async () => {
    if (!hasIpc || !hasExternalWorkLinkResolver(api.externalWork)) {
      setLoading(false)
      return
    }
    setLoading(true)
    const res = await api.externalWork.resolveLink({ url: activity.url, mode: 'full' })
    if (!mounted.current) return
    if (res.ok) setPreview(res.data)
    setLoading(false)
  }, [activity.url])

  useEffect(() => {
    mounted.current = true
    void load()
    return () => { mounted.current = false }
  }, [load])

  const diffFiles = preview?.diffFiles ?? []
  const meta = preview?.commitMeta
  const title = preview?.title || activity.message || activity.summary

  const askAgentWithDiff = (): void => {
    const fileSummary = diffFiles.slice(0, 12).map((f) => `- ${f.newPath || f.oldPath} (+${f.additions}/-${f.deletions})`).join('\n')
    const draft = [
      `请结合工单 ${displayKey} 的代码提交 ${activity.refLabel}（${activity.repo}${activity.branch ? ` · ${activity.branch}` : ''}）帮我审查改动或排查关联问题：`,
      `提交说明：${title}`,
      fileSummary ? `\n涉及文件：\n${fileSummary}` : '',
      `提交链接：${activity.url}`
    ].filter(Boolean).join('\n')
    onReferenceToAgent(draft)
  }

  return (
    <div className="ew-companion-panel">
      <div className="ew-doc-stage my-scrollbar">
        <div className="flex flex-col gap-4">
          <header className="flex flex-col gap-2 border-b border-my-line pb-3.5">
            <div className="flex flex-wrap items-center gap-2 text-my-2xs text-my-tertiary">
              <IntegrationProductIcon provider="gitlab" size="sm" />
              <span className="rounded-my-base bg-my-layer-2 px-1.5 py-0.5 font-mono text-my-secondary">{activity.refLabel}</span>
              <span>{activity.repo}</span>
              {activity.branch && <span>· {activity.branch}</span>}
              <span>· {preview?.author || activity.author}</span>
              {(preview?.updatedAt ?? activity.at) && <span>· {formatDateTime(preview?.updatedAt ?? activity.at)}</span>}
            </div>

            <h2 className="text-my-md font-semibold leading-snug text-my-primary">{title}</h2>

            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <Button size="sm" variant="primary" onClick={askAgentWithDiff}>
                <Sparkles size={12} />
                <span>结合此提交问 Agent</span>
              </Button>
              {hasIpc && (
                <Button size="sm" variant="outline" onClick={() => void api.openExternal(activity.url)}>
                  <ArrowUpRight size={12} />
                  <span>在 GitLab 打开</span>
                </Button>
              )}
              {meta && (
                <span className="ml-auto inline-flex items-center gap-2 font-mono text-my-2xs tabular-nums text-my-tertiary">
                  <span>{meta.fileCount || diffFiles.length} 个文件</span>
                  <span className="text-my-success-text">+{meta.additions}</span>
                  <span className="text-my-danger-text">-{meta.deletions}</span>
                </span>
              )}
            </div>
          </header>

          {loading && (
            <div className="ew-centered-state py-10" role="status">
              <Loader2 size={18} className="animate-spin motion-reduce:animate-none text-my-icon-secondary" />
              <span className="text-my-xs text-my-tertiary">正在通过已授权的 GitLab 连接拉取代码 Diff…</span>
            </div>
          )}

          {!loading && preview?.status === 'needs_auth' && (
            <div className="ew-doc-card">
              <p className="flex items-center gap-1.5 text-my-xs font-medium text-my-warning-text">
                <Lock size={13} />
                <span>尚未匹配到可用的 GitLab 实例连接</span>
              </p>
              <p className="text-my-xs leading-relaxed text-my-secondary">{preview.excerpt}</p>
              <div className="flex items-center gap-2 pt-1">
                <Button size="sm" variant="soft" onClick={() => useApp.getState().setPage('integrations')}>
                  前往「应用集成 → GitLab」连接
                </Button>
                {hasIpc && (
                  <Button size="sm" variant="outline" onClick={() => void api.openExternal(activity.url)}>
                    <ArrowUpRight size={12} />浏览器查看
                  </Button>
                )}
              </div>
            </div>
          )}

          {!loading && preview?.status !== 'needs_auth' && diffFiles.length > 0 && (
            <div className="flex flex-col gap-2.5">
              {diffFiles.map((file, idx) => (
                <DiffFileSection key={`${file.newPath}:${idx}`} file={file} defaultOpen={idx < 4} />
              ))}
            </div>
          )}

          {!loading && preview && preview.status !== 'needs_auth' && diffFiles.length === 0 && (
            <div className="rounded-my-base border border-my-line bg-my-layer-1 p-4 text-my-xs text-my-secondary">
              <p className="flex items-center gap-1.5 font-medium text-my-primary">
                <GitCommitHorizontal size={14} />
                <span>{preview.status === 'ready' ? '该提交未返回文本文件 Diff' : '未能拉取提交详情'}</span>
              </p>
              {preview.excerpt && <p className="mt-1 text-my-tertiary">{preview.excerpt}</p>}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

const DeliveryPanel = lazy(async () => ({ default: (await import('./ExternalDeliveryPanel')).ExternalDeliveryPanel }))

export function ExternalDeliveryPanel(props: ComponentProps<typeof DeliveryPanel>): JSX.Element {
  return <Suspense fallback={<p role="status" className="my-item-description">读取工单…</p>}>
    <DeliveryPanel {...props} />
  </Suspense>
}

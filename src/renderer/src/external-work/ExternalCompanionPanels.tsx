import { clsx } from 'clsx'
import {
  ArrowUpRight,
  ChevronRight,
  FileCode2,
  FileText,
  GitCommitHorizontal,
  Lock,
  RefreshCw,
  Sparkles
} from 'lucide-react'
import { lazy, useEffect, useMemo, useState, type ComponentProps, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { MarkdownView } from '@/components/MarkdownView'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { IntegrationProductIcon } from '@/my/pages/integrations/IntegrationProductIcon'
import { Button, DisclosureGrid, LazyStage } from '@/my/ui'
import { useApp } from '@/store'
import {
  hasExternalWorkLinkResolver,
  type ExternalCodeActivity,
  type ExternalDocReference,
  type ExternalLinkDiffFile,
  type ExternalLinkPreview
} from '@shared/external-work'
import { ExternalCopyButton } from './ExternalCopyButton'
import { formatDateTime } from './format'

const DOC_PROVIDER_LABELS: Record<ExternalDocReference['provider'], string> = {
  feishu: '飞书云文档',
  dingtalk: '钉钉文档',
  yuque: '语雀文档',
  confluence: 'Confluence',
  generic: '外部文档'
}

function useLinkPreview(url: string, initial: ExternalLinkPreview | null) {
  const [preview, setPreview] = useState(initial)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!hasIpc || !hasExternalWorkLinkResolver(api.externalWork)) {
      setError('预览服务不可用，请重新打开应用')
      setLoading(false)
      return
    }
    let current = true
    setLoading(true)
    setError(undefined)
    void api.externalWork.resolveLink({ url, mode: 'full' }).then(result => {
      if (!current) return
      if (result.ok) setPreview(result.data)
      else setError(result.error)
    }).catch(() => {
      if (current) setError('读取失败，请重试')
    }).finally(() => {
      if (current) setLoading(false)
    })
    return () => { current = false }
  }, [url, attempt])

  return { preview, loading, error, reload: () => setAttempt(value => value + 1) }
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
  const { preview, loading, error, reload } = useLinkPreview(doc.url, initialPreview ?? null)
  const providerLabel = DOC_PROVIDER_LABELS[doc.provider]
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
              <ExternalCopyButton label="复制链接" caption="复制链接" text={doc.url} />
              <Button size="sm" variant="ghost" aria-busy={loading} aria-disabled={loading} onClick={() => { if (!loading) reload() }}>
                <RefreshCw size={12} className={clsx(loading && 'animate-spin motion-reduce:animate-none [animation-delay:var(--my-motion-loading-delay)]')} />
                <span>刷新</span>
              </Button>
            </div>
          </header>

          <LazyStage layout="flow" loading={loading && !fullMarkdown} label="读取文档" contentClassName="gap-3">
            {error && <FeedbackNotice variant="bar-compact" title="文档读取失败" description={error} />}
            {fullMarkdown ? (
              <article className="my-chat-prose ew-markdown-body">
                <MarkdownView content={fullMarkdown} />
              </article>
            ) : preview && (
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
                  {preview.excerpt && <p className="text-my-sm leading-relaxed text-my-secondary">{preview.excerpt}</p>}
                  <p className="break-all font-mono text-my-2xs text-my-tertiary">{doc.url}</p>
                </div>
                {preview?.needsIntegrationProvider && (
                  <div className="flex items-center gap-2 border-t border-my-line pt-3">
                    <Button size="sm" variant="soft" onClick={() => useApp.getState().setPage('integrations')}>
                      应用集成
                    </Button>
                  </div>
                )}
              </div>
            )}
          </LazyStage>
        </div>
      </div>
    </div>
  )
}

function DiffFileSection({ file, defaultOpen }: { file: ExternalLinkDiffFile; defaultOpen: boolean }): JSX.Element {
  const [open, setOpen] = useState(defaultOpen)
  const lines = useMemo(() => file.diff ? file.diff.split('\n') : [], [file.diff])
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
        <ChevronRight size={13} aria-hidden="true" className="my-disclosure-chevron shrink-0 text-my-icon-tertiary" data-open={open || undefined} />
        <FileCode2 size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-left font-mono text-my-xs text-my-primary">{displayPath}</span>
        {badge && <span className="my-chip shrink-0">{badge}</span>}
        <span className="shrink-0 font-mono text-my-2xs tabular-nums text-my-success-text">+{file.additions}</span>
        <span className="shrink-0 font-mono text-my-2xs tabular-nums text-my-danger-text">-{file.deletions}</span>
      </button>

      <DisclosureGrid open={open} animated={lines.length <= 40}>
        <div className="ew-diff-code my-scrollbar">
          {lines.length > 0 ? (
            lines.map((line, idx) => {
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
      </DisclosureGrid>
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
  const { preview, loading, error, reload } = useLinkPreview(activity.url, null)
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
              {(preview?.author || activity.author) && <span>· {preview?.author || activity.author}</span>}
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

          <LazyStage layout="flow" loading={loading} label="读取提交详情">
            {error && (
              <FeedbackNotice
                variant="bar-compact"
                title="提交详情读取失败"
                description={error}
                actions={<Button size="sm" variant="outline" onClick={reload}>重试加载</Button>}
              />
            )}
            {preview?.status === 'needs_auth' && (
              <div className="ew-doc-card">
                <p className="flex items-center gap-1.5 text-my-xs font-medium text-my-warning-text">
                  <Lock size={13} />
                  <span>尚未匹配到可用的 GitLab 实例连接</span>
                </p>
                <p className="text-my-xs leading-relaxed text-my-secondary">{preview.excerpt}</p>
                <div className="flex items-center gap-2 pt-1">
                  <Button size="sm" variant="soft" onClick={() => useApp.getState().setPage('integrations')}>
                    应用集成
                  </Button>
                </div>
              </div>
            )}

            {preview?.status !== 'needs_auth' && diffFiles.length > 0 && (
              <div className="flex flex-col gap-2.5">
                {diffFiles.map((file, idx) => (
                  <DiffFileSection key={`${file.newPath}:${idx}`} file={file} defaultOpen={idx < 4} />
                ))}
              </div>
            )}

            {preview && preview.status !== 'needs_auth' && diffFiles.length === 0 && (
              <div className="rounded-my-base border border-my-line bg-my-layer-1 p-4 text-my-xs text-my-secondary">
                <p className="flex items-center gap-1.5 font-medium text-my-primary">
                  <GitCommitHorizontal size={14} />
                  <span>{preview.status === 'ready' ? '该提交未返回文本文件 Diff' : '提交详情读取失败'}</span>
                </p>
                {preview.excerpt && <p className="mt-1 text-my-tertiary">{preview.excerpt}</p>}
              </div>
            )}
          </LazyStage>
        </div>
      </div>
    </div>
  )
}

const DeliveryPanel = lazy(async () => ({ default: (await import('./ExternalDeliveryPanel')).ExternalDeliveryPanel }))

export function ExternalDeliveryPanel(props: ComponentProps<typeof DeliveryPanel>): JSX.Element {
  return <LazyStage label="读取工单" animateOnlyAfterLoad>
    <DeliveryPanel {...props} />
  </LazyStage>
}

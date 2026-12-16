import { useCallback, useRef, useState, type JSX, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  Crosshair,
  ExternalLink,
  Loader2,
  Search,
  Sparkles,
  X
} from 'lucide-react'
import {
  kbEvidenceLevelLabel,
  kbFormatLabel,
  kbRetrievalModeLabel,
  type KbCollection,
  type KbRetrievalMode,
  type KbScope,
  type KbSearchHit,
  type KbSearchResponse
} from '@shared/kb-v2'
import { api } from '../../api'
import { GUIDE_ANCHORS, guideAnchorProps } from '../../my/guides/anchors'
import { Button, EmptyState, Segmented, SignalMeter } from '../../my/ui'
import { Select } from '../../components/Select'
import {
  formatDocIcon,
  renderHighlightedSnippet,
  scoreToPercent,
  scoreToSignalLevel,
  stripMarkdownFrontmatter
} from './kb-v2-helpers'
import { useKbV2Ui } from './kb-v2-store'

export interface KbHitTestViewProps {
  collections: readonly KbCollection[]
  scopeFilter: KbScope | 'all'
  activeSpaceId?: string
  onOpenHit: (hit: KbSearchHit) => void
  onCiteHit: (hit: KbSearchHit) => void
}

const TOP_K_CHOICES = [3, 5, 8, 12] as const
const MIN_SCORE_OPTIONS = [
  { value: '0', label: '不限' },
  { value: '0.2', label: '≥ 20%' },
  { value: '0.4', label: '≥ 40%' },
  { value: '0.6', label: '≥ 60%' }
]

export function KbHitTestView({
  collections,
  scopeFilter,
  activeSpaceId,
  onOpenHit,
  onCiteHit
}: KbHitTestViewProps): JSX.Element {
  const recentQueries = useKbV2Ui((s) => s.recentQueries)
  const pushRecentQuery = useKbV2Ui((s) => s.pushRecentQuery)
  const removeRecentQuery = useKbV2Ui((s) => s.removeRecentQuery)

  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<KbRetrievalMode>('hybrid')
  const [topK, setTopK] = useState<number>(8)
  const [minScore, setMinScore] = useState<string>('0')
  const [collectionId, setCollectionId] = useState<string>('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [response, setResponse] = useState<KbSearchResponse | null>(null)
  const [leftWidth, setLeftWidth] = useState(340)
  const [resizing, setResizing] = useState(false)
  const seqRef = useRef(0)

  const runTest = useCallback(async (overrideQuery?: string): Promise<void> => {
    const q = (overrideQuery ?? query).trim()
    if (!q || !api?.kbV2) return
    const ticket = ++seqRef.current
    setBusy(true)
    setError(null)
    pushRecentQuery(q)
    try {
      const res = await api.kbV2.search({
        query: q,
        mode,
        scope: scopeFilter,
        spaceId: scopeFilter === 'team' ? activeSpaceId : undefined,
        collectionIds: collectionId ? [collectionId] : undefined,
        topK,
        minScore: Number(minScore) || 0
      })
      if (ticket !== seqRef.current) return
      if (res.ok) setResponse(res.data)
      else setError(res.error || '检索失败')
    } catch (cause) {
      if (ticket === seqRef.current) setError(cause instanceof Error ? cause.message : '检索失败')
    } finally {
      if (ticket === seqRef.current) setBusy(false)
    }
  }, [query, mode, scopeFilter, activeSpaceId, collectionId, topK, minScore, pushRecentQuery])

  const startResize = (event: React.PointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    const startW = leftWidth
    setResizing(true)
    const onMove = (e: PointerEvent): void => {
      const next = Math.max(280, Math.min(460, startW + (e.clientX - startX)))
      setLeftWidth(next)
    }
    const onUp = (): void => {
      setResizing(false)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const onHandleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const step = event.shiftKey ? 40 : 16
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      setLeftWidth((w) => Math.min(460, w + step))
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      setLeftWidth((w) => Math.max(280, w - step))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      setLeftWidth(340)
    }
  }

  return (
    <div className="kb2-hittest-shell my-subview-stage">
      <section
        className="kb2-hittest-left my-scrollbar"
        style={{ width: leftWidth }}
        aria-label="检索参数"
      >
        <div className="kb2-field" {...guideAnchorProps(GUIDE_ANCHORS.knowledgeHitTest)}>
          <span className="kb2-field-label">查询词</span>
          <textarea
            className="my-input my-scrollbar resize-none"
            rows={4}
            value={query}
            placeholder="输入问题或关键词…"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void runTest()
              }
            }}
          />
          <div className="flex items-center justify-end gap-2">
            {query && (
              <Button size="sm" variant="ghost" onClick={() => { setQuery(''); setResponse(null) }}>
                清空
              </Button>
            )}
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !query.trim() || !api?.kbV2}
              onClick={() => void runTest()}
            >
              {busy ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />}
              检索
            </Button>
          </div>
        </div>

        <div className="kb2-field">
          <span className="kb2-field-label">模式</span>
          <Segmented size="sm" value={mode} ariaLabel="检索模式">
            {(['hybrid', 'semantic', 'lexical'] as const).map((m) => (
              <button
                key={m}
                type="button"
                className="my-segment my-segment-label flex-1"
                aria-pressed={mode === m}
                onClick={() => setMode(m)}
              >
                {kbRetrievalModeLabel(m)}
              </button>
            ))}
          </Segmented>
        </div>

        <div className="kb2-field">
          <span className="kb2-field-label">合集</span>
          <Select
            size="sm"
            className="w-full"
            ariaLabel="合集范围"
            value={collectionId}
            onChange={setCollectionId}
            options={[
              { value: '', label: '全部合集' },
              ...collections.map((c) => ({ value: c.id, label: c.name }))
            ]}
          />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="kb2-field">
            <span className="kb2-field-label">Top-K</span>
            <Segmented size="sm" value={String(topK)} ariaLabel="返回条数">
              {TOP_K_CHOICES.map((k) => (
                <button
                  key={k}
                  type="button"
                  className="my-segment my-segment-label flex-1 tabular-nums"
                  aria-pressed={topK === k}
                  onClick={() => setTopK(k)}
                >
                  {k}
                </button>
              ))}
            </Segmented>
          </div>

          <div className="kb2-field">
            <span className="kb2-field-label">阈值</span>
            <Select
              size="sm"
              className="w-full"
              ariaLabel="最低相关度"
              value={minScore}
              onChange={setMinScore}
              options={MIN_SCORE_OPTIONS}
            />
          </div>
        </div>

        {recentQueries.length > 0 && (
          <div className="kb2-field">
            <span className="kb2-field-label">最近</span>
            <div className="flex flex-wrap gap-1.5">
              {recentQueries.map((item) => (
                <span key={item} className="my-filter-chip">
                  <button
                    type="button"
                    className="truncate text-left hover:text-my-primary"
                    onClick={() => {
                      setQuery(item)
                      void runTest(item)
                    }}
                  >
                    {item}
                  </button>
                  <button
                    type="button"
                    className="my-filter-chip-remove"
                    aria-label={`移除 ${item}`}
                    onClick={() => removeRecentQuery(item)}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}
      </section>

      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整检索面板宽度"
        tabIndex={0}
        className="kb2-split-handle"
        data-resizing={resizing || undefined}
        onPointerDown={startResize}
        onDoubleClick={() => setLeftWidth(340)}
        onKeyDown={onHandleKeyDown}
      />

      <section className="kb2-hittest-right" aria-label="命中结果">
        {response && (
          <div className="kb2-hittest-meta-bar">
            <span>{response.hits.length} 条命中</span>
            <span>·</span>
            <span>{response.durationMs} ms</span>
            <span className="my-chip bg-my-layer-3 text-my-secondary">
              依据 {kbEvidenceLevelLabel(response.evidenceLevel)}
            </span>
            <span className="my-chip bg-my-layer-3 text-my-tertiary">
              {response.usedRemoteEmbedding ? '远端向量' : '本地混合'}
            </span>
            {response.usedReranker && (
              <span className="my-chip bg-my-layer-3 text-my-tertiary">重排</span>
            )}
          </div>
        )}

        <div className="kb2-stage-scroll my-scrollbar my-fade-scroll">
          <div className="kb2-stage-inner">
            {error && (
              <div role="alert" className="rounded-my-base border border-my-line-danger bg-my-danger-subtle px-3 py-2 text-my-xs text-my-danger-text">
                {error}
              </div>
            )}

            {!response && !busy && !error && (
              <EmptyState icon={<Crosshair size={18} />} title="输入查询测试命中" />
            )}

            {busy && !response && (
              <EmptyState icon={<Loader2 size={18} className="animate-spin" />} title="检索中…" />
            )}

            {response && response.hits.length === 0 && (
              <EmptyState icon={<Search size={18} />} title="无匹配片段" />
            )}

            {response && response.hits.length > 0 && (
              <div className="kb2-chunk-list">
                {response.hits.map((hit, idx) => {
                  const pct = scoreToPercent(hit.score)
                  return (
                    <article key={`${hit.chunkId}-${idx}`} className="kb2-hit-card">
                      <div className="kb2-hit-head">
                        <span className="kb2-format-chip tabular-nums">#{idx + 1}</span>
                        <span className="kb2-card-icon-well">{formatDocIcon(hit.format, 15)}</span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 min-w-0">
                            <button
                              type="button"
                              className="my-item-title truncate text-left hover:text-my-primary"
                              onClick={() => onOpenHit(hit)}
                            >
                              {hit.documentTitle}
                            </button>
                            <span className="kb2-format-chip">{kbFormatLabel(hit.format)}</span>
                          </div>
                          {hit.headingPath.length > 0 && (
                            <div className="my-item-description truncate">§ {hit.headingPath.join(' / ')}</div>
                          )}
                        </div>
                        <span className="kb2-score-bar">
                          <SignalMeter level={scoreToSignalLevel(hit.score)} tone="neutral" />
                          <span className="kb2-score-track">
                            <span className="kb2-score-fill" style={{ width: `${pct}%` }} />
                          </span>
                          <span>{pct}%</span>
                        </span>
                      </div>

                      <div className="kb2-chunk-text">
                        {renderHighlightedSnippet(
                          hit.snippet || stripMarkdownFrontmatter(hit.chunkText),
                          hit.snippet ? hit.highlights : undefined,
                          query
                        )}
                      </div>

                      <div className="kb2-hit-foot">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span className="truncate">{hit.collectionName}</span>
                          <span className="tabular-nums">分段 #{hit.chunkSeq}</span>
                          {hit.startLine > 0 && (
                            <span className="tabular-nums">L{hit.startLine}–L{hit.endLine}</span>
                          )}
                          {hit.lexicalScore !== undefined && (
                            <span className="my-chip bg-my-layer-3 text-my-2xs tabular-nums">
                              词 {scoreToPercent(hit.lexicalScore)}%
                            </span>
                          )}
                          {hit.semanticScore !== undefined && (
                            <span className="my-chip bg-my-layer-3 text-my-2xs tabular-nums">
                              义 {scoreToPercent(hit.semanticScore)}%
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <Button size="sm" variant="ghost" onClick={() => onCiteHit(hit)}>
                            <Sparkles size={13} />
                            引用
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => onOpenHit(hit)}>
                            <ExternalLink size={13} />
                            打开
                          </Button>
                        </div>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}

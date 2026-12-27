import { ChevronDown, Crosshair, Play, Search } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import {
  kbEvidenceLevelLabel,
  type KbCollection,
  type KbRetrievalMode,
  type KbSearchHit,
  type KbSearchResponse
} from '@shared/kb-v2'
import { kbSearch, type KbRequestContext } from '@team-web/api'
import { Button, Dropdown, DropdownItem, EmptyState, LazyStage, Segmented, SignalMeter } from '@workspace/controls/ui'
import {
  kbFormatIcon,
  kbModeShortLabel,
  renderHighlightedSnippet,
  scoreToSignalLevel
} from './kb-helpers'

export interface KbHitTestingProps {
  ctx: KbRequestContext
  knowledgeRevision: number
  collections: KbCollection[]
  onOpenHit: (hit: KbSearchHit) => void
}

const TOP_K_OPTIONS = [5, 10, 20] as const
const MIN_SCORE_OPTIONS = [0, 0.2, 0.4] as const

export function KbHitTesting({ ctx, knowledgeRevision, collections, onOpenHit }: KbHitTestingProps): JSX.Element {
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<KbRetrievalMode>('hybrid')
  const [collectionId, setCollectionId] = useState<string>('all')
  const [topK, setTopK] = useState<number>(8)
  const [minScore, setMinScore] = useState<number>(0)
  const [history, setHistory] = useState<string[]>([])
  const [result, setResult] = useState<{
    key: string
    response?: KbSearchResponse
    error?: string
  } | null>(null)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [knowledgeRevision])

  const activeCollection = collections.find((c) => c.id === collectionId)
  const testKey = (text: string): string => JSON.stringify([knowledgeRevision, text.trim(), mode, collectionId, topK, minScore])
  const current = result?.key === testKey(query) ? result : null
  const response = current?.response
  const error = current?.error
  const running = Boolean(current && !response && !error)

  const runTest = async (overrideQuery?: string): Promise<void> => {
    const text = (overrideQuery ?? query).trim()
    const key = testKey(text)
    if (!text || (running && current?.key === key)) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setResult({ key })
    try {
      const reply = await kbSearch({ ...ctx, signal: controller.signal }, {
        query: text,
        mode,
        collectionIds: collectionId === 'all' ? undefined : [collectionId],
        topK,
        minScore
      })
      if (controller.signal.aborted) return
      setResult({ key, response: reply.response })
      setHistory((prev) => [text, ...prev.filter((item) => item !== text)].slice(0, 6))
    } catch (err) {
      if (controller.signal.aborted) return
      setResult({ key, error: err instanceof Error && err.message ? err.message : '检索失败' })
    }
  }

  return (
    <div className="tw-kb-hit-split">
      <div className="tw-kb-hit-query my-scrollbar">
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-my-xs text-my-secondary">测试词</span>
            <Segmented value={mode} size="sm" ariaLabel="检索模式">
              {(['hybrid', 'semantic', 'lexical'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  className="my-segment my-segment-label"
                  aria-pressed={mode === m}
                  onClick={() => setMode(m)}
                >
                  {kbModeShortLabel(m)}
                </button>
              ))}
            </Segmented>
          </div>
          <textarea
            className="my-input resize-none my-scrollbar"
            rows={4}
            value={query}
            aria-label="检索测试输入"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                void runTest()
              }
            }}
          />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="flex flex-col gap-1">
            <span className="text-my-2xs text-my-tertiary">合集范围</span>
            <Dropdown
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="my-select-trigger my-select-trigger-sm"
                  aria-expanded={open}
                  onClick={toggle}
                >
                  <span className="my-select-value truncate">
                    {activeCollection ? activeCollection.name : '全部合集'}
                  </span>
                  <ChevronDown size={13} className="my-select-chevron shrink-0" aria-hidden="true" />
                </button>
              )}
            >
              {(close) => (
                <>
                  <DropdownItem
                    selected={collectionId === 'all'}
                    onClick={() => {
                      setCollectionId('all')
                      close()
                    }}
                  >
                    全部合集
                  </DropdownItem>
                  {collections.map((col) => (
                    <DropdownItem
                      key={col.id}
                      selected={collectionId === col.id}
                      trailing={<span className="text-my-2xs text-my-tertiary tabular-nums">{col.documentCount}</span>}
                      onClick={() => {
                        setCollectionId(col.id)
                        close()
                      }}
                    >
                      {col.name}
                    </DropdownItem>
                  ))}
                </>
              )}
            </Dropdown>
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-my-2xs text-my-tertiary">Top-K / 阈值</span>
            <div className="flex items-center gap-1.5">
              <Dropdown
                trigger={({ open, toggle }) => (
                  <button
                    type="button"
                    className="my-select-trigger my-select-trigger-sm"
                    aria-expanded={open}
                    onClick={toggle}
                  >
                    <span className="tabular-nums">K={topK}</span>
                    <ChevronDown size={12} className="my-select-chevron shrink-0" aria-hidden="true" />
                  </button>
                )}
              >
                {(close) => (
                  <>
                    {TOP_K_OPTIONS.map((k) => (
                      <DropdownItem
                        key={k}
                        selected={topK === k}
                        onClick={() => {
                          setTopK(k)
                          close()
                        }}
                      >
                        Top {k}
                      </DropdownItem>
                    ))}
                  </>
                )}
              </Dropdown>
              <Dropdown
                align="right"
                trigger={({ open, toggle }) => (
                  <button
                    type="button"
                    className="my-select-trigger my-select-trigger-sm"
                    aria-expanded={open}
                    onClick={toggle}
                  >
                    <span className="tabular-nums">≥{Math.round(minScore * 100)}%</span>
                    <ChevronDown size={12} className="my-select-chevron shrink-0" aria-hidden="true" />
                  </button>
                )}
              >
                {(close) => (
                  <>
                    {MIN_SCORE_OPTIONS.map((s) => (
                      <DropdownItem
                        key={s}
                        selected={minScore === s}
                        onClick={() => {
                          setMinScore(s)
                          close()
                        }}
                      >
                        ≥ {Math.round(s * 100)}%
                      </DropdownItem>
                    ))}
                  </>
                )}
              </Dropdown>
            </div>
          </div>
        </div>

        <Button
          variant="primary"
          size="sm"
          aria-busy={running}
          disabled={running || !query.trim()}
          onClick={() => void runTest()}
        >
          <Play size={13} aria-hidden="true" />
          <span>{running ? '检索中…' : '测试命中'}</span>
        </Button>

        {history.length > 0 && (
          <div className="space-y-1.5 pt-2">
            <span className="text-my-2xs text-my-tertiary">最近查询</span>
            <div className="flex flex-wrap gap-1.5">
              {history.map((item) => (
                <button
                  key={item}
                  type="button"
                  className="my-prop-chip max-w-full truncate"
                  onClick={() => {
                    setQuery(item)
                    void runTest(item)
                  }}
                >
                  {item}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <LazyStage contentClassName="tw-kb-hit-results my-scrollbar" loading={running} label="正在检索" animateOnlyAfterLoad>
        {error ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-my-sm text-my-danger-text">
            <span>{error}</span>
            <Button variant="outline" size="sm" onClick={() => void runTest()}>重试</Button>
          </div>
        ) : !response ? (
          <EmptyState
            size="compact"
            icon={<Crosshair size={18} aria-hidden="true" />}
            title="尚未检索"
          />
        ) : !response.hits.length ? (
          <EmptyState
            size="compact"
            icon={<Search size={18} aria-hidden="true" />}
            title="未命中片段"
          />
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-my-xs text-my-tertiary tabular-nums">
              <div className="flex items-center gap-2">
                <span>命中 {response.hits.length}</span>
                <span>·</span>
                <span>候选 {response.totalCandidates}</span>
                <span>·</span>
                <span>证据 {kbEvidenceLevelLabel(response.evidenceLevel)}</span>
              </div>
              <span>
                {kbModeShortLabel(response.mode)} · {response.durationMs}ms
              </span>
            </div>

            <div className="space-y-2">
              {response.hits.map((hit) => {
                const pct = Math.max(0, Math.min(100, Math.round(hit.score * 100)))
                return (
                  <div
                    key={hit.chunkId}
                    role="button"
                    tabIndex={0}
                    className="tw-kb-hit-card"
                    onClick={() => onOpenHit(hit)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onOpenHit(hit)
                      }
                    }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="text-my-icon-tertiary">{kbFormatIcon(hit.format, 14)}</span>
                        <span className="my-item-title truncate">{hit.documentTitle}</span>
                        <span className="tw-kb-badge">#{hit.chunkSeq + 1}</span>
                      </div>
                      <div className="tw-kb-score-bar">
                        <SignalMeter level={scoreToSignalLevel(hit.score)} tone="success" />
                        <span className="tw-kb-score-track" aria-hidden="true">
                          <span className="tw-kb-score-fill block" style={{ width: `${pct}%` }} />
                        </span>
                        <span>{pct}%</span>
                      </div>
                    </div>

                    {hit.headingPath.length > 0 && (
                      <div className="truncate text-my-2xs text-my-tertiary">
                        {hit.headingPath.join(' / ')}
                      </div>
                    )}

                    <p className="text-my-xs leading-relaxed text-my-secondary">
                      {renderHighlightedSnippet(hit.snippet, hit.highlights)}
                    </p>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-my-2xs text-my-tertiary tabular-nums">
                      <span>{hit.collectionName}</span>
                      <div className="flex items-center gap-2">
                        {hit.lexicalScore !== undefined && (
                          <span>词法 {Math.round(hit.lexicalScore * 100)}%</span>
                        )}
                        {hit.semanticScore !== undefined && (
                          <span>语义 {Math.round(hit.semanticScore * 100)}%</span>
                        )}
                        <span>L{hit.startLine}–L{hit.endLine}</span>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </LazyStage>
    </div>
  )
}

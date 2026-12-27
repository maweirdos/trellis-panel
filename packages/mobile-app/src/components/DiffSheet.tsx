import { ChevronRight, FileCode2, RefreshCw, WrapText } from 'lucide-react'
import { useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { parseUnifiedDiff, type ParsedDiffFile } from '@mobile/lib/diffParser'
import { middleTruncate } from '@mobile/lib/format'
import { haptics } from '@mobile/native/bridge'
import { mobileApi, type SavedHost } from '@mobile/transport/client'
import type { MobileThreadDiffResponse } from '@shared/mobile-gateway'
import { Button, DisclosureGrid, EmptyState, LazyStage } from '@workspace/controls/ui'
import { BottomSheet } from './BottomSheet'

interface DiffSheetProps {
  readonly open: boolean
  readonly host: SavedHost | null
  readonly threadId: string | null
  readonly runId: string | null
  readonly onClose: () => void
}

function statusBadgeLabel(status: string): { readonly label: string; readonly tone: 'success' | 'danger' | 'info' | 'neutral' } {
  if (status === 'added') return { label: '新增', tone: 'success' }
  if (status === 'deleted') return { label: '删除', tone: 'danger' }
  if (status === 'renamed') return { label: '重命名', tone: 'info' }
  return { label: '修改', tone: 'neutral' }
}

export function DiffSheet({
  open,
  host,
  threadId,
  runId,
  onClose,
}: DiffSheetProps): JSX.Element {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<MobileThreadDiffResponse | null>(null)
  const [wrapLines, setWrapLines] = useState(false)
  const [expandedPaths, setExpandedPaths] = useState<Record<string, boolean>>({})

  const [reload, setReload] = useState(0)
  const hostRef = useRef(host)
  hostRef.current = host

  useLayoutEffect(() => {
    setResult(null)
    setExpandedPaths({})
  }, [open, host?.hostId, threadId, runId])

  // Latency samples replace the host object without changing the requested checkpoint.
  useLayoutEffect(() => {
    const target = hostRef.current
    if (!open || !target || !threadId || !runId) return
    let current = true
    setLoading(true)
    setError(null)
    void mobileApi.getThreadDiff(target, threadId, { runId })
      .then((diff) => {
        if (current) setResult(diff)
      })
      .catch((err) => {
        if (current) setError(err instanceof Error ? err.message : '读取变更失败')
      })
      .finally(() => {
        if (current) setLoading(false)
      })
    return () => { current = false }
  }, [open, host?.hostId, threadId, runId, reload])

  const parsedFiles = useMemo<readonly ParsedDiffFile[]>(
    () => (result ? parseUnifiedDiff(result.diff) : []),
    [result],
  )

  const parsedByPath = useMemo(() => {
    const map = new Map<string, ParsedDiffFile>()
    for (const file of parsedFiles) {
      map.set(file.path, file)
    }
    return map
  }, [parsedFiles])

  const totals = useMemo(() => {
    if (!result) return { files: 0, add: 0, del: 0 }
    if (result.files.length > 0) {
      return {
        files: result.files.length,
        add: result.files.reduce((sum, f) => sum + f.additions, 0),
        del: result.files.reduce((sum, f) => sum + f.deletions, 0),
      }
    }
    return {
      files: parsedFiles.length,
      add: parsedFiles.reduce((sum, f) => sum + f.additions, 0),
      del: parsedFiles.reduce((sum, f) => sum + f.deletions, 0),
    }
  }, [result, parsedFiles])

  const displayList = useMemo(() => {
    if (result && result.files.length > 0) {
      return result.files.map((file) => ({
        path: file.path,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        parsed: parsedByPath.get(file.path),
      }))
    }
    return parsedFiles.map((file) => ({
      path: file.path,
      status: 'modified',
      additions: file.additions,
      deletions: file.deletions,
      parsed: file,
    }))
  }, [result, parsedFiles, parsedByPath])

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      fullHeight
      title="变更文件与 Diff"
      subtitle={
        totals.files > 0
          ? `${totals.files} 个文件 · +${totals.add} / -${totals.del}`
          : undefined
      }
      headerAction={
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="mobile-filter-chip"
            aria-pressed={wrapLines}
            onClick={() => {
              haptics.impactLight()
              setWrapLines((v) => !v)
            }}
          >
            <WrapText size={13} aria-hidden="true" />
            <span>折行</span>
          </button>
          <button
            type="button"
            className="mobile-touch-btn"
            aria-label="刷新变更"
            disabled={loading}
            onClick={() => setReload((value) => value + 1)}
          >
            <RefreshCw size={16} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />
          </button>
        </div>
      }
    >
      <LazyStage loading={loading && !result} layout="flow" animateOnlyAfterLoad>
        {!loading && error && (
          <EmptyState
            size="compact"
            title="读取变更失败"
            description={error}
            action={
              <Button variant="outline" onClick={() => setReload((value) => value + 1)}>
                重试
              </Button>
            }
          />
        )}

        {!loading && !error && result && displayList.length === 0 && (
          <EmptyState
            size="compact"
            icon={<FileCode2 size={18} aria-hidden="true" />}
            title="本轮暂无文件变动"
          />
        )}

        {displayList.length > 0 && (
          <div className="flex flex-col gap-2.5">
            {result?.truncated && (
              <div className="rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2 text-my-xs text-my-secondary">
                变更内容已截断
              </div>
            )}

            {displayList.map((entry, index) => {
              const expanded = expandedPaths[entry.path] ?? (index === 0 && displayList.length <= 3)
              const badge = statusBadgeLabel(entry.status)
              return (
                <div key={entry.path} className="mobile-card overflow-hidden">
                  <button
                    type="button"
                    className="mobile-diff-trigger flex w-full items-center gap-2 px-3 py-2.5 text-left"
                    aria-expanded={expanded}
                    onClick={() => {
                      haptics.impactLight()
                      setExpandedPaths((prev) => ({ ...prev, [entry.path]: !expanded }))
                    }}
                  >
                    <ChevronRight
                      size={15}
                      className="my-disclosure-chevron text-my-tertiary"
                      data-open={expanded}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 break-all font-mono text-my-xs text-my-primary">
                      {middleTruncate(entry.path, 38)}
                    </span>
                    <span
                      className="mobile-status-pill"
                      data-tone={badge.tone === 'neutral' ? undefined : badge.tone}
                    >
                      {badge.label}
                    </span>
                    <span className="shrink-0 font-mono text-my-2xs tabular-nums">
                      <span className="text-my-success-text">+{entry.additions}</span>
                      <span className="mx-1 text-my-tertiary">/</span>
                      <span className="text-my-danger-text">-{entry.deletions}</span>
                    </span>
                  </button>

                  <DisclosureGrid open={expanded} animated={(entry.parsed?.lines.length ?? 0) <= 40}>
                    <div className="border-t border-my-line p-2">
                      {entry.parsed && entry.parsed.lines.length > 0 ? (
                        <div className="mobile-diff-block" data-wrap={wrapLines ? 'true' : 'false'}>
                          <div className="mobile-diff-scroll">
                            {entry.parsed.lines.map((line, idx) => (
                              <div key={idx} className="mobile-diff-line" data-kind={line.kind}>
                                <span className="mobile-diff-ln">{line.oldLine ?? ''}</span>
                                <span className="mobile-diff-ln">{line.newLine ?? ''}</span>
                                <span className="mobile-diff-sign">
                                  {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ''}
                                </span>
                                <span className="mobile-diff-code">{line.text}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="px-2 py-3 text-my-xs text-my-tertiary">
                          暂无文本差异
                        </div>
                      )}
                    </div>
                  </DisclosureGrid>
                </div>
              )
            })}
          </div>
        )}
      </LazyStage>
    </BottomSheet>
  )
}

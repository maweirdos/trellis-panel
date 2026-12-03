import { useEffect, useMemo, useState, type JSX } from 'react'
import { clsx } from 'clsx'
import { CheckCircle2, Copy, FileCode2, FileText, FlaskConical, Wrench } from 'lucide-react'
import type { GitReadonlyFileDiff, GitReadonlyStatus } from '@shared/types'
import { useApp } from '../../store'
import { Button, Checkbox } from '../ui'
import { UnifiedDiff, type DiffInlineComment } from './UnifiedDiff'

type FileCategory = 'impl' | 'test' | 'config'

export interface ReviewGuideFileItem {
  key: string
  path: string
  fileName: string
  staged: boolean
  statusLabel: string
  category: FileCategory
  added?: number
  removed?: number
  inlineDiff?: string
}

interface ReviewGuideStep {
  id: string
  indexLabel: string
  title: string
  summary: string
  category: FileCategory
  files: ReviewGuideFileItem[]
}

const CATEGORY_META: Record<FileCategory, { label: string; order: number }> = {
  impl: { label: '实现变更', order: 0 },
  test: { label: '测试与验证', order: 1 },
  config: { label: '配置与文档', order: 2 }
}

function classifyPath(path: string): FileCategory {
  const normalized = path.replace(/\\/g, '/').toLowerCase()
  if (/(?:^|\/)(?:tests?|__tests__|spec)(?:\/|$)|\.(?:test|spec)\.[a-z0-9]+$/.test(normalized)) {
    return 'test'
  }
  if (/\.(?:md|mdx|json|ya?ml|toml|lock|env|txt|ini|cfg)$/.test(normalized) || normalized.startsWith('.')) {
    return 'config'
  }
  return 'impl'
}

function moduleBucket(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length <= 1) return '根目录'
  if (parts[0] === 'src' && parts.length >= 3) {
    if (parts[1] === 'renderer' && parts[2] === 'src' && parts.length >= 4) {
      return `renderer/${parts[3]}`
    }
    return `${parts[0]}/${parts[1]}/${parts[2]}`
  }
  return parts.slice(0, Math.min(2, parts.length - 1)).join('/')
}

function baseName(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] || path
}

function buildSteps(files: readonly ReviewGuideFileItem[]): ReviewGuideStep[] {
  const groups = new Map<string, { category: FileCategory; bucket: string; files: ReviewGuideFileItem[] }>()
  for (const file of files) {
    const bucket = file.category === 'impl' ? moduleBucket(file.path) : CATEGORY_META[file.category].label
    const key = `${file.category}:${bucket}`
    const existing = groups.get(key)
    if (existing) existing.files.push(file)
    else groups.set(key, { category: file.category, bucket, files: [file] })
  }
  const ordered = [...groups.entries()].sort(([, a], [, b]) => {
    const catDiff = CATEGORY_META[a.category].order - CATEGORY_META[b.category].order
    if (catDiff !== 0) return catDiff
    return b.files.length - a.files.length
  })
  const total = ordered.length
  return ordered.map(([id, group], idx) => {
    const stagedCount = group.files.filter((f) => f.staged).length
    const unstagedCount = group.files.length - stagedCount
    const parts: string[] = [`共 ${group.files.length} 个文件`]
    if (stagedCount > 0 && unstagedCount > 0) parts.push(`${stagedCount} 暂存 / ${unstagedCount} 未暂存`)
    else if (stagedCount > 0) parts.push('均已暂存')
    const sampleNames = group.files.slice(0, 3).map((f) => f.fileName).join('、')
    const more = group.files.length > 3 ? ` 等` : ''
    return {
      id,
      indexLabel: `${String(idx + 1).padStart(2, '0')} / ${String(total).padStart(2, '0')}`,
      title: group.category === 'impl' ? `${group.bucket}` : group.bucket,
      summary: `${parts.join(' · ')}，涉及 ${sampleNames}${more}。`,
      category: group.category,
      files: group.files
    }
  })
}

function CategoryIcon({ category }: { category: FileCategory }): JSX.Element {
  if (category === 'test') return <FlaskConical size={13} className="shrink-0 text-my-icon-secondary" />
  if (category === 'config') return <Wrench size={13} className="shrink-0 text-my-icon-secondary" />
  return <FileCode2 size={13} className="shrink-0 text-my-icon-secondary" />
}

export function WorkspaceReviewGuide({
  mode,
  status,
  codeLabel,
  selected,
  diff,
  isDiffLoading,
  diffError,
  onSelectFile,
  onSwitchToGuide
}: {
  mode: 'guide' | 'overview'
  status: GitReadonlyStatus
  codeLabel: (code: string) => string
  selected: { path: string; staged: boolean } | null
  diff: GitReadonlyFileDiff | null
  isDiffLoading: boolean
  diffError: string | null
  onSelectFile: (path: string, staged: boolean) => void
  onSwitchToGuide: () => void
}): JSX.Element {
  const allFiles = useMemo<ReviewGuideFileItem[]>(() => {
    const items: ReviewGuideFileItem[] = []
    for (const e of status.staged) {
      items.push({
        key: `staged:${e.path}`,
        path: e.path,
        fileName: baseName(e.path),
        staged: true,
        statusLabel: `${codeLabel(e.x)}${e.origPath ? ` ← ${e.origPath}` : ''}`,
        category: classifyPath(e.path)
      })
    }
    for (const e of status.unstaged) {
      items.push({
        key: `unstaged:${e.path}`,
        path: e.path,
        fileName: baseName(e.path),
        staged: false,
        statusLabel: codeLabel(e.y),
        category: classifyPath(e.path)
      })
    }
    return items
  }, [status, codeLabel])

  const steps = useMemo(() => buildSteps(allFiles), [allFiles])
  const [reviewedStepIds, setReviewedStepIds] = useState<Set<string>>(() => new Set())
  const [activeStepId, setActiveStepId] = useState<string | null>(null)
  const [commentsByFile, setCommentsByFile] = useState<Record<string, Record<string, DiffInlineComment>>>({})

  const effectiveStep = steps.find((s) => s.id === activeStepId) ?? steps[0] ?? null
  const activeFileKey = selected ? `${selected.staged ? 'staged' : 'unstaged'}:${selected.path}` : null

  useEffect(() => {
    if (mode !== 'guide' || !effectiveStep || selected) return
    const first = effectiveStep.files[0]
    if (first) onSelectFile(first.path, first.staged)
  }, [mode, effectiveStep, selected, onSelectFile])

  const toggleReviewed = (stepId: string): void => {
    setReviewedStepIds((prev) => {
      const next = new Set(prev)
      if (next.has(stepId)) next.delete(stepId)
      else next.add(stepId)
      return next
    })
  }

  const totalComments = useMemo(
    () => Object.values(commentsByFile).reduce((sum, map) => sum + Object.keys(map).length, 0),
    [commentsByFile]
  )

  const copyAllComments = (): void => {
    const lines: string[] = ['### 代码审阅修改意见', '']
    for (const [fileKey, fileComments] of Object.entries(commentsByFile)) {
      const entries = Object.values(fileComments)
      if (entries.length === 0) continue
      const filePath = fileKey.replace(/^(?:staged|unstaged):/, '')
      for (const entry of entries) {
        lines.push(`- \`${filePath}:${entry.lineLabel}\`：${entry.body}`)
      }
    }
    if (lines.length <= 2) return
    void navigator.clipboard?.writeText(lines.join('\n'))
      .then(() => useApp.getState().pushToast({
        kind: 'success',
        title: `已复制 ${totalComments} 条审阅意见`,
        body: '可直接粘贴到 Agent 对话中精准修改'
      }))
      .catch(() => useApp.getState().pushToast({ kind: 'error', title: '复制审阅意见失败' }))
  }

  if (allFiles.length === 0) {
    return (
      <div className="my-git-notice flex items-center gap-2 text-my-secondary">
        <CheckCircle2 size={15} className="shrink-0 text-my-success-text" />
        <span>
          当前工作区没有暂存或未暂存的差异文件{status.untracked.length > 0 ? `（另有 ${status.untracked.length} 个未跟踪文件）` : ''}。
        </span>
      </div>
    )
  }

  const reviewedCount = steps.filter((s) => reviewedStepIds.has(s.id)).length

  if (mode === 'overview') {
    const categories: FileCategory[] = ['impl', 'test', 'config']
    return (
      <div className="my-git-overview">
        <div className="min-w-0 space-y-3">
          <div className="rounded-my-base border border-my-line bg-my-layer-1 p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-my-sm font-medium text-my-primary">审阅进度核对</span>
              <span className="my-chip tabular-nums">已审阅 {reviewedCount} / {steps.length} 步</span>
            </div>
            <div className="space-y-1.5">
              {steps.map((step) => {
                const checked = reviewedStepIds.has(step.id)
                return (
                  <div
                    key={step.id}
                    className="flex items-center gap-2 rounded-my-base border border-my-line bg-my-canvas px-2.5 py-2"
                  >
                    <Checkbox checked={checked} onChange={() => toggleReviewed(step.id)} />
                    <button
                      type="button"
                      onClick={() => {
                        setActiveStepId(step.id)
                        const first = step.files[0]
                        if (first) onSelectFile(first.path, first.staged)
                        onSwitchToGuide()
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <span className="font-mono text-my-2xs text-my-tertiary">{step.indexLabel}</span>
                      <span className={clsx('my-item-title truncate', checked && 'line-through opacity-60')}>{step.title}</span>
                      <span className="ml-auto shrink-0 text-my-2xs tabular-nums text-my-tertiary">{step.files.length} 个文件</span>
                    </button>
                  </div>
                )
              })}
            </div>
          </div>

          {totalComments > 0 && (
            <div className="rounded-my-base border border-my-line bg-my-layer-1 p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-my-sm font-medium text-my-primary">已记录的行内审阅意见（{totalComments}）</span>
                <Button size="sm" variant="soft" onClick={copyAllComments}>
                  <Copy size={12} /> 复制给 Agent
                </Button>
              </div>
              <ul className="space-y-1.5 text-my-xs text-my-secondary">
                {Object.entries(commentsByFile).flatMap(([fileKey, fileComments]) => {
                  const filePath = fileKey.replace(/^(?:staged|unstaged):/, '')
                  return Object.values(fileComments).map((c) => (
                    <li key={`${fileKey}:${c.lineKey}`} className="flex gap-2">
                      <span className="shrink-0 font-mono text-my-2xs text-my-tertiary">{baseName(filePath)}:{c.lineLabel}</span>
                      <span className="min-w-0 flex-1 break-words text-my-primary">{c.body}</span>
                    </li>
                  ))
                })}
              </ul>
            </div>
          )}
        </div>

        <aside className="space-y-3 rounded-my-base border border-my-line bg-my-layer-1 p-3">
          <div className="text-my-xs font-medium text-my-primary">按职责分组的文件（{allFiles.length}）</div>
          {categories.map((cat) => {
            const groupFiles = allFiles.filter((f) => f.category === cat)
            if (groupFiles.length === 0) return null
            return (
              <div key={cat} className="space-y-1">
                <div className="flex items-center gap-1.5 text-my-xs text-my-tertiary">
                  <CategoryIcon category={cat} />
                  <span>{CATEGORY_META[cat].label}</span>
                  <span className="tabular-nums">{groupFiles.length}</span>
                </div>
                <div className="flex flex-col gap-1">
                  {groupFiles.map((file) => (
                    <button
                      key={file.key}
                      type="button"
                      onClick={() => {
                        const parentStep = steps.find((s) => s.files.some((item) => item.key === file.key))
                        if (parentStep) setActiveStepId(parentStep.id)
                        onSelectFile(file.path, file.staged)
                        onSwitchToGuide()
                      }}
                      className="my-git-file"
                    >
                      <span className="my-chip shrink-0 text-my-tertiary">{file.staged ? '暂存' : '未暂存'}</span>
                      <span className="min-w-0 flex-1 truncate font-mono text-my-xs text-my-secondary" title={file.path}>
                        {file.fileName}
                      </span>
                      <span className="shrink-0 text-my-2xs text-my-tertiary">{file.statusLabel}</span>
                    </button>
                  ))}
                </div>
              </div>
            )
          })}
          {status.untracked.length > 0 && (
            <div className="space-y-1 border-t border-my-line pt-2">
              <div className="flex items-center gap-1.5 text-my-xs text-my-tertiary">
                <FileText size={13} />
                <span>未跟踪文件</span>
                <span className="tabular-nums">{status.untracked.length}</span>
              </div>
              <div className="space-y-0.5 text-my-2xs font-mono text-my-tertiary">
                {status.untracked.slice(0, 8).map((path) => (
                  <div key={path} className="truncate" title={path}>{path}</div>
                ))}
                {status.untracked.length > 8 && <div>另有 {status.untracked.length - 8} 项…</div>}
              </div>
            </div>
          )}
        </aside>
      </div>
    )
  }

  return (
    <div className="my-git-guide-layout">
      <div className="my-git-guide-steps my-scrollbar">
        {steps.map((step) => {
          const isActive = effectiveStep?.id === step.id
          const isReviewed = reviewedStepIds.has(step.id)
          return (
            <section
              key={step.id}
              data-active={isActive || undefined}
              data-reviewed={isReviewed || undefined}
              className="my-git-step-card"
            >
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setActiveStepId(step.id)
                    const first = step.files[0]
                    if (first) onSelectFile(first.path, first.staged)
                  }}
                  className="inline-flex min-w-0 items-center gap-1.5 text-left"
                >
                  <CategoryIcon category={step.category} />
                  <span className="font-mono text-my-2xs tabular-nums text-my-tertiary">{step.indexLabel}</span>
                </button>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-my-xs text-my-secondary">
                  <Checkbox checked={isReviewed} onChange={() => toggleReviewed(step.id)} />
                  <span>{isReviewed ? '已审阅' : '标记已审阅'}</span>
                </label>
              </div>
              <button
                type="button"
                onClick={() => {
                  setActiveStepId(step.id)
                  const first = step.files[0]
                  if (first) onSelectFile(first.path, first.staged)
                }}
                className="text-left"
              >
                <div className="my-item-title truncate">{step.title}</div>
                <p className="my-item-description mt-0.5">{step.summary}</p>
              </button>
              <div className="mt-1.5 flex flex-col gap-1">
                {step.files.map((file) => {
                  const picked = activeFileKey === file.key
                  const noteCount = Object.keys(commentsByFile[file.key] ?? {}).length
                  return (
                    <button
                      key={file.key}
                      type="button"
                      aria-pressed={picked}
                      onClick={() => {
                        setActiveStepId(step.id)
                        onSelectFile(file.path, file.staged)
                      }}
                      className={clsx('my-git-file', picked && 'my-git-selected')}
                    >
                      <span className="min-w-0 flex-1 truncate font-mono text-my-xs text-my-secondary" title={file.path}>
                        {file.fileName}
                      </span>
                      {noteCount > 0 && <span className="my-chip tabular-nums">{noteCount} 批注</span>}
                      <span className="shrink-0 text-my-2xs text-my-tertiary">{file.statusLabel}</span>
                    </button>
                  )
                })}
              </div>
            </section>
          )
        })}
      </div>

      <div className="min-w-0 space-y-2">
        {selected ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-my-2xs text-my-tertiary">
                  {effectiveStep ? `步骤 ${effectiveStep.indexLabel} · ${effectiveStep.title}` : '差异详情'}
                </div>
                <div className="truncate font-mono text-my-xs text-my-primary" title={selected.path}>
                  {selected.path} · {selected.staged ? '暂存区' : '未暂存'}
                </div>
              </div>
              {totalComments > 0 && (
                <Button size="sm" variant="soft" onClick={copyAllComments}>
                  <Copy size={12} /> 复制 {totalComments} 条批注给 Agent
                </Button>
              )}
            </div>
            {isDiffLoading && <p className="my-item-description" role="status">差异生成中…</p>}
            {(diffError || (diff && !diff.ok)) && (
              <p className="my-git-notice text-my-warning-text" role="alert">{diffError ?? diff?.error ?? '差异读取失败'}</p>
            )}
            {diff?.ok && !isDiffLoading && activeFileKey && (
              <UnifiedDiff
                value={diff}
                comments={commentsByFile[activeFileKey]}
                onSaveComment={(comment) => {
                  setCommentsByFile((prev) => ({
                    ...prev,
                    [activeFileKey]: { ...(prev[activeFileKey] ?? {}), [comment.lineKey]: comment }
                  }))
                }}
                onDeleteComment={(lineKey) => {
                  setCommentsByFile((prev) => {
                    const current = { ...(prev[activeFileKey] ?? {}) }
                    delete current[lineKey]
                    return { ...prev, [activeFileKey]: current }
                  })
                }}
              />
            )}
          </>
        ) : (
          <p className="my-item-description">点击左侧步骤或文件查看局部差异。</p>
        )}
      </div>

      <div className="my-git-guide-bar tabular-nums">
        <span>已审阅 <strong className="font-medium text-my-primary">{reviewedCount} / {steps.length}</strong> 步</span>
        <span aria-hidden="true">·</span>
        <span>{allFiles.length} 个改动文件</span>
        {totalComments > 0 && (
          <>
            <span aria-hidden="true">·</span>
            <button type="button" onClick={copyAllComments} className="inline-flex items-center gap-1 text-my-primary hover:underline">
              <Copy size={11} />
              <span>复制 {totalComments} 条意见</span>
            </button>
          </>
        )}
      </div>
    </div>
  )
}

/* ---------------- 固定代码补丁成果分步审阅（TaskExecutionResults 复用） ---------------- */

interface ParsedPatchFile {
  path: string
  diff: string
  added: number
  removed: number
}

function splitUnifiedPatch(patchText: string): ParsedPatchFile[] {
  const chunks = patchText.split(/(?=^diff --git )/m).map((part) => part.trim()).filter(Boolean)
  if (chunks.length === 0 || !chunks[0].startsWith('diff --git ')) return []
  return chunks.map((chunk, index) => {
    const header = chunk.split(/\r?\n/, 1)[0] ?? ''
    const match = header.match(/^diff --git a\/(.+?) b\/(.+)$/)
    const path = match?.[2] ?? `patch-file-${index + 1}`
    let added = 0
    let removed = 0
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith('+++') || line.startsWith('---')) continue
      if (line.startsWith('+')) added++
      else if (line.startsWith('-')) removed++
    }
    return { path, diff: chunk, added, removed }
  })
}

/** 将固定交付的 source-patch 拆成按文件/模块分步审阅导览；非标准补丁平滑回退原文本。 */
export function PatchReviewGuide({ patchText }: { patchText: string }): JSX.Element {
  const parsedFiles = useMemo(() => splitUnifiedPatch(patchText), [patchText])
  const guideItems = useMemo<ReviewGuideFileItem[]>(
    () => parsedFiles.map((file) => ({
      key: file.path,
      path: file.path,
      fileName: baseName(file.path),
      staged: true,
      statusLabel: `+${file.added} −${file.removed}`,
      category: classifyPath(file.path),
      added: file.added,
      removed: file.removed,
      inlineDiff: file.diff
    })),
    [parsedFiles]
  )
  const steps = useMemo(() => buildSteps(guideItems), [guideItems])
  const [activePath, setActivePath] = useState<string | null>(null)
  const [reviewedStepIds, setReviewedStepIds] = useState<Set<string>>(() => new Set())

  if (parsedFiles.length === 0) {
    return <pre className="whitespace-pre-wrap break-words font-mono text-my-sm text-my-primary">{patchText}</pre>
  }

  const currentFile = parsedFiles.find((f) => f.path === activePath) ?? parsedFiles[0]
  const reviewedCount = steps.filter((s) => reviewedStepIds.has(s.id)).length
  const totalAdded = parsedFiles.reduce((sum, f) => sum + f.added, 0)
  const totalRemoved = parsedFiles.reduce((sum, f) => sum + f.removed, 0)

  const toggleReviewed = (stepId: string): void => {
    setReviewedStepIds((prev) => {
      const next = new Set(prev)
      if (next.has(stepId)) next.delete(stepId)
      else next.add(stepId)
      return next
    })
  }

  return (
    <div className="my-git-guide-layout">
      <div className="my-git-guide-steps my-scrollbar">
        {steps.map((step) => {
          const isReviewed = reviewedStepIds.has(step.id)
          const hasCurrent = step.files.some((f) => f.path === currentFile.path)
          return (
            <section
              key={step.id}
              data-active={hasCurrent || undefined}
              data-reviewed={isReviewed || undefined}
              className="my-git-step-card"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono text-my-2xs tabular-nums text-my-tertiary">
                  <CategoryIcon category={step.category} />
                  {step.indexLabel}
                </span>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-my-xs text-my-secondary">
                  <Checkbox checked={isReviewed} onChange={() => toggleReviewed(step.id)} />
                  <span>{isReviewed ? '已审阅' : '标记已审阅'}</span>
                </label>
              </div>
              <div className="my-item-title truncate">{step.title}</div>
              <div className="mt-1 flex flex-col gap-1">
                {step.files.map((file) => (
                  <button
                    key={file.key}
                    type="button"
                    aria-pressed={currentFile.path === file.path}
                    onClick={() => setActivePath(file.path)}
                    className={clsx('my-git-file', currentFile.path === file.path && 'my-git-selected')}
                  >
                    <span className="min-w-0 flex-1 truncate font-mono text-my-xs text-my-secondary" title={file.path}>
                      {file.fileName}
                    </span>
                    <span className="shrink-0 font-mono text-my-2xs tabular-nums text-my-tertiary">{file.statusLabel}</span>
                  </button>
                ))}
              </div>
            </section>
          )
        })}
      </div>

      <div className="min-w-0 space-y-2">
        <div className="truncate font-mono text-my-xs text-my-primary" title={currentFile.path}>{currentFile.path}</div>
        <UnifiedDiff value={{ diff: currentFile.diff, added: currentFile.added, removed: currentFile.removed, binary: false, truncated: false }} />
      </div>

      <div className="my-git-guide-bar tabular-nums">
        <span>已审阅 <strong className="font-medium text-my-primary">{reviewedCount} / {steps.length}</strong> 步</span>
        <span aria-hidden="true">·</span>
        <span>{parsedFiles.length} 个文件</span>
        <span className="font-mono text-my-success-text">+{totalAdded}</span>
        <span className="font-mono text-my-danger-text">−{totalRemoved}</span>
      </div>
    </div>
  )
}

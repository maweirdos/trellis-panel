import { clsx } from 'clsx'
import { X, FileText, FileWarning, Code2, BookOpen, Pin, PinOff } from 'lucide-react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { Button, CopyMorphIcon, DisclosureGrid, LoadingState, useFlipList, useRetainedValue } from '@/my/ui'
import type { PresenceState } from '@/my/motion'
import { ArtifactReader } from '@/reader/ArtifactReader'
import { DocumentDiffPanel } from '@/reader/DocumentDiffPanel'
import { ReaderNoticeStrip, ReaderVersionBar } from '@/reader/ReaderVersionBar'
import { useDocumentReader } from '@/reader/use-document-reader'
import { useApp } from '@/store'
import { fmtBytes } from '@/utils/format'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import { useEscLayer } from '@/utils/use-esc-layer'
import type { FileEntry } from '@shared/types'
import { relativePathUnderRoot } from '@workspace/reader/reader-paths'
import { CodeView } from './CodeView'
import { JsonTree } from './JsonTree'

/**
 * 产物查看器（图形化优先）：
 * - 多标签页（VS Code 模型：预览标签复用、可固定）
 * - S0 G2 第三片：装载/错误/版本契约统一走 useDocumentReader（documentRead +
 *   阅读会话 + 定向变更信号），与 Tasks / TaskDetail 同一套，不另写一份。
 * - 正文专项渲染保留（零回归）：.json → 可折叠 JSON 树、.jsonl → 记录流卡片、
 *   代码/配置 → 语法高亮；markdown / task.json / 上下文清单走共享 ArtifactReader。
 * - 源码视图（graphic/raw）由查看器自己的按钮控制（ArtifactReader 隐藏内置切换）。
 */

const JSONL_CAP = 300

/* ---------------- JSONL record stream ---------------- */

function JsonlRecord({ line, idx }: { line: string; idx: number }): JSX.Element {
  const [open, setOpen] = useState(false)
  const parsed = useMemo<unknown>(() => {
    try {
      return JSON.parse(line)
    } catch {
      return undefined
    }
  }, [line])

  const chips = useMemo<Array<[string, string]>>(() => {
    if (!parsed || typeof parsed !== 'object') return []
    const out: Array<[string, string]> = []
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>).slice(0, 5)) {
      if (v !== null && !['object'].includes(typeof v)) out.push([k, String(v)])
    }
    return out
  }, [parsed])

  return (
    <div
      className={clsx(
        'w-full rounded-my-base border px-3 py-2 text-left transition-colors',
        open ? 'border-my-line-accent-subtle bg-my-layer-1' : 'border-my-line bg-my-surface-1 hover:border-my-line-strong'
      )}
    >
      <button
        type="button"
        className="flex w-full items-center gap-2 text-left"
        aria-expanded={open}
        disabled={parsed === undefined}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="shrink-0 rounded-my-base bg-my-layer-3 px-1.5 font-mono text-my-2xs text-my-secondary">#{idx + 1}</span>
        {parsed === undefined ? (
          <span className="text-my-xs text-my-danger-text">JSON 解析失败</span>
        ) : (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {chips.map(([k, v]) => (
              <span key={k} className="truncate font-mono text-my-2xs text-my-secondary">
                <span className="text-my-label-purple-text">{k}</span>={v}
              </span>
            ))}
          </div>
        )}
        {parsed !== undefined && <span className="ml-auto shrink-0 text-my-2xs text-my-tertiary">{open ? '收起' : '展开'}</span>}
      </button>
      <DisclosureGrid open={open && parsed !== undefined}>
        <div className="pt-2"><JsonTree data={parsed} /></div>
      </DisclosureGrid>
    </div>
  )
}

function JsonlView({ content }: { content: string }): JSX.Element {
  const lines = useMemo(() => content.split('\n').filter((l) => l.trim().length > 0), [content])
  const shown = lines.slice(0, JSONL_CAP)
  return (
    <div className="space-y-1.5">
      {lines.length > JSONL_CAP && (
        <div className="rounded-my-base border border-my-line-warning bg-my-warning-subtle px-3 py-1.5 text-my-xs text-my-warning-text">
          共 {lines.length} 行，仅展示前 {JSONL_CAP} 行
        </div>
      )}
      {shown.map((l, i) => (
        <JsonlRecord key={i} line={l} idx={i} />
      ))}
      {lines.length === 0 && <div className="py-6 text-center text-my-xs text-my-tertiary">空文件</div>}
    </div>
  )
}

/* ---------------- 内容装载（共享 reader 契约） ---------------- */

type ArtifactMode = 'graphic' | 'raw'

function ViewerBody({
  file,
  mode,
  relativePath,
  onDisplayedText
}: {
  file: FileEntry
  mode: ArtifactMode
  relativePath: string | null
  onDisplayedText: (text: string | null) => void
}): JSX.Element {
  const projectRoot = useApp((s) => s.snapshot?.meta.root ?? '')
  const widthPref = useApp((s) => s.readerWidthPref)
  const reader = useDocumentReader({
    workspaceId: projectRoot,
    relativePath,
    absolutePath: file.path
  })

  const content = reader.displayedText
  const copyable = reader.loading || reader.diff ? null : content
  useLayoutEffect(() => { onDisplayedText(copyable) }, [copyable, onDisplayedText])
  const isMd = /\.(md|markdown)$/i.test(file.ext || file.name)
  const isJson = /\.json$/i.test(file.name)
  const isJsonl = /\.jsonl$/i.test(file.name)
  const parsedJson = useMemo<unknown>(() => {
    if (!isJson || !content) return undefined
    try {
      return JSON.parse(content)
    } catch {
      return undefined
    }
  }, [isJson, content])

  const session = reader.session
  const displayedRevision = session?.displayed?.revision ?? reader.doc?.revision ?? null
  const baseRevision = session?.base?.revision ?? null
  const latestRevision = session?.latest?.revision ?? null
  const diffTriggerRef = useRef<HTMLButtonElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)

  const openDiffFrom = (m: 'pending' | 'git-latest-commit', el: HTMLButtonElement | null): void => {
    if (el !== null) diffTriggerRef.current = el
    reader.openDiff(m)
  }

  if (reader.loading) return <LoadingState delayed />
  if (reader.requestError !== null && content === null)
    return (
      <div className="flex items-center gap-2 p-6 text-my-xs text-my-danger-text">
        <FileWarning size={14} /> {reader.requestError}
        <Button variant="ghost" size="sm" onClick={reader.reload}>重试</Button>
      </div>
    )

  // 共享正文（markdown / task.json 卡片 / 上下文清单）：走 ArtifactReader，
  // 隐藏其内置 渲染/原文 切换（查看器头部已有同职责按钮）
  const useSharedReader = isMd || reader.displayedParsed?.kind === 'task-json' || reader.displayedParsed?.kind === 'context-manifest'

  return (
    <div ref={bodyRef} className="mx-auto w-full px-8 py-6" style={useSharedReader ? { maxWidth: `${widthPref}px` } : undefined}>
      {!reader.legacy && (
        <ReaderVersionBar
          displayedRevision={displayedRevision}
          baseRevision={baseRevision}
          latestRevision={latestRevision}
          pending={reader.pendingUpdate}
          onReadNew={(trigger) => {
            if (trigger !== null) diffTriggerRef.current = trigger
            void reader.applyNewVersionAnchored(bodyRef.current)
          }}
          onComparePending={(trigger) => openDiffFrom('pending', trigger)}
          onCompareGit={(trigger) => openDiffFrom('git-latest-commit', trigger)}
          onRebase={() => reader.rebaseToCurrent()}
          showWidthPref={false}
        />
      )}
      <ReaderNoticeStrip
        requestError={reader.requestError}
        unreadableNotice={reader.unreadableNotice}
        anchorNotice={null}
        onDismissAnchor={() => undefined}
        onRetry={() => reader.reload()}
      />
      {reader.diff !== null ? (
        <div className="pt-3">
          <DocumentDiffPanel
            state={reader.diff}
            displayedRevision={displayedRevision}
            latestRevision={latestRevision}
            onClose={() => reader.closeDiff()}
            returnFocusRef={diffTriggerRef}
          />
        </div>
      ) : mode === 'raw' ? (
        <div className="mx-auto max-w-5xl pt-3">
          <CodeView content={content ?? ''} ext={isMd ? '.txt' : file.ext} />
        </div>
      ) : useSharedReader ? (
        <div className="pt-3">
          <ArtifactReader
            relativePath={relativePath ?? file.name}
            rawText={content}
            parsed={reader.displayedParsed}
            diagnostics={reader.diagnostics}
            maxWidthPx={widthPref}
            hideViewToggle
          />
        </div>
      ) : (
        <div className="mx-auto max-w-5xl pt-3">
          {isJson &&
            (parsedJson !== undefined ? (
              <JsonTree data={parsedJson} />
            ) : (
              <>
                <div className="mb-2 rounded-my-base border border-my-line-warning bg-my-warning-subtle px-3 py-1.5 text-my-xs text-my-warning-text">
                  JSON 解析失败，展示源码
                </div>
                <CodeView content={content ?? ''} ext={file.ext} />
              </>
            ))}
          {isJsonl && <JsonlView content={content ?? ''} />}
          {!isJson && !isJsonl && <CodeView content={content ?? ''} ext={file.ext} />}
        </div>
      )}
    </div>
  )
}

/* ---------------- viewer shell ---------------- */

export function ArtifactViewer({ projectName, state }: { projectName: string; state: PresenceState }): JSX.Element | null {
  const openTabs = useApp((s) => s.viewerTabs)
  const selected = useApp((s) => s.viewerActive)
  // 退场只保留最后一帧。同一文件快速重开也需要新的正文读取和复制归属。
  const nextSession = useRef(0)
  useLayoutEffect(() => {
    if (openTabs.length === 0) nextSession.current += 1
  }, [openTabs.length])
  const retained = useRetainedValue(openTabs.length ? { tabs: openTabs, active: selected, session: nextSession.current } : null)
  const tabs = retained?.tabs ?? openTabs
  const active = retained?.active
  const session = retained?.session
  const closeArtifact = useApp((s) => s.closeArtifact)
  const pinArtifact = useApp((s) => s.pinArtifact)
  const setViewerActive = useApp((s) => s.setViewerActive)
  const projectRoot = useApp((s) => s.snapshot?.meta.root ?? '')
  const [mode, setMode] = useState<ArtifactMode>('graphic')
  const stripRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLButtonElement>(null)
  useFlipList(stripRef, tabs.map(tab => tab.file.path).join('\0'), { enabled: state === 'open' })

  const activeTab = tabs.find((t) => t.file.path === active) ?? null
  const file = activeTab?.file
  const relativePath = file !== undefined ? relativePathUnderRoot(projectRoot, file.path) : null
  const sourceOwner = useMemo(() => ({ projectRoot, path: file?.path, session }), [projectRoot, file?.path, session])
  const [copySource, setCopySource] = useState<{ owner: typeof sourceOwner; text: string | null } | null>(null)
  const onDisplayedText = useCallback((text: string | null): void => { setCopySource({ owner: sourceOwner, text }) }, [sourceOwner])
  const contentForCopy = copySource?.owner === sourceOwner ? copySource.text : null
  const copyOwner = useMemo(() => ({ sourceOwner, text: contentForCopy }), [sourceOwner, contentForCopy])
  const { status: copyStatus, copy } = useCopyFeedback(copyOwner)

  useLayoutEffect(() => {
    if (state !== 'open') return
    setMode('graphic')
    const tab = activeRef.current
    tab?.focus({ preventScroll: true })
    tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active, session, state])

  // S0 G2 第三片：Esc 关闭标签走全局 Esc 层（overlay），每次只关一层
  useEscLayer(selected !== null, {
    kind: 'overlay',
    id: `artifact-viewer-${selected}`,
    onClose: () => {
      if (activeTab) closeArtifact(activeTab.file.path)
    }
  })

  if (tabs.length === 0 || !file || !activeTab) return null

  const hasGraphic = /\.(md|markdown|json|jsonl|ya?ml|toml|py|ts|tsx|js|mjs|cjs|sh|ps1|cmd|bat|log|sql|css|html|ini|cfg|env|txt)$/i.test(file.name)

  return (
    <div
      className="my-artifact-viewer absolute inset-0 z-40 flex flex-col bg-my-canvas"
      data-state={state}
      aria-hidden={state === 'closing' || undefined}
      ref={element => { element?.toggleAttribute('inert', state === 'closing') }}
    >
      {/* tab strip */}
      <div ref={stripRef} role="group" aria-label="已打开的产物" className="my-scrollbar flex shrink-0 items-stretch overflow-x-auto border-b border-my-line bg-my-layer-1">
        {tabs.map((t) => (
          <div
            key={t.file.path}
            data-flip-id={t.file.path}
            onAuxClick={(e) => {
              if (e.button === 1) closeArtifact(t.file.path)
            }}
            className={clsx(
              'group flex shrink-0 items-center gap-1.5 border-r border-my-line px-3 py-2 text-my-xs transition-colors',
              t.file.path === active ? 'bg-my-canvas text-my-primary' : 'text-my-secondary hover:bg-my-layer-1-hover hover:text-my-primary'
            )}
          >
            <button
              ref={t.file.path === active ? activeRef : undefined}
              type="button"
              className="flex min-w-0 items-center gap-1.5"
              title={t.file.path}
              aria-pressed={t.file.path === active}
              onClick={() => setViewerActive(t.file.path)}
              onDoubleClick={() => pinArtifact(t.file.path, !t.pinned)}
            >
              <FileText size={11} className={clsx('shrink-0', t.file.path === active ? 'text-my-icon-accent' : 'text-my-icon-tertiary')} />
              <span className={clsx('max-w-[160px] truncate', !t.pinned && 'italic')}>{t.file.name}</span>
            </button>
            <button
              onClick={(e) => {
                e.stopPropagation()
                pinArtifact(t.file.path, !t.pinned)
              }}
              className={clsx('shrink-0 rounded-my-base p-0.5 transition-opacity', t.pinned ? 'text-my-icon-accent' : 'text-my-icon-tertiary opacity-0 hover:text-my-primary group-hover:opacity-100 group-focus-within:opacity-100')}
              aria-label={`${t.pinned ? '取消固定' : '固定'} ${t.file.name}`}
              title={t.pinned ? '取消固定（预览标签）' : '固定标签'}
            >
              {t.pinned ? <Pin size={10} /> : <PinOff size={10} />}
            </button>
            <button
              onClick={(e) => {
                e.stopPropagation()
                closeArtifact(t.file.path)
              }}
              className="shrink-0 rounded-my-base p-0.5 text-my-icon-tertiary hover:text-my-danger-text"
              title="关闭标签"
              aria-label={`关闭 ${t.file.name}`}
            >
              <X size={11} />
            </button>
          </div>
        ))}
      </div>

      {/* header */}
      <div className="flex shrink-0 items-center gap-2 border-b border-my-line bg-my-layer-1 px-4 py-2">
        <FileText size={14} className="shrink-0 text-my-icon-accent" />
        <div className="min-w-0">
          <div className="truncate font-mono text-my-2xs text-my-tertiary" title={file.path}>
            {projectName} / 产物 · {fmtBytes(file.size)}
          </div>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          {hasGraphic && (
            <button
              onClick={() => setMode((m) => (m === 'graphic' ? 'raw' : 'graphic'))}
              className={clsx(
                'my-control cursor-pointer whitespace-nowrap rounded-my-base border px-3 transition-colors duration-fast',
                mode === 'raw'
                  ? 'border-my-line-accent bg-my-accent-subtle text-my-accent-text'
                  : 'border-my-line-strong text-my-secondary hover:bg-my-layer-transparent-hover'
              )}
              title="切换 图形化 / 源码 视图"
            >
              {mode === 'graphic' ? <Code2 size={12} /> : <BookOpen size={12} />}
              {mode === 'graphic' ? '源码视图' : '图形视图'}
            </button>
          )}
          <Button variant="outline" disabled={contentForCopy === null} aria-disabled={copyStatus === 'copying'} onClick={() => { if (contentForCopy !== null) void copy(contentForCopy) }}>
            <CopyMorphIcon size={12} copied={copyStatus === 'copied'} error={copyStatus === 'error'} />
            {copyStatus === 'copying' ? '复制中' : copyStatus === 'error' ? '重试复制' : '复制'}
          </Button>
          <button
            type="button"
            onClick={() => closeArtifact(file.path)}
            className="my-icon-control"
            title="关闭 (Esc)"
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div role="status" aria-live="polite" className={copyStatus === 'error' ? 'shrink-0 border-b border-my-line px-4 py-2 text-my-xs text-my-danger-text' : 'sr-only'}>{copyStatus === 'error' ? '复制失败，请重试或选择正文复制' : copyStatus === 'copied' ? '已复制当前展示版本' : ''}</div>

      <div key={session} className="my-scrollbar min-h-0 flex-1 overflow-auto">
        <ViewerBody key={`${session}:${projectRoot}:${file.path}`} file={file} mode={mode} relativePath={relativePath} onDisplayedText={onDisplayedText} />
      </div>
    </div>
  )
}

import { ChevronRight, Loader2, Maximize2, Minus, Plus, Sparkles, Undo2 } from 'lucide-react'
import { lazy, Suspense, useEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { Button, DisclosureGrid, Switch, Tooltip } from '@/my/ui'
import { NumberTicker, ShimmerText } from '@workspace/controls/motion-primitives'
import { RouteStat } from './RouteBits'
import type { GitView } from './useGitView'
import { isTest, type RouteFile } from './workspaceRouteModel'
import type { WorkspaceRouteActions, WorkspaceRouteEntry } from './workspaceRouteStore'

const GitFileDiff = lazy(() => import('./GitDiff').then(m => ({ default: m.GitFileDiff })))

const DIFF_MOTION_LINES = 40
const PREFETCH_MS = 90
/** A changed file is the usual case and goes without saying. */
const STATUS = { added: '新增', modified: null, deleted: '删除', renamed: '改名' } as const

export function Spinner(): JSX.Element {
  return <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />
}

export interface GitProps {
  readonly view: GitView
  readonly entry: WorkspaceRouteEntry
  readonly actions: WorkspaceRouteActions
}

export function GitFileRow({ file, name, folder, view, entry, actions, beside, onOpenFull }: GitProps & {
  readonly file: RouteFile
  readonly name: string
  /** The part of the path its heading does not say. */
  readonly folder: string
  /** Shows the diff next to the list; without it the diff unfolds under the row. */
  readonly beside: { readonly path: string | null; readonly onOpen: (path: string) => void } | null
  /** Absent when there is no larger place to show it. */
  readonly onOpenFull?: (path: string) => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const prefetch = useRef<number | null>(null)
  useEffect(() => () => { if (prefetch.current !== null) window.clearTimeout(prefetch.current) }, [])
  const taken = view.chosen.includes(file)
  const working = entry.busy === 'shelve' && (entry.acting === file.path || (taken && (entry.acting === 'stash' || entry.acting === 'discard')))
  const status = STATUS[file.status]
  const takeLabel = taken ? '这次不提交' : '一起提交'
  return (
    <div className="cwr-entry" data-flip-id={file.path}>
      <div className="cwr-row cwr-file" data-working={working ? 'true' : undefined} data-quiet={!taken || isTest(file.path) ? 'true' : undefined}>
        <button
          type="button"
          className="cwr-open"
          aria-current={beside?.path === file.path ? 'true' : undefined}
          aria-expanded={beside ? undefined : open}
          title={file.path}
          onPointerEnter={() => {
            if (open || beside) return
            prefetch.current = window.setTimeout(() => void actions.readDiff(file).catch(() => undefined), PREFETCH_MS)
          }}
          onPointerLeave={() => { if (prefetch.current !== null) window.clearTimeout(prefetch.current) }}
          onClick={() => (beside ? beside.onOpen(file.path) : setOpen(value => !value))}
        >
          <span className="cwr-name truncate" data-gone={file.status === 'deleted' ? 'true' : undefined}>{name}</span>
          {status && <span className="cwr-status" data-kind={file.status}>{status}</span>}
          {view.source.touches.has(file.path) && <span className="cwr-status" data-kind="touched">来源也改了</span>}
          <span className="cwr-dir truncate">{folder}</span>
          <RouteStat additions={file.additions} deletions={file.deletions} />
        </button>
        {view.writable && (
          <span className="cwr-file-action">
            {working ? <Spinner /> : <>
              {view.snapshot?.head && (
                <Tooltip label="放弃改动" side="bottom">
                  <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label={`放弃 ${name} 的改动`} disabled={entry.busy !== null} onClick={() => void actions.shelve([file.path], 'discard')}><Undo2 size={12} aria-hidden="true" /></button>
                </Tooltip>
              )}
              <Tooltip label={takeLabel} side="bottom">
                <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label={`${name} ${takeLabel}`} disabled={entry.busy !== null} onClick={() => actions.pick([file.path], !taken)}>{taken ? <Minus size={13} aria-hidden="true" /> : <Plus size={13} aria-hidden="true" />}</button>
              </Tooltip>
            </>}
          </span>
        )}
      </div>
      {!beside && (
        <DisclosureGrid open={open} animated={file.additions + file.deletions <= DIFF_MOTION_LINES}>
          <div className="cwr-diff">
            <Suspense fallback={<div className="cwr-diff-scroll" />}>
              <div className="cwr-diff-scroll my-scrollbar"><GitFileDiff file={file} revision={view.snapshot?.revision ?? ''} read={actions.readDiff} /></div>
            </Suspense>
            {onOpenFull && <span className="cwr-diff-full">
              <Tooltip label="放大查看" side="bottom">
                <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label={`放大查看 ${name}`} onClick={() => onOpenFull(file.path)}><Maximize2 size={12} aria-hidden="true" /></button>
              </Tooltip>
            </span>}
          </div>
        </DisclosureGrid>
      )}
    </div>
  )
}

/** A heading that folds what is under it. */
export function FoldButton({ open, onToggle, children }: { readonly open: boolean; readonly onToggle: () => void; readonly children: ReactNode }): JSX.Element {
  return <button type="button" className="cwr-held" aria-expanded={open} onClick={onToggle}><ChevronRight size={12} className="cwr-chev" aria-hidden="true" />{children}</button>
}

const PUSH_KEY = 'crux.git.commit-pushes.v1'

/** The message and the commit in one box; whether it is pushed as well is a setting of the same button. */
export function GitCompose({ view, entry, actions }: GitProps): JSX.Element {
  const { message, drafting, amend, busy, route } = entry
  const [pushes, setPushes] = useState(() => window.localStorage.getItem(PUSH_KEY) === 'true')
  const ref = useRef<HTMLTextAreaElement | null>(null)
  const boxRef = useRef<HTMLDivElement | null>(null)
  const written = message.trim() !== ''
  const paths = view.chosen.map(file => file.path)
  const ready = written && (paths.length > 0 || amend) && busy === null
  const committing = busy === 'commit' || busy === 'uncommit' || busy === 'push'
  const submit = (): void => {
    if (ready) { void actions.commit(paths, pushes && Boolean(route?.remote)); return }
    if (written || busy !== null) return
    ref.current?.focus({ preventScroll: true })
    boxRef.current?.classList.remove('my-shake')
    void boxRef.current?.offsetWidth
    boxRef.current?.classList.add('my-shake')
  }
  const commit = (
    <Button size="sm" variant="primary" aria-keyshortcuts="Control+Enter" aria-busy={committing} disabled={!ready} onClick={submit}>
      {committing && <Spinner />}
      {amend ? <span>修正上次提交</span> : <span className="cwr-count">提交 <NumberTicker value={paths.length} /> 个文件</span>}
    </Button>
  )
  return (
    <div ref={boxRef} className="cwr-box" onAnimationEnd={event => { if (event.target === event.currentTarget) event.currentTarget.classList.remove('my-shake') }}>
      <textarea
        ref={ref}
        className="my-scrollbar"
        data-focus-ring="none"
        rows={Math.min(7, Math.max(2, message.split('\n').length))}
        value={message}
        aria-label="提交说明"
        aria-busy={drafting}
        placeholder={drafting ? '' : '提交说明'}
        disabled={busy !== null}
        onChange={event => actions.setMessage(event.target.value)}
        onKeyDown={event => {
          if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.nativeEvent.isComposing) return
          event.preventDefault()
          submit()
        }}
      />
      {drafting && !written && <ShimmerText className="cwr-drafting">正在起草…</ShimmerText>}
      <div className="cwr-box-foot">
        {view.drafts && <Tooltip label={written ? '改写提交说明' : '生成提交说明'} side="top">
          <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label={written ? '改写提交说明' : '生成提交说明'} disabled={drafting || busy !== null || paths.length === 0} onClick={() => void actions.draftMessage(paths)}>
            {drafting ? <Spinner /> : <Sparkles size={13} aria-hidden="true" />}
          </button>
        </Tooltip>}
        {amend && <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => actions.setAmend(false)}>取消修正</Button>}
        <span className="cwr-spacer" />
        {route?.remote && (
          <span className="cwr-also">
            <Switch label="并推送" checked={pushes} disabled={busy !== null} onChange={value => { setPushes(value); window.localStorage.setItem(PUSH_KEY, String(value)) }} />
            <span aria-hidden="true">并推送</span>
          </span>
        )}
        {written || busy !== null ? commit : <Tooltip label="先写提交说明" side="top">{commit}</Tooltip>}
      </div>
    </div>
  )
}

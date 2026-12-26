import './workspace-route.css'
import { AlertTriangle, Archive, Check, ChevronRight, Loader2, Maximize2, Minus, Sparkles, Undo2, X } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { api } from '@/api'
import { prefersReducedMotion } from '@/my/motion'
import { Button, DisclosureGrid, Segmented, Tooltip, useRetainedValue } from '@/my/ui'
import type { ProjectWorkbenchCommits } from '@shared/conversation/project-workbench'
import { ShimmerText, useFlipList } from '@workspace/controls/motion-primitives'
import type { WorkspaceDeliveryModel } from '@workspace/workspace-host'
import { RouteStat, routeAgo } from './RouteBits'
import { RoutePullForm, RoutePushForm } from './RouteForms'
import { splitDisplayFilePath } from './turnChangedFiles'
import { StepSpinner, type RouteAction, type WorkspaceRouteView } from './useWorkspaceRouteView'
import type { RouteFile, RouteRange, RouteStop, RouteStopId } from './workspaceRouteModel'
import type { WorkspaceRouteActions, WorkspaceRouteEntry } from './workspaceRouteStore'

const RouteInlineDiff = lazy(() => import('./RouteInlineDiff').then(m => ({ default: m.RouteInlineDiff })))

const PAGE = 120
const DIFF_MOTION_LINES = 40
const PREFETCH_MS = 90
const FLIP_LIMIT = 40
const BEND_HEIGHT = 28
const WALK_MS = 720
const WALK_LOOP_MS = 1480
const LETTER = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' } as const

/** Moves the code to the stop it stands at; hovering shows how far. */
export function RouteButton({ action, quiet = false, disabled, onPreview, onRun }: {
  readonly action: RouteAction
  /** Another surface shows the same step as its main action. */
  readonly quiet?: boolean
  readonly disabled?: boolean
  readonly onPreview: (steps: number) => void
  readonly onRun?: () => void
}): JSX.Element {
  return (
    <Button
      size="sm"
      variant={action.tone === 'soft' ? 'ghost' : quiet ? 'soft' : action.tone}
      disabled={disabled || action.busy}
      aria-busy={action.busy}
      onPointerEnter={() => onPreview(action.preview)}
      onPointerLeave={() => onPreview(0)}
      onFocus={event => { if (event.currentTarget.matches(':focus-visible')) onPreview(action.preview) }}
      onBlur={() => onPreview(0)}
      onClick={() => { onPreview(0); (onRun ?? action.run)() }}
    >
      {action.busy && <StepSpinner />}
      <span>{action.label}</span>
    </Button>
  )
}

function duration(seconds: number | null): string {
  if (seconds === null) return ''
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒`
}

export interface WorkspaceRouteMapProps {
  readonly view: WorkspaceRouteView
  readonly entry: WorkspaceRouteEntry
  readonly actions: WorkspaceRouteActions
  readonly delivery?: WorkspaceDeliveryModel
  /** Where an isolated copy is brought back to. */
  readonly targetBranch?: string
  /** Files listed before “more”; the flyout keeps the later stops in sight. */
  readonly pageSize?: number
  /** Changes when the message field should take the caret. */
  readonly focusMessage?: number
  /** The file shown beside the map; without a side view files unfold in place. */
  readonly beside: { readonly path: string | null; readonly onOpen: (path: string) => void } | null
  /** Stop to bring into view when the drawer is opened from the card. */
  readonly focusStop?: RouteStopId
  /** Opens one file in the full diff view. */
  readonly onOpenFull: (path: string) => void
  readonly onCompare: () => void
}

/** 竖向路线：从上往下就是代码要走的路。线上只有站点，提交与检查属于站点内容。 */
export function WorkspaceRouteMap({
  view, entry, actions, delivery, targetBranch, pageSize = PAGE, focusMessage = 0, beside, focusStop, onOpenFull, onCompare,
}: WorkspaceRouteMapProps): JSX.Element {
  const { model, visible, selected, range, files, step, offers, canCommit, canShelve } = view
  const form = useRetainedValue(entry.form)
  const { route, pull } = entry
  const { stops, current, settled, blocked, tone } = model
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [preview, setPreview] = useState(0)
  const [limit, setLimit] = useState(pageSize)
  const [showPushed, setShowPushed] = useState(false)
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set())
  const messageRef = useRef<HTMLTextAreaElement | null>(null)
  const prefetch = useRef<number | null>(null)
  const snapshot = entry.project?.git.available ? entry.project.git.snapshot : undefined
  const revision = snapshot?.revision ?? ''
  const shown = visible.slice(0, limit)
  const holdsFiles = stops[current]?.id === 'source'
  const localCount = route?.local.count ?? 0
  const orderKey = [stops[current]?.id, ...shown.map(file => file.path), ...(route?.local.items.map(item => item.hash) ?? []), showPushed].join('|')
  const ready = Boolean(entry.project) && !entry.loading
  // Files read for the first time appear in place; only later changes glide.
  const drawn = useRef(false)
  useFlipList(rootRef, orderKey, { enabled: drawn.current && shown.length <= FLIP_LIMIT })
  useEffect(() => { if (ready) drawn.current = true }, [ready])

  const walk = useCallback((steps: number, loop: boolean): (() => void) | undefined => {
    const root = rootRef.current
    const from = root?.querySelector<HTMLElement>(`[data-stop="${stops[current]?.id}"] .cwr-dot`)
    const to = root?.querySelector<HTMLElement>(`[data-stop="${stops[current + steps]?.id}"] .cwr-dot`)
    if (!root || !from || !to || steps < 1 || prefersReducedMotion()) return undefined
    // Layout offsets, not painted boxes: rows may still be gliding to their places.
    const rowTop = (element: Element): number => {
      let top = 0
      for (let node = element.closest<HTMLElement>('.cwr-row'); node && node !== root; node = node.offsetParent as HTMLElement | null) top += node.offsetTop
      return top
    }
    const centre = (dot: HTMLElement): readonly [number, number] => [((dot.offsetParent as HTMLElement | null)?.offsetLeft ?? 0) + dot.offsetLeft, rowTop(dot) + dot.offsetTop]
    const [start, end] = [centre(from), centre(to)]
    const bend = root.querySelector('.cwr-bend')
    const points = [start, ...(bend && start[0] !== end[0] ? [[start[0], rowTop(bend)], [end[0], rowTop(bend) + BEND_HEIGHT]] as const : []), end]
    const lengths = points.map((point, index) => (index ? Math.hypot(point[0] - points[index - 1][0], point[1] - points[index - 1][1]) : 0))
    const total = lengths.reduce((sum, value) => sum + value, 0) || 1
    let travelled = 0
    const frames: Keyframe[] = points.map((point, index) => {
      travelled += lengths[index]
      return { transform: `translate(${point[0]}px, ${point[1]}px)`, offset: 0.1 + 0.7 * (travelled / total), opacity: 1 }
    })
    const packet = document.createElement('i')
    packet.className = 'cwr-packet'
    root.append(packet)
    const animation = packet.animate(
      [{ ...frames[0], offset: 0, opacity: 0 }, ...frames, { ...frames[frames.length - 1], offset: 1, opacity: 0 }],
      { duration: loop ? WALK_LOOP_MS : WALK_MS, iterations: loop ? Infinity : 1 },
    )
    animation.onfinish = () => packet.remove()
    return () => { animation.cancel(); packet.remove() }
  }, [current, stops])

  // Show the direction once when the way ahead first appears, then rest on the still picture.
  const introduced = useRef(false)
  useEffect(() => {
    if (introduced.current || !ready || settled || blocked || tone === 'danger') return
    introduced.current = true
    return walk(1, false)
  }, [blocked, ready, settled, tone, walk])
  useEffect(() => (preview > 0 ? walk(preview, true) : undefined), [preview, walk])

  useLayoutEffect(() => {
    if (!focusStop || !ready) return
    rootRef.current?.querySelector(`[data-stop="${focusStop}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [focusStop, ready])

  const stateOf = (index: number): 'past' | 'now' | 'ahead' => (index < current || settled ? 'past' : index === current ? 'now' : 'ahead')
  const wayTone = (index: number): string => (
    index <= current || settled ? 'done' : index === current + 1 && tone !== 'danger' ? (blocked ? 'danger' : tone) : 'ahead'
  )
  const way = (index: number): { readonly 'data-tone': string; readonly 'data-solid'?: 'true'; readonly 'data-target'?: 'true' } => ({
    'data-tone': wayTone(index),
    ...(index <= current || settled ? { 'data-solid': 'true' as const } : {}),
    ...(index > current && index <= current + preview ? { 'data-target': 'true' as const } : {}),
  })
  const line = (index: number, part?: 'in' | 'out'): JSX.Element | null => (
    index < stops.length ? <span className="cwr-line" data-part={part} {...way(index)} aria-hidden="true" /> : null
  )

  const renderStop = (stop: RouteStop, index: number, meta: ReactNode, action: ReactNode): JSX.Element => {
    const state = stateOf(index)
    const failed = index === current && tone === 'danger'
    const holding = stop.id === 'local' && state === 'ahead' && localCount > 0 && !delivery
    const lane = stop.id === 'source' && holdsFiles
    return (
      <div className="cwr-row cwr-stop" data-stop={stop.id} data-state={state} data-flip-id={`stop:${stop.id}`} aria-current={state === 'now' ? 'step' : undefined}>
        {index > (holdsFiles ? 0 : 1) && <>
          {line(index, 'in')}
          <svg className="cwr-tip" viewBox="0 0 12 8" {...way(index)} aria-hidden="true"><path d="M2 1.5l4 4 4-4" /></svg>
        </>}
        {lane ? visible.length > 0 && <span className="cwr-line" data-lane="work" data-part="out" data-tone="source" data-solid="true" aria-hidden="true" /> : line(index + 1, 'out')}
        <span
          className="cwr-dot"
          data-lane={lane ? 'work' : undefined}
          data-tone={state === 'past' ? 'done' : state === 'now' ? tone : holding ? 'local' : blocked && index === current + 1 ? 'danger' : 'ahead'}
          data-filled={state !== 'ahead' || holding ? 'true' : undefined}
          data-goal={index === stops.length - 1 && state === 'ahead' ? 'true' : undefined}
          data-target={preview > 0 && index === current + preview ? 'true' : undefined}
          aria-hidden="true"
        >
          {state === 'past' ? <Check size={10} strokeWidth={3} /> : failed ? <X size={10} strokeWidth={3} /> : null}
        </span>
        <span className="cwr-stop-name">{stop.label}</span>
        {meta}
        <span className="cwr-spacer" />
        {action}
      </div>
    )
  }

  const commitRows = (list: ProjectWorkbenchCommits, next: number): JSX.Element => (
    <>
      {list.items.map(commit => (
        <div key={commit.hash} className="cwr-row" data-flip-id={commit.hash} title={commit.subject}>
          {line(next)}
          <span className="cwr-commit truncate">{commit.subject}</span>
          <span className="cwr-meta">{routeAgo(commit.at)}</span>
        </div>
      ))}
      {list.count > list.items.length && <div className="cwr-row">{line(next)}<span className="cwr-meta">还有 {list.count - list.items.length} 个</span></div>}
    </>
  )

  const fileRow = (file: RouteFile): JSX.Element => {
    const { fileName, compactDirectory } = splitDisplayFilePath(file.path)
    const picked = selected.has(file.path)
    const open = !beside && unfolded.has(file.path)
    const working = entry.busy === 'shelve' && (entry.acting === file.path || (picked && (entry.acting === 'stash' || entry.acting === 'discard')))
    return (
      <div className="cwr-row cwr-file" data-flip-id={file.path} data-off={canCommit && !picked ? 'true' : undefined} data-working={working ? 'true' : undefined}>
        {holdsFiles && <span className="cwr-line" data-lane="work" data-tone="source" data-solid="true" aria-hidden="true" />}
        {canCommit && holdsFiles && (
          <button type="button" className="cwr-pick" role="checkbox" aria-checked={picked} aria-label={`提交 ${file.path}`} disabled={entry.busy !== null} onClick={() => actions.pick([file.path], !picked)}>
            <span><Check size={10} strokeWidth={3} aria-hidden="true" /></span>
          </button>
        )}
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
          onClick={() => {
            if (beside) beside.onOpen(file.path)
            else setUnfolded(previous => {
              const next = new Set(previous)
              if (!next.delete(file.path)) next.add(file.path)
              return next
            })
          }}
        >
          {!beside && <ChevronRight size={12} className="cwr-chev" aria-hidden="true" />}
          <span className="cfr-status" data-kind={file.status} aria-hidden="true">{LETTER[file.status]}</span>
          <span className="cwr-name truncate">{fileName}</span>
          <span className="cwr-dir truncate">{compactDirectory}</span>
          <RouteStat additions={file.additions} deletions={file.deletions} />
        </button>
        {(!beside || canShelve) && (
          <span className="cwr-file-action">
            {working ? <StepSpinner /> : <>
              {canShelve && (
                <Tooltip label="放弃改动" side="bottom">
                  <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label={`放弃 ${fileName} 的改动`} disabled={entry.busy !== null} onClick={() => void actions.shelve([file.path], 'discard')}>
                    <Undo2 size={12} aria-hidden="true" />
                  </button>
                </Tooltip>
              )}
              {!beside && (
                <Tooltip label="放大查看" side="bottom">
                  <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label={`放大查看 ${fileName}`} onClick={() => onOpenFull(file.path)}>
                    <Maximize2 size={12} aria-hidden="true" />
                  </button>
                </Tooltip>
              )}
            </>}
          </span>
        )}
      </div>
    )
  }

  const fileEntry = (file: RouteFile): JSX.Element => (
    <div key={file.path} className="cwr-entry" data-open={!beside && unfolded.has(file.path) ? 'true' : undefined}>
      {fileRow(file)}
      {!beside && (
        <DisclosureGrid open={unfolded.has(file.path)} animated={file.additions + file.deletions <= DIFF_MOTION_LINES}>
          <div className="cwr-diff">
            {holdsFiles && <span className="cwr-line" data-lane="work" data-tone="source" data-solid="true" aria-hidden="true" />}
            <Suspense fallback={<div className="cwr-diff-scroll" />}>
              <RouteInlineDiff file={file} revision={revision} read={actions.readDiff} />
            </Suspense>
          </div>
        </DisclosureGrid>
      )}
    </div>
  )

  const ranges: readonly { readonly id: RouteRange; readonly label: string; readonly count: number }[] = [
    { id: 'turn', label: '本轮', count: files.filter(file => file.turn).length },
    { id: 'session', label: '本会话', count: files.filter(file => file.session).length },
    { id: 'all', label: '全部', count: files.length },
  ]
  const choices = ranges.filter((item, index) => item.count > 0 && (item.id === 'all' || item.count !== ranges[index + 1].count || item.id === 'session'))
  const sourceIndex = stops.findIndex(stop => stop.id === 'source')
  const source = stops[sourceIndex]
  const rangeControl = !delivery && choices.length > 1 ? (
    <Segmented size="sm" value={range} ariaLabel="改动范围">
      {choices.map(item => (
        <button key={item.id} type="button" className="my-segment my-segment-label tabular-nums" aria-pressed={range === item.id} onClick={() => { setLimit(pageSize); actions.setRange(item.id) }}>
          {item.label} {item.count}
        </button>
      ))}
    </Segmented>
  ) : entry.staging ? (
    <button type="button" className="cwr-fold" aria-expanded="true" onClick={() => actions.setStaging(false)}>
      <span className="tabular-nums">{files.length} 个文件</span>
      <ChevronRight size={12} aria-hidden="true" />
    </button>
  ) : canCommit ? null : <span className="cwr-meta tabular-nums">{files.length} 个文件</span>
  const totals = <RouteStat additions={visible.reduce((sum, file) => sum + file.additions, 0)} deletions={visible.reduce((sum, file) => sum + file.deletions, 0)} />
  const [showRest, setShowRest] = useState(false)
  const listed = holdsFiles || showRest
  const allPicked = visible.length > 0 && visible.every(file => selected.has(file.path))
  const { settleStaging } = actions
  useEffect(() => settleStaging, [settleStaging])
  useEffect(() => {
    if (focusMessage > 0) messageRef.current?.focus({ preventScroll: true })
  }, [focusMessage])
  const somePicked = selected.size > 0
  const shelveAll = (kind: 'stash' | 'discard', label: string, icon: JSX.Element): JSX.Element => (
    <Button size="sm" variant="ghost" disabled={!canShelve || entry.busy !== null || !somePicked} onClick={() => void actions.shelve([...selected], kind)}>
      {entry.busy === 'shelve' && entry.acting === kind ? <StepSpinner /> : icon}
      <span>{label}</span>
    </Button>
  )
  const formUnder = (stop: RouteStopId, next: number): JSX.Element | null => {
    const kind = stop === 'pull' ? 'create-pr' : stop === 'remote' ? 'push' : null
    if (!kind || !snapshot) return null
    return (
      <DisclosureGrid mode="flow" open={entry.form?.kind === kind}>
        <div className="cwr-under">
          {line(next)}
          {form?.kind === 'create-pr' && kind === 'create-pr' && <RoutePullForm form={form} entry={entry} actions={actions} snapshot={snapshot} />}
          {form?.kind === 'push' && kind === 'push' && <RoutePushForm form={form} entry={entry} actions={actions} snapshot={snapshot} />}
        </div>
      </DisclosureGrid>
    )
  }
  const composed = entry.message.trim() !== '' && selected.size > 0
  const submit = (pushes: boolean): void => { if (composed) void actions.commit([...selected], pushes) }
  const at = (stop: RouteStopId): JSX.Element[] => {
    if (entry.form && stop === (entry.form.kind === 'push' ? 'remote' : 'pull')) return []
    return offers.filter(offer => offer.at === stop).map(offer => (
      <RouteButton key={offer.id} action={offer} quiet={entry.form !== null} disabled={entry.busy !== null} onPreview={setPreview} />
    ))
  }
  const note = delivery && (step.tone || !step.primary) ? [step.label, step.meta].filter(Boolean).join(' · ') : null
  const noteAt = step.primary?.at ?? stops[current]?.id
  const noted = (stop: RouteStopId): JSX.Element | null => (
    note && noteAt === stop ? <span className="cwr-note truncate" data-tone={step.tone} title={note}>{note}</span> : null
  )
  const upstream = snapshot?.branches.find(branch => branch.current)?.upstream ?? (route?.remote && snapshot?.branch ? `${route.remote}/${snapshot.branch}` : null)

  return (
    <div ref={rootRef} className="cwr-map" data-lanes={holdsFiles && files.length > 0 ? 'two' : undefined}>
      {files.length > 0 && (holdsFiles
        ? renderStop({ ...source, label: delivery ? source.label : '改动' }, sourceIndex, rangeControl, totals)
        : (
          <div className="cwr-row cwr-rest">
            <button type="button" className="cwr-fold" aria-expanded={showRest} onClick={() => (view.canCommit ? actions.setStaging(true) : setShowRest(value => !value))}>
              <span className="tabular-nums">未提交的改动 {files.length}</span>
              <ChevronRight size={12} aria-hidden="true" />
            </button>
            <span className="cwr-spacer" />
            {totals}
          </div>
        ))}
      {listed && files.length > 0 && <div className="cwr-work">
      {canCommit && holdsFiles && (
        <div className="cwr-row cwr-all">
          <span className="cwr-line" data-lane="work" data-tone="source" data-solid="true" aria-hidden="true" />
          <button
            type="button" className="cwr-pick" role="checkbox" aria-label="全选" aria-checked={allPicked ? true : somePicked ? 'mixed' : false}
            disabled={entry.busy !== null} onClick={() => actions.pick(visible.map(file => file.path), !allPicked)}
          >
            <span>{somePicked && !allPicked ? <Minus size={10} strokeWidth={3} aria-hidden="true" /> : <Check size={10} strokeWidth={3} aria-hidden="true" />}</span>
          </button>
          <span className="cwr-meta tabular-nums">已选 {selected.size} / {files.length}</span>
          <span className="cwr-spacer" />
          {shelveAll('stash', '存入 Stash', <Archive size={13} aria-hidden="true" />)}
          {shelveAll('discard', '放弃', <Undo2 size={13} aria-hidden="true" />)}
        </div>
      )}
      {shown.map(fileEntry)}
      {visible.length > shown.length && (
        <div className="cwr-row">
          {holdsFiles && <span className="cwr-line" data-lane="work" data-tone="source" data-solid="true" aria-hidden="true" />}
          <button type="button" className="cwr-fold" onClick={() => setLimit(value => value + PAGE)}>还有 {visible.length - shown.length} 个</button>
        </div>
      )}

      {holdsFiles && (step.composes || (!delivery && step.tone === 'danger')) && (
        <div className="cwr-row cwr-gate" data-flip-id="gate">
          <span className="cwr-line" data-lane="work" {...way(current + 1)} aria-hidden="true" />
          {step.composes ? (
            <div className="cwr-compose">
              <textarea
                ref={messageRef}
                className="my-scrollbar"
                rows={Math.min(6, Math.max(2, entry.message.split('\n').length))}
                value={entry.message}
                aria-label="提交说明"
                aria-busy={entry.drafting}
                placeholder={entry.drafting ? '' : '提交说明'}
                disabled={entry.busy !== null}
                onChange={event => actions.setMessage(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    submit(false)
                  }
                }}
              />
              {entry.drafting && !entry.message && <ShimmerText className="cwr-drafting">正在起草…</ShimmerText>}
              <div className="cwr-compose-foot">
                <Tooltip label={entry.message.trim() ? '改写提交说明' : '生成提交说明'} side="top">
                  <button
                    type="button"
                    className="my-icon-control conversation-changes-icon-btn"
                    aria-label={entry.message.trim() ? '改写提交说明' : '生成提交说明'}
                    disabled={entry.drafting || entry.busy !== null || selected.size === 0}
                    onClick={() => void actions.draftMessage([...selected])}
                  >
                    {entry.drafting ? <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden="true" /> : <Sparkles size={13} aria-hidden="true" />}
                  </button>
                </Tooltip>
                <span className="cwr-spacer" />
                {route?.remote && (
                  <RouteButton
                    action={{ id: 'commit-push', label: '提交并推送', at: 'remote', tone: 'soft', busy: entry.busy === 'push', preview: 2, run: () => submit(true) }}
                    disabled={!composed || entry.busy !== null} onPreview={setPreview}
                  />
                )}
                {step.primary && <RouteButton action={step.primary} disabled={!composed || entry.busy !== null} onPreview={setPreview} onRun={() => submit(false)} />}
              </div>
            </div>
          ) : (
            <div className="cwr-compose cwr-compose-foot" data-tone={step.tone}>
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{step.label}</span>
            </div>
          )}
        </div>
      )}
      </div>}

      {holdsFiles && files.length > 0 && (
        <div className="cwr-row cwr-turn" aria-hidden="true">
          <svg className="cwr-bend" viewBox="0 0 56 28" {...way(current + 1)}><path d="M12 0 C12 17 44 11 44 28" /></svg>
        </div>
      )}

      <div className="cwr-stops">{stops.map((stop, index) => {
        switch (stop.id) {
          case 'source': return null
          case 'local': return (
            <div key={stop.id}>
              {renderStop(stop, index, <>
                {delivery && targetBranch && <span className="cwr-meta truncate font-mono" title={targetBranch}>{targetBranch}</span>}
                {!delivery && localCount > 0 && <span className="cwr-meta tabular-nums">{localCount} 个提交</span>}
                {noted('local')}
              </>, at('local'))}
              {route && !delivery && commitRows(route.local, index + 1)}
            </div>
          )
          case 'remote': return (
            <div key={stop.id}>
              {renderStop(stop, index, <>
                {route && !delivery && route.pushed.count > 0 && (
                  <button type="button" className="cwr-fold tabular-nums" aria-expanded={showPushed} onClick={() => setShowPushed(value => !value)}>
                    <span>{route.pushed.count} 个提交</span>
                    <ChevronRight size={12} aria-hidden="true" />
                  </button>
                )}
                {!delivery && upstream && canShelve && localCount > 0 && (
                  <button type="button" className="cwr-fold cwr-target" title={`${upstream} · 推送到其他分支`} disabled={entry.busy !== null} onClick={() => actions.openForm('push')}>
                    <span className="truncate font-mono">{upstream}</span>
                  </button>
                )}
                {noted('remote')}
              </>, at('remote'))}
              {formUnder('remote', index + 1)}
              {showPushed && route && !delivery && commitRows(route.pushed, index + 1)}
            </div>
          )
          case 'pull': return (
            <div key={stop.id}>
              {renderStop(stop, index, entry.pullIssue
                ? <span className="cwr-meta truncate" title={entry.pullIssue}>{entry.pullIssue}</span>
                : pull ? <span className="cwr-meta truncate" title={pull.title}>{pull.title}</span> : null, at('pull'))}
              {formUnder('pull', index + 1)}
              {pull && pull.state !== 'merged' && [...pull.checks].sort((a, b) => Number(b.outcome === 'failed') - Number(a.outcome === 'failed')).slice(0, 12).map(check => (
                <div key={check.name} className="cwr-row">
                  {line(index + 1)}
                  <button type="button" className="cwr-open" disabled={!check.url} onClick={() => { if (check.url) void api.openExternal?.(check.url) }}>
                    <span className="cwr-check" data-outcome={check.outcome} aria-hidden="true">
                      {check.outcome === 'passed' ? <Check size={13} /> : check.outcome === 'failed' ? <X size={13} /> : <StepSpinner />}
                    </span>
                    <span className="cwr-name truncate font-mono">{check.name}</span>
                    <span className="cwr-spacer" />
                    <span className="cwr-meta tabular-nums">{check.outcome === 'pending' ? '进行中' : duration(check.seconds)}</span>
                  </button>
                </div>
              ))}
            </div>
          )
          case 'base': return (
            <div key={stop.id}>
              {renderStop(stop, index, pull?.mergedAt ? <span className="cwr-meta">{routeAgo(pull.mergedAt)}合并</span> : null, <>
                {at('base')}
                <Button size="sm" variant="ghost" onClick={onCompare}>比较</Button>
              </>)}
            </div>
          )
        }
      })}</div>
    </div>
  )
}

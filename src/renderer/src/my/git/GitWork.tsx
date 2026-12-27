import './workspace-route.css'
import { Archive, Check, ExternalLink, History, MoreHorizontal, PencilLine, RefreshCw, Sparkles, Undo2, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { Button, DisclosureGrid, Dropdown, DropdownDivider, DropdownItem, Tooltip } from '@/my/ui'
import type { ProjectWorkbenchCommit } from '@shared/conversation/project-workbench'
import { NumberTicker, useFlipList } from '@workspace/controls/motion-primitives'
import { GitMap, SOURCE_LANE } from './GitMap'
import { FoldButton, GitCompose, GitFileRow, Spinner, type GitProps } from './GitParts'
import { CommitRail } from './GraphNode'
import { RouteStat, routeAgo } from './RouteBits'
import { RoutePullForm, RoutePushForm } from './RouteForms'
import { RouteShelf } from './RouteShelf'
import { openPull } from './useGitView'
import { checksFailed, groupFiles, type RouteFile } from './workspaceRouteModel'

const PAGE = 120
const FLIP_LIMIT = 40

export interface GitWorkProps extends GitProps {
  readonly beside: { readonly path: string | null; readonly onOpen: (path: string) => void } | null
  readonly onOpenFull?: (path: string) => void
  /** Shows the history, at one commit when it is named. */
  readonly onOpenHistory?: (commit?: string) => void
  /** Chooses between all changes and those of one round. */
  readonly filter?: ReactNode
}

/** One stop: what is there, and the single thing to do about it. */
interface Stop { readonly body: ReactNode; readonly foot?: ReactNode }

function duration(seconds: number | null): string {
  if (seconds === null) return ''
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒`
}

const lines = (files: readonly RouteFile[]): { additions: number; deletions: number } => ({
  additions: files.reduce((sum, file) => sum + file.additions, 0), deletions: files.reduce((sum, file) => sum + file.deletions, 0),
})

function Lead({ busy, disabled, variant = 'primary', icon, onClick, children }: {
  readonly busy?: boolean
  readonly disabled?: boolean
  readonly variant?: 'primary' | 'outline'
  readonly icon?: ReactNode
  readonly onClick: () => void
  readonly children: ReactNode
}): JSX.Element {
  return <Button size="md" variant={variant} className="cwr-lead" aria-busy={busy} disabled={disabled} onClick={onClick}>{busy ? <Spinner /> : icon}{children}</Button>
}

function CommitRow({ commit, rail, action, onOpen }: { readonly commit: ProjectWorkbenchCommit; readonly rail: ReactNode; readonly action?: ReactNode; readonly onOpen?: () => void }): JSX.Element {
  const text = (
    <>
      {rail}
      <span className="truncate" title={[commit.subject, commit.body].filter(Boolean).join('\n\n')}>{commit.subject}</span>
      <span className="cwr-meta cwr-yield">{routeAgo(commit.at)}</span>
    </>
  )
  return (
    <div className="cwr-row cwr-file cwr-commit">
      {onOpen ? <button type="button" className="cwr-commit-open" onClick={onOpen}>{text}</button> : <div className="cwr-commit-open">{text}</div>}
      {action && <span className="cwr-file-action">{action}</span>}
    </div>
  )
}

function Files(props: GitWorkProps): JSX.Element {
  const { view, entry, actions, filter } = props
  const { files, chosen, writable } = view
  const [heldOpen, setHeldOpen] = useState(false)
  const [limit, setLimit] = useState(PAGE)
  const ref = useRef<HTMLDivElement | null>(null)
  const held = useMemo(() => files.filter(file => !chosen.includes(file)), [chosen, files])
  const groups = useMemo(() => groupFiles(chosen.slice(0, limit)), [chosen, limit])
  // A file goes from one list to the other, and the rest make room.
  useFlipList(ref, `${chosen.map(file => file.path).join('|')}//${heldOpen ? held.map(file => file.path).join('|') : ''}`, { enabled: files.length <= FLIP_LIMIT })
  const last = entry.route?.local.items[0]
  const paths = chosen.map(file => file.path)
  const idle = entry.busy === null
  const row = (file: RouteFile, name: string, folder: string): JSX.Element => (
    <GitFileRow key={file.path} file={file} name={name} folder={folder} view={view} entry={entry} actions={actions} beside={props.beside} onOpenFull={props.onOpenFull} />
  )
  if (files.length === 0) return <div>{filter && <div className="cwr-head">{filter}</div>}<p className="cwr-empty">没有改动</p></div>
  return (
    <div ref={ref}>
      <div className="cwr-head">
        {filter ?? <strong>改动</strong>}
        <span className="cwr-spacer" />
        <RouteStat {...lines(chosen)} />
        {writable && (
          <Dropdown align="right" width={208} trigger={({ open, toggle }) => (
            <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label="更多" aria-expanded={open} onClick={toggle}>{entry.busy === 'shelve' && (entry.acting === 'stash' || entry.acting === 'discard') ? <Spinner /> : <MoreHorizontal size={14} aria-hidden="true" />}</button>
          )}>
            {close => (
              <>
                <DropdownItem icon={<Archive size={14} aria-hidden="true" />} disabled={!idle || paths.length === 0 || !view.snapshot?.head} onClick={() => { close(); void actions.shelve(paths, 'stash') }}>存入 Stash</DropdownItem>
                <DropdownItem icon={<Undo2 size={14} aria-hidden="true" />} disabled={!idle || paths.length === 0 || !view.snapshot?.head} onClick={() => { close(); void actions.shelve(paths, 'discard') }}>全部放弃</DropdownItem>
                {last && !last.merge && !entry.amend && (
                  <>
                    <DropdownDivider />
                    <DropdownItem icon={<PencilLine size={14} aria-hidden="true" />} disabled={!idle} onClick={() => { close(); actions.setAmend(true) }}>修正上次提交</DropdownItem>
                  </>
                )}
              </>
            )}
          </Dropdown>
        )}
      </div>
      {groups.map(group => (
        <section key={group.id} aria-label={group.label || '根目录'}>
          {group.label && <p className="cwr-group truncate" title={group.id}>{group.label}</p>}
          {group.files.map(({ file, name, folder }) => row(file, name, folder))}
        </section>
      ))}
      {chosen.length > limit && <Button size="sm" variant="ghost" onClick={() => setLimit(value => value + PAGE)}>还有 {chosen.length - limit} 个</Button>}
      {held.length > 0 && (
        <div className="cwr-held-part" data-alone={chosen.length === 0 ? 'true' : undefined}>
          <FoldButton open={heldOpen} onToggle={() => setHeldOpen(value => !value)}><span>{held.every(file => !file.session) ? '其他对话的' : '这次不提交'}</span><NumberTicker value={held.length} /></FoldButton>
          <DisclosureGrid open={heldOpen} animated={held.length <= FLIP_LIMIT}>
            {groupFiles(held.slice(0, PAGE)).flatMap(group => group.files).map(({ file, name, folder }) => row(file, name, folder))}
            {held.length > PAGE && <p className="cwr-meta">还有 {held.length - PAGE} 个</p>}
          </DisclosureGrid>
        </div>
      )}
    </div>
  )
}

function commitStop(props: GitWorkProps): Stop {
  const { view, entry } = props
  return {
    body: <Files {...props} />,
    foot: view.stopped ? view.ask.merge && <Lead icon={<Sparkles size={14} aria-hidden="true" />} onClick={view.ask.merge}>让 AI 合并</Lead>
      : view.writable && (view.chosen.length > 0 || entry.amend) ? <GitCompose view={view} entry={entry} actions={props.actions} /> : undefined,
  }
}

function pushStop({ view, entry, actions, onOpenHistory }: GitWorkProps): Stop {
  const { route, busy, form } = entry
  const waiting = route?.local.count ?? 0
  const list = waiting > 0 ? route?.local : route?.pushed
  return {
    body: (
      <>
        <div className="cwr-head">
          <strong className="tabular-nums">{waiting > 0 ? `${waiting} 个提交` : `已推送 ${list?.count ?? 0} 个提交`}</strong>
          <span className="cwr-spacer" />
          {onOpenHistory && <Tooltip label="提交历史" side="bottom"><button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label="提交历史" onClick={() => onOpenHistory()}><History size={13} aria-hidden="true" /></button></Tooltip>}
        </div>
        {list?.items.map((commit, index) => (
          <CommitRow
            key={commit.hash} commit={commit} onOpen={onOpenHistory && (() => onOpenHistory(commit.hash))}
            rail={<CommitRail mark={waiting > 0 && index === 0 ? 'head' : 'spine'} first={index === 0} last={index === list.items.length - 1} />}
            action={waiting > 0 && index === 0 && view.writable && !commit.merge && (
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void actions.uncommit()}>{busy === 'uncommit' ? <Spinner /> : <Undo2 size={12} aria-hidden="true" />}<span>撤回</span></Button>
          )} />
        ))}
      </>
    ),
    foot: form?.kind === 'push' && view.snapshot ? <RoutePushForm form={form} entry={entry} actions={actions} snapshot={view.snapshot} />
      : waiting > 0 && view.writable && <Lead busy={busy === 'push'} disabled={busy !== null} onClick={() => void actions.push()}><span className="tabular-nums">推送 {waiting} 个提交</span></Lead>,
  }
}

/** The form is the stop itself, so it is filled in as soon as the stop is reached. */
function NewPull({ view, entry, actions }: GitProps): JSX.Element | null {
  const { form, route } = entry
  const filled = form?.kind === 'create-pr'
  useEffect(() => { if (!filled) actions.openForm('create-pr') }, [actions, filled])
  if (!filled || !view.snapshot || !route) return null
  return <RoutePullForm form={form} entry={entry} actions={actions} snapshot={view.snapshot} submitLabel={`创建 ${view.review.noun}`} comparePage={route.comparePage} />
}

function reviewStop({ view, entry, actions }: GitWorkProps): Stop {
  const { pull, pullPending, pullIssue } = entry
  const { review } = view
  if (!pull) {
    if (pullPending) return { body: <p className="cwr-empty"><Spinner /></p> }
    return { body: <>{pullIssue && <p role="alert" className="cwr-error">{pullIssue}</p>}{view.writable && <NewPull view={view} entry={entry} actions={actions} />}</> }
  }
  const checks = [...pull.checks].sort((a, b) => Number(b.outcome === 'failed') - Number(a.outcome === 'failed'))
  return {
    body: (
      <>
        <div className="cwr-head">
          <strong className="truncate" title={pull.title}>{pull.title}</strong>
          <span className="cwr-spacer" />
          {pull.state === 'draft' && <span className="cwr-meta">草稿</span>}
          <Tooltip label="在浏览器中打开" side="bottom"><button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label={`在浏览器中打开 ${review.noun} ${review.mark}${pull.number}`} onClick={() => openPull(pull.url)}><ExternalLink size={13} aria-hidden="true" /></button></Tooltip>
        </div>
        {checks.map(check => (
          <button key={check.name} type="button" className="cwr-open cwr-check-row" disabled={!check.url} onClick={() => { if (check.url) openPull(check.url) }}>
            <span className="cwr-check" data-outcome={check.outcome} aria-hidden="true">{check.outcome === 'passed' ? <Check size={13} /> : check.outcome === 'failed' ? <X size={13} /> : <Spinner />}</span>
            <span className="truncate">{check.name}</span>
            <span className="cwr-spacer" />
            <span className="cwr-meta tabular-nums">{check.outcome === 'pending' ? '进行中' : duration(check.seconds)}</span>
          </button>
        ))}
        {checks.length === 0 && <p className="cwr-empty">等待合并</p>}
      </>
    ),
    foot: checksFailed(pull) && view.ask.checks ? <Lead icon={<Sparkles size={14} aria-hidden="true" />} onClick={view.ask.checks}>让 AI 修复</Lead> : undefined,
  }
}

function mergeStop({ view, entry }: GitWorkProps): Stop {
  const { pull } = entry
  return {
    body: pull && (
      <div className="cwr-head">
        <strong className="truncate">{pull.title}</strong>
        <span className="cwr-spacer" />
        {pull.mergedAt && <span className="cwr-meta">{routeAgo(pull.mergedAt)}合入</span>}
        <Tooltip label="在浏览器中打开" side="bottom"><button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label="在浏览器中打开" onClick={() => openPull(pull.url)}><ExternalLink size={13} aria-hidden="true" /></button></Tooltip>
      </div>
    ),
    foot: view.finish && <Lead variant="outline" busy={entry.busy === 'branch-switch'} disabled={entry.busy !== null} onClick={view.finish.run}>{view.finish.label}</Lead>,
  }
}

function sourceStop({ view, entry, actions }: GitWorkProps): Stop {
  const { route, clash, busy } = entry
  const { source } = view
  const items = route?.arriving.items ?? []
  const touched = source.touches.size
  return {
    body: (
      <>
        <div className="cwr-head">
          <strong className="tabular-nums">{source.ahead > 0 ? `多了 ${source.ahead} 个提交` : '没有新提交'}</strong>
          {source.ahead > 0 && view.files.length + (route?.local.count ?? 0) + (route?.pushed.count ?? 0) > 0 && (
            <span className="cwr-meta" data-tone={clash ? 'danger' : touched > 0 ? 'warning' : undefined}>{clash ? `${touched} 个文件冲突` : touched > 0 ? `${touched} 个文件你也改了` : '没碰到你改的文件'}</span>
          )}
          <span className="cwr-spacer" />
          {route?.fetchedAt && <span className="cwr-meta">{routeAgo(route.fetchedAt)}</span>}
          <Tooltip label="读取远端" side="bottom">
            <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label="读取远端" disabled={busy !== null || entry.loading} onClick={() => void actions.fetch()}>{busy === 'fetch' ? <Spinner /> : <RefreshCw size={13} aria-hidden="true" />}</button>
          </Tooltip>
        </div>
        {clash?.files.map(path => <p key={path} className="cwr-row cwr-clash" title={path}><span className="truncate">{path.split('/').at(-1)}</span><span className="cwr-meta truncate">{path.split('/').slice(0, 1).join('')}</span></p>)}
        {!clash && items.map((commit, index) => <CommitRow key={commit.hash} commit={commit} rail={<CommitRail mark="branch" color={SOURCE_LANE} first={index === 0} last={index === items.length - 1} />} />)}
        {!clash && source.ahead > items.length && <p className="cwr-more tabular-nums">还有 {source.ahead - items.length} 个</p>}
      </>
    ),
    foot: clash && view.ask.clash ? <Lead icon={<Sparkles size={14} aria-hidden="true" />} onClick={view.ask.clash}>让 AI 合并</Lead>
      : source.ahead > 0 && view.writable && <Lead busy={busy === 'pull'} disabled={busy !== null} onClick={() => void actions.pullRemote()}>同步进来</Lead>,
  }
}

const STOPS = { source: sourceStop, commit: commitStop, push: pushStop, review: reviewStop, merge: mergeStop } as const

/** The code of this conversation in one place: how far it is, what waits there, and the one step to take. The flyout and the side panel both show it. */
export function GitWork(props: GitWorkProps): JSX.Element {
  const { view, entry, actions } = props
  const { body, foot } = STOPS[view.shown](props)
  const formOpen = entry.form?.kind === 'push' && view.shown === 'push' || entry.form?.kind === 'create-pr' && view.shown === 'review'
  return (
    <div className="cwr-work">
      <GitMap view={view} entry={entry} actions={actions} />
      <div key={view.shown} className="cwr-page my-scrollbar" role="tabpanel">{body}</div>
      {entry.error && !formOpen && (
        <div className="cwr-alert" role="alert">
          <span className="min-w-0 flex-1 break-words">{entry.error}</span>
          <Tooltip label="关闭" side="top"><button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label="关闭提示" onClick={actions.dismissError}><X size={12} aria-hidden="true" /></button></Tooltip>
        </div>
      )}
      {foot && <div key={`${view.shown}-foot`} className="cwr-foot">{foot}</div>}
      {view.shown === 'commit' && <RouteShelf entry={entry} actions={actions} writable={view.writable} ownBranchOnly={view.copy} />}
    </div>
  )
}

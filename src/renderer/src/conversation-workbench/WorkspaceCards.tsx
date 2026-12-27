import { AppWindow, ChevronDown, FileText, Square, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { Spinner } from '@/my/git/GitParts'
import { routeAgo } from '@/my/git/RouteBits'
import type { GitView } from '@/my/git/useGitView'
import { Button, DisclosureGrid, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, Tooltip, useRetainedValue } from '@/my/ui'
import { useOpenArtifacts } from '@/open-artifact/useOpenArtifacts'
import { listPaneIds } from '@/terminal/split-tree'
import { useTerminalStore, type TerminalPaneModel } from '@/terminal/store'
import type { ProjectWorkbenchScript } from '@shared/conversation/project-workbench'
import type { ConversationThreadRelation } from '@shared/conversation/thread-relations'
import type { OpenArtifactSummary } from '@shared/open-artifact'
import { useFlipList } from '@workspace/controls/motion-primitives'
import type { WorkspaceDeliveryModel } from '@workspace/workspace-host'

const ARTIFACTS_SHOWN = 3
const ROWS_SHOWN = 8

export type SignalTone = 'you' | 'running' | 'done' | 'danger' | 'idle'

/** A card that is there only while it holds something; its place opens and closes with it. */
export function LiveCard({ label, children }: { readonly label: string; readonly children: ReactNode | null }): JSX.Element {
  const kept = useRetainedValue(children)
  return (
    <DisclosureGrid open={children !== null}>
      <div className="cwp-slot"><section className="cwp-card" aria-label={label}>{kept}</section></div>
    </DisclosureGrid>
  )
}

export function CardRow({ id, tone, title, mono, note, onOpen, expanded, action }: {
  readonly id: string
  readonly tone: SignalTone
  readonly title: string
  readonly mono?: boolean
  readonly note?: ReactNode
  readonly onOpen?: () => void
  readonly expanded?: boolean
  readonly action?: ReactNode
}): JSX.Element {
  const text = (
    <>
      <i className="cwp-signal" data-tone={tone} aria-hidden="true" />
      <span className="cwp-row-text"><span className={mono ? 'truncate font-mono' : 'truncate'} title={title}>{title}</span>{note && <small className="truncate tabular-nums">{note}</small>}</span>
    </>
  )
  return (
    <div className="cwp-row" data-flip-id={id}>
      {onOpen ? <button type="button" className="cwp-row-open" aria-expanded={expanded} onClick={onOpen}>{text}</button> : <span className="cwp-row-open">{text}</span>}
      {action && <span className="cwp-row-acts">{action}</span>}
    </div>
  )
}

const folder = (path: string): string => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const within = (path: string, roots: readonly string[]): boolean => roots.some(root => path === root || path.startsWith(`${root}/`))
const live = (pane: TerminalPaneModel): boolean => pane.status === 'starting' || pane.status === 'running'

function ScriptRow({ script, busy, onToggle, readLogs }: {
  readonly script: ProjectWorkbenchScript
  readonly busy: boolean
  readonly onToggle: (script: ProjectWorkbenchScript) => void
  readonly readLogs: (script: ProjectWorkbenchScript) => Promise<string>
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const [logs, setLogs] = useState<string | null>(null)
  useEffect(() => {
    if (!open) return
    let current = true
    setLogs(null)
    void readLogs(script).then(text => { if (current) setLogs(text) })
    return () => { current = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new run or state is what makes the output different
  }, [open, readLogs, script.runId, script.processState])
  return (
    <div>
      <CardRow
        id={`script:${script.appId}`} tone="running" title={script.name} note="运行中" expanded={open} onOpen={() => setOpen(value => !value)}
        action={<Button size="sm" variant="ghost" disabled={busy} onClick={() => onToggle(script)}>{busy ? <Spinner /> : <Square size={11} aria-hidden="true" />}<span>停止</span></Button>}
      />
      <DisclosureGrid mode="flow" open={open}><pre className="cwp-output my-scrollbar" tabIndex={0}>{logs ?? '读取输出…'}</pre></DisclosureGrid>
    </div>
  )
}

const WAITS: Partial<Record<ConversationThreadRelation['status'], { readonly rank: number; readonly label: string; readonly tone: SignalTone }>> = {
  waiting: { rank: 0, label: '等你答复', tone: 'you' }, failed: { rank: 1, label: '失败', tone: 'danger' }, 'pending-reconciliation': { rank: 1, label: '结果待核对', tone: 'danger' },
  running: { rank: 2, label: '进行中', tone: 'running' }, queued: { rank: 3, label: '排队中', tone: 'idle' },
}

/** What asks for the user, then what is running. Whatever is over leaves by itself. */
export function ActivityCard({ delivery, agents, view, failing, roots, scripts, busyScript, onToggleScript, readLogs, onOpenAgent, step }: {
  readonly delivery?: WorkspaceDeliveryModel
  readonly agents: readonly ConversationThreadRelation[]
  readonly view: GitView
  /** The request's checks did not pass, so the work is not ready for others. */
  readonly failing: boolean
  /** Folders of this workspace; terminals opened elsewhere belong to other work. */
  readonly roots: readonly string[]
  readonly scripts: readonly ProjectWorkbenchScript[]
  readonly busyScript: string | null
  readonly onToggleScript: (script: ProjectWorkbenchScript) => void
  readonly readLogs: (script: ProjectWorkbenchScript) => Promise<string>
  readonly onOpenAgent: (childThreadId: string) => void
  /** Runs an action that opens its own window, with the cards out of the way. */
  readonly step: (run: () => void) => void
}): JSX.Element {
  const tabs = useTerminalStore(state => state.tabs)
  const all = useTerminalStore(state => state.panes)
  const panes = useMemo(() => {
    const places = roots.map(folder)
    return Object.values(all).filter(pane => within(folder(pane.cwd), places) && (live(pane) || pane.status === 'error' || Boolean(pane.exitCode)))
  }, [all, roots])
  const show = (pane: TerminalPaneModel): void => {
    const tab = tabs.find(item => listPaneIds(item.root).includes(pane.paneId))
    if (!tab) return
    const store = useTerminalStore.getState()
    // Opening by folder may land on a neighbour in the same one, so the exact terminal is chosen after.
    void store.openTerminal({ cwd: pane.cwd }).then(() => store.focusPane(tab.id, pane.paneId))
  }
  const listed = agents.filter(agent => WAITS[agent.status]).sort((a, b) => WAITS[a.status]!.rank - WAITS[b.status]!.rank || b.updatedAt.localeCompare(a.updatedAt)).slice(0, ROWS_SHOWN)
  const { conditionalAlert: alert, ticketRow: ticket, bringBack } = delivery ?? {}
  // Handing a task to testing makes sense once its code has left this computer and nothing says it is broken.
  const testable = ticket && !ticket.submitted && ticket.canSubmit && ticket.onSubmit && !alert && !failing && (view.stage === 'review' || view.stage === 'merge') ? ticket : null
  const running = scripts.filter(script => script.canStop)
  const ref = useRef<HTMLDivElement | null>(null)
  const rows = [bringBack?.stuck && 'back', alert && 'alert', ...listed.map(agent => agent.id), testable && 'ticket', ...running.map(script => script.appId), ...panes.map(pane => pane.paneId)].filter(Boolean)
  useFlipList(ref, rows.join('|'))
  return (
    <LiveCard label="进行中">
      {rows.length === 0 ? null : (
        <div ref={ref} className="cwp-rows">
          {bringBack?.stuck && <CardRow id="back" tone="danger" title="合回项目目录" note="没有完成" action={<Button size="sm" variant="outline" disabled={bringBack.busy} onClick={() => step(bringBack.onExecute)}>{bringBack.label}</Button>} />}
          {alert && (
            <CardRow
              id="alert" tone={alert.tone === 'danger' ? 'danger' : 'you'} title={alert.label} note={alert.meta}
              action={<>
                <Button size="sm" variant="outline" disabled={alert.busy} onClick={() => step(alert.onAction)}>{alert.busy && <Spinner />}<span>{alert.actionLabel}</span></Button>
                {(alert.failedDetails?.length || alert.onOpenLogs) && (
                  <Dropdown align="right" width={228} trigger={({ open, toggle }) => <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label="查看失败详情" aria-expanded={open} onClick={toggle}><ChevronDown size={12} aria-hidden="true" /></button>}>
                    {close => (
                      <>
                        {alert.failedDetails?.map((item, index) => (
                          <DropdownHeader key={`${item.command}:${index}`}><span className="cwp-fail-detail"><span className="truncate font-mono">{item.command}</span><span className="shrink-0 text-my-danger-text">{item.exitCode === null ? '中断' : `码 ${item.exitCode}`}</span></span></DropdownHeader>
                        ))}
                        {alert.failedDetails?.length && alert.onOpenLogs ? <DropdownDivider /> : null}
                        {alert.onOpenLogs && <DropdownItem icon={<FileText size={14} aria-hidden="true" />} onClick={() => { close(); step(alert.onOpenLogs!) }}>查看失败日志</DropdownItem>}
                      </>
                    )}
                  </Dropdown>
                )}
              </>}
            />
          )}
          {listed.map(agent => {
            const open = agent.childThreadId ? () => onOpenAgent(agent.childThreadId!) : undefined
            const { label, tone } = WAITS[agent.status]!
            return (
              <CardRow
                key={agent.id} id={agent.id} tone={tone} title={agent.title} note={agent.question && agent.status === 'waiting' ? agent.question.title : label} onOpen={open}
                action={agent.status === 'waiting' && open && <Button size="sm" variant="outline" onClick={open}>去答复</Button>}
              />
            )
          })}
          {testable && <CardRow id="ticket" tone="you" title={testable.keyLabel} note={view.stage === 'merge' ? '已合入，未提测' : '已推送，未提测'} action={<Button size="sm" variant="outline" disabled={testable.busy} onClick={() => step(testable.onSubmit!)}>{testable.busy && <Spinner />}<span>提测</span></Button>} />}
          {running.map(script => <ScriptRow key={script.appId} script={script} busy={busyScript === script.appId} onToggle={onToggleScript} readLogs={readLogs} />)}
          {panes.map(pane => (
            <CardRow
              key={pane.paneId} id={pane.paneId} mono title={pane.title || pane.label || pane.profileName} tone={live(pane) ? (pane.busy ? 'running' : 'idle') : 'danger'}
              onOpen={live(pane) ? () => show(pane) : undefined} note={pane.status === 'error' ? pane.error ?? '启动失败' : live(pane) ? undefined : `退出码 ${pane.exitCode}`}
              action={<Tooltip label="关闭终端" side="bottom"><button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label={`关闭 ${pane.title}`} onClick={() => void useTerminalStore.getState().closePane(pane.paneId)}><X size={12} aria-hidden="true" /></button></Tooltip>}
            />
          ))}
        </div>
      )}
    </LiveCard>
  )
}

export function ArtifactsCard({ active, threadId, onOpen }: {
  readonly active: boolean
  readonly threadId: string
  readonly onOpen: (artifact: OpenArtifactSummary) => void
}): JSX.Element {
  const { items, refresh } = useOpenArtifacts(active)
  const [all, setAll] = useState(false)
  useEffect(() => { if (active) void refresh() }, [active, refresh, threadId])
  const own = useMemo(() => items.filter(item => item.ownerSessionId === threadId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [items, threadId])
  return (
    <LiveCard label="产物">
      {own.length === 0 ? null : (
        <div className="cwp-rows">
          {own.slice(0, all ? undefined : ARTIFACTS_SHOWN).map(item => (
            <button key={item.id} type="button" className="cwp-row cwp-artifact" onClick={() => onOpen(item)}>
              <AppWindow size={14} aria-hidden="true" /><span className="truncate" title={item.title}>{item.title}</span><span className="cwr-spacer" /><small>{routeAgo(Date.parse(item.updatedAt))}</small>
            </button>
          ))}
          {!all && own.length > ARTIFACTS_SHOWN && <Button size="sm" variant="ghost" onClick={() => setAll(true)}>还有 {own.length - ARTIFACTS_SHOWN} 个</Button>}
        </div>
      )}
    </LiveCard>
  )
}

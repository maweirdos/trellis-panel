import './task-execution.css'
import './task-development.css'
import { Check, ChevronRight, CircleAlert, HardDrive, RefreshCw, ShieldCheck, X } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { Select } from '@/components/Select'
import { splitDisplayFilePath } from '@/conversation-workbench/turnChangedFiles'
import { useCrux } from '@/crux/store'
import {
  Button,
  DisclosureGrid,
  LazyStage,
  Modal,
  SkeletonBlock,
  SkeletonGroup,
  Switch,
  Tooltip,
} from '@/my/ui'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import type { WorktreeResourceRequest, WorktreeResourceView } from '@shared/task-worktree-resources'
import { taskExecutionApi } from './api'
import { rerunPanelSession } from './launch-helpers'

function diskSize(bytes: number | undefined): string {
  if (bytes === undefined) return '待核对'
  if (bytes < 1024) return `${bytes} B`
  const unit = Math.min(3, Math.floor(Math.log2(bytes) / 10))
  return `${(bytes / 1024 ** unit).toFixed(1)} ${['B', 'KB', 'MB', 'GB'][unit]}`
}

function formatIssueSegments(raw: string): {
  readonly prefix: string
  readonly fileName?: string
  readonly compactDirectory?: string
  readonly full: string
} {
  const sepIndex = raw.indexOf(' · ')
  if (sepIndex <= 0) {
    return { prefix: raw, full: raw }
  }
  const prefix = raw.slice(0, sepIndex)
  const tail = raw.slice(sepIndex + 3).trim()
  if (tail.includes('/') || tail.includes('\\')) {
    const { fileName, compactDirectory } = splitDisplayFilePath(tail)
    return { prefix, fileName, compactDirectory, full: raw }
  }
  return { prefix: raw, full: raw }
}

function WorktreeSkeleton(): JSX.Element {
  return (
    <SkeletonGroup className="te-wt-skeleton" aria-label="正在核对工作树">
      <div className="te-wt-list">
        <div className="te-wt-row">
          <SkeletonBlock width={14} height={14} shape="round" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <SkeletonBlock width="48%" height={13} />
            <SkeletonBlock width="72%" height={11} />
          </div>
          <SkeletonBlock width={48} height={12} />
        </div>
        <div className="te-wt-row">
          <SkeletonBlock width={14} height={14} shape="round" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <SkeletonBlock width="38%" height={13} />
          </div>
          <SkeletonBlock width={42} height={12} />
        </div>
      </div>
      <div className="te-wt-setting-row">
        <SkeletonBlock width={88} height={12} />
        <SkeletonBlock width={32} height={20} shape="pill" />
      </div>
    </SkeletonGroup>
  )
}

export function TaskWorktreeResources({
  session,
  compact = false,
  open: controlledOpen,
  onOpenChange,
  hideTrigger = false,
}: {
  session: TaskExecutionSession
  compact?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  hideTrigger?: boolean
}): JSX.Element | null {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = (next: boolean): void => {
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }
  const [settings, setSettings] = useState(false)
  const [view, setView] = useState<WorktreeResourceView>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef(0)
  const openedSession = useRef<string | null>(null)
  const client = taskExecutionApi()
  const sessionId = session.id
  const refresh = async (input: WorktreeResourceRequest = { action: 'inspect', sessionId }): Promise<void> => {
    if (!client?.worktreeResources) return
    const attempt = ++request.current
    setBusy(true)
    setError('')
    try {
      const result = await client.worktreeResources(input)
      if (attempt !== request.current) return
      if (result.ok) setView(result.data)
      else {
        setError(result.error)
        setView(undefined)
      }
    } catch {
      if (attempt === request.current) setError('无法读取工作树，请刷新。')
    } finally {
      if (attempt === request.current) setBusy(false)
    }
  }
  useEffect(() => {
    if (!open) {
      openedSession.current = null
      return
    }
    if (openedSession.current !== sessionId) {
      openedSession.current = sessionId
      setSettings(false)
      setView(undefined)
      void refresh()
    }
  }, [open, sessionId])
  if (!client?.worktreeResources || session.workspace.isolation !== 'worktree' ||
    (!session.workspace.worktreePath && !session.worktreeReclamation)) return null
  const show = (): void => {
    setOpen(true)
  }
  const blocked = !view || view.problem || view.members.some(item => item.problem || item.users.length)
  const total = view?.members.every(item => item.bytes !== undefined)
    ? view.members.reduce((sum, item) => sum + (item.bytes ?? 0), 0) : undefined
  const reclaimed = view?.state === 'reclaimed'
  const stageKey = view ? (reclaimed ? 'reclaimed' : 'ready') : error ? 'error' : 'loading'
  const footerStatus = reclaimed
    ? '已回收'
    : view?.protected
      ? '已保护'
      : view && !blocked
        ? '可回收'
        : ''

  return <>
    {!hideTrigger && (compact ? <Tooltip label="管理工作树">
      <button type="button" className="collab-history-icon-btn" onClick={show} aria-label="管理工作树">
        {session.worktreeProtected ? <ShieldCheck size={13} /> : <HardDrive size={13} />}
      </button>
    </Tooltip> : <Button size="sm" variant="ghost" onClick={show}><HardDrive size={14} />管理工作树</Button>)}
    <Modal open={open} onClose={() => { if (!busy) setOpen(false) }} width={480} placement="center" ariaLabel="管理工作树">
      <div className="te-launch-modal" aria-busy={busy}>
        <header className="te-modal-header">
          <div className="flex min-w-0 items-baseline gap-2">
            <h2 className="te-popover-title shrink-0">管理工作树</h2>
            <span className="truncate text-my-xs text-my-tertiary" title={session.workspace.repoRoot}>
              {session.workspace.repoName}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {(reclaimed || view) && (
              <span className="text-my-xs tabular-nums text-my-tertiary" role="status">
                {reclaimed ? '已回收' : diskSize(total)}
              </span>
            )}
            <Tooltip label="刷新状态">
              <button
                type="button"
                aria-label="刷新工作树"
                className="my-icon-control"
                onClick={() => void refresh()}
                disabled={busy}
              >
                <RefreshCw size={14} className={busy ? 'motion-safe:animate-spin' : undefined} />
              </button>
            </Tooltip>
            <Tooltip label="关闭">
              <button
                type="button"
                aria-label="关闭"
                className="my-icon-control"
                onClick={() => { if (!busy) setOpen(false) }}
                disabled={busy}
              >
                <X size={15} />
              </button>
            </Tooltip>
          </div>
        </header>

        <div className="te-wt-body my-scrollbar">
          <LazyStage layout="flow" variant="subview" showFallback={false} revealKey={stageKey}>
            {!view && busy ? (
              <WorktreeSkeleton />
            ) : view ? (
              <div className="flex min-w-0 flex-col gap-3">
                <div className="te-wt-list" role="list" aria-label="工作树目录">
                  {view.members.map(item => {
                    const rawIssue = item.problem || item.users.join('、')
                    const formatted = rawIssue
                      ? formatIssueSegments(item.users.length && !item.problem ? `占用中 · ${rawIssue}` : rawIssue)
                      : null
                    return (
                      <div key={item.key} role="listitem" className="te-wt-row">
                        {item.removed ? (
                          <Check size={14} className="shrink-0 text-my-success-text" aria-hidden="true" />
                        ) : formatted ? (
                          <CircleAlert size={14} className="shrink-0 text-my-warning-text" aria-hidden="true" />
                        ) : (
                          <HardDrive size={14} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="my-item-title truncate" title={item.key}>
                            {item.key === '.' ? session.workspace.repoName : item.key}
                          </div>
                          {formatted && (
                            <div className="te-wt-issue" title={formatted.full}>
                              <span className={formatted.fileName ? 'shrink-0' : 'truncate'}>{formatted.prefix}</span>
                              {formatted.fileName && (
                                <span className="te-wt-issue-file">{formatted.fileName}</span>
                              )}
                              {formatted.compactDirectory && (
                                <span className="te-wt-issue-path">{formatted.compactDirectory}</span>
                              )}
                            </div>
                          )}
                        </div>
                        <span className="shrink-0 text-my-xs tabular-nums text-my-tertiary">
                          {item.removed ? '已回收' : diskSize(item.bytes)}
                        </span>
                      </div>
                    )
                  })}
                </div>

                {view.problem && !view.protected && (
                  <p className="my-decision-enter px-0.5 text-my-xs text-my-warning-text" role="status">
                    {view.problem}
                  </p>
                )}

                {!reclaimed && (
                  <div className="te-wt-setting-row">
                    <span>保护此工作树</span>
                    <Switch
                      label="保护此工作树"
                      checked={view.protected}
                      disabled={busy}
                      onChange={value => void refresh({ sessionId, action: 'protect', protected: value, revision: view.revision })}
                    />
                  </div>
                )}

                <div className="te-wt-policy">
                  <button
                    type="button"
                    className="te-modal-advanced-toggle"
                    aria-expanded={settings}
                    onClick={() => setSettings(!settings)}
                  >
                    <span className="inline-flex items-center gap-1.5 text-my-secondary">
                      <ChevronRight size={12} className="my-disclosure-chevron" data-open={settings || undefined} aria-hidden="true" />
                      项目自动回收
                    </span>
                    <span className="text-my-xs tabular-nums text-my-tertiary">
                      {view.days ? `验收 ${view.days} 天后` : '已关闭'}
                    </span>
                  </button>
                  <DisclosureGrid mode="flow" open={settings}>
                    <div className="te-modal-advanced-panel">
                      <Select
                        size="sm"
                        className="w-full"
                        ariaLabel="项目自动回收"
                        value={String(view.days ?? 0)}
                        disabled={busy}
                        options={[
                          { value: '0', label: '关闭' },
                          ...[7, 14, 30, 90].map(day => ({ value: String(day), label: `验收 ${day} 天后` })),
                        ]}
                        onChange={value => {
                          const days = value === '7' ? 7 : value === '14' ? 14 : value === '30' ? 30 : value === '90' ? 90 : null
                          void refresh({ sessionId, action: 'policy', revision: view.revision, days })
                        }}
                      />
                      {view.eligibleAt && !reclaimed && (
                        <span className="text-my-2xs tabular-nums text-my-tertiary">
                          最早回收 {new Date(view.eligibleAt).toLocaleDateString()}
                        </span>
                      )}
                    </div>
                  </DisclosureGrid>
                </div>
              </div>
            ) : null}

            {error && (
              <div className="te-alert-inline my-decision-enter flex items-center justify-between gap-2" role="alert">
                <span className="min-w-0 break-words">{error}</span>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void refresh()}>
                  重试
                </Button>
              </div>
            )}
          </LazyStage>
        </div>

        <footer className="te-dev-footer">
          {footerStatus && (
            <span className="mr-auto text-my-xs text-my-tertiary" role="status">
              {footerStatus}
            </span>
          )}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
            关闭
          </Button>
          {view && !reclaimed && (
            <Button
              size="sm"
              variant={blocked ? 'outline' : 'soft'}
              disabled={busy || Boolean(blocked)}
              onClick={() => void refresh({ sessionId, action: 'reclaim', revision: view.revision })}
            >
              {view.state === 'partial' ? '继续回收' : '回收工作树'}
            </Button>
          )}
        </footer>
      </div>
    </Modal>
  </>
}

export function WorktreeRepair({ session, onOpenSession }: {
  session: TaskExecutionSession
  onOpenSession?: (id: string) => void
}): JSX.Element {
  const [editing, setEditing] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const repair = async (): Promise<void> => {
    const { snapshot, workspaceContext } = useCrux.getState()
    setBusy(true)
    setError('')
    try {
      const commits = new Map<string, string>()
      for (const record of session.codeDelivery?.records ?? []) {
        if (record.action === 'push' && record.status === 'succeeded' && record.head) {
          commits.set(`${record.key} → ${record.target}`, record.head)
        }
      }
      const last = session.verifications?.at(-1)
      const request = await rerunPanelSession(session, snapshot, workspaceContext.key, [
        `继续修复 ${session.taskId}。上轮执行记录 ${session.id}。`,
        ...Array.from(commits, ([repo, head]) => `上轮推送 ${repo} · ${head}`),
        last && `上次自测${last.result === 'passed' ? '通过' : '未通过'} ${last.note}`,
        feedback.trim(),
      ].filter(Boolean).join('\n'))
      if (request.ok) onOpenSession?.(request.data.id)
      else setError(request.error)
    } catch {
      setError('返修启动结果待核对，请查看执行记录。')
    } finally { setBusy(false) }
  }
  return <div className="px-4">
    <div className="flex flex-wrap items-center gap-2">
      {session.worktreeReclamation?.completedAt && <Button size="sm" variant="soft" disabled={busy}
        aria-expanded={editing} onClick={() => setEditing(!editing)}>继续修复</Button>}
      <TaskWorktreeResources session={session} />
    </div>
    <DisclosureGrid mode="flow" open={editing}>
      <form className="flex items-center gap-2 py-2" onSubmit={event => {
        event.preventDefault()
        if (!busy) void repair()
      }}>
        <input className="my-input min-w-0 flex-1" aria-label="返修说明" placeholder="返修说明"
          value={feedback} maxLength={2000} onChange={event => setFeedback(event.target.value)} />
        <Button size="sm" type="submit" variant="primary" disabled={busy}>{busy ? '准备中…' : '新建返修工作树'}</Button>
      </form>
    </DisclosureGrid>
    {error && <span className="my-item-description" role="alert">{error}</span>}
  </div>
}

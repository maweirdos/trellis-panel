import './task-development.css'
import {
  Check, ChevronRight, CircleCheck, CircleX, ClipboardCheck, FileDiff, FolderGit2,
  GitBranch, GitCommitHorizontal, MoreHorizontal, Network, Play, RefreshCw, SquareArrowOutUpRight, X,
} from 'lucide-react'
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
} from 'react'
import { TaskMemberApplications } from '@/applications/TaskMemberApplications'
import { TaskRuntimeGroup, supportsRuntimeGroup } from '@/applications/TaskRuntimeGroup'
import { Select } from '@/components/Select'
import { Button, Dropdown, DropdownItem, LazyStage, Modal, Segmented, SummaryDisclosure, useGlideHighlight } from '@/my/ui'
import type { TaskExecutionResult, TaskExecutionSession } from '@shared/task-execution-session'
import type { TaskVerificationRecord, TaskVerificationSnapshot } from '@shared/task-verification'
import { TaskAdoptionDialog, type AdoptionConflictMember } from './TaskAdoptionDialog'
import { TaskCodeDeliveryDialog, type DeliveryTabMode } from './TaskCodeDeliveryDialog'
import { TaskEditorActions } from './TaskEditorActions'
import { taskExecutionApi } from './api'
import { useTaskExecutions } from './useTaskExecutions'

function Verification({ session, active }: { session: TaskExecutionSession; active: boolean }): JSX.Element {
  const save = useTaskExecutions(state => state.recordVerification)
  const [snapshot, setSnapshot] = useState<TaskVerificationSnapshot>()
  const [route, setRoute] = useState<TaskVerificationRecord['route']>('unknown')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [recorded, setRecorded] = useState<Pick<TaskVerificationRecord, 'result' | 'route' | 'note' | 'revision'> & { recordedAt?: string }>()
  const section = useRef<HTMLElement>(null)
  const pendingFocus = useRef(false)
  const previous = recorded ?? session.verifications?.at(-1)

  async function inspect(): Promise<void> {
    pendingFocus.current = !!section.current?.contains(document.activeElement)
    setBusy(true)
    setError('')
    setRecorded(undefined)
    setRoute('unknown')
    try {
      const result = await taskExecutionApi()?.inspectVerification(session.id)
      if (result?.ok) setSnapshot(result.data)
      else {
        setSnapshot(undefined)
        setError(result?.error ?? '无法核对任务版本。')
      }
    } catch {
      setSnapshot(undefined)
      setError('读取运行信息失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  async function finish(result: TaskVerificationRecord['result']): Promise<void> {
    if (!snapshot || busy) return
    pendingFocus.current = !!section.current?.contains(document.activeElement)
    setBusy(true)
    try {
      const response = await save({
        sessionId: session.id, result, route, note,
        revision: snapshot.revision, observedAt: snapshot.observedAt,
      })
      if (!response.ok) {
        setError(response.error)
        return
      }
      setError('')
      setRecorded(response.data.verifications?.at(-1) ?? { result, note, route, revision: snapshot.revision })
      setNote('')
      setRoute('unknown')
    } catch {
      setError('保存失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (active && !snapshot && !busy && !error) void inspect()
  }, [active, snapshot, busy, error])

  useLayoutEffect(() => {
    if (!active || busy || !pendingFocus.current) return
    pendingFocus.current = false
    if (document.activeElement === document.body) {
      section.current?.querySelector<HTMLButtonElement>('[data-verify-focus] button')?.focus({ preventScroll: true })
    }
  }, [active, busy])

  return <LazyStage layout="flow" variant="subview" revealKey={Number(active)} loading={active && !snapshot && !error} label="核对版本">
    <section ref={section} className="grid min-w-0 gap-3 px-1 py-4 text-my-xs" aria-label="人工验证" aria-busy={busy}>
      {previous && <div className="flex flex-wrap items-center justify-between gap-2">
        <SummaryDisclosure className="text-my-secondary" summary={<span role="status" className="inline-flex items-center gap-1.5">
          {previous.result === 'passed' ? <Check size={14} className="my-check-draw text-my-success-text" /> : <CircleX size={14} className="text-my-danger-text" />}
          <span key={previous.recordedAt} className="my-phase-swap">
            {recorded ? '验证' : '上次'}{previous.result === 'passed' ? '通过' : '未通过'}
            {previous.recordedAt && ` · ${new Date(previous.recordedAt).toLocaleString()}`}
          </span>
        </span>}>
          <div className="break-all text-my-secondary">
            {{ unknown: '请求去向待核对', confirmed: '已核对请求去向', unneeded: '无需核对请求' }[previous.route]}
            {previous.note && <p>{previous.note}</p>}
          </div>
        </SummaryDisclosure>
        {recorded && <div data-verify-focus className="my-decision-enter">
          <Button size="sm" variant="soft" onClick={() => void inspect()}>再次验证</Button>
        </div>}
      </div>}
      {snapshot && !recorded && <>
        <div data-verify-focus className="flex min-w-0 items-center justify-between gap-2">
          <SummaryDisclosure className="min-w-0 flex-1" summary={`${snapshot.members.length} 个目录 · ${snapshot.members.reduce((sum, member) => sum + member.services.length, 0)} 个运行服务`}>
            {snapshot.members.map(member => <div className="flex flex-wrap items-center gap-x-2 py-1" key={member.key}>
              <span className="break-all text-my-primary">{member.key === '.' ? session.workspace.repoName : member.key}</span>
              <span className="break-all">{member.branch} {member.head?.slice(0, 8)}</span>
              <span>{member.changes === null ? '手动核对文件' : `${member.changes} 个未提交`}</span>
              {member.services.map(service => <span key={service.runId} className="break-all">{service.appId} · {service.readiness === 'ready' ? '就绪' : '待核对'}</span>)}
            </div>)}
          </SummaryDisclosure>
          <Button size="sm" variant="ghost" aria-disabled={busy} onClick={busy ? undefined : () => void inspect()} aria-label="重新核对版本" title="重新核对版本"><RefreshCw size={14} /></Button>
        </div>
        {previous && previous.revision !== snapshot.revision && <p className="text-my-warning-text">代码或运行环境已变化</p>}
        <Select size="sm" className="w-full" value={route} onChange={setRoute} disabled={busy} ariaLabel="请求去向" options={[
          { value: 'unknown', label: '请求去向待核对' },
          { value: 'confirmed', label: '已命中本次服务' },
          { value: 'unneeded', label: '无需核对请求' },
        ]} />
        <textarea className="my-input w-full" aria-label="验证说明" rows={2} maxLength={500} value={note}
          disabled={busy} placeholder="验证备注（选填）" onChange={event => setNote(event.target.value)} />
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button size="sm" variant="soft" disabled={busy} onClick={() => void finish('failed')}><X size={13} />未通过</Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy || route === 'unknown'}
            title={route === 'unknown' ? '请先确认请求去向' : undefined}
            onClick={() => void finish('passed')}
          >
            <Check size={13} />验证通过
          </Button>
        </div>
      </>}
      {error && <div data-verify-focus className="my-decision-enter flex items-center justify-between gap-2"><p className="te-alert-inline" role="alert">{error}</p>
        {!snapshot && <Button size="sm" variant="soft" disabled={busy} onClick={() => void inspect()}>重试</Button>}
      </div>}
    </section>
  </LazyStage>
}

function DevOverflowMenu({
  workspaceIsolation,
  onOpenTest,
  onOpenCode,
  onOpenGit,
  onOpenApply,
  close,
}: {
  workspaceIsolation: TaskExecutionSession['workspace']['isolation']
  onOpenTest: () => void
  onOpenCode: () => void
  onOpenGit?: () => void
  onOpenApply: () => void
  close: () => void
}): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLElement | null>(null)
  const [hoveredKey, setHoveredKey] = useState<string | null>(null)
  const glide = useGlideHighlight(containerRef, activeRef, hoveredKey)

  const trackGlide = (eventTarget: EventTarget | null): void => {
    const container = containerRef.current
    const item = (eventTarget as HTMLElement | null)?.closest<HTMLElement>('.my-menu-item:not(:disabled)')
    if (!container || !item) return
    const index = Array.from(container.querySelectorAll('.my-menu-item')).indexOf(item)
    activeRef.current = item
    setHoveredKey(index >= 0 ? String(index) : item.textContent?.trim() || 'item')
  }

  const clearGlide = (): void => {
    activeRef.current = null
    setHoveredKey(null)
  }

  return (
    <div
      ref={containerRef}
      data-glide={glide.visible ? 'true' : undefined}
      className="my-glide-list flex flex-col gap-0.5"
      onMouseOver={(event) => trackGlide(event.target)}
      onFocusCapture={(event) => trackGlide(event.target)}
      onMouseLeave={clearGlide}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) clearGlide()
      }}
    >
      <div
        className="my-glide-pill"
        data-visible={glide.visible ? 'true' : undefined}
        data-instant={glide.instant ? 'true' : undefined}
        style={glide.style}
        aria-hidden="true"
      />
      <DropdownItem icon={<Play size={14} aria-hidden="true" />} onClick={() => { close(); onOpenTest() }}>
        运行测试
      </DropdownItem>
      <DropdownItem icon={<GitCommitHorizontal size={14} aria-hidden="true" />} onClick={() => { close(); onOpenCode() }}>
        交付代码
      </DropdownItem>
      {onOpenGit && (
        <DropdownItem icon={<GitBranch size={14} aria-hidden="true" />} onClick={() => { close(); onOpenGit() }}>
          Git 工作区
        </DropdownItem>
      )}
      {workspaceIsolation === 'worktree' && (
        <DropdownItem icon={<SquareArrowOutUpRight size={14} aria-hidden="true" />} onClick={() => { close(); onOpenApply() }}>
          合回工作区
        </DropdownItem>
      )}
    </div>
  )
}

export function TaskDevelopmentActions({ session, expanded, toggle, inline = false, headless = false, onOpenGit, onResolveConflict, requestedDialog }: {
  session: TaskExecutionSession
  expanded: boolean
  toggle: () => void
  inline?: boolean
  headless?: boolean
  onOpenGit?: () => void
  onResolveConflict?: (members: readonly AdoptionConflictMember[]) => Promise<TaskExecutionResult<TaskExecutionSession>>
  requestedDialog?: { kind: 'apply' | 'code' | 'test'; mode?: DeliveryTabMode; nonce: number }
}): JSX.Element {
  const { workspace, delivery } = session
  const members = [
    { value: '.', label: workspace.repoName, base: workspace.baseBranch, path: workspace.worktreePath ?? workspace.repoRoot },
    ...(workspace.childWorktrees ?? workspace.directMembers ?? []).map(child => ({
      value: child.relPath, label: child.relPath, base: child.baseBranch, path: 'worktreePath' in child ? child.worktreePath : child.repoRoot,
    })),
  ]
  const firstAffected = members.find(member =>
    member.value !== '.' && delivery?.files.some(file => file.path.startsWith(`${member.value}/`)))
  const [selected, setSelected] = useState<string>()
  const member = members.find(item => item.value === selected) ?? firstAffected ?? members[0]
  const [dialog, setDialog] = useState<'test' | 'apply' | 'code' | null>(null)
  const [view, setView] = useState<'services' | 'group' | 'templates' | 'verify'>('services')
  const showingGroup = view === 'group' || view === 'templates'
  const grouped = supportsRuntimeGroup()
  const count = delivery?.files.length ?? 0
  const checks = delivery?.checks ?? []
  const passed = checks.filter(check => check.passed).length
  const target = workspace.targetBranches?.[member.value]
  const base = member.base?.replace(/^refs\/remotes\//, '')
  const close = () => setDialog(null)
  const header = useRef<HTMLElement>(null)
  const lastHandledNonce = useRef<number>(0)

  useEffect(() => {
    if (!requestedDialog || requestedDialog.nonce === lastHandledNonce.current) return
    lastHandledNonce.current = requestedDialog.nonce
    if (requestedDialog.kind === 'test') {
      setView(grouped && members.length > 1 ? 'group' : 'services')
    }
    setDialog(requestedDialog.kind)
  }, [grouped, members.length, requestedDialog])
  useLayoutEffect(() => {
    if (dialog === 'test') header.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus({ preventScroll: true })
  }, [dialog, view])

  const openTestDialog = (): void => {
    setView(grouped && members.length > 1 ? 'group' : 'services')
    setDialog('test')
  }

  const controls = headless ? null : inline ? (
    <div className="te-dev-inline">
      <Button
        size="sm"
        variant={expanded ? 'soft' : 'ghost'}
        aria-label={count > 0 ? `查看结果（${count} 个文件）` : '查看结果'}
        title={count > 0 ? `结果 ${count} 个文件` : '查看结果'}
        aria-expanded={expanded}
        onClick={toggle}
      >
        <FileDiff size={14} aria-hidden="true" />
        <span className="te-dev-inline-label">结果</span>
        {count > 0 && <span className="tabular-nums">{count}</span>}
        {checks.length > 0 && (
          passed === checks.length
            ? <CircleCheck size={12} className="text-my-success-text" aria-hidden="true" />
            : <CircleX size={12} className="text-my-danger-text" aria-hidden="true" />
        )}
        <ChevronRight size={11} className="my-disclosure-chevron" data-open={expanded} aria-hidden="true" />
      </Button>
      <Dropdown
        align="right"
        width={184}
        trigger={({ open, toggle }) => (
          <Button size="sm" variant="ghost" aria-label="结果操作" title="结果操作" aria-expanded={open} onClick={toggle}>
            <MoreHorizontal size={14} aria-hidden="true" />
          </Button>
        )}
      >
        {(close) => (
          <DevOverflowMenu
            workspaceIsolation={workspace.isolation}
            onOpenTest={openTestDialog}
            onOpenCode={() => setDialog('code')}
            onOpenGit={onOpenGit}
            onOpenApply={() => setDialog('apply')}
            close={close}
          />
        )}
      </Dropdown>
    </div>
  ) : (
    <div className="te-dev-bar">
      <Button size="sm" variant={expanded ? 'soft' : 'ghost'} aria-label={`查看改动，上次记录 ${count} 个文件`} title="查看改动 · 上次任务记录" aria-expanded={expanded} onClick={toggle}>
        <FileDiff size={15} /><span className="te-dev-label">改动</span>
        {count > 0 && <span className="tabular-nums">{count}</span>}
        <ChevronRight size={12} className="my-disclosure-chevron" data-open={expanded} />
      </Button>
      {checks.length > 0 && <span className="te-dev-checks" title={`上次项目检查通过 ${passed}/${checks.length}`} aria-label={`上次项目检查通过 ${passed}/${checks.length}`}>
        {passed === checks.length ? <CircleCheck size={14} className="text-my-success-text" /> : <CircleX size={14} className="text-my-danger-text" />}
        <span className="te-dev-label">{passed}/{checks.length}</span>
      </span>}
      <div className="ml-auto" />
      <TaskEditorActions sessionId={session.id} memberKey={member.value} members={members} />
      {workspace.isolation === 'worktree' && <Button size="sm" variant="ghost" aria-label="应用到原项目" title="应用到原项目" onClick={() => setDialog('apply')}>
        <SquareArrowOutUpRight size={14} /><span className="te-apply-label">应用<span className="te-apply-target">到原项目</span></span>
      </Button>}
      <Button size="sm" variant="ghost" aria-label="运行测试" title="运行测试" onClick={openTestDialog}>
        <Play size={13} /><span className="te-run-label">运行测试</span>
      </Button>
      <Button size="sm" variant="soft" aria-label="交付代码" title="交付代码" onClick={() => setDialog('code')}>
        <GitCommitHorizontal size={15} /><span className="te-code-label">交付代码</span>
      </Button>
    </div>
  )

  return <div className={headless ? undefined : inline ? 'te-dev-tools te-dev-tools--inline' : 'te-dev-tools'}>
    {controls}
    <TaskAdoptionDialog
      open={dialog === 'apply'}
      session={session}
      close={close}
      onOpenCodeDelivery={() => setDialog('code')}
      onResolveConflict={onResolveConflict}
    />
    <TaskCodeDeliveryDialog
      open={dialog === 'code'}
      session={session}
      initialMode={requestedDialog?.kind === 'code' ? requestedDialog.mode : undefined}
      close={close}
    />
    <Modal open={dialog === 'test'} onClose={close} width={grouped ? 620 : 540} placement="top" ariaLabel="运行测试">
      <div className="te-launch-modal te-test-dialog">
        <header ref={header} className="te-modal-header">
          <Segmented value={showingGroup ? 'group' : view} ariaLabel="测试方式" size="sm">
            {grouped && <button type="button" autoFocus={showingGroup} className="my-segment my-segment-label" aria-pressed={showingGroup} onClick={() => setView('group')}>
              <Network size={14} />组合联调
            </button>}
            <button type="button" autoFocus={view === 'services'} className="my-segment my-segment-label" aria-pressed={view === 'services'} onClick={() => setView('services')}>
              <Play size={13} />{grouped ? '单项运行' : '运行测试'}
            </button>
            <button type="button" className="my-segment my-segment-label" aria-pressed={view === 'verify'} onClick={() => setView('verify')}>
              <ClipboardCheck size={14} />人工验证
            </button>
          </Segmented>
          <Button size="sm" variant="ghost" aria-label="关闭" onClick={close}><X size={16} /></Button>
        </header>
        {grouped && <TaskRuntimeGroup key={JSON.stringify([session.id, session.sourceDigest])}
          session={session} active={showingGroup} openTemplates={view === 'templates'}
          manage={key => { setSelected(key); setView('services') }} />}
        <div className="te-dev-content te-single-content my-scrollbar" hidden={showingGroup}>
          {view === 'services' && <LazyStage layout="flow" variant="subview">
            <div className="te-dev-bar pt-4">
              <FolderGit2 size={17} className="shrink-0" />
              {members.length > 1 ? <Select className="min-w-0 flex-1" size="sm" ariaLabel="选择运行仓库" options={members} value={member.value} onChange={setSelected} />
                : <span className="my-item-title min-w-0 flex-1 truncate" title={member.label}>{member.label}</span>}
              <TaskEditorActions sessionId={session.id} memberKey={member.value} />
            </div>
            <div key={member.value} className="min-w-0 pb-3 pt-2">
              <SummaryDisclosure className="min-w-0 text-my-xs text-my-secondary" summaryClassName="flex max-w-full items-center gap-1.5 hover:text-my-primary" summary={<>
                <GitBranch size={13} className="shrink-0" /><span className="truncate" title={base}>{base && base !== 'multi-repo' ? base : '工作目录'}</span>
                {workspace.isolation === 'worktree' && <span className="shrink-0 text-my-tertiary">· 任务副本</span>}
              </>}>
                <div className="select-text break-all">{member.path}</div>
                {target && target !== base && <div className="break-all">应用目标 {target}</div>}
              </SummaryDisclosure>
              <TaskMemberApplications session={session} memberKey={member.value}
                openTemplates={grouped ? () => setView('templates') : undefined} />
            </div>
          </LazyStage>}
          <div hidden={view !== 'verify'}>
            <Verification key={session.id} session={session} active={view === 'verify'} />
          </div>
        </div>
      </div>
    </Modal>
  </div>
}

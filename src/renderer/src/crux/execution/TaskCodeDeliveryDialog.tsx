import './task-execution.css'
import './task-development.css'
import './TaskCodeDelivery.css'
import {
  ArrowRight, Check, CircleAlert, CircleCheck, ClipboardCheck, Cloud, ExternalLink, FolderGit2,
  GitCommitHorizontal, GitFork, GitMerge, Link2, Loader2, Play, RefreshCw, Upload, X,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { TaskMemberApplications } from '@/applications/TaskMemberApplications'
import { Select } from '@/components/Select'
import { Button, Checkbox, DisclosureGrid, LazyStage, Modal, Segmented, SummaryDisclosure } from '@/my/ui'
import { useInteractionActive, useInteractionGuard, useInteractionSignal } from '@/utils/interaction-scope'
import type {
  CodeDeliveryAction, CodeDeliveryChoice, CodeDeliveryMember, CodeDeliveryPreview, CodeDeliveryRequest,
} from '@shared/task-code-delivery'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { currentPush, unresolvedReleases, type TaskReleaseRecord } from '@shared/task-release'
import { GitDeliveryGraph, type GitDeliveryGraphPhase } from './GitDeliveryGraph'
import { TaskCodeDeliveryReview } from './TaskCodeDeliveryReview'
import { TaskEditorActions } from './TaskEditorActions'
import { TaskRelease } from './TaskRelease'
import { taskExecutionApi } from './api'
import {
  deliverySessionSignature,
  fetchDeliveryPreview,
  hasDeliveryMember,
  invalidateCachedDeliveryPreview,
  PREVIEW_FRESH_SKIP_MS,
  readCachedDeliveryPreview,
  sortDeliveryMembers,
  writeCachedDeliveryPreview,
} from './delivery-preview-cache'
import { useTaskExecutions } from './useTaskExecutions'

export type DeliveryTabMode = 'adopt' | CodeDeliveryChoice['mode']

const worktreeTabs = [
  { value: 'adopt', label: '合回工作区' },
  { value: 'local', label: '本地提交' },
  { value: 'direct', label: '直接推送' },
  { value: 'review', label: '平台审核' },
] as const

const commitOnlyTabs = [
  { value: 'local', label: '本地提交' },
  { value: 'direct', label: '直接推送' },
  { value: 'review', label: '平台审核' },
] as const

const directTabs = [
  { value: 'local', label: '本地提交' },
  { value: 'direct', label: '直接推送' },
] as const
const effects = { present: '目标已包含', absent: '目标未包含', changed: '目标内容有变化', unconfirmed: '当前效果待核对' }
const locations = { task: '任务副本', original: '原项目' }
const unavailable = '请重启 Crux 桌面端后重新核对。'
type Verification = NonNullable<CodeDeliveryRequest['verification']>
type Extra = Pick<CodeDeliveryRequest, 'message' | 'reviewUrl' | 'verification'>
type Drafts = Partial<Record<'commit' | 'integrate' | 'review', string>>

function draftKey(member: CodeDeliveryMember): string {
  return JSON.stringify([member.key, member.target, member.location, member.integrationCopy?.id])
}

function defaultCommitMessage(session: TaskExecutionSession): string {
  const displayKey = session.externalRef?.displayKey?.trim()
  const title = session.brief.taskTitle.trim()
  if (displayKey && title) {
    return title.startsWith(displayKey) ? title : `${displayKey}: ${title}`
  }
  return title || displayKey || ''
}

function worktreeFolderHint(session: TaskExecutionSession, memberKey: string): string | null {
  if (session.workspace.isolation !== 'worktree') return null
  const child = session.workspace.childWorktrees?.find(item => item.relPath === memberKey)
  const rawPath = child?.worktreePath ?? session.workspace.worktreePath
  if (!rawPath) return null
  const parts = rawPath.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.at(-1) ?? null
}

function publicationLabel(member: CodeDeliveryMember): string {
  const record = member.records.slice().reverse().find(item => item.action === 'push' && item.status === 'succeeded' &&
    item.mode === member.choice.mode && item.target === member.target && item.remote === member.choice.remote &&
    item.branch === (item.mode === 'review' ? member.taskBranch : member.target))
  return record?.external ? '远端已包含' : '已推送'
}

function memberIcon(member: CodeDeliveryMember): JSX.Element {
  if (member.problem || member.needsSource || member.actions.includes('reconcile')) {
    return <CircleAlert size={14} className="text-my-warning-text" aria-label="待核对" />
  }
  if (member.published) return <CircleCheck size={14} className="text-my-success-text" aria-label={publicationLabel(member)} />
  return <FolderGit2 size={14} />
}

function resolveGraphPhase(params: {
  readonly session: TaskExecutionSession
  readonly member: CodeDeliveryMember
  readonly activeTab: DeliveryTabMode
  readonly hoverPhase: GitDeliveryGraphPhase | null
  readonly pending?: CodeDeliveryAction
  readonly adopting: boolean
  readonly adoptedInLocal: boolean
  readonly adoptMismatch: boolean
}): GitDeliveryGraphPhase {
  const { session, member, activeTab, hoverPhase, pending, adopting, adoptedInLocal, adoptMismatch } = params
  const worktree = session.workspace.isolation === 'worktree'
  if (adopting) return 'running-local'
  if (pending === 'commit') {
    return member.choice.mode === 'review' ? 'running-pr' : member.choice.mode === 'direct' ? 'running-push' : 'running-local'
  }
  if (pending === 'integrate') return member.choice.mode === 'direct' ? 'running-push' : 'running-local'
  if (pending === 'push') return member.choice.mode === 'review' ? 'running-pr' : 'running-push'
  if (hoverPhase) return hoverPhase
  if (activeTab === 'adopt') {
    if (adoptMismatch) return 'conflict'
    if (adoptedInLocal) return 'in-local'
    return 'hover-local'
  }
  if (member.problem || member.needsSource || member.actions.includes('reconcile')) return 'conflict'
  if (member.published && activeTab === member.choice.mode) return activeTab === 'review' ? 'pr-opened' : 'pushed'
  if (activeTab === 'review' && worktree) return 'hover-pr'
  if (activeTab === 'direct') return 'hover-push'
  if (!member.availablePaths.length && (member.outgoing > 0 || member.files.length > 0)) return 'committed-local'
  return 'hover-commit-local'
}

function DeliveryRoute({
  session,
  member,
  isAdoptTab,
  disabled,
  graphPhase,
  loopPreview,
  choose,
  release,
}: {
  session: TaskExecutionSession
  member: CodeDeliveryMember
  isAdoptTab: boolean
  disabled: boolean
  graphPhase: GitDeliveryGraphPhase
  loopPreview: boolean
  choose: (choice: CodeDeliveryChoice) => void
  release: () => void
}): JSX.Element {
  const { choice, taskBranch, originalBranch, target, location, remotes, needsSource } = member
  const integration = member.integrationCopy
  const [testingId, setTestingId] = useState<string>()
  const additional = member.versionId && member.versionId !== session.externalRef?.selectedFixVersionId
  const worktree = session.workspace.isolation === 'worktree'
  const local = choice.mode === 'local' || isAdoptTab
  const fileCount = isAdoptTab
    ? (member.files.length || member.availablePaths.length)
    : (member.selectedPaths.length || member.files.length)
  const sourceBranch = location === 'integration' ? integration?.branch : taskBranch
  const targetBranch = target || originalBranch || taskBranch
  const remoteName = choice.remote || remotes[0] || 'origin'

  return <>
    <GitDeliveryGraph
      isolation={worktree ? 'worktree' : 'direct'}
      sourceBranch={sourceBranch}
      targetBranch={targetBranch}
      remoteName={remoteName}
      worktreeHint={worktreeFolderHint(session, member.key)}
      fileCount={fileCount}
      phase={graphPhase}
      loopPreview={loopPreview}
      statusText={member.problem ? '待核对' : undefined}
    />

    {(needsSource && !isAdoptTab || (!local && remotes.length > 1)) && (
      <div className="te-code-inline-controls">
        {needsSource && worktree && !additional && (
          <div className="min-w-0 flex-1">
            <Select<'task' | 'original' | ''>
              className="w-full"
              size="sm"
              ariaLabel="代码来源"
              disabled={disabled}
              value=""
              placeholder="选择代码来源"
              options={[{ value: 'task', label: locations.task }, { value: 'original', label: locations.original }]}
              onChange={next => {
                if (!next) return
                const { paths, sourceRevision, ...rest } = choice
                choose({ ...rest, location: next })
              }}
            />
          </div>
        )}
        {!local && remotes.length > 1 && (
          <div className="min-w-0 flex-1">
            <Select
              className="w-full"
              size="sm"
              ariaLabel="目标远端"
              value={choice.remote ?? ''}
              options={remotes}
              placeholder="选择远端"
              disabled={disabled}
              onChange={remote => choose({ ...choice, remote })}
            />
          </div>
        )}
      </div>
    )}

    {integration && (
      <div className="te-dev-bar text-my-xs">
        <span className="min-w-0 flex-1 truncate" title={integration.root}>隔离目录 · {integration.branch}</span>
        {member.actions.includes('release') && (
          <Button size="sm" variant="ghost" disabled={disabled} onClick={release}>回收隔离目录</Button>
        )}
      </div>
    )}
    {member.releaseProblem && <span className="text-my-xs text-my-warning-text">{member.releaseProblem}</span>}

    {integration?.id && !member.actions.includes('reconcile') && <div>
      <button type="button" className="te-dev-trigger" aria-expanded={testingId === integration.id}
        onClick={() => setTestingId(testingId === integration.id ? undefined : integration.id)}>
        <Play size={13} />{testingId === integration.id ? '收起隔离服务' : '运行隔离测试'}
      </button>
      <DisclosureGrid mode="flow" open={testingId === integration.id}>
        <TaskMemberApplications session={session} memberKey={member.key} integrationId={integration.id} />
      </DisclosureGrid>
    </div>}

    {!!member.fixCommits?.length && <SummaryDisclosure summary={<>
      <GitCommitHorizontal size={14} />选择移植提交 · {choice.fixCommits?.length ?? 0}
    </>}>
      <div className="te-code-history my-scrollbar">
        {member.fixCommits.map(item => <label className="te-dev-bar py-1" key={item.head}>
          {item.applied ? <Check size={14} className="text-my-success-text" aria-label="已移植" /> :
            <Checkbox checked={!!choice.fixCommits?.includes(item.head)} disabled={disabled} ariaLabel={`移植 ${item.head}`}
              onChange={checked => {
                const chosen = new Set(choice.fixCommits)
                if (checked) chosen.add(item.head)
                else chosen.delete(item.head)
                const fixCommits = member.fixCommits?.filter(commit => chosen.has(commit.head) && !commit.applied).map(commit => commit.head)
                choose({ ...choice, fixCommits })
              }} />}
          <code title={item.head}>{item.head.slice(0, 8)}</code>
          <span className="min-w-0 flex-1 truncate" title={item.subject}>{item.subject}</span>
        </label>)}
      </div>
    </SummaryDisclosure>}

    {(needsSource || member.problem) && <div className="my-decision-enter flex items-start gap-1.5 break-all text-my-warning-text" role="status">
      <CircleAlert size={14} className="shrink-0" />
      <span>{member.problem || '两处都有修改，请选择代码来源。'}</span>
    </div>}
  </>
}

function VerificationForm({ disabled, submit, cancel }: {
  disabled: boolean
  submit: (verification: Verification) => void
  cancel: () => void
}): JSX.Element {
  const [route, setRoute] = useState<Verification['route']>('unknown')
  const [note, setNote] = useState('')
  return <section className="grid min-w-0 gap-2" aria-label="人工验证">
    <Select size="sm" className="w-full" value={route} onChange={setRoute} disabled={disabled} autoFocus ariaLabel="请求去向" options={[
      { value: 'unknown', label: '请求去向待核对' }, { value: 'confirmed', label: '已命中本次服务' },
      { value: 'unneeded', label: '无需核对请求' },
    ]} />
    <textarea className="my-input my-scrollbar w-full resize-none" aria-label="验证说明" disabled={disabled}
      value={note} rows={2} maxLength={500} placeholder="测试步骤或问题（选填）" onChange={event => setNote(event.target.value)} />
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Button size="sm" variant="ghost" className="mr-auto" disabled={disabled} onClick={cancel}>取消</Button>
      <Button size="sm" variant="outline" disabled={disabled} onClick={() => submit({ route, note, result: 'failed' })}>未通过</Button>
      <Button size="sm" variant="primary" disabled={disabled || route === 'unknown'} onClick={() => submit({ route, note, result: 'passed' })}>
        <Check size={14} />验证通过
      </Button>
    </div>
  </section>
}

function DeliveryActions({
  member,
  platform,
  defaultMessage,
  disabled,
  pending,
  execute,
  drafts,
  updateDraft,
  onHoverPhase,
}: {
  member: CodeDeliveryMember
  platform?: TaskReleaseRecord
  defaultMessage: string
  disabled: boolean
  pending?: CodeDeliveryAction
  execute: (action: CodeDeliveryAction, extra?: Extra) => void
  drafts: Drafts
  updateDraft: (draft: Drafts) => void
  onHoverPhase: (phase: GitDeliveryGraphPhase | null) => void
}): JSX.Element {
  const [verifyRevision, setVerifyRevision] = useState<string>()
  const [restoreVerifyFocus, setRestoreVerifyFocus] = useState(false)
  useLayoutEffect(() => {
    if (restoreVerifyFocus) setRestoreVerifyFocus(false)
  }, [restoreVerifyFocus])
  const message = drafts.commit !== undefined ? drafts.commit : defaultMessage
  const mergeMessage = drafts.integrate ?? ''
  const url = drafts.review ?? ''
  const [linkError, setLinkError] = useState('')
  const [editReview, setEditReview] = useState(false)
  const { actions, reviewUrl, reviewPage, choice, integration } = member
  const reviewing = choice.mode === 'review'
  const verifying = actions.includes('verify') && verifyRevision === member.revision
  const tracked = platform?.review || platform?.pending
  const page = reviewing && !tracked && (reviewUrl || (actions.includes('review') ? reviewPage : undefined))
  const register = !tracked && actions.includes('review') && (!reviewUrl || editReview)
  const integrate = integration === 'pick' ? '移植修复' : choice.isolated && member.integrationCopy
    ? integration === 'merge' ? '合入隔离目录' : '更新隔离目录'
    : integration === 'merge' ? '合入原项目' : reviewing ? '更新任务分支' : '更新原项目'
  const push = reviewing ? '推送源分支' : '推送到目标'
  const currentBranch = member.location === 'integration' ? member.integrationCopy?.branch :
    member.location === 'task' ? member.taskBranch : member.originalBranch
  const mergeFrom = integration === 'pick' ? `${choice.fixCommits?.length ?? 0} 个提交`
    : integration === 'merge' ? member.taskBranch : [choice.remote, member.target].filter(Boolean).join('/')
  const mergeInto = choice.isolated ? `${member.target} · 隔离目录` : reviewing ? member.taskBranch : member.originalBranch
  const primary = (['reconcile', 'commit', 'prepare', 'integrate', 'push', 'review', 'verify', 'sync'] as const)
    .find(action => action === 'review' ? register : actions.includes(action))

  const hoverTargetFor = (action: CodeDeliveryAction): GitDeliveryGraphPhase | null => {
    if (action === 'push') return reviewing ? 'hover-pr' : 'hover-push'
    if (action === 'integrate') return choice.mode === 'direct' ? 'hover-push' : 'hover-commit-local'
    if (action === 'commit') return reviewing ? 'hover-pr' : choice.mode === 'direct' ? 'hover-push' : 'hover-commit-local'
    if (action === 'review') return 'hover-pr'
    return null
  }

  const button = (action: CodeDeliveryAction, label: string, icon: JSX.Element, extra?: Extra, blocked = false) =>
    actions.includes(action) && (
      <Button
        size="sm"
        variant={primary === action ? 'primary' : 'ghost'}
        autoFocus={action === 'verify' && restoreVerifyFocus}
        disabled={disabled || blocked}
        onMouseEnter={() => onHoverPhase(hoverTargetFor(action))}
        onFocus={() => onHoverPhase(hoverTargetFor(action))}
        onMouseLeave={() => onHoverPhase(null)}
        onBlur={() => onHoverPhase(null)}
        onClick={() => action === 'verify' ? setVerifyRevision(member.revision) : execute(action, extra)}
      >
        {pending === action ? <Loader2 size={14} className="motion-safe:animate-spin" /> : icon}{label}
      </Button>
    )

  if (!primary && !page && !member.verified) return <></>
  return <div className="te-code-actions">
    {reviewing && page && <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {reviewUrl && member.effect !== 'present' && <span>等待审核</span>}
      <Button
        size="sm"
        variant="ghost"
        title={page}
        disabled={disabled}
        onMouseEnter={() => onHoverPhase('hover-pr')}
        onMouseLeave={() => onHoverPhase(null)}
        onClick={() => {
          setLinkError('')
          void api.openExternal(page).catch(() => setLinkError('无法打开审核平台，请核对链接。'))
        }}
      ><ExternalLink size={13} />{reviewUrl ? '查看审核' : '打开审核平台'}</Button>
      {reviewUrl && actions.includes('review') && <Button size="sm" variant="ghost" disabled={disabled}
        onClick={() => { updateDraft({ review: reviewUrl }); setEditReview(!editReview) }}>{editReview ? '取消' : '修改链接'}</Button>}
      {linkError && <span role="alert" className="text-my-danger-text">{linkError}</span>}
    </div>}
    <LazyStage layout="flow" revealKey={verifying ? 'verify' : 'actions'} contentClassName="gap-2">
      {verifying ? <VerificationForm key={member.revision} disabled={disabled} cancel={() => {
        setRestoreVerifyFocus(true)
        setVerifyRevision(undefined)
      }}
        submit={verification => execute('verify', { verification })} /> : <>
        {actions.includes('commit') && <textarea className="my-input my-scrollbar w-full resize-none" aria-label="提交说明"
          rows={2} value={message} disabled={!!pending} maxLength={65536} placeholder="提交说明"
          onChange={event => updateDraft({ commit: event.target.value })} />}
        {actions.includes('integrate') && <>
          <span className="te-code-branch">
            <GitMerge size={14} /><span className="truncate" title={mergeFrom ?? undefined}>{mergeFrom}</span>
            <ArrowRight size={13} /><span className="truncate" title={mergeInto ?? undefined}>{mergeInto}</span>
          </span>
          {integration !== 'pick' && <input className="my-input w-full" aria-label="合并说明" placeholder="合并说明（选填）"
            value={mergeMessage} maxLength={65536} disabled={!!pending} onChange={event => updateDraft({ integrate: event.target.value })} />}
        </>}
        {register && <input className="my-input w-full" aria-label="审核链接" placeholder="粘贴审核链接"
          value={url} maxLength={2048} disabled={!!pending} onChange={event => updateDraft({ review: event.target.value })} />}
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <span className="mr-auto inline-flex min-w-0 items-center gap-1.5" role="status">
            {member.verified && <><CircleCheck size={14} className="shrink-0 text-my-success-text" />验证通过</>}
            {!member.verified && actions.includes('verify') && '待验证'}
            {actions.includes('commit') && !member.verified && currentBranch &&
              <span className="truncate" title={currentBranch}>提交到 {currentBranch}</span>}
            {actions.includes('push') && <span className="truncate">{choice.remote}/{reviewing ? currentBranch : member.target}</span>}
          </span>
          {button('sync', '同步远端', <Cloud size={14} />)}
          {button('prepare', '准备隔离目录', <GitFork size={14} />)}
          {button('verify', '人工验证', <ClipboardCheck size={14} />)}
          {button('commit', '提交', <GitCommitHorizontal size={14} />, { message: message.trim() }, !message.trim() || !member.selectedPaths.length)}
          {button('integrate', integrate, <GitMerge size={14} />, integration !== 'pick' && mergeMessage.trim() ? { message: mergeMessage.trim() } : undefined)}
          {button('push', push, <Upload size={14} />)}
          {register && button('review', '登记审核', <Link2 size={14} />, { reviewUrl: url.trim() }, !url.trim() || url.trim() === reviewUrl)}
          {button('reconcile', choice.mode === 'local' ? '核对上次操作' : '联网核对上次操作', <RefreshCw size={14} />)}
        </div>
      </>}
    </LazyStage>
  </div>
}

export function TaskCodeDeliveryDialog({
  session,
  open,
  close,
  initialRepoKey,
  initialMode,
}: {
  session: TaskExecutionSession
  open: boolean
  close: () => void
  initialRepoKey?: string
  initialMode?: DeliveryTabMode
}): JSX.Element {
  const active = useInteractionActive()
  const canInteract = useInteractionGuard()
  const signal = useInteractionSignal()
  const adoptChanges = useTaskExecutions(state => state.adoptChanges)
  const writing = useRef(false)
  const [drafts, setDrafts] = useState<Record<string, Drafts>>({})
  const primaryVersion = session.externalRef?.selectedFixVersionId
  const versions = [primaryVersion, ...session.externalRef?.additionalFixTargets?.map(target => target.versionId) ?? []]
    .filter((version): version is string => !!version)
  const [selectedVersion, setSelectedVersion] = useState<string>()
  const versionId = selectedVersion && versions.includes(selectedVersion) ? selectedVersion : primaryVersion
  const byVersion = useRef(new Map<string, Record<string, CodeDeliveryChoice>>())
  const changedMember = useRef<string | undefined>(undefined)
  const skipInitialFetchRef = useRef(false)
  const [selected, setSelected] = useState<string>()
  const [selectedTab, setSelectedTab] = useState<DeliveryTabMode | null>(null)
  const [preview, setPreview] = useState<CodeDeliveryPreview>()
  const [refresh, setRefresh] = useState(0)
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState<CodeDeliveryAction>()
  const [adopting, setAdopting] = useState(false)
  const [adoptedKey, setAdoptedKey] = useState<string | null>(null)
  const [hoverPhase, setHoverPhase] = useState<GitDeliveryGraphPhase | null>(null)
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')
  const members = preview?.members ?? []
  const member = members.find(item => item.key === selected) ?? members[0]
  const receipt = member?.published && member.target ? currentPush(session, member.key, member.target, versionId) : undefined
  const push = receipt?.mode === member?.choice.mode && receipt?.remote === member?.choice.remote ? receipt : undefined
  const platform = push && session.releaseHistory?.slice().reverse().find(record => record.pushId === push.id && record.source === 'gitlab')
  const unresolved = unresolvedReleases(session).filter(row => row.id !== push?.id && row.key === member?.key &&
    (row.versionId ?? primaryVersion) === versionId)
  const affected = members.filter(hasDeliveryMember)
  const published = affected.filter(item => item.published).length
  const counted = affected.length > 1 && published > 0
  const publication = member?.published ? publicationLabel(member) : undefined
  const showEffect = member && (publication || member.effect !== 'unconfirmed') &&
    !(publication === '远端已包含' && member.effect === 'present' && member.choice.mode === 'direct')
  const disabled = loading || !!pending || adopting || !!error
  const browsingDisabled = !!pending || adopting || !!error
  const recovery = member?.actions.includes('reconcile')
  const defaultMessage = useMemo(() => defaultCommitMessage(session), [session])

  const reload = useCallback(() => {
    if (!writing.current) {
      skipInitialFetchRef.current = false
      changedMember.current = undefined
      invalidateCachedDeliveryPreview(session.id)
      setLoading(true)
      setRefresh(value => value + 1)
    }
  }, [session.id])

  const deliverySignature = deliverySessionSignature(session)

  useLayoutEffect(() => {
    if (!open) {
      skipInitialFetchRef.current = false
      changedMember.current = undefined
      byVersion.current.clear()
      setHoverPhase(null)
      setAdoptedKey(null)
      setSelectedTab(null)
      return
    }
    if (!active) return
    const cachedHit = readCachedDeliveryPreview(session.id, versionId)
    const cached = cachedHit?.preview
    const needsCustomModeChoice = Boolean(initialRepoKey && initialMode && initialMode !== 'adopt')
    setPreview(cached)
    setFeedback('')
    setAdoptedKey(null)
    setHoverPhase(null)
    setSelectedTab(initialMode ?? null)
    if (initialRepoKey) {
      setSelected(initialRepoKey)
      if (needsCustomModeChoice && initialMode && initialMode !== 'adopt') {
        const version = versionId ?? ''
        const existing = session.codeDelivery?.choices?.[initialRepoKey]
        byVersion.current.set(version, {
          [initialRepoKey]: { ...(existing ?? {}), mode: initialMode },
        })
      }
    } else if (cached) {
      setSelected(key => (key && cached.members.some(item => item.key === key)) ? key : cached.members[0]?.key)
    }
    const ultraFresh = Boolean(
      cachedHit
      && cachedHit.signature === deliverySignature
      && !needsCustomModeChoice
      && Date.now() - cachedHit.at < PREVIEW_FRESH_SKIP_MS,
    )
    skipInitialFetchRef.current = ultraFresh
    setLoading(!ultraFresh)
  }, [open, active, deliverySignature, initialRepoKey, initialMode, session.codeDelivery?.choices, session.id, versionId])

  useEffect(() => {
    if (!open || !active || pending || adopting) return
    if (skipInitialFetchRef.current) {
      skipInitialFetchRef.current = false
      setLoading(false)
      return
    }
    let current = true
    setLoading(true)
    setError('')
    const client = taskExecutionApi()
    if (!client?.previewCodeDelivery || !client.executeCodeDelivery) {
      setError(unavailable)
      setLoading(false)
      return
    }
    const onlyKey = changedMember.current
    changedMember.current = undefined
    const choices = byVersion.current.get(versionId ?? '')
    void fetchDeliveryPreview({ sessionId: session.id, choices, onlyKey, versionId }, deliverySignature).then(result => {
      if (!current || signal?.aborted) return
      if (!result.ok) {
        setError(result.error)
        return
      }
      const rows = sortDeliveryMembers(result.data.members)
      for (const row of rows) {
        if (choices && Object.hasOwn(choices, row.key) && row.revision) choices[row.key] = row.choice
      }
      if (onlyKey && rows.length === 1 && rows[0].key === onlyKey) {
        setPreview(previous => {
          const next = previous ? {
            members: previous.members.map(row => row.key === onlyKey ? rows[0] : row),
          } : { members: rows }
          writeCachedDeliveryPreview(session.id, versionId, next, deliverySignature)
          return next
        })
        return
      }
      const nextPreview = { members: rows }
      writeCachedDeliveryPreview(session.id, versionId, nextPreview, deliverySignature)
      setPreview(nextPreview)
      setSelected(key => {
        if (key && rows.some(item => item.key === key)) return key
        if (initialRepoKey && rows.some(item => item.key === initialRepoKey)) return initialRepoKey
        return rows[0]?.key
      })
    }).catch(() => {
      if (current) setError('读取仓库失败，请刷新重试。')
    }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [open, active, session.id, deliverySignature, refresh, pending, adopting, signal, versionId, initialRepoKey])

  const choose = useCallback((choice: CodeDeliveryChoice) => {
    if (!member || writing.current) return
    skipInitialFetchRef.current = false
    setFeedback('')
    setLoading(true)
    changedMember.current = member.key
    const version = versionId ?? ''
    byVersion.current.set(version, { ...byVersion.current.get(version), [member.key]: choice })
    setRefresh(value => value + 1)
  }, [member, versionId])
  const selectPaths = useCallback((paths: string[]) => choose({ ...member.choice, paths }), [choose, member])

  function updateDraft(draft: Drafts): void {
    const key = draftKey(member)
    setDrafts(previous => ({ ...previous, [key]: { ...previous[key], ...draft } }))
  }

  async function execute(action: CodeDeliveryAction, extra?: Extra): Promise<void> {
    if (!open || !canInteract() || writing.current || disabled || !member?.actions.includes(action)) return
    writing.current = true
    setPending(action)
    setFeedback('')
    setHoverPhase(null)
    try {
      const result = await taskExecutionApi()?.executeCodeDelivery({
        sessionId: session.id, key: member.key, versionId, revision: member.revision, choice: member.choice, action, ...extra,
      })
      if (!canInteract() || signal?.aborted) return
      if (!result?.ok) setFeedback(result?.error ?? unavailable)
      else if (action !== 'sync') {
        if (action === 'commit' || action === 'integrate' || action === 'review') updateDraft({ [action]: undefined })
        const choices = byVersion.current.get(versionId ?? '')
        if (choices) delete choices[member.key]
      }
    } catch {
      if (canInteract() && !signal?.aborted) setFeedback('上次操作结果待核对。')
    } finally {
      writing.current = false
      reload()
      setPending(undefined)
    }
  }

  async function adoptLocal(): Promise<void> {
    if (!open || !canInteract() || writing.current || disabled || !member) return
    const client = taskExecutionApi()
    if (!client?.previewAdoption) {
      setFeedback(unavailable)
      return
    }
    writing.current = true
    setAdopting(true)
    setFeedback('')
    setHoverPhase(null)
    try {
      const previewRes = await client.previewAdoption({ sessionId: session.id })
      if (!canInteract() || signal?.aborted) return
      if (!previewRes.ok) {
        setFeedback(previewRes.error)
        return
      }
      const targetMember = previewRes.data.members.find(item => item.key === member.key)
      if (!targetMember) {
        setFeedback('未找到对应 Worktree 仓库，请刷新核对。')
        return
      }
      if (targetMember.applied) {
        setAdoptedKey(member.key)
        return
      }
      if (targetMember.problem || !targetMember.target || targetMember.branch !== targetMember.target) {
        setFeedback(targetMember.problem || `原项目当前分支为 ${targetMember.branch ?? '未知'}，请先切回 ${targetMember.target ?? '目标分支'}。`)
        return
      }
      if (targetMember.files.length === 0) {
        setAdoptedKey(member.key)
        return
      }
      const response = await adoptChanges({
        sessionId: session.id,
        revision: previewRes.data.revision,
        selected: [member.key],
      })
      if (!canInteract() || signal?.aborted) return
      if (response.ok) setAdoptedKey(member.key)
      else setFeedback(response.error)
    } catch {
      if (canInteract() && !signal?.aborted) setFeedback('合回结果待核对，请检查原项目。')
    } finally {
      writing.current = false
      setAdopting(false)
      reload()
    }
  }

  const tabHoverPhase = (tabValue: DeliveryTabMode): GitDeliveryGraphPhase => {
    if (tabValue === 'adopt') return 'hover-local'
    if (tabValue === 'review') return 'hover-pr'
    if (tabValue === 'direct') return 'hover-push'
    return 'hover-commit-local'
  }

  const isWorktree = session.workspace.isolation === 'worktree'
  const isAdditionalVersion = Boolean(member?.versionId && member.versionId !== session.externalRef?.selectedFixVersionId)
  const canUseAdoptTab = Boolean(
    member
    && isWorktree
    && !member.choice.isolated
    && !isAdditionalVersion
    && !recovery,
  )
  const defaultAdoptTab = Boolean(
    canUseAdoptTab
    && member
    && member.choice.mode === 'local'
    && member.location === 'task'
    && !member.published
    && !member.records.some(rec => rec.status === 'succeeded' && (rec.action === 'commit' || rec.action === 'integrate' || rec.action === 'push')),
  )
  const activeTab: DeliveryTabMode = !member
    ? 'local'
    : selectedTab === 'adopt'
      ? (canUseAdoptTab ? 'adopt' : member.choice.mode)
      : selectedTab !== null
        ? selectedTab
        : (defaultAdoptTab ? 'adopt' : member.choice.mode)

  const visibleTabs = isWorktree
    ? (canUseAdoptTab ? worktreeTabs : commitOnlyTabs)
    : (member?.choice.mode === 'review' ? commitOnlyTabs : directTabs)

  const selectTab = (nextTab: DeliveryTabMode): void => {
    if (!member || writing.current) return
    setFeedback('')
    setHoverPhase(null)
    setSelectedTab(nextTab)
    if (nextTab === 'adopt') return
    if (member.choice.mode !== nextTab) {
      choose({ ...member.choice, mode: nextTab })
    }
  }

  const adoptBranchMismatch = Boolean(
    member
    && isWorktree
    && member.originalBranch
    && member.target
    && member.originalBranch !== member.target,
  )
  const adoptedInLocal = Boolean(
    member
    && isWorktree
    && (adoptedKey === member.key || (member.location === 'original' && !member.needsSource)),
  )
  const adoptFileCount = member ? (member.files.length || member.availablePaths.length) : 0

  const graphPhase = member
    ? resolveGraphPhase({
        session,
        member,
        activeTab,
        hoverPhase,
        pending,
        adopting,
        adoptedInLocal,
        adoptMismatch: adoptBranchMismatch,
      })
    : 'idle'

  return <Modal open={open} width={720} placement="top" ariaLabel="交付代码" onClose={() => { if (!writing.current) close() }}>
    <div className="te-launch-modal te-code-dialog">
      <header className="te-modal-header">
        <h2 className="te-popover-title">交付代码</h2>
        {versions.length > 1 && <Select size="sm" className="min-w-0 flex-1" ariaLabel="修复版本"
          disabled={!!pending || adopting} value={versionId ?? ''}
          options={versions.map(value => ({
            value, label: session.externalRef?.fixVersionDetails?.find(item => item.id === value)?.name ?? value,
          }))}
          onChange={value => {
            if (value === versionId) return
            changedMember.current = undefined
            setPreview(undefined)
            setFeedback('')
            setSelectedTab(null)
            setLoading(true)
            setSelectedVersion(value)
          }} />}
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" title="刷新本地状态" aria-label="刷新本地状态" disabled={loading || !!pending || adopting}
            onClick={reload}><RefreshCw size={14} className={loading ? 'motion-safe:animate-spin' : undefined} /></Button>
          <Button size="sm" variant="ghost" aria-label="关闭" disabled={!!pending || adopting} onClick={close}><X size={16} /></Button>
        </div>
      </header>
      <div className="te-dev-content my-scrollbar" aria-busy={loading || !!pending || adopting}>
        <LazyStage layout="flow" loading={!preview && loading} label="正在读取仓库" revealKey={member?.key}>
          {preview && !member && <p role="status" className="my-item-description py-4">无可交付仓库</p>}
          {member && <>
            <div className="te-code-toolbar">
              {members.length > 1 ? <Select className="min-w-0 flex-1" size="sm" ariaLabel="选择交付仓库" value={member.key}
                options={members.map(item => ({ value: item.key, label: item.name, icon: memberIcon(item) }))}
                disabled={!!pending || adopting} onChange={key => { setSelected(key); setSelectedTab(null); setFeedback(''); setHoverPhase(null) }} /> :
                <span className="my-item-title inline-flex min-w-0 flex-1 items-center gap-1.5">{memberIcon(member)}
                  <span className="truncate" title={member.name}>{member.name}</span></span>}
              <Segmented size="sm" value={activeTab} ariaLabel="交付方式">
                {visibleTabs.map(tab => (
                  <button
                    key={tab.value}
                    type="button"
                    className="my-segment my-segment-label"
                    aria-pressed={tab.value === activeTab}
                    disabled={browsingDisabled || recovery}
                    onMouseEnter={() => setHoverPhase(tabHoverPhase(tab.value))}
                    onFocus={() => setHoverPhase(tabHoverPhase(tab.value))}
                    onMouseLeave={() => setHoverPhase(null)}
                    onBlur={() => setHoverPhase(null)}
                    onClick={() => selectTab(tab.value)}
                  >
                    {tab.label}
                  </button>
                ))}
              </Segmented>
            </div>
            <div key={JSON.stringify([versionId, member.key])} className="grid min-w-0 gap-3 pb-3">
              <DeliveryRoute
                session={session}
                member={member}
                isAdoptTab={activeTab === 'adopt'}
                disabled={disabled || !!recovery}
                graphPhase={graphPhase}
                loopPreview={Boolean(hoverPhase)}
                choose={choose}
                release={() => void execute('release')}
              />
              <TaskCodeDeliveryReview
                member={member}
                disabled={disabled || !!recovery || member.needsSource}
                selectable={activeTab !== 'adopt'}
                headerExtra={(
                  <TaskEditorActions
                    sessionId={session.id}
                    memberKey={member.key}
                    location={activeTab === 'adopt' && adoptedInLocal ? 'original' : member.location}
                    alternateLocation={isWorktree && member.location !== 'integration'
                      ? ((activeTab === 'adopt' && adoptedInLocal) || member.location === 'original'
                        ? { location: 'task', label: '在 IDE 中打开任务分支' }
                        : { location: 'original', label: '在 IDE 中打开原项目' })
                      : undefined}
                    integrationId={member.location === 'integration' ? member.integrationCopy?.id : undefined}
                  />
                )}
                select={selectPaths}
              />
              {activeTab !== 'adopt' && (counted || publication || showEffect) && <div className="flex flex-wrap items-center gap-2" role="status">
                {counted && <span>远端回执 {published}/{affected.length}</span>}
                {publication && <span className="inline-flex items-center gap-1"><Check size={14} className="my-check-draw text-my-success-text" />{publication}</span>}
                {showEffect && <span>{effects[member.effect]}</span>}
              </div>}
              {activeTab !== 'adopt' && push && <TaskRelease key={push.id} session={session} push={push} disabled={disabled || !!recovery} />}
              {activeTab !== 'adopt' && unresolved.map(row => <TaskRelease key={row.id} session={session} push={row} disabled={disabled} historical />)}
            </div>
          </>}
        </LazyStage>
      </div>
      {(error || (feedback && feedback !== member?.problem)) && <div className="te-code-error my-decision-enter my-scrollbar" role="alert">
        {feedback && <p>{feedback}</p>}
        {error && <div className="flex items-center justify-between gap-2"><p>{error}</p>
          <Button size="sm" variant="outline" onClick={reload}>重试</Button></div>}
      </div>}
      {member && (activeTab === 'adopt' ? (
        <div className="te-code-actions">
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <span className="mr-auto inline-flex min-w-0 items-center gap-1.5" role="status">
              {adoptedInLocal ? (
                <>
                  <CircleCheck size={14} className="shrink-0 text-my-success-text" />
                  <span className="truncate">已合回至 {member.target ?? member.originalBranch}</span>
                </>
              ) : adoptBranchMismatch ? (
                <>
                  <CircleAlert size={14} className="shrink-0 text-my-warning-text" />
                  <span className="truncate text-my-warning-text">
                    原项目在 {member.originalBranch}，请切到 {member.target}
                  </span>
                </>
              ) : (
                <span className="truncate" title={member.target ?? undefined}>
                  目标 {member.target ?? member.originalBranch ?? '当前分支'}
                </span>
              )}
            </span>
            {adoptedInLocal ? (
              <Button
                size="sm"
                variant="primary"
                disabled={disabled}
                onMouseEnter={() => setHoverPhase('hover-push-local')}
                onFocus={() => setHoverPhase('hover-push-local')}
                onMouseLeave={() => setHoverPhase(null)}
                onBlur={() => setHoverPhase(null)}
                onClick={() => selectTab('direct')}
              >
                <Upload size={14} />继续推送
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                disabled={disabled || adopting || !member.target || adoptBranchMismatch || adoptFileCount === 0}
                aria-busy={adopting}
                onMouseEnter={() => setHoverPhase('hover-local')}
                onFocus={() => setHoverPhase('hover-local')}
                onMouseLeave={() => setHoverPhase(null)}
                onBlur={() => setHoverPhase(null)}
                onClick={() => void adoptLocal()}
              >
                {adopting ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <GitMerge size={14} />}
                合回当前分支
              </Button>
            )}
          </div>
        </div>
      ) : (
        <DeliveryActions
          key={JSON.stringify([versionId, member.key, member.location, member.reviewUrl])}
          member={member}
          platform={platform}
          defaultMessage={defaultMessage}
          disabled={disabled}
          pending={pending}
          execute={execute}
          drafts={drafts[draftKey(member)] ?? {}}
          updateDraft={updateDraft}
          onHoverPhase={setHoverPhase}
        />
      ))}
    </div>
  </Modal>
}

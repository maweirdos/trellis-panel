import './task-execution.css'
import './task-development.css'
import './TaskCodeDelivery.css'
import {
  ArrowRight, Check, ChevronRight, CircleAlert, CircleCheck, ClipboardCheck, Cloud, ExternalLink, FileDiff, FolderGit2,
  GitCommitHorizontal, GitFork, GitMerge, Link2, Loader2, Play, RefreshCw, Upload, X,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { TaskMemberApplications } from '@/applications/TaskMemberApplications'
import { Select } from '@/components/Select'
import { splitDisplayFilePath } from '@/conversation-workbench/turnChangedFiles'
import { Button, Checkbox, DisclosureGrid, LazyStage, Modal, Segmented, SummaryDisclosure, Tooltip } from '@/my/ui'
import { useInteractionActive, useInteractionGuard, useInteractionSignal } from '@/utils/interaction-scope'
import type { TaskAdoptionMember, TaskAdoptionPreview } from '@shared/task-adoption'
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
type BatchableAction = 'commit' | 'integrate' | 'push' | 'sync'
type BatchDrafts = Partial<Record<'commit' | 'integrate', string>>

interface BatchProgress {
  readonly current: number
  readonly total: number
  readonly repoName: string
}

const BATCH_ACTION_PRIORITY: readonly BatchableAction[] = ['commit', 'integrate', 'push', 'sync']

function isAdoptionSelectable(adoptMember?: TaskAdoptionMember): boolean {
  if (
    !adoptMember
    || adoptMember.state === 'conflict'
    || adoptMember.state === 'unverified'
    || adoptMember.state === 'error'
    || adoptMember.state === 'branch_mismatch'
    || adoptMember.state === 'applied'
    || adoptMember.state === 'no_changes'
  ) {
    return false
  }
  return Boolean(
    !adoptMember.applied
    && !adoptMember.problem
    && adoptMember.target
    && adoptMember.branch === adoptMember.target
    && adoptMember.files.length > 0,
  )
}

function batchActionForMember(item: CodeDeliveryMember): BatchableAction | null {
  if (
    item.problem
    || item.needsSource
    || item.actions.includes('reconcile')
    || item.actions.includes('prepare')
    || item.actions.includes('verify')
  ) {
    return null
  }
  if (item.actions.includes('commit') && item.selectedPaths.length > 0) return 'commit'
  if (item.actions.includes('integrate') && item.integration !== 'pick') return 'integrate'
  if (item.actions.includes('push')) return 'push'
  if (item.actions.includes('sync')) return 'sync'
  return null
}

function hasIndividualAction(item: CodeDeliveryMember): boolean {
  if (
    item.problem
    || item.needsSource
    || item.verified
    || item.actions.includes('reconcile')
    || item.actions.includes('prepare')
    || item.actions.includes('verify')
    || item.actions.includes('review')
  ) {
    return true
  }
  if (item.actions.includes('integrate') && item.integration === 'pick') return true
  if (item.choice.mode === 'review' && (item.reviewUrl || item.reviewPage)) return true
  return false
}

function batchActionVerb(
  action: BatchableAction,
  targets: readonly CodeDeliveryMember[],
  mode: DeliveryTabMode,
): string {
  if (action === 'commit') return '提交'
  if (action === 'integrate') {
    return targets.length > 0 && targets.every(item => item.integration === 'update') ? '更新' : '合入'
  }
  if (action === 'push') return mode === 'review' ? '推送源分支' : '推送'
  return '同步远端'
}

function batchActionHoverPhase(
  action: BatchableAction,
  mode: CodeDeliveryChoice['mode'],
): GitDeliveryGraphPhase | null {
  if (action === 'push') return mode === 'review' ? 'hover-pr' : 'hover-push'
  if (action === 'integrate') return mode === 'direct' ? 'hover-push' : 'hover-commit-local'
  if (action === 'commit') return mode === 'review' ? 'hover-pr' : mode === 'direct' ? 'hover-push' : 'hover-commit-local'
  return null
}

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
  readonly adoptProblem?: string
}): GitDeliveryGraphPhase {
  const { session, member, activeTab, hoverPhase, pending, adopting, adoptedInLocal, adoptMismatch, adoptProblem } = params
  const worktree = session.workspace.isolation === 'worktree'
  if (adopting) return 'running-local'
  if (pending === 'commit') {
    return member.choice.mode === 'review' ? 'running-pr' : member.choice.mode === 'direct' ? 'running-push' : 'running-local'
  }
  if (pending === 'integrate') return member.choice.mode === 'direct' ? 'running-push' : 'running-local'
  if (pending === 'push') return member.choice.mode === 'review' ? 'running-pr' : 'running-push'
  if (hoverPhase) return hoverPhase
  if (activeTab === 'adopt') {
    if (adoptMismatch || adoptProblem) return 'conflict'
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

function AdoptFilePathList({
  title,
  paths,
  tone,
}: {
  title: string
  paths: readonly string[]
  tone?: 'danger'
}): JSX.Element {
  return (
    <div className="min-w-0">
      <span className={tone === 'danger' ? 'te-apply-section-title text-my-danger-text' : 'te-apply-section-title'}>
        {title}
      </span>
      <ul className="te-apply-files my-scrollbar">
        {paths.map(path => {
          const { fileName, compactDirectory } = splitDisplayFilePath(path)
          return (
            <li key={path} className="te-apply-file-row" data-tone={tone} title={path}>
              <span className="te-apply-file-name">{fileName}</span>
              {compactDirectory && <span className="te-apply-file-dir">{compactDirectory}</span>}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function DeliveryRoute({
  session,
  member,
  isAdoptTab,
  adoptProblem,
  adoptFileCount,
  adoptConflictFiles,
  adoptLocalFiles,
  disabled,
  graphPhase,
  loopPreview,
  choose,
  release,
}: {
  session: TaskExecutionSession
  member: CodeDeliveryMember
  isAdoptTab: boolean
  adoptProblem?: string
  adoptFileCount?: number
  adoptConflictFiles?: readonly string[]
  adoptLocalFiles?: readonly string[]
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
    ? (adoptFileCount ?? (member.files.length || member.availablePaths.length))
    : (member.selectedPaths.length || member.files.length)
  const sourceBranch = location === 'integration' ? integration?.branch : taskBranch
  const targetBranch = target || originalBranch || taskBranch
  const remoteName = choice.remote || remotes[0] || 'origin'
  const activeWarning = isAdoptTab
    ? adoptProblem
    : (member.problem || (needsSource ? '两处都有修改，请选择代码来源。' : undefined))

  const hasAdoptConflicts = isAdoptTab && Boolean(adoptConflictFiles?.length)

  return <>
    {!hasAdoptConflicts && (
      <GitDeliveryGraph
        isolation={worktree ? 'worktree' : 'direct'}
        sourceBranch={sourceBranch}
        targetBranch={targetBranch}
        remoteName={remoteName}
        worktreeHint={worktreeFolderHint(session, member.key)}
        fileCount={fileCount}
        phase={graphPhase}
        loopPreview={loopPreview}
        statusText={isAdoptTab ? (adoptProblem ? '待核对' : undefined) : (member.problem ? '待核对' : undefined)}
      />
    )}

    {(needsSource && !isAdoptTab || (!local && remotes.length > 1)) && (
      <div className="te-code-inline-controls">
        {needsSource && !isAdoptTab && worktree && !additional && (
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
        {member.fixCommits.map(item => <label className="te-dev-bar cursor-pointer py-1" key={item.head}>
          {item.applied ? <Check size={14} className="shrink-0 text-my-success-text" aria-label="已移植" /> :
            <Checkbox checked={!!choice.fixCommits?.includes(item.head)} disabled={disabled} ariaLabel={`移植 ${item.head}`}
              onChange={checked => {
                const chosen = new Set(choice.fixCommits)
                if (checked) chosen.add(item.head)
                else chosen.delete(item.head)
                const fixCommits = member.fixCommits?.filter(commit => chosen.has(commit.head) && !commit.applied).map(commit => commit.head)
                choose({ ...choice, fixCommits })
              }} />}
          <code className="shrink-0 font-mono text-my-2xs text-my-tertiary" title={item.head}>{item.head.slice(0, 8)}</code>
          <span className="min-w-0 flex-1 truncate" title={item.subject}>{item.subject}</span>
        </label>)}
      </div>
    </SummaryDisclosure>}

    {activeWarning && <div className="my-decision-enter flex items-start gap-1.5 break-words text-my-warning-text" role="status">
      <CircleAlert size={14} className="mt-0.5 shrink-0" />
      <span className="min-w-0 flex-1">{activeWarning}</span>
    </div>}

    {isAdoptTab && Boolean(adoptConflictFiles?.length || adoptLocalFiles?.length) && (
      <div className="flex min-w-0 flex-col gap-2">
        {adoptConflictFiles && adoptConflictFiles.length > 0 && (
          <AdoptFilePathList title="冲突文件" paths={adoptConflictFiles} tone="danger" />
        )}
        {adoptLocalFiles && adoptLocalFiles.length > 0 && (
          <AdoptFilePathList title="原项目未提交" paths={adoptLocalFiles} />
        )}
      </div>
    )}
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
      value={note} rows={2} maxLength={500} placeholder="测试说明（选填）" onChange={event => setNote(event.target.value)} />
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
          if (!hasIpc || typeof api?.openExternal !== 'function') {
            setLinkError('当前环境无法打开外部链接。')
            return
          }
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
              <span className="min-w-0 truncate" title={currentBranch}>提交到 {currentBranch}</span>}
            {actions.includes('push') && <span className="min-w-0 truncate" title={`${choice.remote}/${reviewing ? currentBranch : member.target}`}>{choice.remote}/{reviewing ? currentBranch : member.target}</span>}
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

function BatchDeliveryActions({
  action,
  mode,
  targets,
  defaultMessage,
  disabled,
  pending,
  progress,
  drafts,
  updateDraft,
  executeBatch,
  onHoverPhase,
}: {
  action: BatchableAction
  mode: CodeDeliveryChoice['mode']
  targets: readonly CodeDeliveryMember[]
  defaultMessage: string
  disabled: boolean
  pending?: CodeDeliveryAction
  progress: BatchProgress | null
  drafts: BatchDrafts
  updateDraft: (patch: BatchDrafts) => void
  executeBatch: (action: BatchableAction, extra?: Pick<CodeDeliveryRequest, 'message'>) => void
  onHoverPhase: (phase: GitDeliveryGraphPhase | null) => void
}): JSX.Element {
  const message = drafts.commit !== undefined ? drafts.commit : defaultMessage
  const mergeMessage = drafts.integrate ?? ''
  const verb = batchActionVerb(action, targets, mode)
  const totalFiles = targets.reduce((sum, item) => sum + item.selectedPaths.length, 0)
  const blocked = targets.length === 0 || (action === 'commit' && (!message.trim() || totalFiles === 0))
  const hoverTarget = batchActionHoverPhase(action, mode)
  const icon = action === 'commit'
    ? <GitCommitHorizontal size={14} />
    : action === 'integrate'
      ? <GitMerge size={14} />
      : action === 'push'
        ? <Upload size={14} />
        : <Cloud size={14} />
  const extra = action === 'commit'
    ? { message: message.trim() }
    : action === 'integrate' && mergeMessage.trim()
      ? { message: mergeMessage.trim() }
      : undefined
  const buttonLabel = targets.length > 0 ? `${verb} ${targets.length} 个仓库` : verb

  return <div className="te-code-actions">
    {action === 'commit' && (
      <textarea
        className="my-input my-scrollbar w-full resize-none"
        aria-label="提交说明"
        rows={2}
        value={message}
        disabled={!!pending}
        maxLength={65536}
        placeholder="提交说明"
        onChange={event => updateDraft({ commit: event.target.value })}
      />
    )}
    {action === 'integrate' && (
      <input
        className="my-input w-full"
        aria-label="合并说明"
        placeholder="合并说明（选填）"
        value={mergeMessage}
        maxLength={65536}
        disabled={!!pending}
        onChange={event => updateDraft({ integrate: event.target.value })}
      />
    )}
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      <span className="mr-auto inline-flex min-w-0 items-center gap-1.5 tabular-nums" role="status">
        {progress ? (
          <span className="truncate">正在{verb} {progress.current}/{progress.total} · {progress.repoName}</span>
        ) : targets.length === 0 ? (
          <span className="text-my-tertiary">未选择仓库</span>
        ) : action === 'commit' ? (
          <span className="truncate">已选 {targets.length} 个仓库 · {totalFiles} 个文件</span>
        ) : (
          <span className="truncate">已选 {targets.length} 个仓库</span>
        )}
      </span>
      <Button
        size="sm"
        variant="primary"
        disabled={disabled || blocked}
        aria-busy={pending === action}
        onMouseEnter={() => onHoverPhase(hoverTarget)}
        onFocus={() => onHoverPhase(hoverTarget)}
        onMouseLeave={() => onHoverPhase(null)}
        onBlur={() => onHoverPhase(null)}
        onClick={() => executeBatch(action, extra)}
      >
        {pending === action ? <Loader2 size={14} className="motion-safe:animate-spin" /> : icon}
        {buttonLabel}
      </Button>
    </div>
  </div>
}

interface RepoRowMeta {
  readonly lead: 'checkbox' | 'success' | 'warning' | 'idle'
  readonly label: string
  readonly tone: 'default' | 'success' | 'warning' | 'muted'
  readonly fileCount: number
}

function resolveRepoRowMeta(params: {
  readonly item: CodeDeliveryMember
  readonly activeTab: DeliveryTabMode
  readonly adoptMember?: TaskAdoptionMember
  readonly adoptionLoading: boolean
  readonly adoptionError?: string
  readonly adoptedKeys: ReadonlySet<string>
  readonly eligibleSet: ReadonlySet<string>
}): RepoRowMeta {
  const { item, activeTab, adoptMember, adoptionLoading, adoptionError, adoptedKeys, eligibleSet } = params
  if (activeTab === 'adopt') {
    const fileCount = adoptMember ? adoptMember.files.length : (item.files.length || item.availablePaths.length)
    const unverified = adoptMember?.state === 'unverified' || Boolean(adoptMember?.pendingRecordAt)
    const conflict = adoptMember?.state === 'conflict' || Boolean(adoptMember?.conflictFiles?.length)
    const drifted = adoptMember?.state === 'target_drifted' || Boolean(adoptMember?.targetDrifted)
    const adopted = !unverified && Boolean(adoptMember?.applied || adoptedKeys.has(item.key) || (!adoptMember && item.location === 'original' && !item.needsSource))
    const mismatch = adoptMember?.state === 'branch_mismatch' || Boolean(adoptMember
      ? (adoptMember.branch && adoptMember.target && adoptMember.branch !== adoptMember.target)
      : (item.originalBranch && item.target && item.originalBranch !== item.target))
    if (unverified) return { lead: 'warning', label: '合回待核对', tone: 'warning', fileCount }
    if (conflict) return { lead: 'warning', label: '存在冲突', tone: 'warning', fileCount }
    if (adopted) return { lead: 'success', label: '已合回', tone: 'success', fileCount }
    if (mismatch) return { lead: 'warning', label: '分支不符', tone: 'warning', fileCount }
    if (adoptMember?.problem) return { lead: 'warning', label: '待核对', tone: 'warning', fileCount }
    if (eligibleSet.has(item.key)) {
      if (drifted) return { lead: 'checkbox', label: '目标已更新', tone: 'warning', fileCount }
      if (adoptMember?.jiraMismatch) return { lead: 'checkbox', label: '版本不同', tone: 'warning', fileCount }
      return { lead: 'checkbox', label: '待合回', tone: 'default', fileCount }
    }
    if (drifted) return { lead: 'warning', label: '目标已更新', tone: 'warning', fileCount }
    if (adoptionLoading && !adoptMember) return { lead: 'idle', label: '', tone: 'muted', fileCount }
    if (adoptionError && !adoptMember && fileCount > 0) return { lead: 'warning', label: '核对失败', tone: 'warning', fileCount }
    return { lead: 'idle', label: fileCount > 0 ? '待核对' : '无改动', tone: fileCount > 0 ? 'warning' : 'muted', fileCount }
  }

  const fileCount = item.selectedPaths.length || item.files.length
  if (item.problem || item.needsSource || item.actions.includes('reconcile')) {
    return { lead: 'warning', label: item.needsSource ? '选来源' : '待核对', tone: 'warning', fileCount }
  }
  if (item.published && activeTab === item.choice.mode) {
    return { lead: 'success', label: publicationLabel(item), tone: 'success', fileCount }
  }
  if (
    activeTab === 'local'
    && !item.actions.includes('commit')
    && !item.actions.includes('integrate')
    && (item.outgoing > 0 || item.records.some(rec => rec.action === 'commit' && rec.status === 'succeeded'))
  ) {
    return { lead: 'success', label: '已提交', tone: 'success', fileCount }
  }
  const ownBatch = batchActionForMember(item)
  if (eligibleSet.has(item.key) && ownBatch) {
    const label = ownBatch === 'commit'
      ? '待提交'
      : ownBatch === 'integrate'
        ? (item.integration === 'merge' ? '待合入' : '待更新')
        : ownBatch === 'push'
          ? '可推送'
          : '待同步'
    return { lead: 'checkbox', label, tone: 'default', fileCount }
  }
  if (item.actions.includes('verify')) return { lead: 'warning', label: '待验证', tone: 'warning', fileCount }
  if (item.actions.includes('prepare')) return { lead: 'idle', label: '需准备', tone: 'default', fileCount }
  if (item.actions.includes('review')) return { lead: 'idle', label: '待登记', tone: 'default', fileCount }
  if (ownBatch) {
    const label = ownBatch === 'commit'
      ? '待提交'
      : ownBatch === 'integrate'
        ? (item.integration === 'merge' ? '待合入' : '待更新')
        : ownBatch === 'push'
          ? '可推送'
          : '待同步'
    return { lead: 'idle', label, tone: 'default', fileCount }
  }
  return { lead: 'idle', label: '无改动', tone: 'muted', fileCount }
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
  const [batchDrafts, setBatchDrafts] = useState<BatchDrafts>({})
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null)
  const primaryVersion = session.externalRef?.selectedFixVersionId
  const versions = [primaryVersion, ...session.externalRef?.additionalFixTargets?.map(target => target.versionId) ?? []]
    .filter((version): version is string => !!version)
  const [selectedVersion, setSelectedVersion] = useState<string>()
  const versionId = selectedVersion && versions.includes(selectedVersion) ? selectedVersion : primaryVersion
  const byVersion = useRef(new Map<string, Record<string, CodeDeliveryChoice>>())
  const changedMember = useRef<string | undefined>(undefined)
  const skipInitialFetchRef = useRef(false)
  const initializedScopeRef = useRef<string | null>(null)
  const [selected, setSelected] = useState<string>()
  const [selectedTab, setSelectedTab] = useState<DeliveryTabMode | null>(null)
  const [preview, setPreview] = useState<CodeDeliveryPreview>()
  const [adoptionPreview, setAdoptionPreview] = useState<TaskAdoptionPreview>()
  const [adoptionLoading, setAdoptionLoading] = useState(false)
  const [adoptionError, setAdoptionError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState<CodeDeliveryAction>()
  const [adopting, setAdopting] = useState(false)
  const [adoptedKeys, setAdoptedKeys] = useState<Set<string>>(() => new Set())
  const [excludedKeys, setExcludedKeys] = useState<Set<string>>(() => new Set())
  const [showUnchangedRepos, setShowUnchangedRepos] = useState(false)
  const [hoverPhase, setHoverPhase] = useState<GitDeliveryGraphPhase | null>(null)
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')
  const isWorktree = session.workspace.isolation === 'worktree'
  const members = preview?.members ?? []
  const multiRepo = members.length > 1
  const member = members.find(item => item.key === selected) ?? members[0]
  const adoptByKey = useMemo(
    () => new Map((adoptionPreview?.members ?? []).map(item => [item.key, item])),
    [adoptionPreview],
  )
  const focusedAdopt = member ? adoptByKey.get(member.key) : undefined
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
      initializedScopeRef.current = null
      skipInitialFetchRef.current = false
      changedMember.current = undefined
      byVersion.current.clear()
      setHoverPhase(null)
      setAdoptedKeys(new Set())
      setExcludedKeys(new Set())
      setShowUnchangedRepos(false)
      setBatchProgress(null)
      setAdoptionPreview(undefined)
      setAdoptionError('')
      setSelectedTab(null)
      return
    }
    if (!active) return
    const scopeKey = `${session.id}|${versionId ?? ''}|${initialRepoKey ?? ''}|${initialMode ?? ''}`
    if (initializedScopeRef.current === scopeKey) return
    initializedScopeRef.current = scopeKey
    const cachedHit = readCachedDeliveryPreview(session.id, versionId)
    const cached = cachedHit?.preview
    const needsCustomModeChoice = Boolean(initialRepoKey && initialMode && initialMode !== 'adopt')
    setPreview(cached)
    setFeedback('')
    setAdoptedKeys(new Set())
    setExcludedKeys(new Set())
    setBatchProgress(null)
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

  useEffect(() => {
    if (!open || !active || !isWorktree || pending || adopting) return
    const client = taskExecutionApi()
    if (!client?.previewAdoption) return
    let current = true
    setAdoptionLoading(true)
    setAdoptionError('')
    void client.previewAdoption({ sessionId: session.id }).then(result => {
      if (!current || signal?.aborted) return
      if (!result.ok) {
        setAdoptionPreview(undefined)
        setAdoptionError(result.error)
        return
      }
      setAdoptionPreview(result.data)
    }).catch(() => {
      if (current) setAdoptionError('无法核对原项目状态，请刷新重试。')
    }).finally(() => {
      if (current) setAdoptionLoading(false)
    })
    return () => { current = false }
  }, [open, active, isWorktree, session.id, deliverySignature, refresh, pending, adopting, signal])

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

  function updateBatchDraft(patch: BatchDrafts): void {
    setBatchDrafts(previous => ({ ...previous, ...patch }))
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

  async function executeBatch(action: BatchableAction, extra?: Pick<CodeDeliveryRequest, 'message'>): Promise<void> {
    if (!open || !canInteract() || writing.current || disabled || !selectedBatchMembers.length) return
    const client = taskExecutionApi()
    if (!client?.executeCodeDelivery) {
      setFeedback(unavailable)
      return
    }
    const targets = selectedBatchMembers
    writing.current = true
    setPending(action)
    setFeedback('')
    setHoverPhase(null)
    let succeededCount = 0
    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (!canInteract() || signal?.aborted) return
        const target = targets[i]
        setBatchProgress({ current: i + 1, total: targets.length, repoName: target.name })
        const result = await client.executeCodeDelivery({
          sessionId: session.id,
          key: target.key,
          versionId,
          revision: target.revision,
          choice: target.choice,
          action,
          ...extra,
        })
        if (!canInteract() || signal?.aborted) return
        if (!result?.ok) {
          const prefix = succeededCount > 0 ? `已完成 ${succeededCount}/${targets.length} 个仓库；` : ''
          setSelected(target.key)
          setFeedback(`${prefix}仓库「${target.name}」${result?.error ?? unavailable}`)
          return
        }
        succeededCount += 1
        if (action !== 'sync') {
          const choices = byVersion.current.get(versionId ?? '')
          if (choices) delete choices[target.key]
        }
      }
      if (action === 'commit' || action === 'integrate') {
        updateBatchDraft({ [action]: undefined })
      }
    } catch {
      if (canInteract() && !signal?.aborted) {
        const prefix = succeededCount > 0 ? `已完成 ${succeededCount}/${targets.length} 个仓库；` : ''
        setFeedback(`${prefix}上次操作结果待核对。`)
      }
    } finally {
      writing.current = false
      setBatchProgress(null)
      reload()
      setPending(undefined)
    }
  }

  const tabHoverPhase = (tabValue: DeliveryTabMode): GitDeliveryGraphPhase => {
    if (tabValue === 'adopt') return 'hover-local'
    if (tabValue === 'review') return 'hover-pr'
    if (tabValue === 'direct') return 'hover-push'
    return 'hover-commit-local'
  }

  const isAdditionalVersion = Boolean(member?.versionId && member.versionId !== session.externalRef?.selectedFixVersionId)
  const canUseAdoptTab = Boolean(
    member
    && isWorktree
    && !member.choice.isolated
    && !isAdditionalVersion
    && !recovery,
  )
  const hasPendingAdoption = Boolean(
    adoptionPreview?.members.some(item => !item.applied && (item.files.length > 0 || Boolean(item.problem))),
  )
  const defaultAdoptTab = Boolean(
    canUseAdoptTab
    && member
    && (hasPendingAdoption || (
      !adoptionPreview
      && member.choice.mode === 'local'
      && member.location === 'task'
      && !member.published
      && !member.records.some(rec => rec.status === 'succeeded' && (rec.action === 'commit' || rec.action === 'integrate' || rec.action === 'push'))
    )),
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
    setExcludedKeys(new Set())
    setSelectedTab(nextTab)
    if (nextTab === 'adopt') return
    const version = versionId ?? ''
    const existing = { ...(byVersion.current.get(version) ?? {}) }
    let changed = 0
    for (const item of members) {
      if (item.actions.includes('reconcile')) continue
      if (item.choice.mode !== nextTab) {
        existing[item.key] = { ...item.choice, mode: nextTab }
        changed += 1
      }
    }
    if (changed > 0) {
      skipInitialFetchRef.current = false
      setLoading(true)
      changedMember.current = members.length === 1 ? member.key : undefined
      byVersion.current.set(version, existing)
      setRefresh(value => value + 1)
    }
  }

  const adoptEligibleKeys = useMemo(
    () => members.filter(item => isAdoptionSelectable(adoptByKey.get(item.key))).map(item => item.key),
    [adoptByKey, members],
  )
  const adoptAffectedMembers = useMemo(
    () => members.filter(item => {
      const adopt = adoptByKey.get(item.key)
      return adopt ? (adopt.files.length > 0 || adopt.applied || Boolean(adopt.problem)) : hasDeliveryMember(item)
    }),
    [adoptByKey, members],
  )
  const adoptedAffectedCount = useMemo(
    () => adoptAffectedMembers.filter(item => {
      const adopt = adoptByKey.get(item.key)
      return Boolean(adopt?.applied || adoptedKeys.has(item.key) || (!adopt && item.location === 'original' && !item.needsSource))
    }).length,
    [adoptAffectedMembers, adoptByKey, adoptedKeys],
  )
  const allAffectedAdopted = Boolean(
    adoptAffectedMembers.length > 0 && adoptedAffectedCount === adoptAffectedMembers.length,
  )

  const activeBatchAction: BatchableAction | null = useMemo(() => {
    if (!multiRepo || activeTab === 'adopt' || !member) return null
    const focusedAction = batchActionForMember(member)
    if (focusedAction) return focusedAction
    if (hasIndividualAction(member)) return null
    for (const candidate of BATCH_ACTION_PRIORITY) {
      if (members.some(item => batchActionForMember(item) === candidate)) return candidate
    }
    return null
  }, [activeTab, member, members, multiRepo])

  const batchEligibleKeys = useMemo(
    () => (activeBatchAction
      ? members.filter(item => batchActionForMember(item) === activeBatchAction).map(item => item.key)
      : []),
    [activeBatchAction, members],
  )

  const eligibleKeys = activeTab === 'adopt' ? adoptEligibleKeys : batchEligibleKeys
  const eligibleSet = useMemo(() => new Set(eligibleKeys), [eligibleKeys])
  const selectedEligibleKeys = useMemo(
    () => eligibleKeys.filter(key => !excludedKeys.has(key)),
    [eligibleKeys, excludedKeys],
  )
  const selectedBatchMembers = useMemo(
    () => members.filter(item => selectedEligibleKeys.includes(item.key)),
    [members, selectedEligibleKeys],
  )
  const selectedAdoptFileCount = useMemo(
    () => selectedEligibleKeys.reduce((sum, key) => sum + (adoptByKey.get(key)?.files.length ?? 0), 0),
    [adoptByKey, selectedEligibleKeys],
  )
  const useBatchFooter = Boolean(
    multiRepo
    && activeTab !== 'adopt'
    && activeBatchAction
    && (batchEligibleKeys.length > 1 || (batchEligibleKeys.length === 1 && member && !hasIndividualAction(member))),
  )

  const allEligibleChecked = eligibleKeys.length > 0 && selectedEligibleKeys.length === eligibleKeys.length

  const toggleRepoChecked = (repoKey: string, checked: boolean): void => {
    setExcludedKeys(previous => {
      const next = new Set(previous)
      if (checked) next.delete(repoKey)
      else next.add(repoKey)
      return next
    })
  }

  const toggleAllEligible = (): void => {
    setExcludedKeys(allEligibleChecked ? new Set(eligibleKeys) : new Set())
  }

  const adoptBranchMismatch = Boolean(
    member
    && isWorktree
    && (focusedAdopt
      ? (focusedAdopt.branch && focusedAdopt.target && focusedAdopt.branch !== focusedAdopt.target)
      : (member.originalBranch && member.target && member.originalBranch !== member.target)),
  )
  const adoptProblem = focusedAdopt?.problem
  const adoptedInLocal = Boolean(
    member
    && isWorktree
    && (focusedAdopt?.applied || adoptedKeys.has(member.key) || (!focusedAdopt && member.location === 'original' && !member.needsSource)),
  )
  const adoptFileCount = focusedAdopt
    ? focusedAdopt.files.length
    : (member ? (member.files.length || member.availablePaths.length) : 0)

  async function adoptLocal(): Promise<void> {
    if (!open || !canInteract() || writing.current || disabled || !member) return
    const client = taskExecutionApi()
    if (!client?.previewAdoption) {
      setFeedback(unavailable)
      return
    }
    const targetKeys = multiRepo
      ? selectedEligibleKeys
      : (isAdoptionSelectable(focusedAdopt) ? [member.key] : [])
    if (!targetKeys.length) return

    writing.current = true
    setAdopting(true)
    setFeedback('')
    setHoverPhase(null)
    try {
      let revision = adoptionPreview?.revision
      let selectedToApply = targetKeys
      if (!revision) {
        const previewRes = await client.previewAdoption({ sessionId: session.id })
        if (!canInteract() || signal?.aborted) return
        if (!previewRes.ok) {
          setFeedback(previewRes.error)
          return
        }
        setAdoptionPreview(previewRes.data)
        revision = previewRes.data.revision
        const freshMap = new Map(previewRes.data.members.map(item => [item.key, item]))
        selectedToApply = targetKeys.filter(key => isAdoptionSelectable(freshMap.get(key)))
        if (!selectedToApply.length) {
          const blocking = targetKeys.map(key => freshMap.get(key)).find(item => item?.problem || (item?.branch && item.target && item.branch !== item.target))
          if (blocking) {
            setFeedback(blocking.problem || `原项目当前分支为 ${blocking.branch ?? '未知'}，请先切回 ${blocking.target ?? '目标分支'}。`)
          }
          return
        }
      }
      const response = await adoptChanges({
        sessionId: session.id,
        revision,
        selected: selectedToApply,
      })
      if (!canInteract() || signal?.aborted) return
      if (response.ok) {
        setAdoptedKeys(previous => {
          const next = new Set(previous)
          for (const key of selectedToApply) next.add(key)
          return next
        })
        setSelectedTab('adopt')
      } else {
        setFeedback(response.error)
      }
    } catch {
      if (canInteract() && !signal?.aborted) setFeedback('合回结果待核对，请检查原项目。')
    } finally {
      writing.current = false
      setAdopting(false)
      reload()
    }
  }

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
        adoptProblem,
      })
    : 'idle'

  const visibleError = error || (activeTab === 'adopt' ? adoptionError : '')
  const visibleFeedback = feedback && feedback !== (activeTab === 'adopt' ? adoptProblem : member?.problem) ? feedback : ''

  const firstAdoptConflict = adoptionPreview?.members.find(item => item.state === 'conflict' || Boolean(item.conflictFiles?.length))
  const firstAdoptUnverified = adoptionPreview?.members.find(item => item.state === 'unverified' || Boolean(item.pendingRecordAt))
  const firstAdoptBranchMismatch = adoptionPreview?.members.find(
    item => item.state === 'branch_mismatch' || Boolean(item.branch && item.target && item.branch !== item.target),
  )
  const firstAdoptProblem = adoptionPreview?.members.find(item => Boolean(item.problem))
  const focusedJiraMismatch = activeTab === 'adopt'
    ? (!adoptedInLocal ? (focusedAdopt?.jiraMismatch ?? member?.jiraMismatch) : undefined)
    : (!member?.published ? member?.jiraMismatch : undefined)
  const selectedAdoptJiraMismatchMember = activeTab === 'adopt' && multiRepo
    ? selectedEligibleKeys
      .map(key => adoptByKey.get(key))
      .find(item => Boolean(item?.jiraMismatch))
    : undefined
  const activeJiraMismatch = focusedJiraMismatch ?? selectedAdoptJiraMismatchMember?.jiraMismatch
  const activeJiraMismatchRepo = focusedJiraMismatch
    ? (multiRepo ? member?.name : undefined)
    : selectedAdoptJiraMismatchMember?.name
  const hasSelectedAdoptJiraMismatch = activeTab === 'adopt' && (
    multiRepo
      ? selectedEligibleKeys.some(key => Boolean(adoptByKey.get(key)?.jiraMismatch))
      : Boolean(focusedAdopt?.jiraMismatch)
  )
  const visibleJiraNotice = activeJiraMismatch
    ? `${activeJiraMismatchRepo ? `${activeJiraMismatchRepo}：` : ''}Jira 修复版本 ${activeJiraMismatch.jiraVersion} ≠ 当前目标 ${activeJiraMismatch.targetBranch}${
      activeJiraMismatch.expectedBranches?.length ? ` · 对应分支 ${activeJiraMismatch.expectedBranches.join(' / ')}` : ''
    }`
    : ''

  const annotatedRepoRows = members.map(item => {
    const rowAdopt = adoptByKey.get(item.key)
    const meta = resolveRepoRowMeta({
      item,
      activeTab,
      adoptMember: rowAdopt,
      adoptionLoading,
      adoptionError,
      adoptedKeys,
      eligibleSet,
    })
    return { item, rowAdopt, meta }
  })
  const primaryRepoRows = annotatedRepoRows.filter(
    row => row.meta.label !== '无改动' || row.item.key === member?.key,
  )
  const unchangedRepoRows = primaryRepoRows.length > 0
    ? annotatedRepoRows.filter(row => row.meta.label === '无改动' && row.item.key !== member?.key)
    : []
  const visiblePrimaryRows = primaryRepoRows.length > 0 ? primaryRepoRows : annotatedRepoRows

  const renderRepoRow = ({ item, rowAdopt, meta }: (typeof annotatedRepoRows)[number]): JSX.Element => {
    const isActive = item.key === member?.key
    const branchText = (activeTab === 'adopt' ? (rowAdopt?.target ?? rowAdopt?.branch) : undefined)
      ?? item.target
      ?? item.originalBranch
    return (
      <div
        key={item.key}
        role="listitem"
        className="te-code-repo-row"
        data-active={isActive || undefined}
      >
        <div className="te-code-repo-lead">
          {meta.lead === 'checkbox' ? (
            <Checkbox
              checked={!excludedKeys.has(item.key)}
              disabled={browsingDisabled}
              ariaLabel={`选择 ${item.name}`}
              onChange={checked => toggleRepoChecked(item.key, checked)}
            />
          ) : meta.lead === 'success' ? (
            <CircleCheck size={14} className="text-my-success-text" aria-label={meta.label} />
          ) : meta.lead === 'warning' ? (
            <CircleAlert size={14} className="text-my-warning-text" aria-label={meta.label} />
          ) : (
            <FolderGit2 size={14} className="text-my-icon-tertiary" aria-hidden="true" />
          )}
        </div>
        <button
          type="button"
          className="te-code-repo-trigger"
          aria-current={isActive ? 'true' : undefined}
          disabled={browsingDisabled}
          onClick={() => {
            setSelected(item.key)
            setFeedback('')
            setHoverPhase(null)
          }}
        >
          <span className="my-item-title truncate" title={item.name}>{item.name}</span>
          {branchText && <span className="te-code-repo-branch" title={branchText}>{branchText}</span>}
          <span className="te-code-repo-meta">
            {meta.fileCount > 0 && (
              <span className="te-code-repo-files" aria-label={`${meta.fileCount} 个文件`}>
                <FileDiff size={12} aria-hidden="true" />
                {meta.fileCount}
              </span>
            )}
            {meta.label && (
              <span
                className="te-code-repo-state"
                data-tone={meta.tone}
                title={(activeTab === 'adopt'
                  ? (rowAdopt?.problem ?? rowAdopt?.jiraMismatch?.summary)
                  : (item.problem ?? item.jiraMismatch?.summary)) || undefined}
              >
                {meta.label}
              </span>
            )}
          </span>
        </button>
      </div>
    )
  }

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
            setAdoptionPreview(undefined)
            setAdoptionError('')
            setFeedback('')
            setExcludedKeys(new Set())
            setAdoptedKeys(new Set())
            setSelectedTab(null)
            setLoading(true)
            setSelectedVersion(value)
          }} />}
        <div className="flex items-center gap-1">
          <Tooltip label="刷新本地状态">
            <button
              type="button"
              className="my-icon-control"
              aria-label="刷新本地状态"
              disabled={loading || !!pending || adopting}
              onClick={reload}
            >
              <RefreshCw size={14} className={loading || adoptionLoading ? 'motion-safe:animate-spin' : undefined} />
            </button>
          </Tooltip>
          <Tooltip label="关闭">
            <button
              type="button"
              className="my-icon-control"
              aria-label="关闭"
              disabled={!!pending || adopting}
              onClick={close}
            >
              <X size={15} />
            </button>
          </Tooltip>
        </div>
      </header>
      <div className="te-dev-content my-scrollbar" aria-busy={loading || !!pending || adopting}>
        <LazyStage layout="flow" loading={!preview && loading} label="正在读取仓库" revealKey={preview ? (versionId ?? 'default') : undefined}>
          {preview && !member && <p role="status" className="my-item-description py-4">无可交付仓库</p>}
          {member && <>
            <div className="te-code-toolbar">
              {multiRepo ? (
                <div className="te-code-toolbar-summary">
                  <FolderGit2 size={14} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">
                    {eligibleKeys.length > 1
                      ? `已选 ${selectedEligibleKeys.length}/${eligibleKeys.length} 个仓库`
                      : unchangedRepoRows.length > 0
                        ? `${visiblePrimaryRows.length} 个改动仓库`
                        : `${members.length} 个仓库`}
                  </span>
                  {eligibleKeys.length > 1 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={browsingDisabled}
                      onClick={toggleAllEligible}
                    >
                      {allEligibleChecked ? '取消全选' : '全选'}
                    </Button>
                  )}
                </div>
              ) : (
                <span className="my-item-title inline-flex min-w-0 flex-1 items-center gap-1.5">{memberIcon(member)}
                  <span className="truncate" title={member.name}>{member.name}</span></span>
              )}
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
            {multiRepo && (
              <div className="te-code-repos my-scrollbar mb-3" role="list" aria-label="交付仓库列表">
                {visiblePrimaryRows.map(renderRepoRow)}
                {unchangedRepoRows.length > 0 && (
                  <>
                    <button
                      type="button"
                      className="te-code-repos-toggle"
                      aria-expanded={showUnchangedRepos}
                      disabled={browsingDisabled}
                      onClick={() => setShowUnchangedRepos(open => !open)}
                    >
                      <ChevronRight size={12} className="my-disclosure-chevron shrink-0" data-open={showUnchangedRepos || undefined} aria-hidden="true" />
                      <span>另有 {unchangedRepoRows.length} 个无改动仓库</span>
                    </button>
                    <DisclosureGrid mode="flow" open={showUnchangedRepos}>
                      <div className="grid gap-0.5">
                        {unchangedRepoRows.map(renderRepoRow)}
                      </div>
                    </DisclosureGrid>
                  </>
                )}
              </div>
            )}
            <div key={JSON.stringify([versionId, member.key])} className="te-dialog-pane-enter grid min-w-0 gap-3 pb-3">
              <DeliveryRoute
                session={session}
                member={member}
                isAdoptTab={activeTab === 'adopt'}
                adoptProblem={adoptProblem}
                adoptFileCount={adoptFileCount}
                adoptConflictFiles={focusedAdopt?.conflictFiles}
                adoptLocalFiles={focusedAdopt?.localFiles}
                disabled={disabled || !!recovery}
                graphPhase={graphPhase}
                loopPreview={Boolean(hoverPhase)}
                choose={choose}
                release={() => void execute('release')}
              />
              <TaskCodeDeliveryReview
                member={member}
                disabled={disabled || !!recovery || (activeTab !== 'adopt' && member.needsSource)}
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
              {activeTab !== 'adopt' && (counted || publication || showEffect) && <div className="flex flex-wrap items-center gap-2 text-my-xs tabular-nums text-my-secondary" role="status">
                {counted && <span>远端回执 {published}/{affected.length}</span>}
                {publication && <span className="inline-flex items-center gap-1 text-my-primary"><Check size={14} className="my-check-draw text-my-success-text" />{publication}</span>}
                {showEffect && <span>{effects[member.effect]}</span>}
              </div>}
              {activeTab !== 'adopt' && push && <TaskRelease key={push.id} session={session} push={push} disabled={disabled || !!recovery} />}
              {activeTab !== 'adopt' && unresolved.map(row => <TaskRelease key={row.id} session={session} push={row} disabled={disabled} historical />)}
            </div>
          </>}
        </LazyStage>
      </div>
      <DisclosureGrid mode="flow" open={Boolean(visibleJiraNotice && !visibleError)}>
        <div className="te-code-notice my-scrollbar" role="status">
          <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{visibleJiraNotice}</span>
        </div>
      </DisclosureGrid>
      <DisclosureGrid mode="flow" open={Boolean(visibleError || visibleFeedback)}>
        <div className="te-code-error my-scrollbar" role="alert">
          {visibleFeedback && <p>{visibleFeedback}</p>}
          {visibleError && <div className="flex items-center justify-between gap-2"><p>{visibleError}</p>
            <Button size="sm" variant="outline" onClick={reload}>重试</Button></div>}
        </div>
      </DisclosureGrid>
      {member && (activeTab === 'adopt' ? (
        <div className="te-code-actions">
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <span className="mr-auto inline-flex min-w-0 items-center gap-1.5 tabular-nums" role="status">
              {(multiRepo ? allAffectedAdopted : adoptedInLocal) ? (
                <>
                  <CircleCheck size={14} className="shrink-0 text-my-success-text" />
                  <span className="truncate">
                    {multiRepo
                      ? `已合回 ${adoptedAffectedCount} 个仓库`
                      : `已合回至 ${focusedAdopt?.target ?? member.target ?? member.originalBranch}`}
                  </span>
                </>
              ) : adoptionLoading ? (
                <span className="text-my-tertiary">核对原项目中…</span>
              ) : (adoptionError || error) ? (
                <>
                  <CircleAlert size={14} className="shrink-0 text-my-danger-text" />
                  <span className="truncate text-my-danger-text">原项目核对失败</span>
                </>
              ) : multiRepo ? (
                selectedEligibleKeys.length > 0 ? (
                  <span className="truncate">已选 {selectedEligibleKeys.length} 个仓库 · {selectedAdoptFileCount} 个文件</span>
                ) : adoptEligibleKeys.length > 0 ? (
                  <span className="text-my-tertiary">未选择仓库</span>
                ) : firstAdoptConflict ? (
                  <>
                    <CircleAlert size={14} className="shrink-0 text-my-danger-text" />
                    <span className="truncate text-my-danger-text">存在合并冲突</span>
                  </>
                ) : firstAdoptUnverified ? (
                  <>
                    <CircleAlert size={14} className="shrink-0 text-my-warning-text" />
                    <span className="truncate text-my-warning-text">上次合回待核对</span>
                  </>
                ) : (adoptBranchMismatch || firstAdoptBranchMismatch) ? (
                  <>
                    <CircleAlert size={14} className="shrink-0 text-my-warning-text" />
                    <span className="truncate text-my-warning-text">
                      原项目在 {(adoptBranchMismatch ? (focusedAdopt?.branch ?? member.originalBranch) : firstAdoptBranchMismatch?.branch)}，请切到 {(adoptBranchMismatch ? (focusedAdopt?.target ?? member.target) : firstAdoptBranchMismatch?.target)}
                    </span>
                  </>
                ) : firstAdoptProblem ? (
                  <>
                    <CircleAlert size={14} className="shrink-0 text-my-warning-text" />
                    <span className="truncate text-my-warning-text">存在待处理项</span>
                  </>
                ) : (
                  <span className="truncate text-my-tertiary">无可合回改动</span>
                )
              ) : adoptBranchMismatch ? (
                <>
                  <CircleAlert size={14} className="shrink-0 text-my-warning-text" />
                  <span className="truncate text-my-warning-text">
                    原项目在 {focusedAdopt?.branch ?? member.originalBranch}，请切到 {focusedAdopt?.target ?? member.target}
                  </span>
                </>
              ) : (
                <span className="truncate" title={focusedAdopt?.target ?? member.target ?? undefined}>
                  目标 {focusedAdopt?.target ?? member.target ?? member.originalBranch ?? '当前分支'}
                </span>
              )}
            </span>
            {(multiRepo ? allAffectedAdopted : adoptedInLocal) ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={disabled}
                  onMouseEnter={() => setHoverPhase('hover-commit-local')}
                  onFocus={() => setHoverPhase('hover-commit-local')}
                  onMouseLeave={() => setHoverPhase(null)}
                  onBlur={() => setHoverPhase(null)}
                  onClick={() => selectTab('local')}
                >
                  <GitCommitHorizontal size={14} />本地提交
                </Button>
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
              </>
            ) : (
              <Button
                size="sm"
                variant="primary"
                disabled={
                  disabled
                  || adopting
                  || adoptionLoading
                  || !adoptionPreview
                  || (multiRepo ? selectedEligibleKeys.length === 0 : !isAdoptionSelectable(focusedAdopt))
                }
                aria-busy={adopting}
                onMouseEnter={() => setHoverPhase('hover-local')}
                onFocus={() => setHoverPhase('hover-local')}
                onMouseLeave={() => setHoverPhase(null)}
                onBlur={() => setHoverPhase(null)}
                onClick={() => void adoptLocal()}
              >
                {adopting ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <GitMerge size={14} />}
                {multiRepo && selectedEligibleKeys.length > 1
                  ? `${hasSelectedAdoptJiraMismatch ? '仍合回' : '合回'} ${selectedEligibleKeys.length} 个仓库`
                  : (hasSelectedAdoptJiraMismatch ? '仍合回当前分支' : '合回当前分支')}
              </Button>
            )}
          </div>
        </div>
      ) : useBatchFooter && activeBatchAction ? (
        <BatchDeliveryActions
          action={activeBatchAction}
          mode={activeTab}
          targets={selectedBatchMembers}
          defaultMessage={defaultMessage}
          disabled={disabled}
          pending={pending}
          progress={batchProgress}
          drafts={batchDrafts}
          updateDraft={updateBatchDraft}
          executeBatch={(action, extra) => void executeBatch(action, extra)}
          onHoverPhase={setHoverPhase}
        />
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

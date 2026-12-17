import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import {
  ArrowRight, Check, CircleAlert, CircleCheck, ClipboardCheck, Cloud, ExternalLink, FolderGit2,
  GitBranch, GitCommitHorizontal, GitFork, GitMerge, Link2, Loader2, Play, RefreshCw, Upload, X,
} from 'lucide-react'
import type {
  CodeDeliveryAction, CodeDeliveryChoice, CodeDeliveryMember, CodeDeliveryPreview, CodeDeliveryRequest,
} from '@shared/task-code-delivery'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { currentPush, unresolvedReleases, type TaskReleaseRecord } from '@shared/task-release'
import { api } from '../../api'
import { TaskMemberApplications } from '../../applications/TaskMemberApplications'
import { Select } from '../../components/Select'
import { Button, Checkbox, DisclosureGrid, LazyStage, Modal, Segmented, SummaryDisclosure } from '../../my/ui'
import { useInteractionActive, useInteractionGuard, useInteractionSignal } from '../../utils/interaction-scope'
import { taskExecutionApi } from './api'
import { TaskCodeDeliveryReview } from './TaskCodeDeliveryReview'
import { TaskEditorActions } from './TaskEditorActions'
import { TaskRelease } from './TaskRelease'
import './TaskCodeDelivery.css'

const modes = [
  { value: 'local', label: '仅本地' },
  { value: 'direct', label: '直接推送' },
  { value: 'review', label: '平台审核' },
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

function hasDelivery(member: CodeDeliveryMember): boolean {
  return Boolean(member.availablePaths.length || member.files.length || member.outgoing || member.published ||
    member.needsSource || member.reviewUrl || member.actions.includes('reconcile') ||
    member.records.some(record => record.action !== 'sync' && record.action !== 'reconcile'))
}

function priority(member: CodeDeliveryMember): number {
  if (member.actions.includes('reconcile')) return 0
  if (!hasDelivery(member)) return 4
  if (member.actions.some(action => action !== 'sync' && (action !== 'review' || !member.reviewUrl))) return 1
  return member.published ? 3 : 2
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

function Branch({ name, head }: { name: string; head?: string | null }): JSX.Element {
  return <span className="te-code-branch">
    <GitBranch size={14} aria-hidden="true" />
    <bdi className="my-item-title">{name}</bdi>
    {head && <code title={head}>{head.slice(0, 8)}</code>}
  </span>
}

function DeliveryRoute({ session, member, disabled, choose, release }: {
  session: TaskExecutionSession
  member: CodeDeliveryMember
  disabled: boolean
  choose: (choice: CodeDeliveryChoice) => void
  release: () => void
}): JSX.Element {
  const { choice, taskBranch, originalBranch, target, location, remotes, needsSource } = member
  const integration = member.integrationCopy
  const [testingId, setTestingId] = useState<string>()
  const additional = member.versionId && member.versionId !== session.externalRef?.selectedFixVersionId
  const branch = location === 'integration' ? integration?.branch : location === 'task' ? taskBranch : originalBranch
  const worktree = session.workspace.isolation === 'worktree'
  const local = choice.mode === 'local'
  const merging = member.integration === 'merge'
  const current = local && !merging && !choice.isolated
  const destination = current ? branch : target
  return <>
    <div className="te-code-route" data-current={current} role="group" aria-label="分支路径">
      <div className="grid min-w-0 gap-1">
        <span className="my-item-description">来源</span>
        {location === 'integration' ? <span className="my-item-title truncate" title={integration?.root}>隔离目录</span> :
          additional ? <span className="my-item-title">修复提交</span> :
          worktree ? <Select<'task' | 'original' | ''> className="w-full" size="sm" ariaLabel="代码来源"
          disabled={disabled} value={needsSource ? '' : location} placeholder="选择来源"
          options={[{ value: 'task', label: locations.task }, { value: 'original', label: locations.original }]}
          onChange={next => {
            if (!next) return
            const { paths, sourceRevision, ...rest } = choice
            choose({ ...rest, location: next })
          }} /> : <span className="my-item-title">{locations.original}</span>}
        {!needsSource && !current && <Branch name={branch || '分支待核对'} head={member.head} />}
      </div>
      <ArrowRight size={15} className="text-my-tertiary" aria-hidden="true" />
      <div className="grid min-w-0 gap-1">
        <span className="my-item-description">{current ? '当前分支' : local ? '合入目标' : choice.mode === 'review' ? '审核目标' : '远端目标'}</span>
        {local && !current && <span className="my-item-title">{choice.isolated ? '隔离目录' : '原项目'}</span>}
        {!local && <Select className="w-full" size="sm" ariaLabel="目标远端" value={choice.remote ?? ''} options={remotes}
          placeholder={remotes.length ? '选择远端' : '无可用远端'} disabled={disabled || !remotes.length}
          onChange={remote => choose({ ...choice, remote })} />}
        <Branch name={current && needsSource ? '待选来源' : destination || '目标待核对'}
          head={current && !needsSource ? member.head : !local ? member.remoteHead : undefined} />
      </div>
    </div>
    <div className="te-dev-bar">
      <SummaryDisclosure className="min-w-0 flex-1 text-my-xs" summary={worktree ? '分支与验证' : '分支详情'}>
        <div className="grid select-text gap-1.5 break-all">
          {worktree && <span>任务副本 · {taskBranch || '分支待核对'}</span>}
          <span>原项目 · {originalBranch || '分支待核对'}</span>
          {!current && <span>目标 · {destination || '待核对'}</span>}
          {member.head && <code>HEAD {member.head}</code>}
          {!local && member.remoteHead && <code>远端 {member.remoteHead}</code>}
          {integration && <div className="te-dev-bar">
            <span className="min-w-0 flex-1 break-all">{integration.branch} · {integration.root}</span>
            {member.actions.includes('release') && <Button size="sm" variant="ghost" disabled={disabled}
              onClick={release}>回收隔离目录</Button>}
          </div>}
          {member.releaseProblem && <span className="text-my-warning-text">{member.releaseProblem}</span>}
          {worktree && <div className="flex items-center gap-2">
            <Checkbox checked={!!choice.verifyBeforeIntegration} disabled={disabled} ariaLabel="合入前先验证"
              onChange={verifyBeforeIntegration => choose({ ...choice, verifyBeforeIntegration })} />
            合入前先验证
          </div>}
          {worktree && <div className="te-dev-bar">
            {location === 'task' ? '原项目' : '任务副本'}
            <TaskEditorActions sessionId={session.id} memberKey={member.key} location={location === 'task' ? 'original' : 'task'} />
          </div>}
        </div>
      </SummaryDisclosure>
      {worktree && !additional && <label className="inline-flex items-center gap-1.5">
        <Checkbox checked={!!choice.isolated} disabled={disabled} ariaLabel="隔离验证"
          onChange={isolated => choose({ ...choice, isolated, location: undefined, paths: undefined, sourceRevision: undefined })} />
        隔离验证
      </label>}
      <TaskEditorActions sessionId={session.id} memberKey={member.key} location={location}
        integrationId={location === 'integration' ? integration?.id : undefined} />
    </div>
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

function DeliveryActions({ member, platform, disabled, pending, execute, drafts, updateDraft }: {
  member: CodeDeliveryMember
  platform?: TaskReleaseRecord
  disabled: boolean
  pending?: CodeDeliveryAction
  execute: (action: CodeDeliveryAction, extra?: Extra) => void
  drafts: Drafts
  updateDraft: (draft: Drafts) => void
}): JSX.Element {
  const [verifyRevision, setVerifyRevision] = useState<string>()
  const [restoreVerifyFocus, setRestoreVerifyFocus] = useState(false)
  useLayoutEffect(() => {
    if (restoreVerifyFocus) setRestoreVerifyFocus(false)
  }, [restoreVerifyFocus])
  const { commit: message = '', integrate: mergeMessage = '', review: url = '' } = drafts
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
  const button = (action: CodeDeliveryAction, label: string, icon: JSX.Element, extra?: Extra, blocked = false) =>
    actions.includes(action) && <Button size="sm" variant={primary === action ? 'primary' : 'ghost'}
      autoFocus={action === 'verify' && restoreVerifyFocus}
      disabled={disabled || blocked} onClick={() => action === 'verify' ? setVerifyRevision(member.revision) : execute(action, extra)}>
      {pending === action ? <Loader2 size={14} className="motion-safe:animate-spin" /> : icon}{label}
    </Button>
  if (!primary && !page && !member.verified) return <></>
  return <div className="te-code-actions">
    {reviewing && page && <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {reviewUrl && member.effect !== 'present' && <span>等待审核</span>}
      <Button size="sm" variant="ghost" title={page} disabled={disabled} onClick={() => {
        setLinkError('')
        void api.openExternal(page).catch(() => setLinkError('无法打开审核平台，请核对链接。'))
      }}><ExternalLink size={13} />{reviewUrl ? '查看审核' : '打开审核平台'}</Button>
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
          rows={2} value={message} disabled={!!pending} maxLength={65536} placeholder="提交说明" onChange={event => updateDraft({ commit: event.target.value })} />}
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
            {actions.includes('commit') && !member.verified && choice.mode !== 'local' &&
              <span className="truncate" title={currentBranch ?? undefined}>提交到 {currentBranch}</span>}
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

export function TaskCodeDeliveryDialog({ session, open, close }: {
  session: TaskExecutionSession
  open: boolean
  close: () => void
}): JSX.Element {
  const active = useInteractionActive()
  const canInteract = useInteractionGuard()
  const signal = useInteractionSignal()
  const writing = useRef(false)
  const [drafts, setDrafts] = useState<Record<string, Drafts>>({})
  const primaryVersion = session.externalRef?.selectedFixVersionId
  const versions = [primaryVersion, ...session.externalRef?.additionalFixTargets?.map(target => target.versionId) ?? []]
    .filter((version): version is string => !!version)
  const [selectedVersion, setSelectedVersion] = useState<string>()
  const versionId = selectedVersion && versions.includes(selectedVersion) ? selectedVersion : primaryVersion
  const byVersion = useRef(new Map<string, Record<string, CodeDeliveryChoice>>())
  const changedMember = useRef<string | undefined>(undefined)
  const [selected, setSelected] = useState<string>()
  const [preview, setPreview] = useState<CodeDeliveryPreview>()
  const [refresh, setRefresh] = useState(0)
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState<CodeDeliveryAction>()
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')
  const members = preview?.members ?? []
  const member = members.find(item => item.key === selected) ?? members[0]
  const receipt = member?.published && member.target ? currentPush(session, member.key, member.target, versionId) : undefined
  const push = receipt?.mode === member?.choice.mode && receipt?.remote === member?.choice.remote ? receipt : undefined
  const platform = push && session.releaseHistory?.slice().reverse().find(record => record.pushId === push.id && record.source === 'gitlab')
  const unresolved = unresolvedReleases(session).filter(row => row.id !== push?.id && row.key === member?.key &&
    (row.versionId ?? primaryVersion) === versionId)
  const affected = members.filter(hasDelivery)
  const published = affected.filter(item => item.published).length
  const counted = affected.length > 1 && published > 0
  const publication = member?.published ? publicationLabel(member) : undefined
  const showEffect = member && (publication || member.effect !== 'unconfirmed') &&
    !(publication === '远端已包含' && member.effect === 'present' && member.choice.mode === 'direct')
  const disabled = loading || !!pending || !!error
  const recovery = member?.actions.includes('reconcile')
  const reload = useCallback(() => {
    if (!writing.current) {
      changedMember.current = undefined
      setLoading(true)
      setRefresh(value => value + 1)
    }
  }, [])

  useLayoutEffect(() => {
    if (!open) {
      changedMember.current = undefined
      byVersion.current.clear()
      return
    }
    if (!active) return
    setPreview(undefined)
    setFeedback('')
    setLoading(true)
    window.addEventListener('focus', reload)
    return () => window.removeEventListener('focus', reload)
  }, [open, active, reload])

  useEffect(() => {
    if (!open || !active || pending) return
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
    void client.previewCodeDelivery({ sessionId: session.id, choices, onlyKey, versionId }).then(result => {
      if (!current || signal?.aborted) return
      if (!result.ok) {
        setError(result.error)
        return
      }
      const rows = [...result.data.members].sort((a, b) => priority(a) - priority(b))
      // Keep the native source revision with explicit choices across focus changes.
      for (const row of rows) {
        if (choices && Object.hasOwn(choices, row.key) && row.revision) choices[row.key] = row.choice
      }
      if (onlyKey && rows.length === 1 && rows[0].key === onlyKey) {
        setPreview(previous => previous ? {
          members: previous.members.map(row => row.key === onlyKey ? rows[0] : row),
        } : { members: rows })
        return
      }
      setPreview({ members: rows })
      setSelected(key => rows.some(item => item.key === key) ? key : rows[0]?.key)
    }).catch(() => {
      if (current) setError('读取仓库失败，请刷新重试。')
    }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [open, active, session.id, session.updatedAt, refresh, pending, signal, versionId])

  const choose = useCallback((choice: CodeDeliveryChoice) => {
    if (!member || writing.current) return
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

  return <Modal open={open} width={720} placement="top" ariaLabel="提交代码" onClose={() => { if (!writing.current) close() }}>
    <div className="te-launch-modal te-code-dialog">
      <header className="te-modal-header">
        <h2 className="te-popover-title">提交代码</h2>
        {versions.length > 1 && <Select size="sm" className="min-w-0 flex-1" ariaLabel="修复版本"
          disabled={!!pending} value={versionId ?? ''}
          options={versions.map(value => ({
            value, label: session.externalRef?.fixVersionDetails?.find(item => item.id === value)?.name ?? value,
          }))}
          onChange={value => {
            if (value === versionId) return
            changedMember.current = undefined
            setPreview(undefined)
            setFeedback('')
            setLoading(true)
            setSelectedVersion(value)
          }} />}
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" title="刷新本地状态" aria-label="刷新本地状态" disabled={loading || !!pending}
            onClick={reload}><RefreshCw size={14} className={loading ? 'motion-safe:animate-spin' : undefined} /></Button>
          <Button size="sm" variant="ghost" aria-label="关闭" disabled={!!pending} onClick={close}><X size={16} /></Button>
        </div>
      </header>
      <div className="te-dev-content my-scrollbar" aria-busy={loading || !!pending}>
        <LazyStage layout="flow" loading={!preview && loading} label="正在读取仓库" revealKey={member?.key}>
          {preview && !member && <p role="status" className="my-item-description py-4">无可交付仓库</p>}
          {member && <>
            <div className="te-code-toolbar">
              {members.length > 1 ? <Select className="min-w-0 flex-1" size="sm" ariaLabel="选择交付仓库" value={member.key}
                options={members.map(item => ({ value: item.key, label: item.name, icon: memberIcon(item) }))}
                disabled={!!pending} onChange={key => { setSelected(key); setFeedback('') }} /> :
                <span className="my-item-title inline-flex min-w-0 flex-1 items-center gap-1.5">{memberIcon(member)}
                  <span className="truncate" title={member.name}>{member.name}</span></span>}
              <Segmented size="sm" value={member.choice.mode} ariaLabel="交付方式">
                {modes.map(mode => <button key={mode.value} type="button" className="my-segment my-segment-label"
                  aria-pressed={mode.value === member.choice.mode} disabled={disabled || recovery}
                  onClick={() => choose({ ...member.choice, mode: mode.value })}>{mode.label}</button>)}
              </Segmented>
            </div>
            <div key={JSON.stringify([versionId, member.key])} className="grid min-w-0 gap-3 pb-3">
              <DeliveryRoute session={session} member={member} disabled={disabled || !!recovery} choose={choose} release={() => void execute('release')} />
              <TaskCodeDeliveryReview member={member} disabled={disabled || !!recovery || member.needsSource} select={selectPaths} />
              {(counted || publication || showEffect) && <div className="flex flex-wrap items-center gap-2" role="status">
                {counted && <span>远端回执 {published}/{affected.length}</span>}
                {publication && <span className="inline-flex items-center gap-1"><Check size={14} className="my-check-draw text-my-success-text" />{publication}</span>}
                {showEffect && <span>{effects[member.effect]}</span>}
              </div>}
              {push && <TaskRelease key={push.id} session={session} push={push} disabled={disabled || !!recovery} />}
              {unresolved.map(row => <TaskRelease key={row.id} session={session} push={row} disabled={disabled} historical />)}
            </div>
          </>}
        </LazyStage>
      </div>
      {(error || (feedback && feedback !== member?.problem)) && <div className="te-code-error my-decision-enter my-scrollbar" role="alert">
        {feedback && <p>{feedback}</p>}
        {error && <div className="flex items-center justify-between gap-2"><p>{error}</p>
          <Button size="sm" variant="outline" onClick={reload}>重试</Button></div>}
      </div>}
      {member && <DeliveryActions key={JSON.stringify([versionId, member.key, member.location, member.reviewUrl])}
        member={member} platform={platform} disabled={disabled} pending={pending} execute={execute}
        drafts={drafts[draftKey(member)] ?? {}} updateDraft={updateDraft} />}
    </div>
  </Modal>
}

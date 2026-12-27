import { CircleCheck, CircleDashed, CircleX, RotateCcw } from 'lucide-react'
import { useMemo, useState, type JSX } from 'react'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { TaskLaunchModal } from '@/crux/execution/TaskLaunchModal'
import { taskExecutionApi } from '@/crux/execution/api'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { useCrux } from '@/crux/store'
import { Button, DisclosureGrid } from '@/my/ui'
import { useApp } from '@/store'
import type { CruxTask } from '@shared/crux'
import type { ExternalWorkItemDetail, ExternalWorkScope } from '@shared/external-work'
import { isActiveTaskExecutionStatus, isExternalPanelTask, type TaskExecutionSession } from '@shared/task-execution-session'
import { cruxTaskToLaunchSubject, externalWorkToLaunchSubject } from '@workspace/collaboration/execution/subjects'
import { canReadTaskSpace } from '@workspace/collaboration/task-detail/task-access'
import { deliveryCommits, describeCommits, externalVerification, type DeliveryReceipt } from './delivery-receipts'
import { createExternalLaunchPrepareHandler, detectExternalBounce, resolveExternalTargetSpace } from './jira-space-routing'
import { externalLiveKey, useExternalWorkLiveCache } from './live-cache'
import { openExternalWorkItemInMyTasks } from './store'

export function openDeliveryTask(task: CruxTask): void {
  const state = useCrux.getState()
  state.setCurrentSpace(task.spaceId)
  state.setModule('tasks')
  useApp.getState().setPage('crux')
  state.openTask(task.id)
}

interface RepairProps {
  detail: ExternalWorkItemDetail
  scope: ExternalWorkScope
  task?: CruxTask
  previous?: DeliveryReceipt
  session?: TaskExecutionSession
  chooseSession: boolean
  after: number
  onOpenSession?: (session: TaskExecutionSession) => void
  onNavigate?: () => void
}

export function ExternalRepairAction({ detail, scope, task, session, previous, chooseSession, after, onOpenSession, onNavigate }: RepairProps): JSX.Element | null {
  const { item } = detail
  const bounce = useExternalWorkLiveCache(state => state.entries[externalLiveKey(item.ref)]?.bounce)
  const snapshot = useCrux(state => state.snapshot)
  const workspaceContext = useCrux(state => state.workspaceContext)
  const workspace = workspaceContext.key
  const spaceSettings = useCollaborationPlatform(state => state.spaceSettings)
  const lastJiraTargetSpaceId = useCollaborationPlatform(state => state.lastJiraTargetSpaceId)
  const ready = useTaskExecutions(state => state.initialized && !state.loading && !state.error)
  const [checking, setChecking] = useState(false)
  const [inspection, setInspection] = useState<{ count: number; unavailable: boolean }>()
  const [launch, setLaunch] = useState(false)
  const availableSpaces = useMemo(
    () => snapshot && workspaceContext.state !== 'access-revoked'
      ? snapshot.spaces.filter(space => !space.archived && canReadTaskSpace(snapshot, workspaceContext, space.id))
      : [],
    [snapshot, workspaceContext],
  )
  const targetSpaceResolution = useMemo(
    () => resolveExternalTargetSpace({
      item,
      availableSpaces,
      spaceSettings,
      lastPickedSpaceId: lastJiraTargetSpaceId,
      detail,
      linkedSpaceTask: task,
    }),
    [availableSpaces, detail, item, lastJiraTargetSpaceId, spaceSettings, task],
  )
  const prepareBeforeLaunch = useMemo(
    () => task
      ? undefined
      : createExternalLaunchPrepareHandler({
          item,
          detail,
          defaultTargetSpaceId: targetSpaceResolution.space?.id,
        }),
    [detail, item, targetSpaceResolution.space?.id, task],
  )
  const workflow = task?.workflow
  const lastEvent = workflow?.history.slice().reverse().find(row => ['return_development', 'return_delivery', 'submit_test', 'submit_delivery'].includes(row.action))
  const returned = lastEvent?.action === 'return_development' || lastEvent?.action === 'return_delivery' ? lastEvent : undefined
  const backToWork = previous && item.statusName !== previous.target && ['in_progress', 'todo'].includes(item.statusCategory)
  const repair = returned || backToWork || bounce?.toStatus === item.statusName || detectExternalBounce(undefined, item).bounced
  const active = session && isActiveTaskExecutionStatus(session.status)
  const verification = session && !active ? externalVerification(session, after) : undefined
  const canResume = session?.threadId && !session.worktreeReclamation && session.workspace.isolation !== 'readonly' &&
    (session.workspace.isolation === 'worktree' ? session.workspace.worktreePath : session.workspace.repoRoot) &&
    (workspace === 'local' || isExternalPanelTask(session))
  const showRepair = !active && (repair || verification === 'failed' || session && !canResume)
  if (!showRepair && !session) return null

  const fixed = workflow?.deliveryState
  const lastId = returned?.deliveryLinks?.deliveryId ?? previous?.formal?.deliveryId
  const testId = returned?.deliveryLinks?.testRunId
  const delivery = fixed?.deliveries.find(row => row.id === lastId)
  const test = fixed?.testRuns.find(row => row.deliveryId === lastId && row.id === testId)
  const issues = fixed?.issues.filter(row => lastId && row.deliveryId === lastId && (!testId || row.testRunId === testId)) ?? []
  const commits = previous?.commits ?? deliveryCommits(session)
  const targets = commits.map(row => `${row.key} → ${row.target} · ${row.head}`).join('\n')
  const latest = detail.comments.filter(row => !detail.codeActivities.some(act => act.id === `code-${row.id}`)).at(-1)
  const subject = showRepair && !workflow && (task && snapshot
    ? cruxTaskToLaunchSubject(task, snapshot, workspace)
    : {
        ...externalWorkToLaunchSubject(item, detail, scope),
        workspaceKey: workspace,
        ...(targetSpaceResolution.space
          ? { targetSpaceId: targetSpaceResolution.space.id, targetSpaceName: targetSpaceResolution.space.name }
          : {}),
        needsSpaceSelection: targetSpaceResolution.needsSelection,
        spaceLocked: targetSpaceResolution.locked,
      })

  async function checkCopy(): Promise<void> {
    setChecking(true)
    try {
      const result = session && await taskExecutionApi()?.readChanges({ sessionId: session.id, scope: 'uncommitted' })
      const members = result?.ok ? result.data.members : []
      setInspection({ count: members.reduce((sum, row) => sum + row.files.length, 0),
        unavailable: !members.length || members.some(row => row.problem !== undefined) })
    } catch {
      setInspection({ count: 0, unavailable: true })
    } finally { setChecking(false) }
  }

  function openSession(target: TaskExecutionSession): void {
    if (target.workspaceKey !== useCrux.getState().workspaceContext.key) return
    onNavigate?.()
    if (onOpenSession) return onOpenSession(target)
    // Open the original execution stage, where the test and verification controls live.
    const title = `${target.taskId} · ${target.brief.taskTitle}`
    useTaskExecutions.getState().setPendingOpenSession({ sessionId: target.id, taskId: target.taskId, title })
    if (target.taskCreatedAt && task) openDeliveryTask(task)
    else openExternalWorkItemInMyTasks(item.ref)
  }

  const resume = canResume && inspection && !inspection.unavailable
  return <div className="min-w-0 break-words">
    <div className="flex flex-wrap items-center gap-2">
      {verification && <span role="status" className="inline-flex items-center gap-1.5">
        {verification === 'passed' ? <><CircleCheck size={14} className="text-my-success-text" />自测通过</> :
          verification === 'failed' ? <><CircleX size={14} className="text-my-danger-text" />验证未通过</> :
            <><CircleDashed size={14} className="text-my-warning-text" />待验证</>}
      </span>}
      {session && canResume && <Button size="sm" variant={verification === 'pending' ? 'soft' : 'ghost'}
        onClick={() => openSession(session)}>{active ? '查看进度' : verification === 'pending' ? '继续验证' : '打开原会话'}</Button>}
      {showRepair && <Button variant="surface" size="sm" disabled={checking || chooseSession || !ready} aria-expanded={!!inspection}
        onClick={() => inspection ? setInspection(undefined) : void checkCopy()}>
        <RotateCcw size={13} />{checking ? '核对副本…' : '继续修复'}
      </Button>}
    </div>
    <DisclosureGrid mode="flow" open={!!inspection}>
      <div className="space-y-2">
        {delivery && <p>第 {delivery.number} 轮 · {delivery.testPackage?.scope ?? '正式交付'}</p>}
        {returned?.body && <p>退回意见 · {returned.body}</p>}
        {test && <p>复测记录 · {test.summary}</p>}
        {issues.map(issue => <p key={issue.id}>{issue.severity} {issue.title}</p>)}
        {latest && <p className="line-clamp-3">最新评论 · {latest.body}</p>}
        {!!commits.length && <p className="whitespace-pre-wrap">{previous ? '上轮记录' : '会话记录'} · {describeCommits(commits)}</p>}
        {!!commits.length && <p>登记目标 · {commits.map(row => `${row.key} → ${row.target}`).join('、')}</p>}
        {session && <p>{resume ? `原副本 · ${inspection?.count} 个未提交文件` : '原副本无法核对，请检查未交付修改。'}</p>}
        {!workflow && !resume && <Button size="sm" variant="surface" onClick={() => setLaunch(true)}>准备新副本</Button>}
      </div>
    </DisclosureGrid>
    {subject && <TaskLaunchModal open={launch} onClose={() => setLaunch(false)} onOpenSession={openSession}
      focusMode={!task && targetSpaceResolution.needsSelection ? 'space' : 'full'}
      prepareBeforeLaunch={prepareBeforeLaunch}
      subject={{ ...subject, defaultIntent: 'implement', confirmedNotes: [ ...subject.confirmedNotes,
        ...(targets ? [`上轮登记目标与提交（同步前请核对）\n${targets}`] : []),
        ...(task && latest ? [`工单最新评论：${latest.body}`] : []),
      ] }} />}
  </div>
}

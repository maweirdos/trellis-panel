import { ChevronRight, FileText, Palette } from 'lucide-react'
import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { useTaskDraft, useTaskDraftField } from '@/crux/pages/task-detail/task-drafts'
import { statusDisplayName, statusOf, useCrux } from '@/crux/store'
import type { TaskMaterialReviewState } from '@/crux/task-materials/TaskMaterials'
import { Field, textareaClass } from '@/crux/ui'
import { Button, ContentClamp, DisclosureGrid } from '@/my/ui'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import { currentTaskTestPass, getCruxTaskStageMetadata } from '@shared/crux-domain/workflow'
import type { TeamTaskMaterialKind } from '@shared/team-task-materials'
import { initialTaskMaterial } from '@workspace/collaboration/task-materials/material-presentation'
import { designHandoffText, taskDesignReference } from '@workspace/collaboration/workflow-stage/design-reference'
import { DesignRevisionPicker } from './DesignRevisionPicker'
import { WorkflowReviewBanner } from './WorkflowReviewBanner'

export function WorkflowWorkbench({ snapshot, task, cancelled, canHandle, actions, onMaterialWork, onOpenInputs, shared, reviewState, actorId, writable }: {
  snapshot: CruxSnapshot
  task: CruxTask
  cancelled: boolean
  canHandle: boolean
  actions: ReactNode
  onMaterialWork(kind: TeamTaskMaterialKind, mode?: 'work' | 'review'): void
  onOpenInputs?(): void
  shared: boolean
  reviewState: TaskMaterialReviewState
  actorId: string | null
  writable: boolean
}): JSX.Element {
  const stage = task.triagePending ? 'accepted' : task.workflow?.stage ?? 'accepted'
  const handlerId = task.workflow?.handlerId ?? task.assigneeIds[0]
  const handler = snapshot.members.find((member) => member.id === handlerId)
  const event = task.workflow?.history.slice().reverse().find((item) => item.body?.trim())
  const passed = currentTaskTestPass(task)
  const testRun = task.workflow?.deliveryState?.testRuns.find(run => run.id === passed?.deliveryLinks?.testRunId)
  const reference = taskDesignReference(task)
  const returned = event && ['return_design', 'return_development', 'return_delivery'].includes(event.action)
  const state = statusOf(snapshot, task.statusId)
  const stageLabel = cancelled
    ? '已取消'
    : task.triagePending
      ? '待分拣'
      : !task.workflow || stage === 'accepted'
        ? (state ? statusDisplayName(state) : '待开始')
        : stage === 'developing' && task.workKind === 'code'
          ? '开发中'
          : getCruxTaskStageMetadata(stage).label
  const defaultHandoffOpen = event?.action === 'request_info' || returned ||
    event?.assigneeId === actorId && (stage === 'testing' && event?.action === 'submit_test' || stage === 'acceptance' && event?.action === 'pass_test')
  const [handoffOpen, setHandoffOpen] = useState(defaultHandoffOpen)
  const handoffKey = event?.id
  useEffect(() => {
    setHandoffOpen(defaultHandoffOpen)
  }, [handoffKey, defaultHandoffOpen])
  return <div className="workflow-workbench">
    {shared && <WorkflowReviewBanner state={reviewState} snapshot={snapshot} task={task} actorId={actorId} writable={writable} showEmpty={false} onOpen={() => onMaterialWork('prd', 'review')} onInputs={onOpenInputs} />}
    <div className="workflow-workbench-actions">
      <div className="workflow-current-stage" role="status">
        <span className="my-item-title my-phase-swap" key={stageLabel}>{stageLabel}</span>
        {handler && <span className="text-my-xs text-my-secondary">{handler.name}</span>}
        {task.executor && <span className="text-my-xs text-my-tertiary">{task.executor.name}</span>}
      </div>
      {actions}
      {canHandle && stage === 'designing' && <Button size="sm" variant="outline" onClick={() => onMaterialWork('design')}><Palette size={14} />继续编写设计</Button>}
    </div>
    {passed && passed !== event && (testRun?.summary || passed.body) && <div className="space-y-1">
      <h4 className="my-item-title">本轮测试 · {snapshot.members.find(member => member.id === passed.actorId)?.name ?? '测试负责人'}</h4>
      <p className="whitespace-pre-wrap break-words text-my-sm text-my-secondary">{testRun?.summary ?? passed.body}</p>
    </div>}
    {event?.body && <div className="workflow-handoff-record">
      <button type="button" className="my-disclosure-trigger flex w-full items-center gap-1.5 text-left text-my-xs text-my-secondary" aria-expanded={handoffOpen} onClick={() => setHandoffOpen((v) => !v)}>
        <ChevronRight size={12} className="my-disclosure-chevron shrink-0 text-my-tertiary" data-open={handoffOpen || undefined} />
        <span className={returned ? 'text-my-warning-text' : undefined}>
          {returned ? '退回原因' : event.action === 'request_info' ? '待补充问题' : '最近交接'}
          {' · '}{snapshot.members.find(member => member.id === event.actorId)?.name ?? '原处理人'}
        </span>
      </button>
      <DisclosureGrid open={handoffOpen} mode="flow">
        <ContentClamp collapsedHeight={132}><p className="mt-2 whitespace-pre-wrap break-words text-my-sm text-my-secondary">{designHandoffText(event.body)}</p></ContentClamp>
      </DisclosureGrid>
    </div>}
    {reference && <DesignRevisionPicker task={task} purpose="read" value={reference} />}
  </div>
}

export function ManualDesignDraft({ snapshot, task, disabled, openRequest, onSubmit }: {
  snapshot: CruxSnapshot
  task: CruxTask
  disabled: boolean
  openRequest: number
  onSubmit(body: string): void
}): JSX.Element {
  const context = useCrux((state) => state.workspaceContext)
  const draft = useTaskDraft(snapshot, context, { kind: 'workflow', spaceId: task.spaceId, task, creationContext: ['manual-design'] })
  const [body, setBody] = useTaskDraftField(draft, 'body', () => initialTaskMaterial('design', task.title).text)
  const editor = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (openRequest && !disabled) editor.current?.focus({ preventScroll: true }) }, [openRequest, disabled])
  return <section className="workflow-manual-design space-y-3 rounded-my-base border border-my-line p-3" aria-label="人工设计草稿"><h3 className="flex items-center gap-2 text-my-sm font-medium"><FileText size={15} />人工设计草稿</h3><Field label="设计正文"><textarea ref={editor} className={textareaClass} rows={12} value={body} disabled={disabled} onChange={(event) => setBody(event.target.value)} /></Field><div className="flex justify-end"><Button size="sm" variant="primary" disabled={disabled || !body.trim()} onClick={() => onSubmit(body)}>选择评审人并提交</Button></div></section>
}

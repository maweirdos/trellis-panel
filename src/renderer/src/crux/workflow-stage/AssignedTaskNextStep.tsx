import { useContext, type JSX } from 'react'
import { Code2, Palette, Pencil } from 'lucide-react'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import { requiresWorkflowCodeDelivery } from '@shared/team-task-inputs'
import { api } from '../../api'
import { Button } from '../../my/ui'
import { useTaskMutation, type TaskSourceOwner } from '../pages/task-detail/use-task-source'
import { TaskDocumentScope } from '../task-materials/task-document-scope'

export function AssignedTaskNextStep({ task, source, disabled, onCompleted, designFirst }: {
  task: CruxTask; source: TaskSourceOwner; disabled: boolean; onCompleted(snapshot: CruxSnapshot): void; designFirst: boolean
}): JSX.Element {
  const handler = task.workflow?.handlerId ?? task.assigneeIds[0]
  const { mutate, pending, error } = useTaskMutation(source)
  const documents = useContext(TaskDocumentScope)
  const switchToCode = task.workKind === 'general' && requiresWorkflowCodeDelivery(documents?.inputs?.current)
  if (switchToCode && task.workflow?.deliveryState && documents) {
    return <Button size="sm" variant="outline" disabled={disabled || pending} onClick={() => documents.showInputs()}>核对日常工作流程</Button>
  }
  const general = task.workKind === 'general' && !switchToCode
  const label = general ? '处理任务' : designFirst ? '准备设计' : '准备开发'
  const Icon = general ? Pencil : designFirst ? Palette : Code2
  async function advance() {
    if (!handler || !source.canWrite() || pending || disabled) return
    const result = await mutate(label, () => api.crux.transitionTask({
      taskId: task.id, action: 'arrange', assigneeId: handler, expectedStage: task.workflow?.stage, expectedUpdatedAt: task.updatedAt,
      ...(switchToCode ? { workKind: 'code' } : {}),
      ...(task.workflow?.deliveryState && { expectedDeliveryRevision: task.workflow.deliveryState.revision }),
      ...(general ? {} : { nextStage: designFirst ? 'design_ready' : 'dev_ready' })
    }))
    if (result) onCompleted(result.data)
  }
  return <>
    <Button size="sm" variant="primary" disabled={disabled || pending} onClick={() => void advance()}><Icon size={14} />{label}</Button>
    {error && <p role="alert" className="collab-inline-error">{error}</p>}
  </>
}

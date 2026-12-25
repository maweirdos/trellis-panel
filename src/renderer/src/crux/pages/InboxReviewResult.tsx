import { useEffect, useState, type JSX } from 'react'
import { api } from '@/api'
import { useCrux } from '@/crux/store'
import type { CruxTask } from '@shared/crux'
import type { CruxMaterialScope } from '@shared/crux-task-materials'
import { TASK_MATERIAL_LABELS } from '@workspace/collaboration/task-materials/material-presentation'

const reviewPrefix = 'task-material-review:'

export function reviewSubmissionId(id: string): string | undefined {
  if (!id.startsWith(reviewPrefix)) return
  const submissionId = id.slice(reviewPrefix.length)
  if (submissionId && !submissionId.includes(':')) return submissionId
}

async function reviewResult(scope: CruxMaterialScope, submissionId: string, current: () => boolean): Promise<string> {
  if (!api.cruxMaterials) return '请在支持团队材料的客户端查看评审结果。'
  let cursor: string | undefined
  do {
    const reply = await api.cruxMaterials.list({ ...scope, cursor, limit: 100 })
    if (!reply.ok) throw new Error(reply.error)
    for (const document of reply.value.page.items) {
      const submission = [document.latestSubmission, document.approved].find(item => item?.submissionId === submissionId)
      if (!submission) continue
      if (submission.status === 'pending') return '这份材料仍在评审中，请在「需求与文档」查看当前评审人。'
      const actor = useCrux.getState().snapshot?.members.find(member => member.id === submission.decidedBy)
      const decision = submission.status === 'approved' ? '已批准' : '已退回'
      return `${actor?.name ?? '评审人'} ${decision}本次提交的${TASK_MATERIAL_LABELS[document.kind]}。`
    }
    cursor = reply.value.page.nextCursor ?? undefined
  } while (cursor && current())
  return '评审提醒已更新，请在「需求与文档」查看当前版本和提交记录。'
}

/** The inbox entry disappears for the other reviewers as soon as one person decides. */
export function InboxReviewResult({ task, submissionId }: { task: CruxTask; submissionId: string }): JSX.Element {
  const context = useCrux(state => state.workspaceContext)
  const [result, setResult] = useState('')
  useEffect(() => {
    let live = true
    const scope = { workspaceKey: context.key, taskId: task.id, taskCreatedAt: task.createdAt, spaceId: task.spaceId }
    const current = (): boolean => {
      const active = useCrux.getState().workspaceContext
      return live && active.state === 'connected' && active.key === context.key && active.actorId === context.actorId &&
        active.instanceId === context.instanceId && active.epoch === context.epoch &&
        active.authorizationRevision === context.authorizationRevision && active.revision === context.revision
    }
    if (current()) {
      void reviewResult(scope, submissionId, current).then(message => {
        if (current()) setResult(message)
      }).catch(() => {
        if (current()) setResult('暂时无法核对评审结果，请在「需求与文档」重试。')
      })
    }
    return () => { live = false }
  }, [context.key, context.instanceId, context.actorId, context.epoch, context.authorizationRevision, context.revision,
    context.state, task.id, task.spaceId, task.createdAt, submissionId])
  return <div className="collab-inbox-overlay-banner" role="status">
    <span className="text-my-sm text-my-primary">{context.state === 'offline' ? '连接恢复后将核对评审结果。' : result || '正在核对评审结果…'}</span>
  </div>
}

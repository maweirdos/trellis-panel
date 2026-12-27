import { CheckCircle2, FileText, RotateCcw } from 'lucide-react'
import type { JSX } from 'react'
import type { TaskMaterialReviewState } from '@/crux/task-materials/TaskMaterials'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { BrandLoader, Button, ContentClamp, LoadingState } from '@/my/ui'
import type { CruxSnapshot, CruxTask } from '@shared/crux'

export function WorkflowReviewBanner({ state, snapshot, task, actorId, writable, showEmpty = true, onOpen, onInputs }: {
  state: TaskMaterialReviewState
  snapshot: CruxSnapshot
  task: CruxTask
  actorId: string | null
  writable: boolean
  showEmpty?: boolean
  onOpen(): void
  onInputs?(): void
}): JSX.Element | null {
  const document = state.document
  if (!showEmpty && state.state === 'ready' && !document && !state.incomplete) return null
  const review = document?.latestSubmission ?? document?.approved
  const version = state.versionNumber === undefined ? 'PRD · 固定版本' : `PRD v${state.versionNumber}`
  const space = snapshot.spaces.find((item) => item.id === task.spaceId)
  const approvers = document?.approverIds.flatMap((id) => {
    const member = snapshot.members.find((person) => person.id === id)
    return member && space?.memberIds.includes(id) ? [member.name] : []
  }) ?? []
  const decider = snapshot.members.find((person) => person.id === review?.decidedBy)?.name ?? '原评审人'
  const canReview = Boolean(writable && actorId && space?.memberIds.includes(actorId) && document?.approverIds.includes(actorId) && review?.status === 'pending')
  if (state.state === 'unavailable') return <section className="workflow-review-banner min-w-0" aria-label="需求评审状态">
    <FeedbackNotice variant="bar-compact" title="需求评审状态尚未核对" description={state.error}
      actions={<Button size="sm" variant="outline" onClick={onOpen}>重新核对评审材料</Button>} />
  </section>
  if (state.state === 'loading') return <LoadingState className="workflow-review-banner" layout="inline" size="sm" delayed label="核对需求评审状态" />
  if (!document) return <section className="workflow-review-banner space-y-2 rounded-my-base border border-my-line p-3" aria-label="需求评审状态">
    <div role="status" className="flex flex-wrap items-center gap-2 text-my-xs text-my-secondary">
      <span>{state.incomplete ? 'PRD 待核对' : '暂无共享 PRD'}</span>
      {state.incomplete && <span className="my-chip text-my-warning-text">材料目录未完整载入</span>}
    </div>
    <Button size="sm" variant="outline" onClick={onOpen}>查看需求材料</Button>
  </section>
  const pending = review?.status === 'pending'
  const approved = review?.status === 'approved'
  const rejected = review?.status === 'rejected'
  const status = pending ? (approvers.length ? `待 ${approvers.join('、')} 评审` : '评审人需重新指定')
    : approved ? `已由 ${decider} 批准` : rejected ? `已由 ${decider} 退回` : '草稿'
  return <section className="workflow-review-banner min-w-0 space-y-3 rounded-my-base border border-my-line bg-my-layer-2 p-3" aria-label="需求评审状态">
    <div className="flex items-start gap-2">
      {approved ? <CheckCircle2 size={17} className="mt-0.5 shrink-0 text-my-success-text" />
        : rejected ? <RotateCcw size={17} className="mt-0.5 shrink-0 text-my-warning-text" />
        : <FileText size={17} className="mt-0.5 shrink-0 text-my-icon-secondary" />}
      <div className="min-w-0 flex-1">
        <p role="status" className="break-words text-my-sm font-medium text-my-primary">
          <span className="my-phase-swap max-w-full" key={`${version}:${status}`}>{version} · {status}</span>
        </p>
        {rejected && review?.reason && <ContentClamp key={review.submissionId} collapsedHeight={132} collapsible>
          <p className="mt-2 whitespace-pre-wrap break-words text-my-sm text-my-secondary">{review.reason}</p>
        </ContentClamp>}
      </div>
      <span className="mt-0.5 inline-flex w-4 shrink-0" role="status">
        {state.refreshing && <span className="my-page-loading-indicator">
          <BrandLoader size={16} variant="grid" />
          <span className="sr-only">核对最新评审状态</span>
        </span>}
      </span>
    </div>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant={canReview ? 'primary' : 'outline'} onClick={onOpen}>
        {canReview ? '去评审' : pending || approved || rejected ? '查看评审稿' : '查看需求草稿'}
      </Button>
      {approved && onInputs && <Button size="sm" variant="outline" onClick={onInputs}>查看固定输入</Button>}
    </div>
  </section>
}

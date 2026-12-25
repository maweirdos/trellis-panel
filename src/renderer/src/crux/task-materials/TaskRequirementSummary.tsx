import { useContext, useEffect, useState, type JSX, type ReactNode } from 'react'
import { Button, ContentClamp, LazyStage, SummaryDisclosure } from '@/my/ui'
import { TeamMarkdown } from '@/team/TeamMarkdown'
import { effectiveTaskDescription, type CruxTask } from '@shared/crux'
import type { TeamGovernanceApi } from '@shared/team-governance'
import type { TaskRequirement } from '@shared/team-task-inputs'
import { TaskDocumentScope } from './task-document-scope'
import { taskBriefChanged } from './task-document-suggestions'

export function TaskRequirementSummary({ task, api, workspaceKey, showComment, canAdopt, renderCriteria }: {
  task: CruxTask; api: TeamGovernanceApi; workspaceKey: string; showComment?(id: string): void
  canAdopt: boolean; renderCriteria(criteria: string[], requirement?: TaskRequirement): ReactNode
}): JSX.Element | null {
  const documents = useContext(TaskDocumentScope)
  const inputs = documents?.inputs
  const bundle = inputs?.current
  const reference = bundle?.documents.find(item => item.kind === 'prd')
  const [body, setBody] = useState<{ key: string; text?: string; error?: string }>()
  const identity = JSON.stringify([workspaceKey, task.id, task.spaceId, task.createdAt, inputs?.authorizationRevision,
    inputs?.instanceId, inputs?.epoch, inputs?.revision, reference?.versionId, reference?.bodyDigest])
  useEffect(() => {
    if (!reference) return
    let active = true
    void api.readDocument({ workspaceKey, taskId: task.id, taskCreatedAt: task.createdAt, spaceId: task.spaceId, reference })
      .then(result => {
        if (active) setBody(result.ok ? { key: identity, text: result.value.text } : { key: identity, error: result.error })
      }).catch(() => {
        if (active) setBody({ key: identity, error: '本轮需求暂时无法读取，请重新核对材料。' })
      })
    return () => { active = false }
  }, [identity, api])
  if (!documents || !inputs) return null
  const prd = documents.review.document
  const fixed = bundle?.requirement?.brief
  const basis = fixed ?? inputs.legacySummary
  const criteria = basis?.acceptanceCriteria ?? inputs.adoption?.brief.acceptanceCriteria ?? task.acceptanceCriteria ?? []
  const different = taskBriefChanged(inputs)
  const unchecked = documents.confirmed.some(note => !criteria.some(text => text.trim() === note.body.trim()))
  const mayRevise = canAdopt && inputs.adoption?.canAdopt && !['testing', 'acceptance', 'needs_info', 'done'].includes(task.workflow?.stage ?? '')
  const blocked = inputs.admission.status !== 'ready'
  const newVersion = prd && prd.draft.versionId !== reference?.versionId
  const pending = prd?.latestSubmission?.status === 'pending' ? prd.latestSubmission : undefined
  const editing = documents.inputsOpen && inputs.adoption?.canAdopt && inputs.adoption.canRevise
  if (!bundle && !prd && !task.descriptionHistory?.length && !different && !blocked &&
    (editing || !mayRevise && !criteria.length)) return null
  const open = (versionId?: string): void => documents.showEditor({
    kind: 'prd', mode: versionId ? 'review' : 'work', documentId: prd?.documentId ?? reference?.documentId, versionId
  })
  return <section className="min-w-0 space-y-2" aria-label="需求和验收依据">
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="text-my-sm font-medium text-my-primary">{reference ? '本轮需求说明' : '验收依据'}</h3>
      {bundle && <span className="my-item-description tabular-nums">第 {bundle.revision} 版{blocked ? ' · 待核对' : ' · 本轮采用'}</span>}
      {reference && <Button size="sm" variant="ghost" onClick={() => open(reference.versionId)}>查看本轮正文</Button>}
      {pending && <Button size="sm" variant="outline" onClick={() => open(pending.versionId)}>阅读待审版</Button>}
      {prd?.approved && prd.approved.versionId !== reference?.versionId && !inputs.withdrawnVersions?.includes(prd.approved.versionId) &&
        <Button size="sm" variant="ghost" onClick={() => open(prd.approved?.versionId)}>查看已批准版</Button>}
      {newVersion && prd.draft.versionId !== pending?.versionId && prd.draft.versionId !== prd.approved?.versionId &&
        <Button size="sm" variant="ghost" onClick={() => open()}>查看新草稿 v{prd.draft.number}</Button>}
    </div>
    {reference && <LazyStage layout="flow" loading={body?.key !== identity} label="读取本轮需求">
      {body?.key === identity && (body.error ? <p role="alert" className="text-my-xs text-my-warning-text">{body.error}</p>
        : <ContentClamp><TeamMarkdown text={body.text ?? ''} identity={identity} /></ContentClamp>)}
    </LazyStage>}
    {!reference && basis && basis.description !== effectiveTaskDescription(task) &&
      <p className="whitespace-pre-wrap break-words text-my-sm text-my-secondary">{basis.description}</p>}
    {criteria.length > 0 && (!editing || bundle) && renderCriteria(criteria, bundle?.requirement)}
    {fixed?.sources.map(source => <p key={source.id} className="my-item-description break-words">
      本轮附件 · {source.files.map(file => file.name).join('、')}
    </p>)}
    {showComment && fixed?.clarifications?.map((entry, index) =>
      <Button key={entry.commentId} size="sm" variant="ghost" onClick={() => showComment(entry.commentId)}>查看第 {index + 1} 条确认补充</Button>)}
    {different && <p role="status" className="text-my-xs text-my-warning-text">待采用的变更</p>}
    {blocked && !editing && <p role="status" className="text-my-xs text-my-warning-text">{inputs.admission.blockers[0]}</p>}
    {mayRevise && !editing && (!bundle || different || blocked || !criteria.length || unchecked && inputs.adoption?.canRevise) &&
      <Button size="sm" variant="outline" onClick={() => documents.showInputs()}>
        {unchecked && inputs.adoption?.canRevise ? '核对补充' : bundle ? '核对本轮依据' : '核对需求'}
      </Button>}
    {task.descriptionHistory?.[0] && <SummaryDisclosure summary="最初的诉求" className="my-item-description">
      <p className="whitespace-pre-wrap break-words">{task.descriptionHistory[0].description}</p>
    </SummaryDisclosure>}
  </section>
}

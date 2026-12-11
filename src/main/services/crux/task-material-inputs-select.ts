import { createHash } from 'node:crypto'
import { cruxGovernanceInputSchema, type CruxTeamInputSelection, type CruxWorkQuery } from '../../../shared/crux-work'
import { taskInputBundleDigestText, type TaskInputRead } from '../../../shared/team-task-inputs'
import { CruxWorkError } from './task-workspace-source'

type Scope = CruxWorkQuery & { spaceId: string; taskCreatedAt: string }
const hash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

export function selectTaskMaterialInputs(query: Pick<Scope, 'taskId' | 'spaceId' | 'taskCreatedAt'>, value: TaskInputRead): CruxTeamInputSelection {
  if (value.taskId !== query.taskId || value.spaceId !== query.spaceId || value.taskCreatedAt !== query.taskCreatedAt) throw new CruxWorkError('scope_changed', '已采用输入不属于原任务。')
  if (value.admission.status !== 'ready') throw new CruxWorkError('material_review_required', value.admission.blockers.join('；') || '请先在任务输入中完成固定版本评审与采纳。')
  const bundle = value.current
  if (bundle && (bundle.taskId !== query.taskId || bundle.spaceId !== query.spaceId || bundle.taskCreatedAt !== query.taskCreatedAt || hash(taskInputBundleDigestText(bundle)) !== bundle.digest)) throw new CruxWorkError('source_changed', '已采用输入的来源或固定摘要无法核对。')
  if (!bundle && !value.legacySummary) throw new CruxWorkError('material_review_required', '当前任务没有可核对的已采用输入，请先确认需求基线。')
  return bundle ? { references: bundle.documents, governance: cruxGovernanceInputSchema.parse({ bundleId: bundle.bundleId, revision: bundle.revision, digest: bundle.digest, rules: bundle.rules, template: bundle.template }) } : { references: [] }
}

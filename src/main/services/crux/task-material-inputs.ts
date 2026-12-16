import { createHash } from 'node:crypto'
import { cruxGovernanceInputPath, type CruxGovernanceInput, type CruxTeamInputSelection, type CruxWorkQuery } from '../../../shared/crux-work'
import type { CreationMaterialFile } from '../../../shared/creation-materials'
import { taskMaterialInputPath, taskMaterialInputReferenceSchema, type TaskMaterialInputReference } from '../../../shared/task-material-inputs'
import { createCruxGovernanceService } from './governance'
import { taskInputCanonical } from '../../../shared/team-canonical'
import { containsRuleCredential, privateRuleBody } from '../../../shared/team-rule-safety'
import { selectTaskMaterialInputs } from './task-material-inputs-select'

export { selectTaskMaterialInputs }
import { cruxWorkspaceGeneration, cruxWorkspaceStatus } from './connection-service'
import { CruxWorkError } from './task-workspace-source'

type Scope = CruxWorkQuery & { spaceId: string; taskCreatedAt: string }
const hash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

export function createTaskMaterialInputs(dataDir: string): {
  inputs(query: Scope): Promise<CruxTeamInputSelection>
  references(query: Scope): Promise<TaskMaterialInputReference[]>
  files(query: CruxWorkQuery, references: TaskMaterialInputReference[]): Promise<CreationMaterialFile[]>
  governanceFiles(query: Scope, input: CruxGovernanceInput): Promise<CreationMaterialFile[]>
} {
  const governance = createCruxGovernanceService(dataDir)
  const inputs = async (query: Scope): Promise<CruxTeamInputSelection> => {
    const generation = cruxWorkspaceGeneration(), context = await cruxWorkspaceStatus()
    if (context.key !== query.workspaceKey) throw new CruxWorkError('scope_changed', '原任务材料来源已变化。')
    if (context.state === 'local') return { references: [] }
    const result = await governance.inputs(query)
    if (!result.ok) throw new CruxWorkError('access_locked', result.error)
    const selection = selectTaskMaterialInputs(query, result.value)
    if (cruxWorkspaceGeneration() !== generation || (await cruxWorkspaceStatus()).key !== context.key) throw new CruxWorkError('scope_changed', '读取固定输入期间原工作区已切换。')
    return selection
  }
  return {
    inputs,
    async references(query): Promise<TaskMaterialInputReference[]> { return (await inputs(query)).references },
    async files(query, references): Promise<CreationMaterialFile[]> {
      const files: CreationMaterialFile[] = []
      for (const raw of references) {
        const reference = taskMaterialInputReferenceSchema.parse(raw)
        const result = await governance.readDocument({ ...query, spaceId: reference.spaceId, taskCreatedAt: reference.taskCreatedAt, reference })
        if (!result.ok) throw new CruxWorkError('access_locked', result.error)
        const text = result.value.text
        if (result.value.taskId !== query.taskId || taskInputCanonical(result.value.reference) !== taskInputCanonical(reference)
          || hash(text) !== reference.bodyDigest || Buffer.byteLength(text, 'utf8') !== reference.byteLength) {
          throw new CruxWorkError('source_changed', '原团队文档的版本、正文或来源无法核对；不会替换成最新版。')
        }
        files.push({ relativePath: taskMaterialInputPath(reference), body: text, bodyDigest: reference.bodyDigest })
      }
      return files
    },
    async governanceFiles(query, input): Promise<CreationMaterialFile[]> {
      const selection = await inputs(query)
      if (!selection.governance || taskInputCanonical(selection.governance) !== taskInputCanonical(input)) throw new CruxWorkError('source_changed', '当前采用的规则或流程版本已变化，请创建明确的新尝试。')
      const files: CreationMaterialFile[] = []
      for (const reference of [...input.rules, ...(input.template ? [input.template] : [])]) {
        if (privateRuleBody(reference)) throw new CruxWorkError('access_locked', `规则「${reference.title}」限工程外保存，请从团队任务的受管入口开始开发。`)
        const result = await governance.readForWorkcopy({ workspaceKey: query.workspaceKey, spaceId: query.spaceId, packageId: reference.packageId, versionId: reference.versionId })
        if (!result.ok) throw new CruxWorkError('access_locked', result.error)
        if (result.value.workcopyRestricted !== false) {
          throw new CruxWorkError('access_locked', result.value.workcopyRestricted
            ? `「${reference.title}」含有只能保存在工程外的规则正文，请从团队任务的受管入口开始开发。`
            : '团队服务未确认工程目录的写入范围，请更新服务后重试。')
        }
        if (containsRuleCredential(result.value.text)) throw new CruxWorkError('access_locked', '所选规则含疑似凭据，请移除后重新发布。')
        if (taskInputCanonical(result.value.selected) !== taskInputCanonical(reference) || hash(result.value.text) !== reference.bodyDigest || Buffer.byteLength(result.value.text, 'utf8') !== reference.byteLength) throw new CruxWorkError('source_changed', '团队规则的固定版本与实际正文不一致。')
        files.push({ relativePath: cruxGovernanceInputPath(reference.settings.kind, reference.packageId, reference.versionId), body: result.value.text, bodyDigest: reference.bodyDigest })
        if (files.reduce((bytes, file) => bytes + Buffer.byteLength(file.body, 'utf8'), 0) > 8 * 1024 * 1024) throw new CruxWorkError('invalid_input', '本次规则与模板正文超过 8 MiB，请缩小实际选用范围。')
      }
      const current = await inputs(query)
      if (taskInputCanonical(current.governance) !== taskInputCanonical(input)) throw new CruxWorkError('source_changed', '读取规则期间当前采用版本已变化。')
      return files
    }
  }
}

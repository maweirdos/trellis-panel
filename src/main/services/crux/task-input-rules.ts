import { taskSourceMetadata } from '../local-task/project-metadata'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import { teamTaskRulesContextSchema, type TeamTaskRulesContext, type TeamTaskRulesManifest } from '../../../shared/agent-rules'
import { cruxGovernanceInputPath, cruxWorkMaterialSchema } from '../../../shared/crux-work'
import type { GovernanceVersion } from '../../../shared/team-governance'
import { taskDirSchema } from '../acp/types'
import { resolveAuthorizedDocumentPath } from '../documents/paths'
import { CruxWorkBindings, nativeRootKey, validateCruxProject, type CruxWorkRecord } from './task-workspace-records'
import { taskDevelopmentKey } from './task-development-identity'
import type { CruxWorkSource } from './task-workspace-source'
import { executionInputViewSchema, executionInputResourceViewSchema, executionInputAgentDigestText, executionInputDigestText, type ExecutionInputSource, type ExecutionInputResource, type ExecutionInputView } from '../../../shared/team-execution-input'
import { taskInputCanonical } from '../../../shared/team-canonical'

export const MAX_TASK_RULE_BYTES = 128 * 1024
const MAX_INPUT_BYTES = 256 * 1024
const MAX_GOVERNANCE_BYTES = 8 * 1024 * 1024
const inputSchema = z.object({ projectRoot: z.string().min(1).max(8192), taskDir: taskDirSchema, teamTask: teamTaskRulesContextSchema }).strict()
export type TaskInputRulesInput = z.infer<typeof inputSchema>
/** The existing native task owner checks original account/device/epoch and task ACL. */
export type TaskInputRulesAuthority = {
  dataDir: string
  source: CruxWorkSource
  assertCurrent(): void | Promise<void>
}
export type TaskInputRulesAuthorityCapture = (input: TaskInputRulesInput) => Promise<TaskInputRulesAuthority>
export type FixedTaskRule = { path: string; version: GovernanceVersion; body: string | null; required: boolean }
export type TaskInputRules = { rules: FixedTaskRule[]; manifest: TeamTaskRulesManifest }
export type FixedExecutionRules = { view: ExecutionInputView; node: Extract<ExecutionInputView['input']['definition']['nodes'][number], { kind: 'agent' }>;
  rules: Array<{ resource: ExecutionInputResource; body: string | null; status: 'available' | 'withdrawn' | 'unavailable' }>; assertCurrent(): Promise<void> }

/** Authenticated fixed sources have no native root/taskDir/JSONL prerequisite. */
export async function readExecutionInputRules(source: ExecutionInputSource, nodeId: string): Promise<FixedExecutionRules> {
  const view = executionInputViewSchema.parse(await source.read()), input = view.input
  if (view.purpose !== 'use' || hash(executionInputDigestText(input)) !== input.digest
    || hash(taskInputCanonical(input.definition)) !== input.workflow.digest
    || taskInputCanonical(view.currentBundle) !== taskInputCanonical(input.inputBundle)) throw new Error('执行依据已变化，请从原任务核对本轮采用的版本。')
  const node = input.definition.nodes.find(item => item.id === nodeId)
  if (!node || node.kind !== 'agent') throw new Error('Only a declared Agent node can compose model context')
  const resources = input.resources.filter(item => item.selection.nodeId === nodeId).sort((a, b) => a.selection.order - b.selection.order)
  if (resources.length > 24 || !resources.length || new Set(resources.map(item => taskInputCanonical(item.selection.source))).size !== resources.length) throw new Error(`节点「${node.name}」的材料为空、重复或超过 24 项。`)
  const agent = input.agents.find(item => item.roleId === node.roleId)
  if (!agent || !resources.some(item => item.selection.required && item.selection.source.kind === 'agent-instructions' && item.selection.source.roleId === node.roleId)) throw new Error('Captured Agent instructions are required for this node')
  for (const resource of resources) {
    const selected = resource.selection.source
    if ((selected.kind === 'agent-instructions' || selected.kind === 'skill') && selected.roleId !== node.roleId) {
      throw new Error(`「${resource.title}」属于其他岗位，请核对节点「${node.name}」。`)
    }
  }
  for (const skill of agent.skills) if (!resources.some(item => item.selection.required && item.selection.source.kind === 'skill' && item.selection.source.skillId === skill.skillId)) throw new Error(`节点「${node.name}」缺少绑定技能「${skill.name}」。`)
  const rules = await Promise.all(resources.map(async resource => {
    const selection = resource.selection
    if (selection.phaseId !== node.phaseId || selection.stage !== node.stage) throw new Error('Selection stage differs from its fixed node')
    const statuses = view.resources.filter(item => item.selectionId === selection.id)
    if (statuses.length !== 1) throw new Error('Fixed input has an ambiguous source availability receipt')
    const result = executionInputResourceViewSchema.parse(await source.readResource(selection.id))
    if (result.inputDigest !== input.digest || taskInputCanonical(result.resource) !== taskInputCanonical(resource) || result.status !== statuses[0].status) throw new Error('Fixed source changed while assembling the node')
    if (selection.required && (result.status !== 'available' || result.text === null || selection.delivery !== 'full')) throw new Error(`必需材料「${resource.title}」${result.status === 'withdrawn' ? '已撤回' : '缺少完整正文'}，请核对本轮采用的版本。`)
    if (result.text !== null && (Buffer.byteLength(result.text, 'utf8') !== resource.byteLength || Buffer.from(result.text).toString('utf8') !== result.text || hash(result.text) !== resource.bodyDigest)) throw new Error(`「${resource.title}」的实际正文与固定摘要不一致。`)
    const selectedSource = selection.source
    const captured = selectedSource.kind === 'agent-instructions' ? agent.instructions : selectedSource.kind === 'skill' ? agent.skills.find(item => item.skillId === selectedSource.skillId) : undefined
    if ((selection.source.kind === 'skill' || selection.source.kind === 'agent-instructions') && (!captured || captured.bodyDigest !== resource.bodyDigest || captured.byteLength !== resource.byteLength)) throw new Error('Agent/skill source differs from the original captured bytes')
    return { resource, body: result.status === 'available' ? result.text : null, status: result.status }
  }))
  const instructions = rules.find(rule => rule.resource.selection.source.kind === 'agent-instructions')?.body
  const skills = agent.skills.map(({ skillId, name, description }) => {
    const content = rules.find(({ resource: { selection: { source } } }) => source.kind === 'skill' && source.skillId === skillId)?.body
    if (!content?.trim()) throw new Error(`岗位技能「${name}」缺少正文。`)
    return { skillId, name, description, content }
  })
  if (instructions == null || hash(executionInputAgentDigestText({ agentId: agent.agentId, instructions, skills })) !== agent.digest) {
    throw new Error(`节点「${node.name}」的岗位指令或技能与固定版本不一致。`)
  }
  const original = taskInputCanonical(view)
  const assertCurrent = async (): Promise<void> => {
    const current = executionInputViewSchema.parse(await source.read())
    if (taskInputCanonical(current) !== original || taskInputCanonical(view) !== original) throw new Error('原执行的材料版本或读取权限已变化，请重新核对。')
  }
  await assertCurrent()
  return { view, node, rules, assertCurrent }
}
let authorityCapture: TaskInputRulesAuthorityCapture | undefined

/** Installed by the daemon's task owner, never by a renderer or a selected GUI root. */
export function installTaskInputRulesAuthority(capture: TaskInputRulesAuthorityCapture): () => void {
  if (authorityCapture) throw new Error('Fixed team rule context already has a native task owner')
  authorityCapture = capture
  return () => { if (authorityCapture === capture) authorityCapture = undefined }
}

const hash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
function filePath(root: string, path: string): string {
  const authorized = resolveAuthorizedDocumentPath(root, path)
  if (!authorized.ok || !authorized.exists || nativeRootKey(authorized.canonicalPath) !== nativeRootKey(resolve(root, path))) throw new Error(`固定团队输入路径缺失、越界或被重定向：${path}`)
  return authorized.canonicalPath
}

/** Exact bytes, bounded descriptor reads and before/after identity checks; no BOM normalization. */
function readFixedFile(root: string, path: string, limit: number, expected?: { bodyDigest: string; byteLength: number }): { body: string | null; digest: string; bytes: number } {
  const physical = filePath(root, path)
  const descriptor = openSync(physical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const before = fstatSync(descriptor)
    if (!before.isFile() || before.nlink !== 1 || before.size > limit || expected && before.size !== expected.byteLength) throw new Error(`固定团队输入不是普通文件或长度超限：${path}`)
    const checksum = createHash('sha256'), chunk = Buffer.alloc(Math.min(before.size + 1, 32 * 1024))
    const retained: Buffer[] = []
    let bytes = 0
    for (;;) {
      const read = readSync(descriptor, chunk, 0, Math.min(chunk.length, limit - bytes + 1), null)
      if (!read) break
      bytes += read
      if (bytes > limit || bytes > before.size) throw new Error(`固定团队输入在读取期间变长：${path}`)
      checksum.update(chunk.subarray(0, read))
      if (before.size <= MAX_TASK_RULE_BYTES || !expected) retained.push(Buffer.from(chunk.subarray(0, read)))
    }
    const after = fstatSync(descriptor), current = statSync(filePath(root, path))
    for (const info of [after, current]) {
      if (info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size || info.mtimeMs !== before.mtimeMs || info.ctimeMs !== before.ctimeMs || info.nlink !== 1 || bytes !== before.size) throw new Error(`固定团队输入在读取期间被替换或修改：${path}`)
    }
    const digest = checksum.digest('hex')
    if (expected && digest !== expected.bodyDigest) throw new Error(`固定团队输入正文与已采用版本不一致：${path}`)
    const body = before.size <= MAX_TASK_RULE_BYTES || !expected ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(retained)) : null
    return { body, digest, bytes }
  } finally { closeSync(descriptor) }
}

const diskTaskSchema = z.object({ id: z.string().min(1), status: z.string(), meta: z.record(z.string(), z.unknown()).default({}) }).passthrough()
function taskRecord(root: string, taskDir: string): z.infer<typeof diskTaskSchema> { return diskTaskSchema.parse(JSON.parse(readFixedFile(root, `.trellis/tasks/${taskDir}/task.json`, 1024 * 1024).body ?? '')) }

/** A taskDir is a locator, not a team-context grant for ordinary new conversations. */
export function assertNoUnownedTeamTaskRules(root: string, taskDir?: string): void {
  if (!taskDir) return
  const path = resolveAuthorizedDocumentPath(root, `.trellis/tasks/${taskDir}/task.json`)
  if (!path.ok) throw new Error('任务规则目录越界')
  if (!path.exists) return
  const task = taskRecord(root, taskDir)
  const taskSource = taskSourceMetadata(task.meta)
  if (task.meta.panel_task_authority === 'team' || typeof taskSource.workspaceKey === 'string' && taskSource.workspaceKey !== 'local') throw new Error('团队任务规则必须通过原任务的本机执行入口授权，不能仅凭任务目录新建会话')
}

function assertTaskIdentity(root: string, taskDir: string, record: CruxWorkRecord, teamTask: TeamTaskRulesContext): void {
  const task = taskRecord(root, taskDir), meta = task.meta
  const taskSource = taskSourceMetadata(meta)
  if (record.identityVersion !== 2 || !record.taskCreatedAt || !record.localTaskId || record.stage !== 'ready'
    || nativeRootKey(record.projectRoot) !== nativeRootKey(root) || record.relativeDir !== `.trellis/tasks/${taskDir}`
    || record.sourceTaskId !== teamTask.taskId || record.spaceId !== teamTask.spaceId || record.sourceRevision !== teamTask.inputVersion
    || task.id !== record.localTaskId || ['completed', 'done', 'cancelled'].includes(task.status)
    || meta.panel_operation_id !== record.commandId || taskSource.workspaceKey !== record.workspaceKey
    || taskSource.spaceId !== record.spaceId || taskSource.taskId !== record.sourceTaskId
    || taskSource.ownerIdentity !== record.ownerIdentity || taskSource.taskCreatedAt !== record.taskCreatedAt
    || taskSource.sourceRevision !== teamTask.inputVersion
    || record.generation !== undefined && taskSource.generation !== String(record.generation)) throw new Error('原任务的创建身份、固定输入或本机开发尝试已变化；请从团队任务核对并显式准备新会话')
}

function assertGovernance(rules: GovernanceVersion[], template: GovernanceVersion | null): void {
  if (template && template.settings.kind !== 'workflow-template' || rules.some(rule => rule.settings.kind !== 'rule') || new Set([...rules, ...(template ? [template] : [])].map(rule => rule.packageId)).size !== rules.length + (template ? 1 : 0)) throw new Error('固定团队规则与模板的种类或包身份不一致')
  for (const rule of rules) {
    const settings = rule.settings
    if (settings.kind !== 'rule' || settings.obligation !== 'required' || !settings.conflictKey) continue
    if (rules.some(other => other.packageId !== rule.packageId && other.settings.kind === 'rule' && other.settings.obligation === 'required'
      && other.settings.conflictKey === settings.conflictKey && other.settings.priority === settings.priority && other.bodyDigest !== rule.bodyDigest)) throw new Error(`必需团队规则存在同优先级冲突：${rule.title}。请规则负责人缩减或调整已选范围后重新采用`)
  }
}

/** Read only the original fixed projection after native authority and private binding agree. */
export async function readTaskInputRules(raw: TaskInputRulesInput): Promise<TaskInputRules> {
  const input = inputSchema.parse(raw), capture = authorityCapture
  if (!capture) throw new Error('原任务规则授权尚未由本机执行所有者安装，不能沿用旧会话或目录推断权限')
  const root = validateCruxProject(input.projectRoot, true)
  const authority = await capture(input), source = authority.source
  if (source.taskId !== input.teamTask.taskId || source.spaceId !== input.teamTask.spaceId
    || input.teamTask.workcopyTaskKey !== undefined && taskDevelopmentKey(source) !== input.teamTask.workcopyTaskKey) throw new Error('团队规则授权不属于原任务、账号或创建身份')
  const bindings = new CruxWorkBindings(authority.dataDir), stored = bindings.read(source)
  if (!stored) throw new Error('当前账号没有原任务的私有本机绑定，不能从共享目录借用其他成员的规则授权')
  const record = stored.value
  assertTaskIdentity(root, input.taskDir, record, input.teamTask)
  const sourcePath = `.trellis/tasks/${input.taskDir}/references/source-materials.json`
  const fixed = readFixedFile(root, sourcePath, MAX_INPUT_BYTES)
  if (fixed.digest !== input.teamTask.inputVersion || fixed.digest !== hash(JSON.stringify(record.material))) throw new Error('source-materials.json 实际字节摘要与原任务固定输入不一致；请核对并显式重新准备，未采用新正文')
  const material = cruxWorkMaterialSchema.parse(JSON.parse(fixed.body ?? ''))
  if (JSON.stringify(material) !== JSON.stringify(record.material)) throw new Error('固定输入与本机私有材料记录不一致')
  const governance = material.governance
  assertGovernance(governance?.rules ?? [], governance?.template ?? null)
  const references = [...governance?.rules ?? [], ...(governance?.template ? [governance.template] : [])]
  if (references.reduce((bytes, ref) => bytes + ref.byteLength, 0) > MAX_GOVERNANCE_BYTES) throw new Error('固定团队规则正文超过 8 MiB 本机包上限，请缩减选用范围')
  const rules: FixedTaskRule[] = references.map(version => {
    const path = `.trellis/tasks/${input.taskDir}/${cruxGovernanceInputPath(version.settings.kind, version.packageId, version.versionId)}`
    const required = version.settings.kind === 'workflow-template' || version.settings.obligation === 'required'
    if (required && version.byteLength > MAX_TASK_RULE_BYTES) throw new Error(`必需规则「${version.title}」超过 128 KiB 读取上限，请缩减选用范围后重新采用，不能以索引代替完整提供`)
    const file = readFixedFile(root, path, 1024 * 1024, version)
    return { path, version, body: file.body, required }
  })
  await authority.assertCurrent()
  if (authorityCapture !== capture) throw new Error('原任务规则授权所有者已释放或切换')
  const current = bindings.read(source)
  if (!current || current.revision !== stored.revision || current.storagePath !== stored.storagePath) throw new Error('读取规则期间原任务私有绑定已变化，未提供新上下文')
  assertTaskIdentity(validateCruxProject(input.projectRoot, true), input.taskDir, current.value, input.teamTask)
  if (readFixedFile(root, sourcePath, MAX_INPUT_BYTES).digest !== fixed.digest) throw new Error('读取规则期间固定输入已被修改')
  return { rules, manifest: {
    ...input.teamTask, taskDir: input.taskDir, taskCreatedAt: source.taskCreatedAt,
    operationId: record.commandId, localTaskId: record.localTaskId ?? '',
    ...(governance ? { bundle: { id: governance.bundleId, revision: governance.revision, digest: governance.digest } } : {}),
    selected: rules.map(rule => ({ path: rule.path, version: rule.version, status: 'omitted', reason: 'source-limit' }))
  } }
}

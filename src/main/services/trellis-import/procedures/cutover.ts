import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { NativeContentPin } from '@main/services/team-platform/content-transport'
import type { MigrationBatch, MigrationJournal } from '@main/services/trellis-import/lib/journal'
import { ProjectImportError } from '@main/services/trellis-import/types'
import { cutoverDigest } from '@main/services/workflow-cutover/transport'
import { nativeWorkflowCutoverProposalSchema, nativeWorkflowCutoverPreviewSchema, type NativeWorkflowCutoverRequest } from '@shared/native-workflow-cutover'
import type { TeamContentRequest } from '@shared/team-content-transport'
import { cutoverRecordSchema, type CutoverManifest } from '@shared/team-cutover'
import { taskInputReadSchema } from '@shared/team-task-inputs'
import type { MigrationRequest } from '@shared/trellis-migration'
import type { ReviewedSources } from './review'

export type NativeCutover = (root: string, request: NativeWorkflowCutoverRequest) => Promise<unknown>
const observation = z.object({
  operationId: z.uuid(), previewDigest: z.string(), local: z.enum(['uninstalled', 'installed', 'rolled-back']),
  server: cutoverRecordSchema.nullable(), observedServer: cutoverRecordSchema.nullable().optional(),
  target: z.enum(['activate', 'suspend', 'rollback']),
  installation: z.object({ phase: z.string(), localVerified: z.boolean(), files: z.array(z.object({ relativePath: z.string(), phase: z.string() })) }).optional()
})

export async function reviewCutover(root: string, request: TeamContentRequest, pin: NativeContentPin,
  journal: MigrationJournal, batch: MigrationBatch, sources: ReviewedSources, invoke: NativeCutover): Promise<void> {
  if (!batch.namespaceId || batch.phase !== 'imported' || batch.issues.length || !batch.mappings.length) {
    throw new ProjectImportError('CUTOVER_IMPORT_INCOMPLETE', '请先完成所有原任务映射并核对导入冲突。')
  }
  if (batch.mappings.length > 64) throw new ProjectImportError('CUTOVER_LIMIT', '当前编辑器接入最多支持同一工程的 64 项任务。已导入的历史任务可继续查看，整份工程沿用原入口。')
  const unsupported = sources.rows.filter(item => !item.supported)
  if (unsupported.length) {
    const names = new Map(journal.capture(batch).manifest.assets.map(asset => [asset.itemKey, asset.relativePath]))
    const examples = unsupported.slice(0, 5).map(item => names.get(item.itemKey) ?? item.action)
    throw new ProjectImportError('CUTOVER_BLOCKED', `有 ${unsupported.length} 个入口或配置待核对，原入口继续生效。${examples.join('、')}`)
  }
  if (!batch.proposal) {
    const tasks: CutoverManifest['tasks'] = []
    for (const mapping of batch.mappings) {
      const { task } = mapping
      const query = new URLSearchParams({ spaceId: task.spaceId, taskCreatedAt: task.taskCreatedAt })
      const input = await request(`/api/projects/${pin.projectId}/crux/tasks/${encodeURIComponent(task.taskId)}/inputs?${query}`, taskInputReadSchema)
      if (input.projectId !== task.projectId || input.instanceId !== pin.instanceId || input.epoch !== pin.epoch ||
        input.taskCreatedAt !== task.taskCreatedAt || input.taskId !== task.taskId || input.spaceId !== task.spaceId ||
        !input.current || input.admission.status !== 'ready') {
        throw new ProjectImportError('CUTOVER_INPUT_CONFLICT', `请先在「${mapping.sourceTaskKey}」确认并采用任务依据。`)
      }
      const { bundleId, revision, digest } = input.current
      tasks.push({ ...mapping, inputBundle: { bundleId, revision, digest } })
    }
    const { instanceId, projectId } = pin
    const workcopyDigest = batch.scope
    const query = new URLSearchParams({ instanceId, namespaceId: batch.namespaceId })
    const current = await request(`/api/projects/${projectId}/cutovers/workcopies/${workcopyDigest}?${query}`, cutoverRecordSchema.nullable())
    if (current && (current.state !== 'rolled-back' || current.scope.projectId !== projectId || current.scope.instanceId !== instanceId ||
      current.scope.namespaceId !== batch.namespaceId || current.scope.workcopyDigest !== workcopyDigest)) {
      throw new ProjectImportError('CUTOVER_STATE_CONFLICT', '当前工程还有一项切换记录，请先回到原记录核对。')
    }
    batch.proposal = {
      operation: 'propose', pin,
      command: { contractVersion: 1, action: 'stage', commandId: randomUUID(), operationId: randomUUID(), projectId,
        namespaceId: batch.namespaceId, instanceId, workcopyDigest, expectedRevision: current?.revision ?? 0,
        expectedEpoch: pin.epoch, expectedActorId: pin.actorId, expectedDeviceId: pin.deviceId },
      manifest: { importId: batch.importId, importManifestDigest: batch.manifestDigest, tasks, conversions: sources.changes }
    }
    journal.save(batch)
  }
  const proposed = nativeWorkflowCutoverProposalSchema.parse(await invoke(root, batch.proposal))
  if (!proposed.ready || proposed.blockers.length) throw new ProjectImportError('CUTOVER_BLOCKED', proposed.blockers.slice(0, 8).join(' / '))
  const preview = nativeWorkflowCutoverPreviewSchema.parse(await invoke(root, proposed.preview))
  if (preview.operationId !== batch.proposal.command.operationId || !preview.ready || preview.blockers.length) {
    throw new ProjectImportError('CUTOVER_BLOCKED', preview.blockers.slice(0, 8).join(' / ') || '原工程切换预览已改变。')
  }
  batch.files = preview.manifest.files
  batch.previewDigest = preview.previewDigest
  batch.phase = 'reviewed'
  journal.save(batch)
}

export async function controlCutover(root: string, journal: MigrationJournal, batch: MigrationBatch,
  input: Extract<MigrationRequest, { operationId: string }>, invoke: NativeCutover): Promise<void> {
  const { operationId, action } = input
  if (!batch.previewDigest || batch.proposal?.command.operationId !== operationId) throw new ProjectImportError('CUTOVER_SCOPE_CONFLICT', '请回到原切换记录。')
  if (action === 'apply') {
    if (input.previewDigest !== batch.previewDigest || batch.phase !== 'reviewed') throw new ProjectImportError('STALE_PREVIEW', '请重新核对原工程切换预览。')
    batch.phase = 'applying'
  } else if (action === 'rollback') {
    if (!['reviewed', 'applying', 'active', 'rolling-back'].includes(batch.phase)) throw new ProjectImportError('CUTOVER_STATE_CONFLICT', '当前没有需要回退的安装。')
    batch.phase = 'rolling-back'
  } else if (action === 'recover' && !['applying', 'rolling-back'].includes(batch.phase)) {
    throw new ProjectImportError('CUTOVER_STATE_CONFLICT', '恢复只能接续已确认的原操作。')
  }
  if (action !== 'inspect') journal.save(batch)
  const command: NativeWorkflowCutoverRequest = action === 'apply'
    ? { operation: 'apply', operationId, previewDigest: batch.previewDigest }
    : action === 'recover' && batch.phase === 'rolling-back'
      ? { operation: 'recover', operationId, target: 'rollback' }
      : { operation: action, operationId }
  const result = observation.parse(await invoke(root, command))
  if (result.operationId !== operationId || result.previewDigest !== batch.previewDigest) throw new ProjectImportError('CUTOVER_SCOPE_CONFLICT', '原工程回执身份不匹配。')
  const server = result.observedServer === undefined ? result.server : result.observedServer
  const { pin } = batch.proposal
  if (server && (server.operationId !== operationId || server.scope.workcopyDigest !== batch.scope || server.scope.namespaceId !== batch.namespaceId ||
    server.scope.projectId !== pin.projectId || server.scope.instanceId !== pin.instanceId || server.actorId !== pin.actorId ||
    server.deviceId !== pin.deviceId || server.epoch !== pin.epoch || server.manifest.importId !== batch.importId ||
    server.manifest.importManifestDigest !== batch.manifestDigest || cutoverDigest(server.manifest) !== server.manifestDigest)) {
    throw new ProjectImportError('CUTOVER_SCOPE_CONFLICT', '服务确认的工程与原记录不一致。')
  }
  const consistent = cutoverDigest(server) === cutoverDigest(result.server)
  batch.issues = result.installation?.files.filter(item => ['unknown', 'conflict'].includes(item.phase))
    .map(item => `${item.relativePath} · 文件归属或内容已变化，已保留现场`) ?? []
  if (!consistent) batch.issues.push('服务记录与本机回执有差异，请核对并恢复原操作。')
  if (result.target === 'rollback') batch.phase = 'rolling-back'
  if (consistent && server?.state === 'active' && result.target === 'activate' && result.local === 'installed' &&
    (!result.installation || result.installation.localVerified) && batch.phase !== 'rolling-back') batch.phase = 'active'
  else if (batch.phase === 'active') batch.phase = 'applying'
  if (consistent && result.target === 'rollback' && result.local === 'rolled-back' &&
    (!server || server.state === 'rolled-back' && (!result.installation || result.installation.phase === 'rolled-back'))) batch.phase = 'rolled-back'
  journal.save(batch)
}

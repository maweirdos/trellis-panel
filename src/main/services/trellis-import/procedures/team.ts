import { randomUUID } from 'node:crypto'
import { importCommandSchema, importNamespaceSchema, importReceiptSchema, importTaskMappingSchema, type ImportCommand, type ImportReceipt, type ImportTaskSource } from '../../../../shared/team-import'
import { teamCommandReplySchema, teamPageSchema, TEAM_MAX_REQUEST_BYTES } from '../../../../shared/team-platform'
import { cruxChangePageSchema } from '../../../../shared/crux-task-sync'
import { teamTaskIdentity } from '../../../../shared/team-task-execution'
import type { TeamContentRequest } from '../../../../shared/team-content-transport'
import type { CruxSpace } from '../../../../shared/crux'
import type { MigrationView } from '../../../../shared/trellis-migration'
import type { NativeContentPin } from '../../team-platform/content-transport'
import type { MigrationBatch, MigrationJournal } from '../lib/journal'
import { ProjectImportError } from '../types'

const replySchema = teamCommandReplySchema(importReceiptSchema)
const mismatch = (): never => { throw new ProjectImportError('IMPORT_RECEIPT_MISMATCH', '原导入回执与所选来源、任务或账号不一致。') }

export async function teamAliases(request: TeamContentRequest, pin: NativeContentPin, space: CruxSpace,
  namespaceId: string, tasks: ImportTaskSource[]): Promise<MigrationView['aliases']> {
  const aliases: MigrationView['aliases'] = []
  const sources = new Map(tasks.map(task => [task.sourceTaskKey, task]))
  let cursor: string | undefined
  for (let index = 0; index < 100; index++) {
    const query = new URLSearchParams({ namespaceId, limit: '50', ...(cursor ? { cursor } : {}) })
    const page = await request(`/api/projects/${pin.projectId}/imports/mappings?${query}`, teamPageSchema(importTaskMappingSchema))
    for (const mapping of page.items) {
      if (mapping.namespaceId !== namespaceId || mapping.task.projectId !== pin.projectId ||
        mapping.task.instanceId !== pin.instanceId || mapping.task.spaceId !== space.id) mismatch()
      const source = sources.get(mapping.sourceTaskKey)
      if (source && !mapping.locations.includes(source.location)) {
        aliases.push({ sourceTaskKey: source.sourceTaskKey, title: source.title, from: mapping.locations.at(-1)!, to: source.location })
      }
    }
    if (!page.hasMore) return aliases
    if (!page.nextCursor || page.nextCursor === cursor) return mismatch()
    cursor = page.nextCursor
  }
  throw new ProjectImportError('IMPORT_LIMIT', '原来源的任务映射过多，请核对来源。')
}

export async function sourceNamespaces(request: TeamContentRequest, projectId: string, space: CruxSpace): Promise<MigrationView['namespaces']> {
  const result: MigrationView['namespaces'] = []
  let cursor: string | undefined
  for (let index = 0; index < 50; index++) {
    const query = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) })
    const page = await request(`/api/projects/${projectId}/imports/namespaces?${query}`, teamPageSchema(importNamespaceSchema))
    for (const source of page.items) {
      if (source.projectId !== projectId) mismatch()
      if (source.spaceId === space.id && source.spaceCreatedAt === space.createdAt) result.push({ id: source.namespaceId, label: source.label })
    }
    if (!page.hasMore) return result
    if (!page.nextCursor || cursor === page.nextCursor) return mismatch()
    cursor = page.nextCursor
  }
  throw new ProjectImportError('IMPORT_LIMIT', '来源数量超出读取范围，请缩小目标范围。')
}

function confirm(command: ImportCommand, receipt: ImportReceipt): void {
  if (receipt.commandId !== command.commandId || receipt.projectId !== command.projectId ||
    receipt.actorId !== command.expectedActorId || receipt.deviceId !== command.expectedDeviceId) mismatch()
  if (command.action === 'enroll') {
    if (!receipt.namespace || receipt.namespace.namespaceId !== receipt.namespaceId || receipt.namespace.enrollmentKey !== command.enrollmentKey ||
      receipt.namespace.spaceId !== command.spaceId || receipt.namespace.spaceCreatedAt !== command.spaceCreatedAt) mismatch()
    return
  }
  if (receipt.namespaceId !== command.namespaceId || receipt.importId !== command.importId) mismatch()
  if (command.action === 'map-task' && (!receipt.mapping || receipt.mapping.sourceTaskKey !== command.sourceTaskKey ||
    receipt.mapping.namespaceId !== command.namespaceId || command.decision.kind === 'link' &&
      teamTaskIdentity(receipt.mapping.task) !== teamTaskIdentity(command.decision.task))) mismatch()
  if (command.action === 'snapshot' && (receipt.itemKey !== command.itemKey || receipt.candidate?.itemKey !== command.itemKey)) mismatch()
}

/** Run the original batch in order. One interrupted command is reconciled by
 * its full saved payload before an explicit continuation may resend it. */
export async function importToTeam(request: TeamContentRequest, pin: NativeContentPin, space: CruxSpace,
  journal: MigrationJournal, batch: MigrationBatch, check: () => Promise<void>): Promise<void> {
  const { manifest, bodies } = journal.capture(batch)
  const { projectId, instanceId, epoch, actorId, deviceId } = pin
  const base = `/api/projects/${projectId}`
  const envelope = { contractVersion: 1 as const, instanceId, projectId, expectedEpoch: epoch, expectedActorId: actorId, expectedDeviceId: deviceId }
  const next = async (): Promise<ImportCommand> => {
    const common = { ...envelope, commandId: randomUUID() }
    if (batch.completed === 0) return { ...common, action: 'enroll', enrollmentKey: batch.enrollmentKey, spaceId: space.id,
      spaceCreatedAt: space.createdAt, label: `历史任务 · ${space.name.slice(0, 100)} · ${batch.enrollmentKey.slice(0, 8)}` }
    const namespaceId = batch.namespaceId
    if (!namespaceId) return mismatch()
    const target = { ...common, namespaceId, importId: batch.importId }
    if (batch.completed === 1) return { ...target, action: 'begin', manifest, manifestDigest: batch.manifestDigest }
    const source = manifest.tasks[batch.completed - 2]
    if (source) {
      const head = await request(`${base}/crux/changes`, cruxChangePageSchema)
      if (head.projectId !== projectId || head.instanceId !== instanceId || head.epoch !== epoch || head.deviceId !== deviceId || head.actorId !== actorId) return mismatch()
      const link = batch.links.find(entry => entry.sourceTaskKey === source.sourceTaskKey)
      return { ...target, action: 'map-task', sourceTaskKey: source.sourceTaskKey, expectedWorkspaceRevision: head.revision,
        aliasFrom: link?.aliasFrom ?? null, decision: link?.task ? { kind: 'link', task: link.task } : { kind: 'create' } }
    }
    const item = bodies[batch.completed - 2 - manifest.tasks.length]
    if (!item) return mismatch()
    return { ...target, action: 'snapshot', ...item }
  }
  if (!batch.completed && batch.namespaceId) {
    const sources = await sourceNamespaces(request, projectId, space)
    if (!sources.some(item => item.id === batch.namespaceId)) mismatch()
    batch.completed = 1
    journal.save(batch)
  }
  while (batch.completed < batch.total) {
    await check()
    const recovering = Boolean(batch.pending)
    const command = importCommandSchema.parse(batch.pending ?? await next())
    if (command.expectedActorId !== actorId || command.expectedDeviceId !== deviceId || command.instanceId !== instanceId ||
      command.expectedEpoch !== epoch || command.projectId !== projectId || command.action !== 'enroll' &&
      (command.namespaceId !== batch.namespaceId || command.importId !== batch.importId)) mismatch()
    if (Buffer.byteLength(JSON.stringify(command)) > TEAM_MAX_REQUEST_BYTES - 4096) {
      throw new ProjectImportError('IMPORT_LIMIT', '本批材料超出服务请求限额，请分批选择。')
    }
    if (!recovering) { batch.pending = command; journal.save(batch) }
    const original = recovering ? await request(`${base}/imports/reconcile`, replySchema.nullable(), command) : null
    if (recovering && !original && command.action === 'map-task') {
      const head = await request(`${base}/crux/changes`, cruxChangePageSchema)
      if (head.actorId !== actorId || head.deviceId !== deviceId || head.projectId !== projectId || head.instanceId !== instanceId || head.epoch !== epoch) mismatch()
      // The old revision can no longer create a task. An overlapping original
      // mapping is still unique by namespace and source key.
      if (head.revision > command.expectedWorkspaceRevision) {
        batch.superseded ??= []
        batch.superseded.push(command)
        delete batch.pending
        journal.save(batch)
        continue
      }
    }
    const reply = original ?? await request(`${base}/imports/commands`, replySchema, command)
    await check()
    if (reply.commandId !== command.commandId) mismatch()
    const receipt = reply.result
    confirm(command, receipt)
    if (receipt.mapping) {
      const { sourceTaskKey, task } = receipt.mapping
      if (task.projectId !== projectId || task.instanceId !== instanceId || task.spaceId !== space.id) mismatch()
      batch.mappings.push({ sourceTaskKey, task })
    }
    if (receipt.candidate) {
      const { candidateId, itemKey, asset, namespaceId } = receipt.candidate
      const selected = manifest.assets.find(item => item.itemKey === itemKey)
      if (command.action !== 'snapshot' || !selected || selected.bodyDigest !== asset.bodyDigest ||
        selected.sourceDigest !== asset.sourceDigest || namespaceId !== batch.namespaceId) mismatch()
      batch.candidates ??= []
      batch.candidates.push({ itemKey, candidateId })
    }
    const name = receipt.candidate?.asset.relativePath ?? receipt.mapping?.sourceTaskKey ?? space.name
    if (receipt.conflicts.length) batch.issues.push(`${name} · ${receipt.conflicts.map(code => conflictLabels.get(code) ?? code).join(' / ')}`)
    batch.namespaceId = receipt.namespaceId
    batch.completed++
    delete batch.pending
    if (batch.completed === batch.total) batch.phase = 'imported'
    journal.save(batch)
  }
}

const conflictLabels = new Map([
  ['AUTHOR_UNMAPPED', '历史作者尚未关联团队账号'],
  ['SOURCE_CHANGED', '来源与上一版有差异，请比较原文'],
  ['TEAM_HEAD_PRESENT', '任务已有团队文档，请核对现行版本'],
  ['TEAM_HEAD_CHANGED', '团队任务或材料已变更'],
  ['DOCUMENT_PURPOSE_CONFLICT', '请核对文档用途和已存在的需求'],
  ['NAME_COLLISION', '空间已有同名任务，请核对关联']
])

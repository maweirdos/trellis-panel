import { z } from 'zod'
import { digestOf } from '@main/services/crux/personal/storage'
import { mutatePersonalWorkspace } from '@main/services/crux/store'
import type { MigrationBatch, MigrationJournal } from '@main/services/trellis-import/lib/journal'
import { ProjectImportError } from '@main/services/trellis-import/types'
import { cutoverDigest } from '@main/services/workflow-cutover/transport'
import type { CruxSnapshot, CruxSpace, CruxTaskSharedMaterial } from '@shared/crux'
import { assertCruxSpaceMutation } from '@shared/crux-domain/commands'
import { createTaskMutation } from '@shared/crux-domain/core'
import type { ImportCapture, ImportTaskSource } from '@shared/team-import'
import { teamTaskRefSchema } from '@shared/team-task-execution'
import type { MigrationView } from '@shared/trellis-migration'
import { personalImportMappingSchema as mappingSchema } from '@shared/trellis-task-history'

type PersonalSnapshot = CruxSnapshot & { trellisMappings?: z.infer<typeof mappingSchema>[] }

export function personalAliases(snapshot: PersonalSnapshot, scope: string, tasks: ImportTaskSource[]): MigrationView['aliases'] {
  const locations = new Map(z.array(mappingSchema).parse(snapshot.trellisMappings ?? []).map(item => [item.source, item.location]))
  return tasks.flatMap(({ sourceTaskKey, location, title }) => {
    const from = locations.get(cutoverDigest([scope, sourceTaskKey]))
    return from && from !== location ? [{ sourceTaskKey, title, from, to: location }] : []
  })
}

function materialId(parts: string[]): string {
  const hex = cutoverDigest(parts)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function taskDocuments(capture: ImportCapture, scope: string): Map<string, CruxTaskSharedMaterial[]> {
  const bodies = new Map(capture.bodies.map(body => [body.itemKey, body.text]))
  const locations = new Map(capture.manifest.tasks.map(task => [task.sourceTaskKey, task.location]))
  const result = new Map<string, CruxTaskSharedMaterial[]>()
  for (const asset of capture.manifest.assets) {
    if (asset.kind !== 'material' || !asset.sourceTaskKey) continue
    const text = bodies.get(asset.itemKey), location = locations.get(asset.sourceTaskKey)
    if (!location || !asset.relativePath.startsWith(location + '/') || text === undefined || Buffer.byteLength(text) !== asset.bodyByteLength ||
      asset.byteLength !== asset.bodyByteLength || asset.bodyDigest !== asset.sourceDigest || digestOf(text) !== asset.bodyDigest) {
      throw new ProjectImportError('IMPORT_DIGEST_CONFLICT', `「${asset.relativePath}」与原文不一致，请重新选择工程核对。`)
    }
    const documentId = materialId(['trellis', scope, asset.itemKey])
    const documents = result.get(asset.sourceTaskKey) ?? []
    documents.push({
      documentId, versionId: materialId([documentId, asset.bodyDigest]),
      title: asset.relativePath.slice(location.length + 1).slice(-300),
      versionLabel: `Trellis 原文 · ${asset.bodyDigest.slice(0, 8)}`, bodyDigest: asset.bodyDigest, localBody: text
    })
    result.set(asset.sourceTaskKey, documents)
  }
  return result
}

/** The mapping and the local task are committed in one copy-on-write transaction.
 * A crash before the private batch checkpoint can safely repeat that transaction. */
export function importToPersonal(space: CruxSpace, actorId: string, journal: MigrationJournal, batch: MigrationBatch): void {
  const capture = journal.capture(batch)
  const { manifest } = capture
  const documents = taskDocuments(capture, batch.scope)
  const contexts = manifest.assets.filter(asset => asset.kind === 'context')
  const bodies = new Map(capture.bodies.map(body => [body.itemKey, body.text]))
  const issues: string[] = []
  const { result } = mutatePersonalWorkspace(({ snapshot, personal }) => {
    const draft: PersonalSnapshot = snapshot
    if (!draft.spaces.some(item => item.id === space.id && item.createdAt === space.createdAt && item.memberIds.includes(actorId) && !item.archived)) {
      throw new ProjectImportError('IMPORT_SCOPE_CONFLICT', '本机目标空间已改变。')
    }
    if (draft.automations.some(rule => rule.spaceId === space.id && rule.enabled)) {
      throw new ProjectImportError('IMPORT_AUTOMATION_CONFLICT', '请先停用目标空间的自动任务规则。')
    }
    const mappings = z.array(mappingSchema).parse(draft.trellisMappings ?? [])
    const completed: MigrationBatch['mappings'] = []
    for (const source of manifest.tasks) {
      const sourceKey = cutoverDigest([batch.scope, source.sourceTaskKey])
      const previous = mappings.find(item => item.source === sourceKey)
      const { originalId, localStatus, archived, authors } = source
      const context = previous?.history?.context ?? []
      for (const asset of contexts) {
        if (asset.sourceTaskKey !== source.sourceTaskKey) continue
        const text = bodies.get(asset.itemKey)
        if (!text || Buffer.byteLength(text) !== asset.bodyByteLength || digestOf(text) !== asset.bodyDigest || asset.bodyDigest !== asset.sourceDigest) {
          throw new ProjectImportError('IMPORT_DIGEST_CONFLICT', `「${asset.relativePath}」原文校验失败。`)
        }
        if (!context.some(item => item.itemKey === asset.itemKey && item.digest === asset.bodyDigest)) {
          context.push({ itemKey: asset.itemKey, path: asset.relativePath, digest: asset.bodyDigest, text })
        }
      }
      const history = { originalId, localStatus, archived, authors, context }
      if (previous) {
        const alias = batch.links.find(item => item.sourceTaskKey === source.sourceTaskKey)?.aliasFrom
        if ((previous.location !== source.location && previous.location !== alias) || !draft.tasks.some(task => task.id === previous.task.taskId &&
          task.createdAt === previous.task.taskCreatedAt && task.spaceId === space.id)) {
          throw new ProjectImportError('IMPORT_ALIAS_REVIEW_REQUIRED', `请核对已移动的原任务「${source.title}」。`)
        }
        previous.location = source.location
        previous.history = history
        completed.push({ sourceTaskKey: source.sourceTaskKey, task: previous.task })
        continue
      }
      const input = { spaceId: space.id, title: source.title, triagePending: true, creatorId: actorId }
      assertCruxSpaceMutation(draft, 'createTask', input, actorId)
      const taskId = createTaskMutation(input)(draft)
      const task = draft.tasks.find(item => item.id === taskId)
      if (!task) throw new ProjectImportError('IMPORT_TASK_MISSING', '无法核对本机新建任务。')
      const ref = teamTaskRefSchema.parse({ instanceId: personal.instanceId, projectId: personal.projectId, spaceId: space.id, taskId: task.id, taskCreatedAt: task.createdAt })
      completed.push({ sourceTaskKey: source.sourceTaskKey, task: ref })
      mappings.push({ source: sourceKey, task: ref, location: source.location, history })
    }
    // Reuse the same document identity for newly created and previously mapped tasks.
    for (const mapping of completed) {
      const task = draft.tasks.find(item => item.id === mapping.task.taskId)
      if (!task) throw new ProjectImportError('IMPORT_TASK_MISSING', '无法核对原任务。')
      for (const doc of documents.get(mapping.sourceTaskKey) ?? []) {
        const materials = task.sharedMaterials ??= []
        const previous = materials.find(item => item.documentId === doc.documentId && item.versionId === doc.versionId)
        if (previous && (previous.bodyDigest !== doc.bodyDigest || previous.localBody !== doc.localBody)) {
          throw new ProjectImportError('IMPORT_DIGEST_CONFLICT', `「${task.title}」的 ${doc.title} 已改变，请先核对本机材料。`)
        }
        if (!previous && materials.length >= 100) {
          issues.push(`「${task.title}」材料已达 100 份。${doc.title} 可在本批次的「查看导入原文」中打开。`)
          continue
        }
        if (!previous) {
          materials.push(doc)
          task.updatedAt = new Date().toISOString()
        }
        if ((doc.localBody?.length ?? 0) > 4000) {
          issues.push(`「${task.title}」的 ${doc.title} 超过本机执行单份 4000 字符的限制，完整原文可在任务详情的「交接来源」打开。`)
        }
      }
    }
    draft.trellisMappings = mappings
    return completed
  })
  batch.mappings = result
  batch.issues = issues
  batch.completed = batch.total
  batch.phase = 'imported'
  journal.save(batch)
}

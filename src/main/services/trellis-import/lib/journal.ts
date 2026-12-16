import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { importCaptureSchema, importCommandSchema, type ImportCapture } from '../../../../shared/team-import'
import { migrationSelectionSchema, type MigrationSelection, type MigrationStatus } from '../../../../shared/trellis-migration'
import { teamTaskRefSchema } from '../../../../shared/team-task-execution'
import { teamDigestSchema, TEAM_MAX_REQUEST_BYTES } from '../../../../shared/team-platform'
import { nativeWorkflowCutoverProposeRequestSchema } from '../../../../shared/native-workflow-cutover'
import { cutoverFileSchema } from '../../../../shared/team-cutover'
import { writeAtomic } from '../../../platform/files'
import { captureDirectory, captureDirectoryTree, fileDigest, fileStat, publishPrivate, readPrivate, within } from '../../workflow-cutover/files'
import { cutoverDigest } from '../../workflow-cutover/transport'
import { assertRoot } from './files'
import { ProjectImportError, type NativeImportIdentity } from '../types'

const batchSchema = z.object({
  version: z.literal(1), scope: teamDigestSchema, importId: z.uuid(), enrollmentKey: z.uuid(),
  namespaceId: z.uuid().optional(), captureDigest: teamDigestSchema, manifestDigest: teamDigestSchema,
  links: migrationSelectionSchema.shape.links,
  phase: z.enum(['importing', 'imported', 'reviewed', 'applying', 'active', 'rolling-back', 'rolled-back']),
  completed: z.number().int().min(0).max(2002), total: z.number().int().min(1).max(2002),
  mappings: z.array(z.object({ sourceTaskKey: z.string(), task: teamTaskRefSchema }).strict()).max(1000),
  issues: z.array(z.string().max(4096)).max(5000), pending: importCommandSchema.optional(),
  candidates: z.array(z.object({ itemKey: teamDigestSchema, candidateId: z.uuid() }).strict()).max(1000).optional(),
  superseded: z.array(importCommandSchema.options[2]).max(1000).optional(),
  proposal: nativeWorkflowCutoverProposeRequestSchema.optional(), previewDigest: teamDigestSchema.optional(),
  files: z.array(cutoverFileSchema).max(64).optional()
}).strict()
export type MigrationBatch = z.infer<typeof batchSchema>
const MAX_JOURNAL_BYTES = 12 * 1024 * 1024
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024

/** The workspace contains no migration state. Each batch owns immutable selected
 * bytes and a separate atomic checkpoint with at most one outstanding command. */
export class MigrationJournal {
  private readonly directory: string
  readonly scope: string
  constructor(profile: string, private readonly identity: NativeImportIdentity, target: string) {
    this.directory = join(profile, 'trellis-migrations')
    if (within(identity.root, this.directory) || within(this.directory, identity.root)) {
      throw new ProjectImportError('IMPORT_STORAGE_CONFLICT', '迁移记录目录必须位于原工程之外。')
    }
    this.scope = cutoverDigest([identity, target])
  }

  private directoryIdentity() {
    assertRoot(this.identity)
    captureDirectoryTree(this.directory)
    return captureDirectory(this.directory)
  }
  load(): MigrationBatch | undefined {
    if (!fileStat(this.directory)) return
    const bytes = readPrivate(this.directoryIdentity(), this.scope + '.json', MAX_JOURNAL_BYTES).bytes
    if (!bytes) return
    const batch = batchSchema.parse(JSON.parse(bytes.toString('utf8')))
    if (batch.scope !== this.scope || batch.completed > batch.total) throw new ProjectImportError('IMPORT_SCOPE_CONFLICT', '迁移记录与原工程或目标不一致。')
    return batch
  }
  start(capture: ImportCapture, selection: MigrationSelection, shared: boolean): MigrationBatch {
    const previous = this.load()
    if (previous && !['imported', 'rolled-back'].includes(previous.phase)) throw new ProjectImportError('IMPORT_PENDING', '请先处理上次迁移。')
    const importId = randomUUID()
    if (shared && [capture.manifest, ...capture.bodies].some(value => Buffer.byteLength(JSON.stringify(value)) > TEAM_MAX_REQUEST_BYTES - 8192)) {
      throw new ProjectImportError('IMPORT_LIMIT', '清单或原文编码后超过团队服务单次请求限额，请减少选择或在原工程中拆分大文件。')
    }
    const bytes = Buffer.from(JSON.stringify(capture))
    if (bytes.length > MAX_CAPTURE_BYTES) throw new ProjectImportError('IMPORT_CAPTURE_LIMIT', '材料超过保存限额，请缩小选择范围。')
    assertRoot(this.identity)
    captureDirectoryTree(join(this.directory, '..'))
    if (!fileStat(this.directory)) mkdirSync(this.directory, { mode: 0o700 })
    const namespaceId = selection.namespaceId ?? previous?.namespaceId
    const batch: MigrationBatch = {
      version: 1, scope: this.scope, importId, enrollmentKey: previous?.enrollmentKey ?? randomUUID(), namespaceId,
      captureDigest: fileDigest(bytes), manifestDigest: capture.manifestDigest, links: selection.links,
      phase: 'importing', completed: 0, total: shared ? 2 + capture.manifest.tasks.length + capture.manifest.assets.length : 1,
      mappings: [], issues: []
    }
    if (previous?.namespaceId && previous.namespaceId !== namespaceId) throw new ProjectImportError('IMPORT_SCOPE_CONFLICT', '本工程已关联原来源，请继续使用原来源。')
    publishPrivate(this.directoryIdentity(), importId + '.json', bytes)
    this.save(batch)
    return batch
  }
  capture(batch: MigrationBatch): ImportCapture {
    const bytes = readPrivate(this.directoryIdentity(), z.uuid().parse(batch.importId) + '.json', MAX_CAPTURE_BYTES).bytes
    if (!bytes || fileDigest(bytes) !== batch.captureDigest) throw new ProjectImportError('IMPORT_SOURCE_CHANGED', '原迁移批次内容缺失或已改变。')
    const capture = importCaptureSchema.parse(JSON.parse(bytes.toString('utf8')))
    if (cutoverDigest(capture.manifest) !== batch.manifestDigest || capture.manifestDigest !== batch.manifestDigest) {
      throw new ProjectImportError('IMPORT_SOURCE_CHANGED', '原迁移清单摘要不匹配。')
    }
    return capture
  }
  save(batch: MigrationBatch): void {
    const text = JSON.stringify(batchSchema.parse(batch))
    if (batch.scope !== this.scope || Buffer.byteLength(text) > MAX_JOURNAL_BYTES) throw new ProjectImportError('IMPORT_JOURNAL_INVALID', '原迁移状态无法安全保存。')
    this.directoryIdentity()
    writeAtomic(join(this.directory, this.scope + '.json'), text, { retryWindowsRename: true })
  }
  status(batch: MigrationBatch): MigrationStatus {
    const { importId, phase, completed, total, issues, proposal, previewDigest, files } = batch
    const { manifest } = this.capture(batch)
    const titles = new Map(manifest.tasks.map(task => [task.sourceTaskKey, task.title]))
    const tasks = batch.mappings.map(({ sourceTaskKey, task }) => ({
      sourceTaskKey, taskId: task.taskId, taskCreatedAt: task.taskCreatedAt, title: titles.get(sourceTaskKey) ?? sourceTaskKey
    }))
    const candidates = new Set(batch.candidates?.map(item => item.itemKey))
    const documents = manifest.assets.filter(item => !batch.namespaceId || candidates.has(item.itemKey))
      .map(({ itemKey, relativePath }) => ({ itemKey, relativePath }))
    return { importId, phase, completed, total, issues, tasks, documents, namespaceId: batch.namespaceId,
      operationId: previewDigest ? proposal?.command.operationId : undefined, previewDigest, files }
  }
}

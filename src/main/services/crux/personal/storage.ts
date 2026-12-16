import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { CruxSnapshot, CruxTask, CruxTaskSharedMaterial } from '../../../../shared/crux'
import { personalTransferBodySchema } from '../../../../shared/personal-transfer'
import { personalMaterialId } from '../../../../shared/personal-workflow'
import { taskInputCanonical } from '../../../../shared/team-canonical'
import { governancePackageSchema, governanceReceiptSchema, governanceVersionSchema } from '../../../../shared/team-governance'
import { taskInputBundleSchema, taskInputReceiptSchema, type TaskInputBundle } from '../../../../shared/team-task-inputs'
import { teamDigestSchema } from '../../../../shared/team-platform'
import { readBoundedBytes, writeExclusiveAtomic } from '../../../platform/files'
import { DesktopTeamError } from '../../team-platform/types'

// The local member key (including legacy owners such as local-owner) is not a team UUID.
const member = z.string().min(1).max(256)
const version = governanceVersionSchema.safeExtend({ authorId: member })
const people = z.array(member).length(1)
const pkg = governancePackageSchema.extend({
  ownerId: member, maintainerIds: people, approverIds: people, publishedBy: member.nullable(),
  draft: version, published: version.nullable()
})
const bundle = taskInputBundleSchema.extend({
  adoptedBy: member, deviceId: z.null(), rules: z.array(version).max(64), template: version.nullable()
})
const receipt = z.union([
  governanceReceiptSchema.extend({ actorId: member, deviceId: z.null() }),
  taskInputReceiptSchema.extend({ actorId: member, deviceId: z.null() })
])
const transfer = z.object({
  spaceId: member, taskId: member, taskCreatedAt: z.string().min(1), actorId: member,
  connectionId: z.uuid(), origin: z.string().min(1), projectId: z.uuid(), ownerId: z.uuid(), deviceId: z.uuid(),
  pairingId: z.uuid(), instanceId: z.uuid(), epoch: z.uuid(), targetSpaceId: member,
  revision: z.number().int().nonnegative(), authorizationRevision: z.number().int().nonnegative(),
  commandId: z.uuid(), bodyDigest: teamDigestSchema, byteLength: z.number().int().positive(),
  target: z.object({ taskId: member, taskCreatedAt: z.string().min(1) }).strict().nullable()
}).strict()

export const personalStoreSchema = z.object({
  version: z.literal(1), instanceId: z.uuid(), projectId: z.uuid(), epoch: z.uuid(),
  packages: z.array(z.object({
    package: pkg, versions: z.array(version).min(1), publications: z.array(z.uuid())
  }).strict()),
  bundles: z.array(bundle),
  receipts: z.array(z.object({ digest: teamDigestSchema, result: receipt }).strict()),
  transfers: z.array(transfer)
}).strict()

export type PersonalStore = z.infer<typeof personalStoreSchema>
export type PersonalTransfer = z.infer<typeof transfer>
export type PersonalWorkspace = { snapshot: CruxSnapshot; personal: PersonalStore; directory: string }

export function newPersonalStore(): PersonalStore {
  return {
    version: 1, instanceId: randomUUID(), projectId: randomUUID(), epoch: randomUUID(),
    packages: [], bundles: [], receipts: [], transfers: []
  }
}

export function digestOf(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export function personalFailure(code: string, message: string): never {
  throw new DesktopTeamError(code, message)
}

function contentPath(directory: string, digest: string, create: boolean): string {
  const folder = join(directory, 'personal-content')
  if (create && !existsSync(folder)) mkdirSync(folder, { mode: 0o700 })
  const info = lstatSync(folder)
  if (!info.isDirectory() || info.isSymbolicLink()) personalFailure('CORRUPT_STORE', '本机材料目录已被替换。')
  return join(folder, teamDigestSchema.parse(digest))
}

export function readBody(directory: string, ref: { bodyDigest: string; byteLength: number }): string {
  try {
    const bytes = readBoundedBytes(contentPath(directory, ref.bodyDigest, false), ref.byteLength)
    if (bytes.length === ref.byteLength && digestOf(bytes) === ref.bodyDigest) {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    }
  } catch { /* Missing, redirected and invalid content all require restoring the original bytes. */ }
  return personalFailure('CORRUPT_STORE', '本机材料缺失或校验失败，请恢复原文件后重试。')
}

export function saveBody(directory: string, text: string): { bodyDigest: string; byteLength: number } {
  const ref = { bodyDigest: digestOf(text), byteLength: Buffer.byteLength(text) }
  if (!text.trim() || ref.byteLength > 1024 * 1024 || Buffer.from(text).toString() !== text) {
    personalFailure('INVALID_INPUT', '请填写有效正文，UTF-8 编码后最多 1 MiB。')
  }
  const file = contentPath(directory, ref.bodyDigest, true)
  if (!existsSync(file)) writeExclusiveAtomic(file, text)
  if (readBody(directory, ref) !== text) personalFailure('CORRUPT_STORE', '本机材料写入校验失败。')
  return ref
}

export function taskBundles(personal: PersonalStore, task: CruxTask): TaskInputBundle[] {
  return personal.bundles.filter(item => item.spaceId === task.spaceId && item.taskId === task.id && item.taskCreatedAt === task.createdAt)
}

export function fixedVersions(input: TaskInputBundle) {
  return input.template ? [...input.rules, input.template] : input.rules
}

/** Project adopted bytes through the existing local task reader and launch admission. */
export function personalMaterials(directory: string, input: TaskInputBundle): CruxTaskSharedMaterial[] {
  const documentId = personalMaterialId(input)
  const materials = fixedVersions(input).map(ref => ({
    documentId, versionId: ref.versionId, title: ref.title,
    versionLabel: `${ref.number} · 本机采用 r${input.revision}`, bodyDigest: ref.bodyDigest,
    localBody: readBody(directory, ref)
  }))
  const template = input.template
  const definition = template?.settings.kind === 'workflow-template' && !template.settings.collaboration ? template.settings.execution : undefined
  const node = definition?.nodes[0]
  if (template && definition && node?.kind === 'agent') {
    const role = definition.roles.find(item => item.id === node.roleId)
    const text = [role?.instructions, node.instruction].filter(value => value?.trim()).join('\n\n')
    if (text && digestOf(text) !== template.bodyDigest) {
      materials.push({
        documentId, versionId: `${template.versionId}:node`, title: node.name,
        versionLabel: `${template.number} · ${definition.name}`, localBody: text, bodyDigest: digestOf(text)
      })
    }
  }
  return materials
}

function invalid(): never {
  return personalFailure('CORRUPT_STORE', '本机流程版本、采用记录或操作回执不完整，已保留原文件。')
}

function verifyReceipts(personal: PersonalStore): void {
  const commands = new Set<string>()
  const revisions = new Map<string, number>()
  const packages = new Map(personal.packages.map(row => [row.package.packageId, row]))
  const bundles = new Map(personal.bundles.map(input => [input.bundleId, input]))
  if (packages.size !== personal.packages.length || bundles.size !== personal.bundles.length) invalid()
  for (const { result } of personal.receipts) {
    if (commands.has(result.commandId) || result.instanceId !== personal.instanceId ||
      result.projectId !== personal.projectId || result.epoch !== personal.epoch) invalid()
    commands.add(result.commandId)
    if ('packageId' in result) {
      const row = packages.get(result.packageId)
      if (!row || result.spaceId !== row.package.spaceId || result.actorId !== row.package.ownerId ||
        result.revision !== (revisions.get(result.packageId) ?? 0) + 1 ||
        result.versionId && !row.versions.some(item => item.versionId === result.versionId)) invalid()
      revisions.set(result.packageId, result.revision)
    } else {
      const input = result.bundleId && bundles.get(result.bundleId)
      if (!input || input.digest !== result.digest || input.spaceId !== result.spaceId || input.taskId !== result.taskId ||
        input.taskCreatedAt !== result.taskCreatedAt || input.adoptedBy !== result.actorId || input.revision !== result.revision) invalid()
      bundles.delete(input.bundleId)
    }
  }
  if (bundles.size || personal.packages.some(row => revisions.get(row.package.packageId) !== row.package.revision)) invalid()
  const targets = new Set<string>()
  for (const entry of personal.transfers) {
    const key = JSON.stringify([entry.actorId, entry.spaceId, entry.taskId, entry.taskCreatedAt, entry.instanceId, entry.projectId, entry.targetSpaceId])
    if (commands.has(entry.commandId) || targets.has(key)) invalid()
    targets.add(key)
    commands.add(entry.commandId)
  }
}

export function verifyPersonalStore({ personal, snapshot, directory }: PersonalWorkspace): void {
  verifyReceipts(personal)
  const checked = new Set<string>()
  const verify = (ref: { bodyDigest: string; byteLength: number }): void => {
    const key = `${ref.bodyDigest}:${ref.byteLength}`
    if (!checked.has(key)) readBody(directory, ref)
    checked.add(key)
  }
  const versions = new Set<string>()
  for (const row of personal.packages) {
    const item = row.package
    if (item.projectId !== personal.projectId || taskInputCanonical(row.versions.at(-1)) !== taskInputCanonical(item.draft)) invalid()
    for (const [index, ref] of row.versions.entries()) {
      if (ref.packageId !== item.packageId || ref.number !== index + 1 || ref.settings.kind !== item.kind ||
        ref.authorId !== item.ownerId || versions.has(ref.versionId)) invalid()
      versions.add(ref.versionId)
      verify(ref)
    }
    if (item.publicationActive && !item.published || new Set(row.publications).size !== row.publications.length ||
      row.publications.some(id => !row.versions.some(ref => ref.versionId === id)) ||
      item.withdrawnVersionIds.some(id => !row.publications.includes(id)) ||
      item.published && (!row.publications.includes(item.published.versionId) ||
        !row.versions.some(ref => taskInputCanonical(ref) === taskInputCanonical(item.published)))) invalid()
  }
  const heads = new Map<string, TaskInputBundle>()
  for (const input of personal.bundles) {
    const { digest, ...content } = input
    const key = JSON.stringify([input.spaceId, input.taskId, input.taskCreatedAt])
    if (input.projectId !== personal.projectId || input.instanceId !== personal.instanceId || input.epoch !== personal.epoch ||
      input.rules.some(rule => rule.settings.kind !== 'rule') || input.template && input.template.settings.kind !== 'workflow-template' ||
      digestOf(taskInputCanonical(content)) !== digest || input.revision !== (heads.get(key)?.revision ?? 0) + 1) invalid()
    for (const document of input.documents) {
      if (document.spaceId !== input.spaceId || document.taskCreatedAt !== input.taskCreatedAt) invalid()
      verify(document)
    }
    for (const ref of fixedVersions(input)) {
      const row = personal.packages.find(candidate => candidate.package.packageId === ref.packageId && candidate.package.spaceId === input.spaceId)
      if (!row?.publications.includes(ref.versionId) || !row.versions.some(item => taskInputCanonical(item) === taskInputCanonical(ref))) invalid()
    }
    heads.set(key, input)
  }
  for (const task of snapshot.tasks) {
    const current = heads.get(JSON.stringify([task.spaceId, task.id, task.createdAt]))
    if (current) task.sharedMaterials = [...(task.sharedMaterials ?? []), ...personalMaterials(directory, current)]
  }
  for (const intent of personal.transfers) {
    const body = readBody(directory, intent)
    if (!personalTransferBodySchema.safeParse(JSON.parse(body)).success) invalid()
  }
}

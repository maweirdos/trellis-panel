import { z } from 'zod'
import type { IpcFail } from './ipc-errors'
import { IMPORT_LIMITS, importAuthorMappingSchema, importSelectionSchema, type ImportPreview } from './team-import'
import { teamDigestSchema, teamOpaqueIdSchema, teamRelativePathSchema } from './team-platform'
import { teamTaskRefSchema } from './team-task-execution'
import type { CutoverManifest } from './team-cutover'

const handle = { previewId: z.uuid() }
export const migrationSelectionSchema = z.object({
  spaceId: z.string().min(1).max(200),
  namespaceId: z.uuid().optional(),
  selections: z.array(importSelectionSchema).min(1).max(IMPORT_LIMITS.selections),
  authors: z.array(importAuthorMappingSchema).max(500),
  links: z.array(z.object({
    sourceTaskKey: teamOpaqueIdSchema, task: teamTaskRefSchema.optional(), aliasFrom: teamRelativePathSchema.optional()
  }).strict()).max(IMPORT_LIMITS.tasks)
}).strict()
export const migrationRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('choose') }).strict(),
  z.object({ ...handle, action: z.literal('destination'), spaceId: z.string().min(1).max(200) }).strict(),
  z.object({ ...handle, action: z.literal('refresh') }).strict(),
  z.object({ ...handle, action: z.literal('source'), namespaceId: z.uuid().optional() }).strict(),
  z.object({ ...handle, action: z.literal('import'), selection: migrationSelectionSchema }).strict(),
  z.object({ ...handle, action: z.literal('resume'), importId: z.uuid() }).strict(),
  z.object({ ...handle, action: z.literal('read'), itemKey: teamDigestSchema, importId: z.uuid().optional() }).strict(),
  z.object({ ...handle, action: z.literal('review'), importId: z.uuid() }).strict(),
  z.object({ ...handle, action: z.literal('apply'), operationId: z.uuid(), previewDigest: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  z.object({ ...handle, action: z.enum(['inspect', 'recover', 'rollback']), operationId: z.uuid() }).strict()
])
export type MigrationRequest = z.infer<typeof migrationRequestSchema>
export type MigrationSelection = z.infer<typeof migrationSelectionSchema>
export type MigrationStatus = {
  importId: string
  phase: 'importing' | 'imported' | 'reviewed' | 'applying' | 'active' | 'rolling-back' | 'rolled-back'
  completed: number
  total: number
  tasks: Array<{ sourceTaskKey: string; taskId: string; taskCreatedAt: string; title: string }>
  documents: Array<{ itemKey: string; relativePath: string }>
  namespaceId?: string
  issues: string[]
  operationId?: string
  previewDigest?: string
  files?: CutoverManifest['files']
}
export type MigrationView = {
  name: string
  workspaceKey: string
  epoch?: string
  authorizationRevision?: number
  revision: number
  destination: string
  spaces: Array<{ id: string; name: string }>
  spaceId: string
  members: Array<{ id: string; name: string }>
  namespaces: Array<{ id: string; label: string }>
  aliases: Array<{ sourceTaskKey: string; from: string; to: string; title: string }>
  targets: Array<{ title: string; task: z.infer<typeof teamTaskRefSchema> }>
  preview: ImportPreview
  conversions: Array<{ itemKey: string; action: string; supported: boolean }>
  status?: MigrationStatus
  document?: { relativePath: string; text: string }
}
export type MigrationResult = { ok: true; value: MigrationView | null } | IpcFail
export interface TrellisMigrationApi {
  run(request: MigrationRequest): Promise<MigrationResult>
}

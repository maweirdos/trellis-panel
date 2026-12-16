import { z } from 'zod'
import type { CruxWorkspaceContext } from './crux-remote'
import type { IpcFail } from './ipc-errors'
import { IMPORT_LIMITS, importCandidateSchema, importHistoryEntrySchema, importTaskSourceSchema, type ImportHistoryEntry } from './team-import'
import { sameTeamTaskRef, teamTaskRefSchema } from './team-task-execution'
import { teamDigestSchema, teamIdSchema, teamPageSchema, type TeamPage } from './team-platform'

export const personalImportMappingSchema = z.object({
  source: teamDigestSchema, task: teamTaskRefSchema, location: z.string(),
  history: importTaskSourceSchema.pick({ originalId: true, localStatus: true, archived: true, authors: true }).extend({
    context: z.array(z.object({
      itemKey: teamDigestSchema, path: z.string(), digest: teamDigestSchema, text: z.string().max(IMPORT_LIMITS.fileBytes)
    }).strict())
  }).strict().optional()
}).strict()

const scope = z.object({
  workspaceKey: z.string().min(1).max(2048), task: teamTaskRefSchema, actorId: teamIdSchema,
  epoch: teamIdSchema, authorizationRevision: z.number().int().nonnegative().safe()
})
export const historyQuerySchema = z.discriminatedUnion('action', [
  scope.extend({ action: z.literal('list'), cursor: z.string().min(1).max(2048).optional() }).strict(),
  scope.extend({ action: z.literal('read'), entry: importHistoryEntrySchema }).strict()
])
type HistoryQuery = z.infer<typeof historyQuerySchema>
export type TaskHistoryResult = { ok: true; page: TeamPage<ImportHistoryEntry> } | { ok: true; text: string } | IpcFail
export type TaskHistoryReader = (input: HistoryQuery) => Promise<TaskHistoryResult>

export function assertHistoryOwner(context: CruxWorkspaceContext, input: HistoryQuery): void {
  if (context.state !== 'connected' || context.key !== input.workspaceKey || context.actorId !== input.actorId ||
    context.epoch !== input.epoch || context.authorizationRevision !== input.authorizationRevision ||
    context.projectId !== input.task.projectId || context.instanceId !== input.task.instanceId) throw Error('原工作区权限已变化。')
}

/** The history reader exposes only fixed task records, never a local source selector. */
export async function readTaskHistory(input: HistoryQuery,
  get: <T>(path: string, schema: z.ZodType<T>) => Promise<T>): Promise<TaskHistoryResult> {
  const { task } = input
  const base = `/api/projects/${task.projectId}/imports`
  if (input.action === 'list') {
    const query = new URLSearchParams({ instanceId: task.instanceId, spaceId: task.spaceId, taskCreatedAt: task.taskCreatedAt })
    if (input.cursor) query.set('cursor', input.cursor)
    const page = await get(`${base}/tasks/${encodeURIComponent(task.taskId)}?${query}`, teamPageSchema(importHistoryEntrySchema)).catch((error: unknown) => {
      const failure = error as { code?: string; status?: number; transport?: { status?: number } } | null
      if (!input.cursor && failure?.code === 'NOT_FOUND' && (failure.status ?? failure.transport?.status) === 404) {
        return { items: [], nextCursor: null, hasMore: false }
      }
      throw error
    })
    if (page.items.some(item => !sameTeamTaskRef(item.task, task))) throw Error('历史材料与当前任务不匹配。')
    return { ok: true, page }
  }
  const { entry } = input
  if (!sameTeamTaskRef(entry.task, task)) throw Error('原任务已变化。')
  const { candidate, text } = await get(`${base}/items/${entry.candidateId}`,
    z.object({ candidate: importCandidateSchema, text: z.string().max(IMPORT_LIMITS.fileBytes) }).strict())
  const bytes = new TextEncoder().encode(text)
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('')
  if (!candidate.task || !sameTeamTaskRef(candidate.task, task) || candidate.candidateId !== entry.candidateId ||
    candidate.asset.relativePath !== entry.asset.relativePath || candidate.asset.representation !== entry.asset.representation ||
    candidate.asset.bodyDigest !== digest || entry.asset.bodyDigest !== digest ||
    candidate.asset.bodyByteLength !== bytes.length || entry.asset.bodyByteLength !== bytes.length) throw Error('导入的历史版本校验失败。')
  return { ok: true, text }
}

import { z } from 'zod'
import type { IpcFail } from './ipc-errors'
import { cruxWorkQuerySchema } from './crux-work'
import { teamTaskProgressDtoSchema, teamTaskProgressStateSchema } from './team-task-progress'
import { taskCardIdsSchema, type TaskCardSummary } from './crux-task-sync'
import type { ExecutionArtifactRef, ExecutionCodeSource, ExecutionTestDelivery } from './team-execution-artifacts'
import type { ProductTaskResults } from './product-task-entry'

export const cruxProgressQuerySchema = cruxWorkQuerySchema
export const cruxTaskCardsQuerySchema = cruxWorkQuerySchema.pick({ workspaceKey: true }).extend({ taskIds: taskCardIdsSchema }).strict()
export type CruxTaskCardsResult = { ok: true; cards: TaskCardSummary[]; serverTime: number } | IpcFail
export const cruxProgressTakeoverSchema = z.object({ expectedGeneration: z.number().int().nonnegative().safe(), expectedBindingId: z.string().uuid().nullable() }).strict()
const summary = z.string().trim().min(1).max(500).refine(value => !/[\r\n\u0000-\u001f\u007f]/.test(value), 'Use a short single-line summary')
/** Entire summary replacement. Null clears a previous step/blocker. No tool/log/token fields. */
export const cruxProgressReportSchema = cruxProgressQuerySchema.extend({
  activity: teamTaskProgressStateSchema, step: summary.nullable(), blocker: summary.nullable(), takeover: cruxProgressTakeoverSchema.optional()
}).strict()
export const cruxProgressSessionSchema = z.object({
  sessionId: z.string(), backendSessionId: z.string().nullable(), connectionGeneration: z.string(),
  projectRoot: z.string(), cwd: z.string(), taskDir: z.string().nullable(), engine: z.enum(['pi', 'acp'])
}).strict()
export const cruxProgressLocalSchema = z.object({
  state: z.enum(['preparing', 'binding', 'active', 'releasing', 'detached', 'stopped']),
  pendingCount: z.number().int().nonnegative(), outcomeUnknown: z.boolean(), errorCode: z.string().nullable(),
  ownsBinding: z.boolean(),
  inputVersion: z.string(),
  cleanupRequired: z.boolean()
}).strict()
export const cruxProgressValueSchema = z.object({
  workspaceKey: z.string(), taskId: z.string(), server: teamTaskProgressDtoSchema.nullable(),
  freshness: z.enum(['remote', 'pending', 'cached-offline']), local: cruxProgressLocalSchema.nullable()
}).strict()
export type CruxProgressQuery = z.infer<typeof cruxProgressQuerySchema>
export type CruxProgressReportInput = z.infer<typeof cruxProgressReportSchema>
export type CruxProgressSession = z.infer<typeof cruxProgressSessionSchema>
export type CruxProgressValue = z.infer<typeof cruxProgressValueSchema>
export type CruxProgressResult = { ok: true; value: CruxProgressValue } | (IpcFail & { value?: CruxProgressValue; outcomeUnknown?: boolean })
export type CruxTestDelivery = {
  reference: ExecutionTestDelivery
  source: Exclude<ExecutionCodeSource, { kind: 'none' }>
  outputCount: number
  artifacts: ProductTaskResults['artifacts']
}
export type TestDeliveryQuery = CruxProgressQuery & { spaceId: string; taskCreatedAt: string }
/** Desktop and browser clients report bounded progress. Native execution has a separate contract. */
export interface CruxProgressApi {
  cards?(input: z.infer<typeof cruxTaskCardsQuerySchema>): Promise<CruxTaskCardsResult>
  testDelivery?(input: TestDeliveryQuery & ({ requiresCode: boolean } | { submission: ExecutionTestDelivery })):
    Promise<{ ok: true; value: CruxTestDelivery | null } | IpcFail>
  testArtifact?(input: TestDeliveryQuery & { submission: ExecutionTestDelivery; ref: ExecutionArtifactRef }):
    Promise<{ ok: true; value: { text: string } } | IpcFail>
  status(input: CruxProgressQuery): Promise<CruxProgressResult>
  report(input: CruxProgressReportInput): Promise<CruxProgressResult>
  retry(input: CruxProgressQuery): Promise<CruxProgressResult>
  detach(input: CruxProgressQuery): Promise<CruxProgressResult>
}

import { z } from 'zod'
import { applicationIdSchema } from './app-runtime'
import { applicationTaskScopeSchema } from './app-task-runtime'
import type { IpcFail } from './ipc-errors'
import { teamRemoteRuntimeOperationSchema, type TeamRemoteRuntimeOperation, type TeamRemoteRuntimeTarget } from './team-remote-runtime'
import { teamTaskRefSchema } from './team-task-execution'

// The renderer can select a reviewed plan or a remote target. Only main can bind,
// claim and publish observations, using the native task and device credentials.
export const taskRemoteRequestSchema = teamRemoteRuntimeOperationSchema.pick({
  targetDeviceId: true, bindingId: true, generation: true, expectedRevision: true, expectedRunId: true, action: true,
}).extend({ kind: z.literal('request') })
export const taskRemoteRuntimeInputSchema = applicationTaskScopeSchema.extend({
  expected: z.union([applicationTaskScopeSchema.shape.expected, teamTaskRefSchema.pick({ spaceId: true, taskCreatedAt: true })]),
  operation: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('read') }),
    z.strictObject({ kind: z.literal('plans') }),
    z.strictObject({ kind: z.literal('verify'), appId: applicationIdSchema, planId: z.string().uuid() }),
    z.strictObject({ kind: z.literal('enable'), appId: applicationIdSchema, planId: z.string().uuid(), checkId: z.string().uuid() }),
    z.strictObject({ kind: z.literal('disable'), bindingId: z.string().uuid() }),
    taskRemoteRequestSchema,
    z.strictObject({ kind: z.literal('respond'), commandId: z.string().uuid(), accept: z.boolean() }),
    z.strictObject({ kind: z.literal('retry'), commandId: z.string().uuid() }),
  ]),
})
export type TaskRemoteRuntimeInput = z.infer<typeof taskRemoteRuntimeInputSchema>
export type RemoteAppPlan = {
  appId: string
  name: string
  planId: string
  checkId: string | null
  blocked?: string
}
export interface TaskRemoteRuntimeState {
  deviceId: string
  deviceName: string
  serverTime: number
  receiver: { bindingId: string; appId: string; enabled: boolean } | null
  targets: TeamRemoteRuntimeTarget[]
  operations: TeamRemoteRuntimeOperation[]
  uncertain?: string
  plans?: RemoteAppPlan[]
}
export type TaskRemoteRuntimeResult = { ok: true; state: TaskRemoteRuntimeState } | (IpcFail & { state?: TaskRemoteRuntimeState })
export interface TaskRemoteRuntimeApi {
  appRuntimeTaskRemote(input: TaskRemoteRuntimeInput): Promise<TaskRemoteRuntimeResult>
}

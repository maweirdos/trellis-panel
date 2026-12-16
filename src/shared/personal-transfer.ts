import { z } from 'zod'
import type { GovernanceReply, TeamGovernanceApi } from './team-governance'
import { taskInputScopeSchema } from './team-task-inputs'
import { teamDigestSchema } from './team-platform'

const scope = taskInputScopeSchema.extend({
  workspaceKey: z.literal('local'), expectedEpoch: z.uuid(), connectionId: z.uuid()
})
const target = scope.extend({ targetSpaceId: z.string().min(1).max(200) })
const selection = target.extend({ includeDescription: z.boolean(), includeCriteria: z.boolean(), includeNotes: z.boolean() })
export const personalTransferRequestSchema = z.discriminatedUnion('personalTransfer', [
  scope.extend({ personalTransfer: z.literal('destinations') }),
  selection.extend({ personalTransfer: z.literal('preview') }),
  selection.extend({ personalTransfer: z.literal('confirm'), previewDigest: teamDigestSchema }),
  target.extend({ personalTransfer: z.literal('reconcile'), commandId: z.uuid() })
])
export const personalTransferBodySchema = z.object({
  title: z.string().min(1).max(300), description: z.string().max(1024 * 1024).optional(),
  acceptanceCriteria: z.array(z.string().min(1).max(10000)).max(100).optional()
}).strict()
const outcome = z.object({
  spaceId: z.string(), name: z.string(), pending: z.uuid().nullable(), taskId: z.string().nullable()
}).strict()
export const personalTransferViewSchema = z.object({
  project: z.string(), actor: z.string(), spaces: z.array(outcome),
  preview: z.object({ body: personalTransferBodySchema, digest: teamDigestSchema }).strict().optional()
}).strict()
export type PersonalTransferRequest = z.infer<typeof personalTransferRequestSchema>
export type PersonalTransferView = z.infer<typeof personalTransferViewSchema>

// A narrowly typed desktop extension to the existing governance command channel.
type PersonalCommands = TeamGovernanceApi & {
  command(input: PersonalTransferRequest): Promise<GovernanceReply<PersonalTransferView>>
}

export async function transferPersonalTask(api: TeamGovernanceApi, request: PersonalTransferRequest): Promise<PersonalTransferView> {
  const reply = await (api as PersonalCommands).command(personalTransferRequestSchema.parse(request))
  if (!reply.ok) throw new Error(reply.error)
  return personalTransferViewSchema.parse(reply.value)
}

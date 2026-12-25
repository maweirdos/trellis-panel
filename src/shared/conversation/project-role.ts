import { z } from 'zod'
import { acpModelIdSchema } from '@shared/acp-launch-options'
import type { AcpAgentProfile } from '@shared/types'

export const conversationProjectRoleSelectionSchema = z.strictObject({
  id: z.string().min(1).max(200).regex(/^[\w.-]+$/),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
})

export const conversationProjectRoleSchema = conversationProjectRoleSelectionSchema.extend({
  name: z.string().trim().min(1).max(100),
  instanceId: z.string().min(1).max(64).regex(/^[\w.-]+$/),
  modelId: acpModelIdSchema.nullable().optional(),
})

export type ConversationProjectRoleSelection = Readonly<z.infer<typeof conversationProjectRoleSelectionSchema>>
export type ConversationProjectRole = Readonly<z.infer<typeof conversationProjectRoleSchema>>

export function conversationRoleRevisionText(role: AcpAgentProfile): string {
  return JSON.stringify({
    name: role.name, instructions: role.instructions, runtimeId: role.runtimeId, modelId: role.modelId,
    cwd: role.cwd, maxTurnMinutes: role.maxTurnMinutes, skillPaths: role.skillPaths, mcpServerNames: role.mcpServerNames,
    env: role.env?.map(entry => [entry.key, entry.value]), args: role.args?.map(entry => [entry.name, entry.value]),
  })
}

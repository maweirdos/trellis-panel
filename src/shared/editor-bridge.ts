import { z } from 'zod'
import { ipcInvoke } from './ipc-channels'
import { editorWorkflowProviderSchema } from './editor-workflow-session'
import { teamDigestSchema } from './team-platform'

export const editorBridgeChannel = ipcInvoke.access.editorBridge
const request = { provider: editorWorkflowProviderSchema }
export const editorBridgeRequestSchema = z.discriminatedUnion('action', [
  z.object({ ...request, action: z.literal('status') }).strict(),
  z.object({ ...request, action: z.literal('preview') }).strict(),
  z.object({ ...request, action: z.literal('install'), confirm: z.literal(true), requestId: z.string().uuid(), previewDigest: teamDigestSchema }).strict(),
  z.object({ ...request, action: z.literal('disable'), confirm: z.literal(true), requestId: z.string().uuid(), installationId: z.string().uuid() }).strict(),
])
export type EditorBridgeRequest = z.infer<typeof editorBridgeRequestSchema>
export type EditorProvider = EditorBridgeRequest['provider']
export const editorProviderEvents = {
  codex: ['UserPromptSubmit', 'PreToolUse', 'SubagentStart'],
  claude: ['SessionStart', 'UserPromptSubmit', 'PreToolUse'],
} as const
export type EditorBridgeStatus = {
  provider: EditorProvider
  state: 'disabled' | 'installing' | 'installed' | 'disabling' | 'conflict'
  connected: boolean
  version?: string
  installationId?: string
  previewDigest?: string
  command?: string
  problem?: string
  callbacks: { event: string; at: number }[]
}
export type EditorBridgeReply = { ok: true; value: EditorBridgeStatus } | { ok: false; error: string }
export type EditorBridgeApi = (input: EditorBridgeRequest) => Promise<EditorBridgeReply>

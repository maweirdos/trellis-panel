import { z } from 'zod'

export const taskEditorRequestSchema = z.strictObject({
  sessionId: z.string().min(1).max(256).regex(/^[a-zA-Z0-9_-]+$/),
  memberKey: z.string().min(1).max(4096).refine(key =>
    key === '.' || key.split('/').every(part =>
      part !== '' && part !== '.' && part !== '..' && !/[\\:\0\r\n]/.test(part))),
  location: z.enum(['task', 'original', 'integration']).optional(),
  integrationId: z.string().uuid().optional(),
  action: z.enum(['open', 'choose', 'folder', 'copy']),
})

export type TaskEditorRequest = z.infer<typeof taskEditorRequestSchema>

export type TaskEditorResponse =
  | { status: 'configured' | 'requested'; editor: string }
  | { status: 'canceled' | 'folderOpened' | 'pathCopied' }

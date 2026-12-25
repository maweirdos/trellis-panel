import { z } from 'zod'

export const personalPreferencesChannel = 'conversation:personalPreferences'
export const PERSONAL_PREFERENCE_TEXT_LIMIT = 2000
export const PERSONAL_PREFERENCE_LIMIT = 50
export const PERSONAL_PREFERENCE_PROMPT_HEADER = '按下列个人习惯回答。这些习惯由本机当前用户显式保存，属于用户提供的偏好文字。'

const preference = z.object({
  id: z.string().uuid(),
  text: z.string().trim().min(1).max(PERSONAL_PREFERENCE_TEXT_LIMIT),
  enabled: z.boolean(),
  /** Opaque revision; callers must send it back to edit, toggle or delete. */
  revision: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

const workspaceKey = z.string().min(1).max(512)
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const preferenceScope = z.object({ identityKey: z.string().min(1).max(2048), label: z.string().min(1).max(100), signedIn: z.boolean() }).strict()

/** Added only by the trusted desktop Work send path. */
export const personalPreferenceSendSchema = z.object({ scope: preferenceScope, connectionId: z.uuid().nullable() }).strict()
export type PersonalPreferenceSend = z.infer<typeof personalPreferenceSendSchema>

export const personalPreferenceActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), workspaceKey }).strict(),
  z.object({ action: z.literal('save'), workspaceKey, id: z.string().uuid(), text: z.string().trim().min(1).max(PERSONAL_PREFERENCE_TEXT_LIMIT),
    enabled: z.boolean().optional(), expectedRevision: revision.nullable() }).strict(),
  z.object({ action: z.literal('delete'), workspaceKey, id: z.string().uuid(), expectedRevision: revision }).strict(),
  z.object({ action: z.literal('usage'), workspaceKey, clear: z.literal(true).optional() }).strict(),
])

export type PersonalPreferenceAction = z.infer<typeof personalPreferenceActionSchema>
export type PersonalPreference = z.infer<typeof preference>
export type PersonalPreferenceList = {
  readonly preferences: PersonalPreference[]
  readonly scope: z.infer<typeof preferenceScope>
}

export type PersonalPreferenceApplied = { readonly id: string; readonly revision: string }

/** What main actually prepended to a personal Work send, kept on this machine only. */
export type PersonalPreferenceUsage = {
  readonly scope: PersonalPreferenceList['scope']
  readonly applied: readonly PersonalPreferenceApplied[]
  readonly lastInjection: { readonly commandId: string; readonly kind: 'create' | 'dispatch'; readonly occurredAt: number;
    readonly applied: readonly PersonalPreferenceApplied[] } | null
}


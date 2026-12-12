import { z } from 'zod'
import type { ResolvedThemeMode } from './theme'
import { TOOL_BRANDS } from './tool-brands'
import type { DaemonPreferences, DaemonStatus } from './daemon'

const id = z.string().min(1).max(512)
const text = z.string().max(256)
const count = z.number().int().nonnegative().safe()
const entry = { id, title: text, detail: text }
const fontSize = z.enum(['small', 'standard', 'large'])
const fontFamily = z.enum(['brand', 'default', 'system'])
const engineStatus = z.enum([
  'ready', 'detected', 'disabled', 'missing', 'executable_missing', 'auth_required',
  'directory_unavailable', 'launch_error', 'incompatible', 'configured', 'unconfigured'
])

export const trayWorkspaceSchema = z.object({
  fontSize: fontSize.optional(),
  fontFamily: fontFamily.optional(),
  collaboration: z.boolean(),
  spaces: z.array(z.object({ id, name: text, current: z.boolean() }).strict()).max(50),
  activity: z.array(z.object({
    ...entry, kind: z.enum(['approval', 'failed', 'running', 'queued', 'review'])
  }).strict()).max(4),
  summary: z.object({ label: text, count, inProgress: count }).strict(),
  inbox: z.array(z.object({ ...entry, time: text }).strict()).max(3),
  unread: count,
  engines: z.array(z.object({
    id, name: text, status: engineStatus, brand: z.enum(TOOL_BRANDS.map(brand => brand.id)).optional()
  }).strict()).max(30)
}).strict()

const navigation = z.union([
  z.object({ type: z.enum(['chat', 'palette', 'activities', 'inbox', 'my-tasks', 'runtimes', 'settings', 'exit']) }).strict(),
  z.object({ type: z.enum(['task', 'activity', 'notification', 'engine']), id }).strict()
])
export const trayActionSchema = z.union([
  navigation,
  z.object({ type: z.enum(['open', 'dismiss', 'refresh', 'start', 'stop', 'restart', 'daemon-settings']) }).strict()
])

export type TrayWorkspace = z.infer<typeof trayWorkspaceSchema>
export type TrayNavigation = z.infer<typeof navigation>
export type TrayAction = z.infer<typeof trayActionSchema>

export type TrayService = {
  state: DaemonStatus['state'] | 'stopped' | 'unavailable'
  startup?: DaemonPreferences['startup']
  busy: boolean
  uncertain: boolean
  refreshing: boolean
}

export type TrayMenuState = {
  requestId: number
  anchor: { x: number; y: number }
  theme: ResolvedThemeMode
  fontSize: z.infer<typeof fontSize>
  fontFamily: z.infer<typeof fontFamily>
  workspace: TrayWorkspace | null
  service: TrayService
}

export type TrayWorkspaceApi = {
  onRequest(listener: (requestId: number | 'prewarm') => void): () => void
  publish(requestId: number, workspace: TrayWorkspace): void
  onAction(listener: (action: TrayNavigation) => void): () => void
}

export type TrayMenuApi = {
  onState(listener: (state: TrayMenuState | null) => void): () => void
  ready(): void
  painted(requestId: number): void
  act(requestId: number, action: TrayAction): void
}

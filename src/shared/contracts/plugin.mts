import { z } from 'zod'
import { extensionIdPattern } from './extension-id.ts'

export const pluginApiVersion = 1
export const notificationCapability = 'notification.format'
export const pluginLimits = {
  moduleBytes: 256 * 1024,
  bundleBytes: 352 * 1024,
  manifestBytes: 2048,
  deadlineMs: 3000,
  concurrent: 2,
  titleOffset: 0,
  bodyOffset: 1024,
  outputEnd: 9216
} as const

export const pluginManifest = z.object({
  apiVersion: z.literal(pluginApiVersion),
  id: z.string().regex(extensionIdPattern),
  version: z.string().max(32).regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/),
  entry: z.literal('plugin.wasm'),
  capabilities: z.tuple([z.literal(notificationCapability)])
}).strict()

export const pluginBundle = z.object({
  manifest: pluginManifest,
  module: z.string().min(1).max(4 * Math.ceil(pluginLimits.moduleBytes / 3))
}).strict()

const visibleText = z.string().refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value))
export const notificationText = z.object({
  title: visibleText.max(200).refine(value => !/[\r\n]/.test(value)),
  body: visibleText.max(2000)
}).strict().refine(value => Boolean(value.title.trim() || value.body.trim()))

export const pluginFailure = z.enum(['invalid', 'denied', 'busy', 'cancelled', 'timeout', 'crash', 'trap', 'output'])
export const pluginReply = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    text: notificationText,
    activationMs: z.number().int().nonnegative().safe(),
    peakRssBytes: z.number().int().positive().safe()
  }).strict(),
  z.object({ ok: z.literal(false), code: pluginFailure }).strict()
])

export type PluginBundle = z.infer<typeof pluginBundle>
export type NotificationText = z.infer<typeof notificationText>
export type PluginFailure = z.infer<typeof pluginFailure>
export type PluginReply = z.infer<typeof pluginReply>

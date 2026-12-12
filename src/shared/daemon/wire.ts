import { z } from 'zod'

/** 轻量级 Daemon 批量传输与运行态外壳 schema，零业务域 / effect 依赖，供内核与各能力域共用。 */
export const RUNTIME_BULK = {
  chunkBytes: 96 * 1024,
  valueBytes: 128 * 1024 * 1024,
  spoolBytes: 512 * 1024 * 1024,
  transfers: 16,
  ttlMs: 10 * 60_000
} as const

export const runtimeBlobSchema = z.object({
  id: z.string().uuid(),
  bytes: z.number().int().min(0).max(RUNTIME_BULK.valueBytes),
  sha256: z.string().regex(/^[a-f0-9]{64}$/)
}).strict()
export type RuntimeBlob = z.infer<typeof runtimeBlobSchema>

/** Inline values stay below the control limit; a blob preserves original, untruncated JSON bytes. */
export const runtimeWireSchema = z.union([
  z.object({ inline: z.unknown() }).strict(),
  z.object({ blob: runtimeBlobSchema }).strict()
])
export type RuntimeWire = z.infer<typeof runtimeWireSchema>

export const runtimeStatusSchema = z.object({
  authority: z.enum(['legacy', 'daemon']),
  admission: z.enum(['open', 'closed']),
  sessions: z.number().int().nonnegative(),
  workflows: z.number().int().nonnegative(),
  operations: z.number().int().nonnegative(),
  released: z.boolean(),
  reason: z.string().max(400).optional()
}).strict()

export const runtimeCursorSchema = z.object({
  epoch: z.string().uuid(),
  sequence: z.number().int().nonnegative().safe()
}).strict()
export type RuntimeCursor = z.infer<typeof runtimeCursorSchema>

export const runtimeControlPayloads = {
  'runtime.status': z.object({}).strict(),
  'runtime.command': z.object({ commandId: z.string().uuid() }).strict(),
  'runtime.blob.open': z.object({ bytes: runtimeBlobSchema.shape.bytes, sha256: runtimeBlobSchema.shape.sha256 }).strict(),
  'runtime.blob.append': z.object({ id: z.string().uuid(), offset: z.number().int().nonnegative().safe(), data: z.string().max(RUNTIME_BULK.chunkBytes * 4 / 3) }).strict(),
  'runtime.blob.seal': z.object({ id: z.string().uuid() }).strict(),
  'runtime.blob.read': z.object({ blob: runtimeBlobSchema, offset: z.number().int().nonnegative().safe() }).strict(),
  'runtime.blob.release': z.object({ id: z.string().uuid() }).strict()
} as const

export const runtimeControlResults = {
  'runtime.status': runtimeStatusSchema,
  'runtime.command': z.object({ state: z.enum(['absent', 'dispatching', 'completed', 'unknown']), result: runtimeWireSchema.optional() }).strict(),
  'runtime.blob.open': runtimeBlobSchema,
  'runtime.blob.append': z.object({ offset: z.number().int().nonnegative().safe() }).strict(),
  'runtime.blob.seal': runtimeBlobSchema,
  'runtime.blob.read': z.object({ data: z.string().max(RUNTIME_BULK.chunkBytes * 4 / 3), next: z.number().int().nonnegative().safe(), done: z.boolean() }).strict(),
  'runtime.blob.release': z.null()
} as const

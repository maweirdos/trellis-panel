import { z } from 'zod'
import { daemonIdentitySchema, processOwnerSchema } from './identity.ts'

/**
 * 守护进程连接信封：握手（challenge / authenticate / authenticated）、响应外壳、失效通知与失败结构。
 * 只依赖 zod 与 identity。GUI 建立连接、解析响应外壳不需要完整业务线协议；
 * 按方法校验结果的 `daemonResults` 表仍在 `protocol.ts`，由客户端在连接阶段异步加载。
 */
export const daemonErrorCodeSchema = z.enum(['E_INVALID_ARG', 'E_DENIED', 'E_CONFLICT', 'E_UNAVAILABLE', 'E_VERSION', 'E_BUSY', 'E_IO', 'E_UNKNOWN', 'E_RESET_REQUIRED'])
export const commandRecoveryActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('handoff'), reason: z.enum(['binding_changed', 'driver_unavailable']) }).strict(),
  z.object({ kind: z.literal('reauth'), instanceId: z.string().min(1).max(64) }).strict(),
  z.object({ kind: z.literal('reconcile'), commandId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal('select_model'), instanceId: z.string().min(1).max(64).optional() }).strict(),
  z.object({ kind: z.literal('retry') }).strict(),
])
export type CommandRecoveryAction = z.infer<typeof commandRecoveryActionSchema>
export const daemonFailureSchema = z.object({
  ok: z.literal(false),
  code: daemonErrorCodeSchema,
  error: z.string().max(400),
  outcome: z.enum(['not-admitted', 'unknown']),
  commandId: z.string().uuid().optional(),
  recovery: commandRecoveryActionSchema.optional(),
}).strict()
export type DaemonFailure = z.infer<typeof daemonFailureSchema>
export type DaemonResult<T> = { ok: true; data: T } | DaemonFailure
/** Authenticated connection hint only. Replay/snapshots retain all actual data. */
export const daemonNotificationSchema = z.object({ type: z.literal('invalidation'), epoch: z.string().uuid(), workspaceId: z.string().min(1).max(128), source: z.enum(['runtime', 'integration']) }).strict()
export type DaemonNotification = z.infer<typeof daemonNotificationSchema>
export const daemonResponseSchema = z.object({ type: z.literal('response'), requestId: z.string().uuid(), epoch: z.string().uuid(), result: z.union([z.object({ ok: z.literal(true), data: z.unknown() }).strict(), daemonFailureSchema]) }).strict()
export const challengeSchema = z.object({ type: z.literal('challenge'), version: z.literal(1), epoch: z.string().uuid(), nonce: z.string().length(64), identity: daemonIdentitySchema, owner: processOwnerSchema }).strict()
export const authenticateSchema = z.object({ type: z.literal('authenticate'), identity: daemonIdentitySchema, client: processOwnerSchema, proof: z.string().length(64), nativeGuiProof: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict()
export const authenticatedSchema = z.object({ type: z.literal('authenticated'), epoch: z.string().uuid(), proof: z.string().length(64) }).strict()

import { z } from 'zod'

/**
 * 轻量线协议核心：协议版本、传输上限与守护进程偏好 schema（仅依赖 zod）。
 * framing / transport / 连接池 / 偏好读写等启动热路径只依赖本文件，
 * 不得为这些常量导入完整业务线协议 `protocol.ts`。
 */
export const DAEMON_PROTOCOL_VERSION = 1 as const
export const DAEMON_LIMITS = {
  frameBytes: 256 * 1024, pendingCalls: 16, pendingBytes: 1024 * 1024,
  controlPendingCalls: 4, controlPendingBytes: 256 * 1024, authenticationBytes: 128 * 1024,
  connections: 16, requestMs: 15_000, handshakeMs: 8_000,
  eventPage: 100, retainedEvents: 1000, jobs: 500, commands: 2000,
  jobsPerWorkspace: 8, providerConcurrency: 2, storeBytes: 8 * 1024 * 1024
} as const
export const daemonPreferencesSchema = z.object({ revision: z.number().int().positive().safe(), keepRunning: z.boolean(), startup: z.enum(['client', 'login', 'manual']) }).strict()
export type DaemonPreferences = z.infer<typeof daemonPreferencesSchema>

import { z } from 'zod'

export const processOwnerSchema = z.object({ pid: z.number().int().positive(), startedAt: z.string().min(1).max(128), userId: z.string().min(1).max(256), executable: z.string().min(1).max(4096) }).strict()
export const workspaceGrantSchema = z.object({
  workspaceId: z.string().min(1).max(128), root: z.string().min(1).max(4096),
  grantId: z.string().uuid(), revision: z.number().int().positive().safe()
}).strict()
/** 轻量身份标识：GUI 作用域、租约、作业证明等启动热路径只依赖本文件，不得为此导入完整线协议 `protocol.ts`。 */
export const daemonIdentitySchema = z.object({
  profileId: z.string().length(64), userId: z.string().min(1).max(256),
  mode: z.enum(['development', 'production']), appVersion: z.string().min(1).max(64),
  installationId: z.string().length(64)
}).strict()
export type DaemonIdentity = z.infer<typeof daemonIdentitySchema>
export type ProcessOwner = z.infer<typeof processOwnerSchema>
export type WorkspaceGrant = z.infer<typeof workspaceGrantSchema>

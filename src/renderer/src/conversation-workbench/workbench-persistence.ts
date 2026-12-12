import { BoundedMap } from '@shared/collections/bounded-map'
import type { ConversationThreadSummary } from '../../../shared/conversation/agent-binding'
import { conversationThreadCommandSchema, type ConversationThreadCommand } from '../../../shared/conversation/command-runtime'
import { conversationProjectRoleSchema, type ConversationProjectRole } from '../../../shared/conversation/project-role'
import { registerBoundedMap } from '../utils/memory-hygiene'
import { conversationStore } from './conversation-storage'

export type ThreadChange = Extract<ConversationThreadCommand, { type: `thread.${string}` }>
export interface PendingThreadChangeRecord {
  readonly cwd?: string
  readonly command: ThreadChange
}
interface SideCleanupRequest { threadId: string; commandId: string; reason: string }

const retained = new BoundedMap<string, readonly ConversationThreadSummary[]>({ maxEntries: 6, ttlMs: 5 * 60_000 })
registerBoundedMap('conversation-thread-lists', retained, { backgroundRatio: 0.25 })
const listKey = (scope: string) => `threadList.v1:${scope}`
const listLimit = 60

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readCachedThreadList(scope: string): readonly ConversationThreadSummary[] | undefined {
  const current = retained.get(scope)
  if (current) return current
  const value = conversationStore.load(listKey(scope))
  if (!record(value) || typeof value.cachedAt !== 'number' || !Number.isSafeInteger(value.cachedAt)) return
  const age = Date.now() - value.cachedAt
  if (age < 0 || age >= 24 * 60 * 60_000 || !Array.isArray(value.threads) || value.threads.length > listLimit) return
  if (!value.threads.every(thread => record(thread) && typeof thread.id === 'string' && typeof thread.title === 'string')) return
  const threads: ConversationThreadSummary[] = value.threads.map(({ pendingApprovalCount, ...thread }) => thread)
  retained.set(scope, threads)
  return threads
}

export function writeCachedThreadList(scope: string, threads: readonly ConversationThreadSummary[]): void {
  retained.set(scope, threads)
  conversationStore.save(listKey(scope), {
    cachedAt: Date.now(),
    threads: threads.slice(0, listLimit).map(({ pendingApprovalCount, ...thread }) => thread)
  })
}

export function clearCachedThreadList(scope: string): void {
  retained.delete(scope)
  conversationStore.write(listKey(scope), null)
}

export const savedThread = (key: string) => conversationStore.read(`selected:${key}`)
export const rememberThread = (key: string, id: string | null) => conversationStore.write(`selected:${key}`, id || null)
export const rememberProjectRole = (key: string, role?: ConversationProjectRole) => conversationStore.save(`project-role:${key}`, role)
export const savePendingThreadChange = (key: string, change?: PendingThreadChangeRecord) => conversationStore.save(`pendingThreadChange:${key}`, change)
export const rememberSideCleanup = (owner: string, request?: SideCleanupRequest) => conversationStore.save(`side-cleanup:${owner}`, request)

export function savedProjectRole(key: string): ConversationProjectRole | undefined {
  return conversationProjectRoleSchema.safeParse(conversationStore.load(`project-role:${key}`)).data
}

function isThreadChange(command: ConversationThreadCommand): command is ThreadChange {
  return command.type.startsWith('thread.')
}

export function readPendingThreadChange(key: string): PendingThreadChangeRecord | undefined {
  const value = conversationStore.load(`pendingThreadChange:${key}`)
  if (!record(value)) return
  const wrapped = 'command' in value
  const parsed = conversationThreadCommandSchema.safeParse(wrapped ? value.command : value)
  if (!parsed.success || !isThreadChange(parsed.data)) return
  const cwd = wrapped && typeof value.cwd === 'string' && value.cwd.trim() ? value.cwd : undefined
  return { cwd, command: parsed.data }
}

export function pendingSideCleanup(owner: string | null): SideCleanupRequest | undefined {
  if (!owner) return
  const value = conversationStore.load(`side-cleanup:${owner}`)
  if (!record(value) || typeof value.reason !== 'string') return
  const result = conversationThreadCommandSchema.safeParse({
    threadId: value.threadId, commandId: value.commandId, type: 'thread.delete', onlyIfUnused: true
  })
  if (result.success && result.data.type === 'thread.delete') {
    return { threadId: result.data.threadId, commandId: result.data.commandId, reason: value.reason }
  }
}

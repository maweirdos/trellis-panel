import { AsyncLocalStorage } from 'node:async_hooks'
import { resolve } from 'node:path'
import type { PrivateNativeOwner } from '../../../shared/private-conversations'

export type PrivateAcpRecordOwner = {
  projectRoot: string
  sessionId?: string
  privateConversation?: { id: string; creatorId: string }
}

const PRIVATE_ACP_OWNER_SCOPE_KEY = Symbol.for('crux.privateAcpOwnerScope')
const scopeGlobal = globalThis as Record<symbol, AsyncLocalStorage<PrivateNativeOwner> | undefined>
function getOwnerScope(): AsyncLocalStorage<PrivateNativeOwner> {
  return scopeGlobal[PRIVATE_ACP_OWNER_SCOPE_KEY] ??= new AsyncLocalStorage<PrivateNativeOwner>()
}

const rootKey = (root: string): string => process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)

export function isPrivateAcpRecord(record: Pick<PrivateAcpRecordOwner, 'sessionId' | 'privateConversation'>): boolean {
  return Boolean(record.privateConversation) || record.sessionId?.startsWith('acp-private-') === true
}

/** Only the native-GUI private dispatch lane installs this exact owner proof. */
export function withPrivateAcpOwner<T>(owner: PrivateNativeOwner, action: () => T): T {
  if (owner.sessionId !== `acp-private-${owner.conversationId}`) throw new Error('私有原生会话身份无效')
  return getOwnerScope().run(Object.freeze({ ...owner }), action)
}

export function canAccessPrivateAcpRecord(record: PrivateAcpRecordOwner): boolean {
  if (!isPrivateAcpRecord(record)) return true
  const owner = getOwnerScope().getStore()
  return Boolean(owner && owner.sessionId === record.sessionId && rootKey(owner.root) === rootKey(record.projectRoot)
    && (!record.privateConversation || record.privateConversation.id === owner.conversationId && record.privateConversation.creatorId === owner.creatorId))
}

export function privateAcpEventIdentity(root: string, payload: unknown): PrivateAcpRecordOwner {
  if (!payload || typeof payload !== 'object') return { projectRoot: root }
  const value = payload as {
    sessionId?: string
    session?: { privateConversation?: PrivateAcpRecordOwner['privateConversation'] }
    privateConversation?: PrivateAcpRecordOwner['privateConversation']
    payload?: { privateConversation?: PrivateAcpRecordOwner['privateConversation'] }
  }
  return {
    projectRoot: root,
    sessionId: value.sessionId,
    privateConversation: value.privateConversation ?? value.session?.privateConversation ?? value.payload?.privateConversation
  }
}

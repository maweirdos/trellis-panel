import { withKnowledgeOwner } from '@main/services/knowledge-access/workspace-host'
import { KnowledgeMcpBridge, type KnowledgeMcpIdentity, type KnowledgeMcpObservation } from './server'

const KNOWLEDGE_MCP_BRIDGE_KEY = Symbol.for('crux.knowledgeMcpBridge')
interface SharedKnowledgeMcpState { bridge?: KnowledgeMcpBridge }
const bridgeStore = globalThis as Record<symbol, SharedKnowledgeMcpState | undefined>
function getBridgeState(): SharedKnowledgeMcpState {
  return bridgeStore[KNOWLEDGE_MCP_BRIDGE_KEY] ??= {}
}

// ACP is a leaf at bootstrap. Resolve the application service only once a user
// opens a native connection, after main project state has initialized.
export const knowledgeMcpBridge = {
  async connect(identity: KnowledgeMcpIdentity, observe: (observation: KnowledgeMcpObservation) => void) {
    const state = getBridgeState()
    if (!state.bridge) {
      const { knowledgeAccess } = await import('@main/services/knowledge-access/service')
      state.bridge ??= new KnowledgeMcpBridge({
        capture: owner => withKnowledgeOwner(owner, () => knowledgeAccess.capture(owner)),
        search: (owner, scope, input, signal) => withKnowledgeOwner(owner, () => knowledgeAccess.search(owner, scope, input, signal)),
        read: (owner, scope, input, signal) => withKnowledgeOwner(owner, () => knowledgeAccess.read(owner, scope, input, signal)),
        markSupplied: (owner, sourceIds) => withKnowledgeOwner(owner, () => knowledgeAccess.markSupplied(owner, sourceIds)),
        conversation: (owner, scope, input, signal) => withKnowledgeOwner(owner, () => knowledgeAccess.conversation(owner, scope, input, signal))
      })
    }
    return state.bridge.connect(identity, observe)
  },
  redactText(text: string): string { return getBridgeState().bridge?.redactText(text) ?? text },
  redact<T>(value: T): T { return getBridgeState().bridge?.redact(value) ?? value },
  async close(): Promise<void> { await getBridgeState().bridge?.close() }
}
export type { KnowledgeMcpConnection, KnowledgeMcpObservation } from './server'

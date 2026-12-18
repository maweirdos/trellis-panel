import { createRuntimeKnowledge } from '@main/daemon/runtime/knowledge'
import { KNOWLEDGE_MUTATIONS, knowledgeRuntimeBody } from '@shared/daemon-runtime-knowledge'
import type { DaemonCapabilityKernelPorts, KnowledgeCapability } from './ports'

export async function install(ports: DaemonCapabilityKernelPorts): Promise<KnowledgeCapability> {
  const knowledge = createRuntimeKnowledge(
    () => !ports.isClosed() && !ports.isReleased(),
    () => ports.getLoadedCapability('acp')?.listOwnedAcpSessionFacts() ?? []
  )
  return {
    id: 'knowledge',
    dispatchRuntime(_method, raw, root) {
      return knowledge.execute(root, 0, raw)
    },
    isMutation(_method, payload) {
      const parsed = knowledgeRuntimeBody.safeParse(payload)
      return parsed.success && KNOWLEDGE_MUTATIONS.includes(parsed.data.operation)
    },
    stopReads() {
      knowledge.stopReads()
    },
    quiesce() {
      // Knowledge reads are bounded per-request with 30s timeout; do not interrupt active user queries.
    },
    async shutdown() {
      knowledge.stopReads()
    }
  }
}

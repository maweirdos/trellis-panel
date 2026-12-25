import { z } from 'zod'
import { DaemonError } from '@main/platform/errors'
import { createPiDriverRegistration } from '@main/services/conversation/providers/pi/driver'
import { PI_VERSION } from '@main/services/pi/protocol'
import type { DaemonCapabilityKernelPorts, PiCapability } from './ports'

const piImageInputSchema = z.object({
  sessionId: z.string().min(1).max(200).regex(/^[\w.-]+$/),
  imageId: z.string().regex(/^[a-f0-9]{64}$/)
}).strict()

export async function install(ports: DaemonCapabilityKernelPorts): Promise<PiCapability> {
  return {
    id: 'pi',
    version: PI_VERSION,
    createDriverRegistration: () => createPiDriverRegistration(),
    async dispatchRuntime(method, raw, root, context) {
      if (method !== 'runtime.piImage') throw new DaemonError('E_INVALID_ARG', 'Unsupported image method.')
      const request = piImageInputSchema.parse(raw)
      const acpCap = await ports.ensureCapability('acp')
      return acpCap.dispatchRuntime(method, request, root, context)
    },
    quiesce() {
      // Pi driver processes are managed by ConversationRuntime's ProviderSessionManager.
    }
  }
}

import { z } from 'zod'
import { PI_VERSION } from '../../services/pi/protocol'
import { createPiDriverRegistration } from '../../services/conversation/providers/pi/driver'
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
    async readPiImage(root, raw) {
      const request = piImageInputSchema.parse(raw)
      const acpCap = await ports.ensureCapability('acp')
      return acpCap.dispatchRuntime('runtime.piImage', request, root, {})
    },
    quiesce() {
      // Pi driver processes are managed by ConversationRuntime's ProviderSessionManager.
    }
  }
}

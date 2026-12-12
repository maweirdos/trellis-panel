import { taskProgressNativeSchema } from '../../../shared/crux-task-progress-native'
import { CruxTaskProgressRuntime } from '../../services/crux/task-progress-runtime'
import { NativeTaskProgressSender } from '../../services/crux/task-progress-sender'
import { DesktopTeamError, teamTransportFailureSchema } from '../../services/team-platform/types'
import { DaemonError } from '../../platform/errors'
import type { DaemonCapabilityKernelPorts, TeamCapability } from './ports'

export async function install(ports: DaemonCapabilityKernelPorts): Promise<TeamCapability> {
  const taskProgress = new CruxTaskProgressRuntime(
    ports.context.directory,
    ports.context.userData ?? ports.context.directory,
    () => ports.assertOwner(),
    () => { ports.assertOwner(); ports.assertReady() }
  )

  return {
    id: 'team',
    dispatchRuntime(_method, raw) {
      const input = taskProgressNativeSchema.parse(raw)
      if (ports.isClosed() && !['catalog', 'read', 'official'].includes(input.operation)) {
        throw new DaemonError('E_UNAVAILABLE', 'Task execution admission is closed.')
      }
      return taskProgress.execute(input)
    },
    busy() {
      return taskProgress.busy()
    },
    createTaskProgressSender(teamDataDirectory, pin) {
      return new NativeTaskProgressSender(teamDataDirectory, pin)
    },
    extractTaskTransportFailure(error) {
      const transport = teamTransportFailureSchema.safeParse(
        (error instanceof DesktopTeamError ? error.transport : undefined)
        ?? (error && typeof error === 'object' && 'taskTransport' in error ? (error as { taskTransport?: unknown }).taskTransport : undefined)
      )
      if (!transport.success) return null
      const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : 'RUNTIME_FAILURE'
      return {
        phase: error instanceof DesktopTeamError ? (error.preparationPhase ?? 'task-read') : 'operation-guard',
        code: /^[A-Z0-9_:-]{1,100}$/.test(code) ? code : 'RUNTIME_FAILURE',
        transport: transport.data
      }
    },
    quiesce() {
      // Task progress runtime only runs active requests; idle state has zero timers.
    },
    async shutdown() {
      await taskProgress.close()
    }
  }
}

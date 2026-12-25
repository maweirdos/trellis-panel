/** Local execution is an explicit host capability. Synchronous metadata readers are projections only. */
import { randomUUID } from 'node:crypto'
import { setWorkflowAdmissionClosed } from './workflow-admission-flag'

export interface LegacyRuntimeRelease { runtimeDrained: true; releaseId: string; admission: 'closed'; sessions: 0; workflows: 0; at: number }

export interface LegacyRuntimeDrainer {
  closeAdmission(): void
  drain(): Promise<void>
  hasRemaining(): boolean | Promise<boolean>
}

const legacyDrainers = new Map<string, LegacyRuntimeDrainer>()
let drainingLegacy = false

/** 由实际加载了旧执行器的宿主进程注册；未加载的 GUI 进程无需拉入 764 KB 旧执行器分片。 */
export function registerLegacyRuntimeDrainer(name: string, drainer: LegacyRuntimeDrainer): void {
  legacyDrainers.set(name, drainer)
}

export function assertRuntimeExecutionHost(): void {
  if (!drainingLegacy && !process.argv.includes('--trellis-role=daemon')) throw Object.assign(new Error('原生执行由后台守护进程拥有；桌面不能启动第二个控制器'), { code: 'E_UNAVAILABLE' })
}

/** Actual cleanup only; never enables new admission or impersonates a dead process. */
export async function drainLegacyRuntime(): Promise<LegacyRuntimeRelease> {
  setWorkflowAdmissionClosed(true)
  for (const drainer of legacyDrainers.values()) drainer.closeAdmission()
  drainingLegacy = true
  try {
    for (const drainer of legacyDrainers.values()) await drainer.drain()
    for (const drainer of legacyDrainers.values()) {
      if (await drainer.hasRemaining()) throw new Error('原有执行器仍持有任务，不能切换后台所有权')
    }
    return { runtimeDrained: true, releaseId: randomUUID(), admission: 'closed', sessions: 0, workflows: 0, at: Date.now() }
  } finally { drainingLegacy = false }
}

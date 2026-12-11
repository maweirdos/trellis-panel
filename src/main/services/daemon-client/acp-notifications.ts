import { relative } from 'node:path'
import type { RuntimeBody, RuntimeBodyMethod } from '../../../shared/daemon-runtime'
import type { AcpMaterialChange, TimelineEventKind } from '../../../shared/types'
import { installNonDaemonTimelineForwarder } from '../host-event-sink'
import { runtimeCall } from './runtime'

/** Watcher/bridge projections carry no ownership claim; failures stay observable. */
function publish<M extends RuntimeBodyMethod>(root: string, method: M, body: RuntimeBody<M>): void {
  void runtimeCall(root, method, body).catch(error => process.emitWarning(error instanceof Error ? error.message : 'Runtime notification was not delivered', { code: 'TRELLIS_RUNTIME_OBSERVER' }))
}
export function routeWatcherEvent(root: string, path: string, event: 'add' | 'change' | 'unlink'): void {
  // Cheap source filter before the shared socket. The daemon still owns exact
  // document authorization and which Trellis changes become timeline facts.
  if (!root || !relative(root, path).replace(/\\/g, '/').startsWith('.trellis/')) return
  publish(root, 'runtime.watcher', { path, event })
}
export const routeNotifyRail = (root: string, text: string): void => publish(root, 'runtime.notify', { text })
export const emitAcpMaterialChange = (material: AcpMaterialChange): void => publish(material.projectRoot, 'runtime.materialChange', { material })
export const emitTrellisTimeline = (root: string, kind: TimelineEventKind, text: string, payload?: Record<string, unknown>, taskDir?: string): void => publish(root, 'runtime.timeline', { input: { kind, text, payload, taskDir } })

installNonDaemonTimelineForwarder(emitTrellisTimeline)

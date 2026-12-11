import type { TimelineEventKind } from '../../shared/types'

export type HostEventSink = (channel: string, payload: unknown) => void
export type NonDaemonTimelineForwarder = (
  projectRoot: string,
  kind: TimelineEventKind,
  text: string,
  payload?: Record<string, unknown>,
  taskDir?: string
) => void

interface SharedHostEventSinkState {
  hostEventSink?: HostEventSink
  windowBroadcaster?: HostEventSink
  timelineForwarder?: NonDaemonTimelineForwarder
}

const HOST_EVENT_SINK_KEY = Symbol.for('crux.host.eventSink.v1')

function state(): SharedHostEventSinkState {
  const store = globalThis as Record<symbol, SharedHostEventSinkState | undefined>
  let current = store[HOST_EVENT_SINK_KEY]
  if (!current) {
    current = {}
    store[HOST_EVENT_SINK_KEY] = current
  }
  return current
}

/** Installed once by the rendererless execution host; observers cannot affect execution. */
export function installHostEventSink(sink: HostEventSink): () => void {
  const current = state()
  if (current.hostEventSink) throw new Error('A host event sink is already installed')
  current.hostEventSink = sink
  return () => {
    if (current.hostEventSink === sink) current.hostEventSink = undefined
  }
}

export function emitHostEventSink(channel: string, payload: unknown): void {
  try {
    state().hostEventSink?.(channel, payload)
  } catch {
    process.emitWarning('Host observation delivery failed; native execution remains owned.', {
      code: 'TRELLIS_HOST_OBSERVER'
    })
  }
}

/** Registered by the Electron GUI bridge so shared services can emit without importing BrowserWindow. */
export function installWindowBroadcaster(broadcaster: HostEventSink): () => void {
  const current = state()
  current.windowBroadcaster = broadcaster
  return () => {
    if (current.windowBroadcaster === broadcaster) current.windowBroadcaster = undefined
  }
}

export function broadcastHostEvent(channel: string, payload: unknown): void {
  emitHostEventSink(channel, payload)
  state().windowBroadcaster?.(channel, payload)
}

export function installNonDaemonTimelineForwarder(forwarder: NonDaemonTimelineForwarder): void {
  state().timelineForwarder = forwarder
}

export function forwardNonDaemonTimeline(
  projectRoot: string,
  kind: TimelineEventKind,
  text: string,
  payload?: Record<string, unknown>,
  taskDir?: string
): boolean {
  const forwarder = state().timelineForwarder
  if (!forwarder) return false
  forwarder(projectRoot, kind, text, payload, taskDir)
  return true
}

export type DaemonHealthSignalKind =
  | 'version-mismatch'
  | 'unavailable'
  | 'lifecycle-completed'

export interface DaemonHealthSignal {
  readonly kind: DaemonHealthSignalKind
  readonly detail?: string
}

type Listener = (signal: DaemonHealthSignal) => void

const listeners = new Set<Listener>()

export function emitDaemonHealthSignal(signal: DaemonHealthSignal): void {
  for (const listener of [...listeners]) {
    try {
      listener(signal)
    } catch {
      // 观测信号绝不中断主业务调用链
    }
  }
}

export function subscribeDaemonHealthSignal(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

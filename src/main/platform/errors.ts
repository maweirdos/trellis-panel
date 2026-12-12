import type { DaemonFailure } from '../../shared/daemon'

const DAEMON_ERROR_BRAND = Symbol.for('crux.DaemonError')

export class DaemonError extends Error {
  readonly [DAEMON_ERROR_BRAND] = true
  constructor(readonly code: DaemonFailure['code'], message: string, readonly outcome: DaemonFailure['outcome'] = 'not-admitted') { super(message) }
  static [Symbol.hasInstance](value: unknown): boolean {
    if (this !== DaemonError) return super[Symbol.hasInstance](value)
    return typeof value === 'object' && value !== null && (DAEMON_ERROR_BRAND in value)
  }
}
export function daemonFailure(error: unknown, commandId?: string): DaemonFailure {
  return {
    ok: false, code: error instanceof DaemonError ? error.code : 'E_IO',
    error: error instanceof DaemonError ? error.message : 'Daemon operation failed; inspect native state before retrying.',
    outcome: error instanceof DaemonError ? error.outcome : 'unknown', ...(commandId ? { commandId } : {})
  }
}

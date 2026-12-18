import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DaemonError } from '@main/platform/errors'
import { readBounded } from '@main/platform/files'
import { sameOwner } from '@main/platform/windows-native'
import type { DaemonContext } from './context'
import { daemonLeaseSchema, type DaemonLease } from './lease-schema'

export function readLease(context: DaemonContext): DaemonLease | null {
  const directory = join(context.directory, 'owner')
  if (!existsSync(directory)) return null
  const entry = lstatSync(directory)
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new DaemonError('E_DENIED', 'Daemon ownership cannot be redirected to another directory.')
  try { return daemonLeaseSchema.parse(JSON.parse(readBounded(join(directory, 'lease.json'), 8192))) }
  catch { throw new DaemonError('E_UNAVAILABLE', 'Daemon ownership is incomplete, corrupt or from a future version. Preserve the owner directory and reconcile it before starting.') }
}

export function assertLease(context: DaemonContext, lease: DaemonLease): void {
  const current = readLease(context)
  if (!current || JSON.stringify(current) !== JSON.stringify(lease) || !sameOwner(current.owner, context.owner)) throw new DaemonError('E_CONFLICT', 'Daemon ownership changed; writes are fenced.')
}

import { randomUUID } from 'node:crypto'
import { mkdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DaemonError } from '@main/platform/errors'
import { writeAtomic } from '@main/platform/files'
import { processIdentity, sameOwner } from '@main/platform/windows-native'
import type { DaemonContext } from './context'
import { assertLease, readLease } from './lease-record'
import { daemonLeaseSchema, type DaemonLease } from './lease-schema'
import { assertLifecycleReleased } from './lifecycle-fence'

export { assertLease, readLease, daemonLeaseSchema, type DaemonLease }

export async function verifiedLease(context: DaemonContext): Promise<DaemonLease | null> {
  const lease = readLease(context)
  if (!lease) return null
  if (lease.identity.profileId !== context.identity.profileId || lease.identity.userId !== context.identity.userId || lease.identity.mode !== context.identity.mode || lease.owner.userId !== lease.identity.userId) throw new DaemonError('E_DENIED', 'Daemon ownership belongs to a different user or profile.')
  const actual = await processIdentity(lease.owner.pid)
  if (actual && sameOwner(actual, lease.owner)) {
    if (lease.identity.appVersion !== context.identity.appVersion || lease.identity.installationId !== context.identity.installationId) throw new DaemonError('E_VERSION', 'A different installed version owns this daemon. Stop it with its original installation before upgrading.')
    return lease
  }
  return null
}
/** Reconcile a lease left by a process that is no longer present. This is
 * safe before credential preparation because it only removes the exact owner
 * record after a fresh OS identity check and an unchanged lease re-read. A
 * live or unverifiable owner remains protected. */
export async function reconcileStaleLease(context: DaemonContext, verifyingAttemptId?: string): Promise<DaemonLease | null> {
  const previous = readLease(context)
  if (!previous) return null
  const actual = await processIdentity(previous.owner.pid)
  if (actual && sameOwner(actual, previous.owner)) return previous
  assertLifecycleReleased(context, verifyingAttemptId)
  if (JSON.stringify(readLease(context)) !== JSON.stringify(previous)) throw new DaemonError('E_CONFLICT', 'Daemon ownership changed during stale-owner verification.')
  const directory = join(context.directory, 'owner')
  writeAtomic(join(context.directory, 'previous-owner.json'), JSON.stringify(previous))
  unlinkSync(join(directory, 'lease.json'))
  rmdirSync(directory)
  return null
}
/** Requires the native Electron daemon-role lock. Expiry never authorizes replacement. */
export async function acquireLease(context: DaemonContext): Promise<DaemonLease> {
  assertLifecycleReleased(context)
  await reconcileStaleLease(context)
  if (await verifiedLease(context)) throw new DaemonError('E_CONFLICT', 'A verified daemon already owns this profile; attach to it.')
  const directory = join(context.directory, 'owner')
  const lease = daemonLeaseSchema.parse({ version: 1, epoch: randomUUID(), nonce: randomUUID(), identity: context.identity, owner: context.owner, acquiredAt: Date.now() })
  const serialized = JSON.stringify(lease)
  mkdirSync(directory)
  writeAtomic(join(directory, 'lease.json'), serialized)
  return lease
}
export function releaseLease(context: DaemonContext, lease: DaemonLease): void {
  assertLease(context, lease)
  unlinkSync(join(context.directory, 'owner', 'lease.json'))
  rmdirSync(join(context.directory, 'owner'))
}

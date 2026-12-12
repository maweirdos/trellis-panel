import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { processOwnerSchema } from '../../../shared/daemon/identity'
import { DaemonError } from '../../platform/errors'
import { readBounded } from '../../platform/files'

export const settingsCheckpointSchema = z.object({
  version: z.literal(1), phase: z.enum(['prepared', 'daemon']), commandId: z.string().uuid(),
  legacyOwner: processOwnerSchema, profileId: z.string().length(64),
  sources: z.object({ settings: z.string().length(64).nullable(), integrations: z.string().length(64).nullable() }),
  at: z.number().int().nonnegative()
}).strict()

export function settingsCheckpointPath(userData: string): string {
  return join(userData, 'daemon-v1', 'settings-owner.json')
}

export function readSettingsCheckpoint(userData: string): z.infer<typeof settingsCheckpointSchema> {
  return settingsCheckpointSchema.parse(JSON.parse(readBounded(settingsCheckpointPath(userData), 8192)))
}

export function assertLegacySettingsWriter(userData: string): void {
  if (!existsSync(settingsCheckpointPath(userData))) return
  try { readSettingsCheckpoint(userData) }
  catch { throw new DaemonError('E_UNAVAILABLE', 'The daemon settings migration checkpoint cannot be read. Preserve files and repair ownership before editing settings.') }
  throw new DaemonError('E_UNAVAILABLE', 'These settings are fenced by a daemon migration. Use the daemon settings broker from a compatible application; legacy writes are disabled.')
}

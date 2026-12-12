import { parseTeamConfig, teamConfigFromEnvironment } from './config'
import { TeamStore } from './store-client'
import { restoreTeamBackup } from './restore'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { externalDataDirectory } from './data-directory.mts'
const [mode, destination, restoreSource] = process.argv.slice(2)
if (mode === 'restore' && destination && restoreSource) console.log(JSON.stringify(restoreTeamBackup(restoreSource, externalDataDirectory(destination))))
else if (mode === 'create' && destination) {
  const config = parseTeamConfig(teamConfigFromEnvironment())
  const path = join(config.dataDir, 'team.sqlite')
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !stat.size) throw new Error('Backup requires an existing team database. Check TEAM_DATA_DIR.')
  const database = new DatabaseSync(path, { readOnly: true })
  let expectedInstanceId: string
  try {
    expectedInstanceId = z.string().uuid().parse(database.prepare("SELECT value FROM team_meta WHERE key='instanceId'").get()?.value)
  } finally { database.close() }
  const store = await TeamStore.open({ dataDir: config.dataDir, expectedInstanceId, issuer: config.oidc?.issuer ?? '', bootstrapSubject: config.bootstrapSubject, sessionTtlMs: config.sessionTtlMs, pairingTtlMs: config.pairingTtlMs, onlineTtlMs: config.onlineTtlMs })
  try { console.log(JSON.stringify(await store.backup(externalDataDirectory(destination)))) } finally { await store.close() }
} else throw new Error('Usage: npm run backup -- create <new-backup-dir> OR npm run backup -- restore <new-data-dir> <backup-dir>; stop the service before CLI backup/restore')

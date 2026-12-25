import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

export function externalDataDirectory(input: string): string {
  if (!isAbsolute(input) || (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|\\\\)/i.test(input))) {
    throw new Error('TEAM_DATA_DIR must be an absolute path outside a Git worktree.')
  }
  let current = resolve(input)
  const suffix: string[] = []
  while (!lstatSync(current, { throwIfNoEntry: false })) {
    const parent = dirname(current)
    if (parent === current) throw new Error('The team data volume is unavailable.')
    suffix.unshift(basename(current))
    current = parent
  }
  const ancestor = realpathSync.native(current)
  if (!lstatSync(ancestor).isDirectory()) throw new Error('The team data path must be a directory.')
  const target = join(ancestor, ...suffix)
  if (dirname(target) === target) throw new Error('TEAM_DATA_DIR must be a dedicated directory.')
  for (let parent = ancestor; ; parent = dirname(parent)) {
    if (lstatSync(join(parent, '.git'), { throwIfNoEntry: false })) throw new Error('TEAM_DATA_DIR resolves inside a Git worktree.')
    if (dirname(parent) === parent) break
  }
  return target
}

export function teamDataDirectory(env: NodeJS.ProcessEnv, platform = process.platform): string {
  if (env.TEAM_DATA_DIR !== undefined) return externalDataDirectory(env.TEAM_DATA_DIR)
  if (env.TEAM_DEPLOYMENT_MODE === 'intranet') throw new Error('Set TEAM_DATA_DIR explicitly for an intranet deployment.')
  const home = homedir()
  const base = platform === 'win32' ? env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    : platform === 'darwin' ? join(home, 'Library', 'Application Support') : env.XDG_DATA_HOME || join(home, '.local', 'share')
  const target = externalDataDirectory(join(base, 'crux', 'team-service'))
  const candidates = [
    resolve('team-data'),
    resolve(import.meta.dirname, '../team-data'),
    resolve(import.meta.dirname, '../../../team-data'),
    join(base, 'TrellisPanel', 'team-service'),
    join(base, 'Crux', 'team-service')
  ]
  for (const candidate of candidates) {
    if (!lstatSync(join(candidate, 'team.sqlite'), { throwIfNoEntry: false })) continue
    if (realpathSync.native(candidate) === target) continue
    throw new Error(`Existing team database at ${candidate}. Set TEAM_DATA_DIR explicitly before starting or backing up.`)
  }
  return target
}

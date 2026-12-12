import { lstatSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectExpiredPrompts } from '../src/main/platform/temporary.mts'
import { assertBuildIdle } from '../src/main/platform/build-use.mts'

const flags = new Set(process.argv.slice(2))
for (const flag of flags) {
  if (!['--all', '--dry-run', '--temp-all'].includes(flag)) throw new Error(`Unknown cleanup option ${flag}`)
}
const dryRun = flags.has('--dry-run')
const root = realpathSync.native(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
const targets = ['out', 'packages/team-web/dist', 'packages/team-service/dist']

function buildDirectory(name) {
  let directory = root
  for (const part of name.split('/')) {
    directory = join(directory, part)
    const stat = lstatSync(directory, { throwIfNoEntry: false })
    if (!stat) return
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync.native(directory) !== directory) {
      throw new Error(`拒绝清理已重定向的构建目录 ${name}`)
    }
  }
  return directory
}

const builds = flags.has('--all') ? targets.filter(name => buildDirectory(name)) : []
if (builds.length) assertBuildIdle(root, dryRun)
const removed = collectExpiredPrompts(dryRun, flags.has('--temp-all'))
const action = dryRun ? '[dry-run] 预计清理' : '已清理'
console.log(`${action} ${removed.length} 个已退出进程的指令目录`)
for (const name of builds) {
  const directory = buildDirectory(name)
  if (!directory) continue
  if (!dryRun) rmSync(directory, { recursive: true, maxRetries: 2 })
  console.log(`${action} ${name}`)
}

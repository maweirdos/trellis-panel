import { lstatSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectExpiredPrompts } from '../src/main/platform/temporary.mts'
import { reserveBuildCleanup } from '../src/main/platform/build-use.mts'
import { pruneDesktopBuilds } from './desktop-output.mts'
import { pruneNativeBuilds } from './prune-native-builds.mjs'

const flags = new Set(process.argv.slice(2))
for (const flag of flags) {
  if (!['--all', '--builds', '--dry-run', '--temp-all'].includes(flag)) throw new Error(`Unknown cleanup option ${flag}`)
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

const action = dryRun ? '[dry-run] 预计清理' : '已清理'
const all = flags.has('--all')
if (all || flags.has('--builds')) reserveBuildCleanup(root, dryRun)
const builds = all ? targets.filter(name => buildDirectory(name)) : []
if (all || flags.has('--builds')) {
  const native = !all && buildDirectory('out/daemon-native')
  const versions = native ? pruneNativeBuilds(native, dryRun) : []
  const snapshots = await pruneDesktopBuilds(root, dryRun, all)
  console.log(`${action} ${snapshots.length} 个生产构建、${versions.length} 个旧版原生组件`)
}
if (all || !flags.has('--builds')) {
  const removed = collectExpiredPrompts(dryRun, flags.has('--temp-all'))
  console.log(`${action} ${removed.length} 个已退出进程的指令目录`)
}
for (const name of builds) {
  const directory = buildDirectory(name)
  if (!directory) continue
  if (!dryRun) rmSync(directory, { recursive: true, maxRetries: 2 })
  console.log(`${action} ${name}`)
}

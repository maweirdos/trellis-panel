import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { readBounded } from '../src/main/platform/files.ts'
import { appDataDirectory, profileDirectory, profilePaths, resolveProfileRoot } from '../src/main/platform/storage-paths.ts'
import { selectedNativeBuild } from '../src/main/platform/native-build.mts'
import { desktopEntries, verifyDesktopBuild } from './desktop-output.mts'

const args = new Set(process.argv.slice(2))
const usage = 'npm run doctor -- [--json] [--production] [--verify-build]'
if (args.has('--help')) {
  console.log(usage)
  process.exit(0)
}
if ([...args].some(arg => !['--json', '--production', '--verify-build'].includes(arg))) {
  console.error(usage)
  process.exit(2)
}

const root = realpathSync.native(join(import.meta.dirname, '..'))
const mode = args.has('--production') ? 'production' : 'development'
const checks = []
function add(name, status, message, details = {}) {
  checks.push({ name, status, message, ...details })
}

async function inspect(name, failure, operation) {
  try { await operation() }
  catch { add(name, 'error', failure) }
}

function existing(parent, directory) {
  try { return profileDirectory(parent, directory, false) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

function readRecord(directory, name, limit) {
  if (!directory) return
  const path = join(directory, name)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('无效的记录文件')
  return JSON.parse(readBounded(path, limit))
}

await inspect('dependencies', '运行依赖缺失或版本不一致，请核对 npm ci 的结果。', () => {
  const lock = readRecord(root, 'package-lock.json', 16 * 1024 * 1024)
  for (const name of ['electron', 'electron-vite', 'zod', 'effect', '@agentclientprotocol/sdk']) {
    const folder = `node_modules/${name}`
    const installed = JSON.parse(readBounded(join(root, folder, 'package.json'), 256 * 1024))
    if (!installed || installed.name !== name || installed.version !== lock.packages[folder].version) throw new Error()
  }
  add('dependencies', 'ok', '桌面、构建工具和通信依赖与锁文件一致。')
})

if (mode === 'development') {
  await inspect('development', '开发入口不完整，请退出开发进程后重新执行 npm run dev。', () => {
    const output = existing(root, join(root, 'out'))
    if (!output || !existing(output, join(output, 'main'))) return add('development', 'info', '尚未生成开发入口。')
    for (const name of desktopEntries) {
      const path = join(output, name)
      const stat = lstatSync(path)
      if (!stat.isFile() || !stat.size || realpathSync.native(path) !== path) throw new Error()
    }
    add('development', 'ok', '开发入口、后台和各窗口预加载脚本已就绪。')
    if (process.platform === 'win32') {
      const native = selectedNativeBuild(join(output, 'daemon-native'))
      if (native) add('native', 'ok', '原生组件与所选版本的摘要一致。')
      else add('native', 'info', '当前开发构建未使用 Rust 原生组件。')
    }
  })
}

if (args.has('--verify-build')) {
  await inspect('build', '生产构建缺失或清单校验失败，请重新执行 npm run build。', async () => {
    const inventory = await verifyDesktopBuild(root)
    add('build', 'ok', '生产构建与发布清单一致。', inventory)
  })
}

await inspect('profile', '无法确认数据目录归属，请保留原目录并核对权限与绑定。', async () => {
  const legacy = join(appDataDirectory(), 'crux')
  const previous = lstatSync(legacy, { throwIfNoEntry: false })
  if (previous && (!previous.isDirectory() || previous.isSymbolicLink())) throw new Error()
  const profile = resolveProfileRoot(legacy, mode, root)
  if (!lstatSync(profile, { throwIfNoEntry: false })) return add('profile', 'info', '当前环境尚未初始化。')
  const paths = profilePaths(profile, mode)
  const runtime = existing(profile, paths.runtime)
  const state = existing(profile, paths.state)
  add('profile', 'ok', profile === legacy ? '使用已有配置目录。' : '使用当前环境的独立配置目录。')
  await inspect('extensions', '扩展诊断记录无法校验，请保留原文件。', async () => {
    const { extensionMetricsFile, extensionSnapshot } = await import('../src/main/platform/extension-metrics.mts')
    const raw = readRecord(existing(profile, paths.logs), extensionMetricsFile, 32768)
    if (raw === undefined) return add('extensions', 'info', '暂无扩展运行记录。')
    const { startedAt, sampledAt, entries } = extensionSnapshot.parse(raw)
    add('extensions', 'info', '最近一次后台扩展采样。', { startedAt, sampledAt })
    for (const { kind, id, ...metrics } of entries) add(`${kind}/${id}`, 'info', '运行统计', metrics)
  })
  await inspect('startup', '启动记录无法读取，请检查状态目录并保留原件。', async () => {
    const { desktopStartupFile, desktopStartupSchema } = await import('../src/main/platform/desktop-startup.mts')
    const raw = readRecord(state, desktopStartupFile, 1024)
    if (raw === undefined) return add('startup', 'info', '暂无桌面启动记录。')
    const { at, outcome, code, visibleMs, readyMs } = desktopStartupSchema.parse(raw)
    const status = outcome === 'ready' ? 'ok' : ['cancelled', 'forwarded'].includes(outcome) ? 'info' : 'error'
    add('startup', status, '最近一次桌面启动结果。', { at, outcome, code, visibleMs, readyMs })
  })
  await inspect('handoff', '交接记录无法校验，请保留原文件并检查原进程。', async () => {
    const raw = readRecord(runtime, 'lifecycle-attempt.json', 32 * 1024)
    if (raw === undefined) return add('handoff', 'info', '暂无后台交接记录。')
    const { lifecycleAttemptSchema } = await import('../src/main/daemon/lifecycle-record.mts')
    const { phase, reason } = lifecycleAttemptSchema.parse(raw)
    add('handoff', phase === 'failed' ? 'error' : phase === 'released' ? 'ok' : 'info', '最近一次后台交接。', { phase, reason })
  })
  await inspect('owner', '后台租约无法核实，请通过原应用检查后台状态。', async () => {
    const directory = runtime && existing(runtime, join(runtime, 'owner'))
    const raw = readRecord(directory, 'lease.json', 8192)
    if (raw === undefined) return add('owner', 'info', '未发现后台租约。')
    const { daemonLeaseSchema } = await import('../src/main/daemon/lease-schema.ts')
    const lease = daemonLeaseSchema.parse(raw)
    if (lease.identity.mode !== mode || lease.owner.userId !== lease.identity.userId) throw new Error()
    process.kill(lease.owner.pid, 0)
    add('owner', 'info', '租约引用的进程存在，实际服务状态需通过已认证连接确认。')
  })
})

const ok = !checks.some(check => check.status === 'error')
if (args.has('--json')) console.log(JSON.stringify({ version: 1, mode, ok, checks }))
else {
  console.log(`crux · ${mode}`)
  for (const { name, status, message, ...fields } of checks) {
    const values = Object.entries(fields).filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${key === 'at' && value <= 8.64e15 ? new Date(value).toISOString() : value}`)
    console.log(`[${status}] ${name}  ${[message, ...values].join(' ')}`)
  }
}
if (!ok) process.exitCode = 1

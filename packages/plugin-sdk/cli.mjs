import { copyFileSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { pluginApiVersion, notificationCapability, pluginLimits, pluginManifest } from '../../src/shared/contracts/plugin.mts'
import { readBounded, readBoundedBytes, writeExclusiveAtomic } from '../../src/main/platform/files.ts'
import { appDataDirectory, resolveProfileRoot } from '../../src/main/platform/storage-paths.ts'
import { parseBundle, setNotificationGrant } from '../../src/main/services/plugins/authorization.mts'
import { invokePlugin } from '../../src/main/services/plugins/process.mts'

const root = realpathSync.native(join(import.meta.dirname, '../..'))
const runtime = { executable: process.execPath, worker: join(root, 'src/main/services/plugins/plugin-worker.mjs'), electron: false }
const usage = `npm run plugin -- init <dir> <id>
npm run --silent plugin -- schema
npm run plugin -- pack <dir>
npm run plugin -- check <bundle>
npm run plugin -- enable <bundle> <sha256> <project> [--production]
npm run plugin -- disable <project> [--production]`

function profile(production) {
  const mode = production ? 'production' : 'development'
  const directory = resolveProfileRoot(join(appDataDirectory(), 'crux'), mode, root)
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('请先初始化当前环境的 crux 配置目录')
  return { root: realpathSync.native(directory), mode }
}

async function check(content, expected) {
  const { bundle, sha256 } = parseBundle(content)
  if (expected !== undefined && expected !== sha256) throw new Error('授权摘要不匹配')
  const reply = await invokePlugin(runtime, bundle, { title: 'crux', body: '通知预览' }, new AbortController().signal)
  if (!reply.ok) throw new Error(`插件兼容性检查失败（${reply.code}）`)
  const { id, version, capabilities } = bundle.manifest
  console.log(JSON.stringify({ id, version, capabilities, sha256 }))
  return sha256
}

async function run([command, ...args]) {
  const production = ['enable', 'disable'].includes(command) && args.at(-1) === '--production'
  if (production) args.pop()
  const [target, value, project] = args
  if (command === 'schema' && !args.length) {
    console.log(JSON.stringify(z.toJSONSchema(pluginManifest), null, 2))
    return
  }
  if (command === 'init' && args.length === 2) {
    const manifest = pluginManifest.parse({ apiVersion: pluginApiVersion, id: value, version: '1.0.0', entry: 'plugin.wasm', capabilities: [notificationCapability] })
    mkdirSync(target, { mode: 0o700 })
    writeExclusiveAtomic(join(target, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n')
    copyFileSync(join(import.meta.dirname, 'notification.wat'), join(target, 'plugin.wat'))
    return
  }
  if (command === 'pack' && args.length === 1) {
    const directory = realpathSync.native(target)
    const manifest = pluginManifest.parse(JSON.parse(readBounded(join(directory, 'plugin.json'), pluginLimits.manifestBytes)))
    const module = readBoundedBytes(join(directory, manifest.entry), pluginLimits.moduleBytes).toString('base64')
    const content = JSON.stringify({ manifest, module })
    await check(content)
    writeExclusiveAtomic(join(directory, 'plugin.crux'), content)
    return
  }
  if (command === 'check' && args.length === 1) {
    await check(readBounded(resolve(target), pluginLimits.bundleBytes))
    return
  }
  if (command === 'enable' && args.length === 3) {
    const content = readBounded(resolve(target), pluginLimits.bundleBytes)
    const sha256 = await check(content, value)
    setNotificationGrant(profile(production), project, { content, sha256 })
    console.log('已授权此项目使用该通知格式化插件')
    return
  }
  if (command === 'disable' && args.length === 1) {
    setNotificationGrant(profile(production), target, null)
    console.log('已关闭此项目的通知格式化插件')
    return
  }
  console.log(usage)
  if (command && command !== '--help') process.exitCode = 2
}

try { await run(process.argv.slice(2)) }
catch (error) {
  console.error(error instanceof Error && error.name === 'Error' ? error.message : '插件清单、包格式或版本无效')
  process.exitCode = 1
}

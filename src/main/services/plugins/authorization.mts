import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { notificationCapability, pluginBundle, pluginLimits, type PluginBundle } from '../../../shared/contracts/plugin.mts'
import { fileVersion, readBounded, writeAtomic } from '../../platform/files.ts'
import { profileDirectory, profilePaths, type ProfileMode } from '../../platform/storage-paths.ts'

export interface PluginProfile {
  root: string
  mode: ProfileMode
}

const grantSchema = z.object({
  version: z.literal(1),
  capability: z.literal(notificationCapability),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  content: z.string().max(pluginLimits.bundleBytes)
}).strict()
const disabled = z.object({ version: z.literal(1), disabled: z.literal(true) }).strict()
const record = z.union([disabled, grantSchema])
const digest = (data: string): string => createHash('sha256').update(data).digest('hex')

export function parseBundle(content: string): { bundle: PluginBundle; sha256: string } {
  if (Buffer.byteLength(content) > pluginLimits.bundleBytes) throw new Error('插件包超出大小限制')
  const bundle = pluginBundle.parse(JSON.parse(content))
  const bytes = Buffer.from(bundle.module, 'base64')
  if (bytes.length > pluginLimits.moduleBytes || bytes.toString('base64') !== bundle.module) throw new Error('插件模块编码无效')
  return { bundle, sha256: digest(content) }
}

function grantFile(profile: PluginProfile, project: string, create: boolean): string {
  const canonical = realpathSync.native(project)
  const stat = lstatSync(canonical, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('无法确认插件授权的项目目录')
  const name = process.platform === 'win32' ? canonical.toLowerCase() : canonical
  const key = digest(`${name}\0${stat.dev}:${stat.ino}:${stat.birthtimeNs}`)
  const directory = profileDirectory(profile.root, profilePaths(profile.root, profile.mode).plugins, create)
  return join(directory, `${key}.json`)
}

export function setNotificationGrant(profile: PluginProfile, project: string, grant: { sha256: string; content: string } | null): void {
  if (grant && parseBundle(grant.content).sha256 !== grant.sha256) throw new Error('插件摘要与授权不一致')
  const value = grant ? grantSchema.parse({ version: 1, capability: notificationCapability, ...grant }) : { version: 1, disabled: true }
  const file = grantFile(profile, project, true)
  fileVersion(file)
  writeAtomic(file, JSON.stringify(value))
}

export function notificationGrant(profile: PluginProfile, project: string) {
  let file: string
  try { file = grantFile(profile, project, false) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return
  }
  const stamp = fileVersion(file)
  if (!stamp) return
  const value = record.parse(JSON.parse(readBounded(file, pluginLimits.bundleBytes * 2 + 1024)))
  if (fileVersion(file) !== stamp) throw new Error('插件授权已变化')
  if ('disabled' in value) return
  const parsed = parseBundle(value.content)
  if (parsed.sha256 !== value.sha256) throw new Error('插件摘要不匹配')
  return { ...parsed, stamp }
}

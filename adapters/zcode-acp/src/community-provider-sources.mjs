import * as fs from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveProviderEnvironment } from './provider-config.mjs'

export * from 'node:fs'

const source = resolveProviderEnvironment(process.env)
const directory = join(source.dataBaseDir, '.zcode', 'v2')
const desktopSettings = process.env.CRUX_ZCODE_DESKTOP_SETTINGS
const dataSettings = join(directory, 'setting.json')
const excluded = new Set([join(directory, 'config.json'), join(directory, 'acp-accounts.json')])
const entry = pathToFileURL(fs.realpathSync.native(process.argv[1]))
const readers = new Set(['account-provider', 'bridge-accounts', 'team-plan-verdict', 'official-mcp-auth']
  .map(name => new URL(`./config/${name}.js`, entry).href))

function desktopPath(file) {
  if (excluded.has(file)) throw Object.assign(new Error('No desktop provider source'), { code: 'ENOENT' })
  if (file === dataSettings) return desktopSettings
  if (file === source.personalPath) source.assertCurrent()
  return file
}

export const readFileSync = (file, options) => fs.readFileSync(desktopPath(file), options)
export const lstatSync = (file, options) => fs.lstatSync(desktopPath(file), options)
export const openSync = (file, flags, mode) => fs.openSync(desktopPath(file), flags, mode)

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'node:fs' && readers.has(context.parentURL)) {
      return { url: import.meta.url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

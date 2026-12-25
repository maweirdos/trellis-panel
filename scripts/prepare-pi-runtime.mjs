/** Ship the unmodified public SDK and its installed production closure outside ASAR for external Node. */
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { preparePiTools } from './prepare-pi-tools.mjs'
import { desktopOutput } from './desktop-output.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const modules = join(root, 'node_modules')
const output = join(desktopOutput(root, true), 'pi-engine', 'node_modules')
const local = relative(root, output)
if (!local || local.startsWith('..') || isAbsolute(local)) throw new Error('Pi runtime output is outside the project')
if (!existsSync(join(dirname(output), 'engine.mjs'))) throw new Error('Build the Pi engine before preparing its dependencies')
const physicalParent = relative(realpathSync(root), realpathSync(dirname(output)))
if (!physicalParent || physicalParent.startsWith('..') || isAbsolute(physicalParent) || existsSync(output) && lstatSync(output).isSymbolicLink()) throw new Error('Pi runtime output is redirected outside the build directory')
if (existsSync(output) && readdirSync(output).some(name => name !== 'crux-pi-tools')) throw new Error('Pi runtime output is not a fresh build directory')
mkdirSync(output, { recursive: true })
const visited = new Set()
const piNames = new Set()
function locate(name, from) {
  for (let directory = from; ; directory = dirname(directory)) {
    const path = join(directory, 'node_modules', name)
    if (existsSync(join(path, 'package.json'))) return path
    if (directory === root || dirname(directory) === directory) break
  }
  throw new Error(`Missing installed Pi production dependency: ${name}`)
}
function copyPackage(name, from, optional = false) {
  let source
  try { source = locate(name, from) } catch (error) { if (optional) return; throw error }
  if (visited.has(source)) return
  visited.add(source)
  const path = relative(modules, source)
  if (path.startsWith('..') || isAbsolute(path)) throw new Error('Pi dependency resolves outside installed project modules')
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
  piNames.add(manifest.name)
  if (name.startsWith('@earendil-works/pi-') && manifest.version !== '1.4.0') throw new Error(`Mixed Pi versions: ${name}@${manifest.version}`)
  const destination = join(output, path)
  mkdirSync(destination, { recursive: true })
  const skipDirRe = /^(?:test|tests|__tests__|docs|doc|example|examples|benchmark|benchmarks|\.github|ai-docs)$/i
  const skipFileRe = /\.(?:map|d\.ts|d\.cts|d\.mts|tsbuildinfo|markdown)$/i
  const isLicenseLike = (name) => /^(?:license|notice|copying)/i.test(name)
  const shouldCopyPiAsset = (srcPath) => {
    const base = srcPath.slice(Math.max(srcPath.lastIndexOf('/'), srcPath.lastIndexOf('\\')) + 1)
    if (!base) return true
    if (lstatSync(srcPath).isDirectory()) return !skipDirRe.test(base)
    if (isLicenseLike(base)) return true
    if (skipFileRe.test(base) || base.toLowerCase().endsWith('.md')) return false
    const norm = srcPath.replace(/\\/g, '/')
    if (norm.includes('/src/') && base.endsWith('.ts')) return false
    return true
  }
  for (const entry of readdirSync(source)) {
    if (entry === 'node_modules') continue
    const entrySrc = join(source, entry)
    if (!shouldCopyPiAsset(entrySrc)) continue
    cpSync(entrySrc, join(destination, entry), { recursive: true, dereference: false, filter: shouldCopyPiAsset })
  }
  for (const dependency of Object.keys(manifest.dependencies ?? {})) copyPackage(dependency, source, Object.hasOwn(manifest.optionalDependencies ?? {}, dependency))
  for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) copyPackage(dependency, source, true)
  for (const dependency of Object.keys(manifest.peerDependencies ?? {})) if (!manifest.peerDependenciesMeta?.[dependency]?.optional) copyPackage(dependency, source)
}
copyPackage('@earendil-works/pi-coding-agent', root)
copyPackage('zod', root)
copyPackage('undici', root)
copyPackage('parse5', root)
copyPackage('css-tree', root)
await preparePiTools({ root })
// Shared host dependencies stay in ASAR. Pi-only packages ship once in the external SDK closure.
const hostVisited = new Set(), hostNames = new Set()
function collectHost(name, from, optional = false) {
  let source
  try { source = locate(name, from) } catch (error) { if (optional) return; throw error }
  if (hostVisited.has(source)) return
  hostVisited.add(source)
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
  hostNames.add(manifest.name)
  for (const dependency of Object.keys(manifest.dependencies ?? {})) collectHost(dependency, source, Object.hasOwn(manifest.optionalDependencies ?? {}, dependency))
  for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) collectHost(dependency, source, true)
  for (const dependency of Object.keys(manifest.peerDependencies ?? {})) collectHost(dependency, source, Boolean(manifest.peerDependenciesMeta?.[dependency]?.optional))
}
const project = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
for (const name of Object.keys(project.dependencies)) if (name !== '@earendil-works/pi-coding-agent') collectHost(name, root)
const exclusions = [...piNames].filter(name => !hostNames.has(name)).sort().map(name => `!**/node_modules/${name}{,/**/*}`)
writeFileSync(join(dirname(output), 'sdk-manifest.json'), JSON.stringify({ version: '1.4.0', packages: visited.size, exclusions }, null, 2))
console.log(`Prepared Pi 1.4.0 external runtime: ${visited.size} production packages`)

import { build } from 'esbuild'
import { existsSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

const kbEngineRoot = resolve('..', 'kb-engine', 'src')
const sharedRoot = resolve('..', '..', 'src', 'shared')
const teamServiceRoot = resolve('src')

function resolveLocalModule(basePath) {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.mts`,
    `${basePath}.js`,
    `${basePath}.mjs`,
    `${basePath}.json`,
    resolve(basePath, 'index.ts'),
    resolve(basePath, 'index.mts'),
    resolve(basePath, 'index.js'),
    resolve(basePath, 'index.mjs')
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

const resolveAliasPlugin = {
  name: 'resolve-team-service-aliases',
  setup(b) {
    b.onResolve({ filter: /^@(?:kb-engine|shared|team-service)(?:\/.*)?$/ }, (args) => {
      let basePath = null
      if (args.path === '@kb-engine') {
        basePath = resolve(kbEngineRoot, 'index.ts')
      } else if (args.path.startsWith('@kb-engine/')) {
        basePath = resolve(kbEngineRoot, args.path.slice('@kb-engine/'.length))
      } else if (args.path.startsWith('@shared/')) {
        basePath = resolve(sharedRoot, args.path.slice('@shared/'.length))
      } else if (args.path.startsWith('@team-service/')) {
        basePath = resolve(teamServiceRoot, args.path.slice('@team-service/'.length))
      }
      if (!basePath) return null
      const resolved = resolveLocalModule(basePath)
      if (!resolved) {
        return { errors: [{ text: `Unable to resolve alias "${args.path}" from "${args.importer}"` }] }
      }
      return { path: resolved }
    })
  }
}

await mkdir('dist', { recursive: true })
await build({
  entryPoints: {
    index: 'src/index.ts',
    cli: 'src/cli.ts',
    'store-worker': 'src/store-worker.ts',
    backup: 'src/backup.ts'
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  outExtension: { '.js': '.mjs' },
  packages: 'external',
  plugins: [resolveAliasPlugin],
  sourcemap: true
})

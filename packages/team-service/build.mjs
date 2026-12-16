import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
const kbEngineRoot = resolve('..', 'kb-engine', 'src')
const kbEnginePlugin = {
  name: 'resolve-kb-engine',
  setup(b) {
    b.onResolve({ filter: /^@kb-engine(?:\/.*)?$/ }, (args) => {
      const sub = args.path === '@kb-engine' ? 'index.ts' : args.path.slice('@kb-engine/'.length)
      return { path: resolve(kbEngineRoot, sub.endsWith('.ts') ? sub : `${sub}.ts`) }
    })
  }
}
await mkdir('dist', { recursive: true })
await build({ entryPoints: { index: 'src/index.ts', cli: 'src/cli.ts', 'store-worker': 'src/store-worker.ts', backup: 'src/backup.ts' }, outdir: 'dist', bundle: true, platform: 'node', target: 'node24', format: 'esm', outExtension: { '.js': '.mjs' }, packages: 'external', plugins: [kbEnginePlugin], sourcemap: true })

/**
 * Builds the Crux Mobile Remote Control SPA (`packages/mobile-app`) using the
 * root Vite toolchain and mirrors the static output into `out/mobile-app/`
 * (or a managed desktop build output directory during `npm run build` / `dist`).
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const defaultRoot = realpathSync.native(resolve(dirname(fileURLToPath(import.meta.url)), '..'))

function assertInsideRoot(root, target, label) {
  const rel = relative(root, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`${label} is outside the repository root: ${target}`)
  }
}

export function buildMobileApp({
  root = defaultRoot,
  outputDir = join(root, 'out', 'mobile-app'),
} = {}) {
  const pkgDir = join(root, 'packages', 'mobile-app')
  const configPath = join(pkgDir, 'vite.config.ts')
  const distDir = join(pkgDir, 'dist')
  if (!existsSync(configPath)) {
    throw new Error(`Missing mobile app Vite config: ${configPath}`)
  }

  const requireFromRoot = createRequire(join(root, 'package.json'))
  const viteBin = resolve(dirname(requireFromRoot.resolve('vite/package.json')), 'bin/vite.js')

  const result = spawnSync(process.execPath, [viteBin, 'build', '--config', configPath], {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`Mobile app Vite build failed (exit ${result.status ?? 1})`)
  }
  if (!existsSync(join(distDir, 'index.html'))) {
    throw new Error(`Mobile app build did not produce ${join(distDir, 'index.html')}`)
  }

  assertInsideRoot(root, outputDir, 'Mobile app output directory')
  const parent = dirname(outputDir)
  mkdirSync(parent, { recursive: true })
  assertInsideRoot(realpathSync.native(root), realpathSync.native(parent), 'Mobile app output parent')

  if (existsSync(outputDir)) {
    const stat = lstatSync(outputDir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing to overwrite non-directory or symlink at ${outputDir}`)
    }
    rmSync(outputDir, { recursive: true, force: true })
  }
  mkdirSync(outputDir, { recursive: true })
  cpSync(distDir, outputDir, { recursive: true, dereference: true })

  console.log(`[crux] mobile-app → ${relative(root, outputDir)}`)
  return { distDir, outputDir }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  buildMobileApp()
}

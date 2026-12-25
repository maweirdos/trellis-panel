import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'electron-vite'
import { useBuild } from '../src/main/platform/build-use.mts'
import { profileDirectory } from '../src/main/platform/storage-paths.ts'
import { beginDesktopBuild, desktopOutput, inspectDesktopBuild, publishDesktopBuild } from './desktop-output.mts'
import { buildMobileApp } from './build-mobile.mjs'
import { prepareDesktop } from './prepare-desktop.mjs'
import { prepareSpeechRuntime } from './prepare-speech-runtime.mjs'

const root = realpathSync.native(join(import.meta.dirname, '..'))
const [target, ...args] = process.argv.slice(2)
if (!['build', 'dist', 'dist:dir'].includes(target) || args.length) throw new Error('请使用 build、dist 或 dist:dir，不要覆盖受管输出目录')
const packaged = target !== 'build'
useBuild(root)
const id = beginDesktopBuild(root)
process.env.CRUX_BUILD_ID = id
console.log(`[crux] ${target} → dist/desktop/${id}/out`)
await prepareDesktop(root, true)
await build({ root })
buildMobileApp({ root, outputDir: join(desktopOutput(root, true), 'mobile-app') })
if (packaged) {
  await import('./prepare-pi-runtime.mjs')
  await prepareSpeechRuntime(root)
}
const manifest = await inspectDesktopBuild(root, packaged)
if (packaged) {
  const destination = profileDirectory(root, join(root, 'release', id))
  const { packageDesktop } = await import('./package-desktop.mjs')
  await packageDesktop({ output: destination, unpacked: target === 'dist:dir' })
  console.log(`[crux] ${destination}`)
}
await publishDesktopBuild(root, manifest)
console.log(`[crux] ${manifest.files} files · SHA-256 ${manifest.sha256}`)

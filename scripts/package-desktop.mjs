import builder from 'electron-builder'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { desktopOutput } from './desktop-output.mts'
import { useBuild } from '../src/main/platform/build-use.mts'
import { nativeBinaries, selectedNativeBuild } from '../src/main/platform/native-build.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// 纯渲染端依赖在 electron-vite build 时已全部内联打包至 out/renderer/；
// @open-artifact/cli 与 transcribe-cpp 已通过 extraResources 独立打包至 resources/open-artifact 与 resources/speech，
// 打包态下 app.asar 内无需重复携带这批包的独有依赖闭包。
const ASAR_EXCLUDED_ROOT_DEPS = new Set([
  '@base-ui/react',
  '@floating-ui/dom',
  '@legendapp/list',
  '@open-artifact/cli',
  '@pierre/diffs',
  '@tiptap/react',
  '@xterm/addon-fit',
  '@xterm/addon-search',
  '@xterm/addon-serialize',
  '@xterm/addon-unicode11',
  '@xterm/addon-web-links',
  '@xterm/addon-webgl',
  '@xterm/xterm',
  '@xyflow/react',
  '@zip.js/zip.js',
  'clsx',
  'dompurify',
  'lucide-react',
  'mammoth',
  'mermaid',
  'pdfjs-dist',
  'qrcode',
  'react',
  'react-dom',
  'react-markdown',
  'rehype-sanitize',
  'remark-gfm',
  'transcribe-cpp',
  'zustand'
])

function resolvePkgDir(name, fromDir) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', ...name.split('/'))
    if (existsSync(join(candidate, 'package.json'))) return candidate
    if (dir === root || dirname(dir) === dir) return null
  }
}

function collectClosureNames(rootNames) {
  const visitedDirs = new Set()
  const names = new Set()
  const queue = [...rootNames].map((name) => [name, root])
  while (queue.length > 0) {
    const [name, fromDir] = queue.shift()
    const dir = resolvePkgDir(name, fromDir)
    if (!dir || visitedDirs.has(dir)) continue
    visitedDirs.add(dir)
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    if (typeof manifest.name === 'string') names.add(manifest.name)
    for (const dep of Object.keys({ ...(manifest.dependencies ?? {}), ...(manifest.optionalDependencies ?? {}) })) {
      queue.push([dep, dir])
    }
  }
  return names
}

function computeAsarExclusions() {
  const project = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const allDeps = Object.keys(project.dependencies ?? {})
  const hostRoots = allDeps.filter(
    (name) => !ASAR_EXCLUDED_ROOT_DEPS.has(name) && name !== '@earendil-works/pi-coding-agent'
  )
  const excludedRoots = allDeps.filter((name) => ASAR_EXCLUDED_ROOT_DEPS.has(name))
  const hostClosure = collectClosureNames(hostRoots)
  const excludedClosure = collectClosureNames(excludedRoots)
  return [...excludedClosure]
    .filter((name) => !hostClosure.has(name))
    .sort()
    .map((name) => `!**/node_modules/${name}{,/**/*}`)
}

function option(name) {
  const index = process.argv.indexOf(name)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  if (!value || !isAbsolute(value)) throw new Error(`${name} requires an absolute path`)
  return resolve(value)
}
function packageInputs() {
  const input = desktopOutput(root, true)
  const sdk = JSON.parse(readFileSync(join(input, 'pi-engine/sdk-manifest.json'), 'utf8'))
  if (sdk.version !== '1.4.0' || !Array.isArray(sdk.exclusions) || sdk.exclusions.some(pattern => typeof pattern !== 'string' || !/^!\*\*\/node_modules\/[\w@/.-]+\{,\/\*\*\/\*\}$/.test(pattern))) throw new Error('Pi packaging inventory is invalid; prepare the pinned runtime first')
  const nativeBuild = process.platform === 'win32' ? selectedNativeBuild(join(input, 'daemon-native')) : undefined
  return {
    ...(nativeBuild ? { extraResources: [{ from: nativeBuild.directory, to: 'daemon-native', filter: [...nativeBinaries] }] } : {}),
    files: [...new Set([...sdk.exclusions, ...computeAsarExclusions()])]
  }
}

export async function packageDesktop({ output, unpacked, prepackaged }) {
  await builder.build({
    projectDir: root,
    targets: builder.Platform.WINDOWS.createTarget(unpacked ? 'dir' : undefined, builder.Arch.x64),
    ...(prepackaged ? { prepackaged } : {}),
    publish: 'never',
    config: {
      ...(output ? { directories: { output } } : {}),
      ...(prepackaged ? {} : packageInputs())
    }
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const prepackaged = option('--prepackaged')
  if (!prepackaged) throw new Error('请通过 npm run dist 或 npm run dist:dir 生成完整桌面包')
  useBuild(root)
  await packageDesktop({ output: option('--output'), prepackaged })
}

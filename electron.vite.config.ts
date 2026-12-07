import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { resolve, relative, dirname } from 'path'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import esbuild from 'esbuild'
import type { Plugin } from 'vite'
import { reactHookRefresh } from './scripts/vite-hook-refresh'
import { canonicalTeamOrigin } from './src/main/services/team-platform/http'

const DEFAULT_DESKTOP_TEAM_ORIGIN = 'http://127.0.0.1:5441'

function desktopTeamOrigin(command: 'build' | 'serve'): string {
  const configured = process.env.CRUX_TEAM_SERVICE_ORIGIN
  if (configured === undefined) return command === 'serve' ? DEFAULT_DESKTOP_TEAM_ORIGIN : ''
  try {
    return canonicalTeamOrigin(configured, command === 'serve')
  } catch (error) {
    throw new Error(`Invalid CRUX_TEAM_SERVICE_ORIGIN: ${error instanceof Error ? error.message : error}`)
  }
}

const ROLE_TARGETS: ReadonlyArray<readonly [string, string]> = [
  ['src/main/daemon/gui-scope.ts', 'gui-scope.js'],
  ['src/main/daemon/host.ts', 'daemon-host.js'],
  ['src/main/daemon/control.ts', 'daemon-control.js'],
  ['src/main/daemon/maintenance.ts', 'daemon-maintenance.js'],
  ['src/main/daemon/cli.ts', 'daemon-cli.js']
]

/** 仅在对应会话引擎首次启动时按需加载的重型协议内核（含 1.4 MiB 生成 schema 与 effect/rpc）。 */
const DAEMON_LAZY_TARGETS: ReadonlyArray<readonly [string, string]> = [
  ['src/main/services/conversation/providers/codex/app-server/runtime.ts', 'daemon-codex-app-server.js'],
  ['src/main/services/acp/core/runtime.ts', 'daemon-acp-core.js']
]

function externalizeDaemonLazyChunksPlugin(): esbuild.Plugin {
  const map = new Map<string, string>()
  for (const [entry, filename] of DAEMON_LAZY_TARGETS) {
    const abs = resolve(__dirname, entry).replace(/\\/g, '/').toLowerCase()
    const noExt = abs.replace(/\.ts$/, '')
    map.set(abs, `./${filename}`)
    map.set(noExt, `./${filename}`)
  }
  return {
    name: 'externalize-daemon-lazy-chunks',
    setup(build) {
      build.onResolve({ filter: /(?:app-server\/runtime|core\/runtime)(?:\.ts)?$/ }, (args) => {
        if (!args.resolveDir) return null
        const candidate = resolve(args.resolveDir, args.path).replace(/\\/g, '/').toLowerCase()
        const target = map.get(candidate)
        return target ? { path: target, external: true } : null
      })
    }
  }
}

const WORKER_TARGETS: ReadonlyArray<readonly [string, string]> = [
  ['src/main/services/knowledge-browse-worker.ts', 'knowledge-browse-worker.js'],
  ['src/main/services/documents/diff-worker.ts', 'diff-worker.js'],
  ['src/main/services/observability/observation-worker.ts', 'observation-worker.js'],
  ['src/main/services/acp/history-worker.ts', 'history-worker.js'],
  ['src/main/services/workflow-control/worker.ts', 'workflow-control-worker.js'],
  ['src/main/services/team-platform/store-worker.ts', 'team-desktop-worker.js'],
  ['src/main/services/creations/whiteboard-v2-worker.ts', 'whiteboard-v2-worker.js']
]

function scanSourceFiles(directory: string, out: string[], manifestEntries: string[]): void {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const file = resolve(directory, item.name)
    if (item.isDirectory()) scanSourceFiles(file, out, manifestEntries)
    else if (item.name.endsWith('.ts') || item.name.endsWith('.json')) {
      if (item.name.endsWith('.ts')) out.push(file)
      try {
        const st = statSync(file, { bigint: true })
        manifestEntries.push(`${relative(__dirname, file)}:${st.size}:${st.mtimeNs}`)
      } catch { /* ignore transient file */ }
    }
  }
}

const KEPT_SHIKI_LANGS = new Set([
  'typescript', 'tsx', 'javascript', 'jsx', 'json', 'jsonc', 'json5', 'jsonl',
  'html', 'html-derivative', 'css', 'scss', 'sass', 'less', 'vue', 'vue-html', 'svelte', 'astro',
  'python', 'go', 'rust', 'java', 'kotlin', 'c', 'cpp', 'csharp', 'swift', 'objective-c', 'objective-cpp',
  'ruby', 'php', 'shellscript', 'shellsession', 'powershell', 'bat', 'nushell',
  'sql', 'plsql', 'graphql', 'yaml', 'toml', 'ini', 'dotenv', 'xml', 'xsl',
  'markdown', 'mdx', 'diff', 'git-commit', 'git-rebase',
  'docker', 'makefile', 'cmake', 'nginx', 'apache', 'hcl', 'terraform', 'proto', 'prisma',
  'lua', 'r', 'dart', 'scala', 'elixir', 'erlang', 'haskell', 'zig', 'perl', 'groovy', 'solidity',
  'regexp', 'csv', 'tsv', 'log', 'mermaid', 'latex', 'tex', 'nix', 'awk', 'http', 'vim',
  'jq', 'ssh-config', 'codeowners', 'systemd', 'gherkin'
])

const KEPT_SHIKI_THEMES = new Set([
  'github-light', 'github-dark', 'github-light-default', 'github-dark-default', 'min-light', 'min-dark'
])

/** 剔除独立 Worker 内未使用的 60+ 份 zod v4 多语言错误文案（每个 Worker 节省 ~350 KB 磁盘与解析开销）。 */
function stripUnusedZodLocalesEsbuildPlugin(): esbuild.Plugin {
  return {
    name: 'strip-unused-zod-locales',
    setup(build) {
      build.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.(?:m?js|cjs)$/ }, (args) => ({
        contents: 'export { default as en } from "./en.js";\nexport { default as zhCN } from "./zh-CN.js";\n',
        loader: 'js',
        resolveDir: dirname(args.path)
      }))
    }
  }
}

const VIRTUAL_STUB_ONIGURUMA = '\0crux-stub-shiki-oniguruma'

/** 生产构建裁剪渲染端未使用的 150+ 冷门 Shiki 语法、60+ 冗余主题、未启用的 oniguruma WASM 引擎与 zod 多语言包。 */
function pruneRendererAssetsPlugin(): Plugin {
  const filterBundleEntries = (code: string, keep: ReadonlySet<string>): string => {
    const startIdx = code.indexOf('[\n\t{')
    const endIdx = code.indexOf('\n];')
    if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) return code
    const body = code.slice(startIdx + 2, endIdx)
    const entries = body.split(/\n\t\},\n\t\{/)
    const kept = entries.filter((entry) => {
      const m = entry.match(/"id":\s*"([^"]+)"/)
      return m ? keep.has(m[1]) : true
    })
    if (kept.length === entries.length) return code
    const normalized = kept.map((entry, index) => {
      let item = entry
      if (index > 0 && !item.startsWith('\t{')) item = `\t{${item}`
      if (!item.startsWith('\t{')) item = `\t{${item.replace(/^\t*\{/, '')}`
      if (!item.endsWith('\t}')) item = `${item}\n\t}`
      return item
    })
    return `${code.slice(0, startIdx + 2)}${normalized.join(',\n')}${code.slice(endIdx)}`
  }
  return {
    name: 'prune-renderer-unused-assets',
    enforce: 'pre',
    resolveId(source) {
      // 全仓显式指定 preferredHighlighter: 'shiki-js'，从不加载 622 KB oniguruma WASM 引擎。
      if (source === 'shiki/engine/oniguruma') return VIRTUAL_STUB_ONIGURUMA
      return null
    },
    load(id) {
      if (id === VIRTUAL_STUB_ONIGURUMA) {
        return 'export function createOnigurumaEngine() { throw new Error("shiki-js highlighter is used"); }\nexport function loadWasm() { throw new Error("shiki-js highlighter is used"); }\n'
      }
      return null
    },
    transform(code, id) {
      const normalized = id.replace(/\\/g, '/')
      if (normalized.endsWith('/@shikijs/engine-oniguruma/dist/wasm-inlined.mjs') || normalized.endsWith('/@shikijs/engine-oniguruma/dist/wasm-inlined.js')) {
        return {
          code: 'export const wasmBinary = new Uint8Array(0);\nexport const getWasmInstance = async () => { throw new Error("shiki-js highlighter is used"); };\nexport default getWasmInstance;\n',
          map: null
        }
      }
      if (normalized.endsWith('/zod/v4/locales/index.js') || normalized.endsWith('/zod/v4/locales/index.mjs')) {
        return { code: 'export { default as en } from "./en.js";\nexport { default as zhCN } from "./zh-CN.js";\n', map: null }
      }
      if (normalized.includes('/shiki/dist/langs-bundle-full-') && normalized.endsWith('.mjs')) {
        return { code: filterBundleEntries(code, KEPT_SHIKI_LANGS), map: null }
      }
      if (normalized.endsWith('/shiki/dist/themes.mjs')) {
        return { code: filterBundleEntries(code, KEPT_SHIKI_THEMES), map: null }
      }
      return null
    }
  }
}

/**
 * 统一并发编排所有主进程角色 bundle、独立 worker 与 Pi 引擎：
 * - 单次遍历源码树注册 watch，并计算覆盖全部源码路径/大小/mtimeNs 与构建配置的精确 SHA-256 清单指纹；
 * - dev（serve）下仅当输入清单指纹完全一致且目标产物非空时复用，杜绝 git 切分支/删文件导致陈旧产物；
 * - 生产 build 始终全量重新构建，完全保持原有隔离边界与产物路径不变。
 */
function bundleMainCompanions(isDevServe: boolean): Plugin {
  let sourceFingerprint = ''
  const stampPath = resolve(__dirname, 'node_modules/.cache/crux/main-companions-stamp.json')
  return {
    name: 'bundle-main-companions',
    apply: 'build',
    buildStart() {
      const files: string[] = []
      const manifestEntries: string[] = []
      scanSourceFiles(resolve(__dirname, 'src/main'), files, manifestEntries)
      scanSourceFiles(resolve(__dirname, 'src/shared'), files, manifestEntries)
      for (const extra of ['package.json', 'electron.vite.config.ts', 'resources/brand/identity.json']) {
        try {
          const st = statSync(resolve(__dirname, extra), { bigint: true })
          manifestEntries.push(`${extra}:${st.size}:${st.mtimeNs}`)
        } catch { /* ignore */ }
      }
      manifestEntries.sort()
      sourceFingerprint = createHash('sha256').update(manifestEntries.join('\n')).digest('hex')
      for (const file of files) this.addWatchFile(file)
    },
    async closeBundle() {
      let cachedFingerprint = ''
      if (isDevServe && existsSync(stampPath)) {
        try {
          const parsed = JSON.parse(readFileSync(stampPath, 'utf8')) as { fingerprint?: string } | null
          if (parsed?.fingerprint) cachedFingerprint = parsed.fingerprint
        } catch { /* rebuild */ }
      }
      const sameInputs = isDevServe && Boolean(sourceFingerprint) && cachedFingerprint === sourceFingerprint
      const freshOutput = (outPath: string): boolean => {
        if (!sameInputs || !existsSync(outPath)) return false
        try { return statSync(outPath).size > 0 } catch { return false }
      }
      const tasks: Promise<unknown>[] = []

      const piEngineOut = resolve(__dirname, 'out/pi-engine/engine.mjs')
      const piCompletionOut = resolve(__dirname, 'out/pi-engine/text-completion.mjs')
      if (!freshOutput(piEngineOut) || !freshOutput(piCompletionOut)) {
        tasks.push(esbuild.build({
          entryPoints: {
            engine: resolve(__dirname, 'src/main/services/pi/engine.ts'),
            'text-completion': resolve(__dirname, 'src/main/services/pi/engine/text-completion.ts')
          },
          outdir: resolve(__dirname, 'out/pi-engine'),
          outExtension: { '.js': '.mjs' },
          bundle: true,
          packages: 'external',
          platform: 'node',
          format: 'esm',
          target: 'node24',
          minify: !isDevServe,
          treeShaking: true,
          logLevel: 'warning'
        }))
      }

      const daemonLazyPlugin = externalizeDaemonLazyChunksPlugin()
      for (const [entry, filename] of ROLE_TARGETS) {
        const outfile = resolve(__dirname, 'out/main', filename)
        if (freshOutput(outfile)) continue
        tasks.push(esbuild.build({
          entryPoints: [resolve(__dirname, entry)],
          outfile,
          bundle: true,
          packages: 'external',
          external: ['electron'],
          format: 'cjs',
          platform: 'node',
          target: 'node22',
          minify: !isDevServe,
          treeShaking: true,
          plugins: [daemonLazyPlugin],
          logLevel: 'warning'
        }))
      }

      for (const [entry, filename] of DAEMON_LAZY_TARGETS) {
        const outfile = resolve(__dirname, 'out/main', filename)
        if (freshOutput(outfile)) continue
        tasks.push(esbuild.build({
          entryPoints: [resolve(__dirname, entry)],
          outfile,
          bundle: true,
          packages: 'external',
          external: ['electron'],
          format: 'cjs',
          platform: 'node',
          target: 'node22',
          minify: !isDevServe,
          treeShaking: true,
          logLevel: 'warning'
        }))
      }

      const zodLocalePlugin = stripUnusedZodLocalesEsbuildPlugin()
      for (const [entry, filename] of WORKER_TARGETS) {
        const outfile = resolve(__dirname, 'out/main', filename)
        if (freshOutput(outfile)) continue
        tasks.push(esbuild.build({
          entryPoints: [resolve(__dirname, entry)],
          outfile,
          bundle: true,
          format: 'cjs',
          platform: 'node',
          target: 'node22',
          minify: !isDevServe,
          treeShaking: true,
          plugins: [zodLocalePlugin],
          logLevel: 'warning'
        }))
      }

      await Promise.all(tasks)
      if (isDevServe && sourceFingerprint) {
        try {
          mkdirSync(resolve(__dirname, 'node_modules/.cache/crux'), { recursive: true })
          writeFileSync(stampPath, JSON.stringify({ fingerprint: sourceFingerprint }))
        } catch { /* ignore */ }
      }
    }
  }
}

export default defineConfig(({ command }) => ({
  main: {
    plugins: [
      externalizeDepsPlugin(),
      bundleMainCompanions(command === 'serve')
    ],
    build: {
      minify: command === 'build',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/bootstrap.ts'),
          gui: resolve(__dirname, 'src/main/index.ts')
        },
        // Sibling role bundles emitted in closeBundle are resolved at runtime from out/main.
        // gui + desktop-runtime-deps are code-split by Rollup so module singletons stay unified.
        external: ['electron', './gui-scope.js', './daemon-host.js', './daemon-control.js', './daemon-maintenance.js'],
        output: { format: 'cjs', entryFileNames: '[name].js', chunkFileNames: 'gui-shared-[name]-[hash].js' }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin(), {
      name: 'bundle-docx-sandbox-preload', apply: 'build', async closeBundle() {
        await esbuild.build({ entryPoints: [resolve(__dirname, 'src/preload/docx-preview.ts')],
          outfile: resolve(__dirname, 'out/preload/docx-preview.js'), bundle: true, platform: 'node',
          format: 'cjs', target: 'node22', external: ['electron'], minify: command === 'build', treeShaking: true, logLevel: 'warning' })
      }
    }],
    build: {
      minify: command === 'build',
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') },
        external: ['electron'],
        output: { format: 'cjs', entryFileNames: '[name].js' }
      }
    }
  },
  renderer: {
    define: {
      __CRUX_TEAM_SERVICE_ORIGIN__: JSON.stringify(desktopTeamOrigin(command))
    },
    optimizeDeps: {
      // 预先把首屏、图标库、编辑器、Markdown 与状态管理重型依赖全部预构建为单文件缓存，
      // 消除 dev 模式下打开主窗和首次点击「对话」时上千个 ESM 小模块请求与中途触发重打包的 2-4s 卡顿。
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'zustand',
        'clsx',
        'lucide-react',
        '@base-ui/react',
        '@floating-ui/dom',
        '@legendapp/list/react',
        'zod',
        'effect',
        'effect/Effect',
        'effect/Schema',
        'effect/Option',
        'react-markdown',
        'remark-gfm',
        'rehype-sanitize',
        'dompurify',
        'marked',
        '@pierre/diffs',
        '@tiptap/core',
        '@tiptap/react',
        '@tiptap/react/menus',
        '@tiptap/markdown',
        '@tiptap/starter-kit',
        '@tiptap/extension-list',
        '@tiptap/extension-table',
        '@tiptap/pm/model',
        '@tiptap/pm/state',
        '@tiptap/pm/history'
      ]
    },
    root: resolve(__dirname, 'src/renderer'),
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
        '@': resolve(__dirname, 'src/renderer/src')
      }
    },
    server: {
      port: 5373,
      strictPort: true,
      // 仅预热轻量受限首屏入口 ./src/main.tsx（及其全局样式），
      // 避免一次性把 7 个巨型业务模块压入 Vite 单线程导致首窗请求排队阻塞数秒；
      // 主应用与对话工作台分包在首窗亮屏后、后台连接期间由 preloadApp 异步预取。
      warmup: {
        clientFiles: ['./src/main.tsx']
      }
    },
    plugins: [pruneRendererAssetsPlugin(), reactHookRefresh(resolve(__dirname, 'src/renderer/src')), react()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/renderer/index.html'), 'docx-preview': resolve(__dirname, 'src/renderer/docx-preview.html') },
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined
            const normalized = id.replace(/\\/g, '/')
            if (normalized.includes('/@tiptap/') || normalized.includes('/prosemirror-') || normalized.includes('/linkifyjs/')) return 'vendor-tiptap'
            if (normalized.includes('/effect/')) return 'vendor-effect'
            if (normalized.includes('/zod/')) return 'vendor-zod'
            if (normalized.includes('/react-markdown/') || normalized.includes('/remark-') || normalized.includes('/rehype-') || normalized.includes('/micromark') || normalized.includes('/mdast-') || normalized.includes('/hast-') || normalized.includes('/unified/') || normalized.includes('/marked/')) return 'vendor-markdown'
            if (normalized.includes('/@legendapp/list/')) return 'vendor-legend-list'
            if (normalized.includes('/@base-ui/')) return 'vendor-base-ui'
            return undefined
          }
        }
      }
    }
  }
}))

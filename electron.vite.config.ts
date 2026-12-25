import { defineConfig, type UserConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { resolve, relative, dirname, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import esbuild from 'esbuild'
import { rolldown, type OutputChunk } from 'rolldown'
import ts from 'typescript'
import { DevEnvironment, type Plugin, type TransformResult } from 'vite'
import { reactHookRefresh } from './scripts/vite-hook-refresh'
import { desktopOutput } from './scripts/desktop-output.mts'
import { preloadEntries } from './src/main/platform/preload-entries.mts'
import { DAEMON_CAPABILITY_IDS } from './src/shared/daemon/method-manifest'
import { canonicalTeamOrigin } from './src/main/services/team-platform/http'

const DEFAULT_DESKTOP_TEAM_ORIGIN = 'http://127.0.0.1:5441'

/** Keep Vite's original maps in its module graph for DevTools and HMR. Sending
 * them inline makes Chromium retain a second, base64 copy with every script. */
class RendererDevEnvironment extends DevEnvironment {
  override async transformRequest(url: string): Promise<TransformResult | null> {
    const result = await super.transformRequest(url)
    if (!result?.map?.mappings) return result
    // Only ordinary files have a sibling .map route. Vite owns virtual modules,
    // plugin-specific queries, CSS and the dependency optimizer's version keys.
    const file = /\/([\w.-]+\.[cm]?[jt]sx?)(?:\?(?:t=\d+|v=[\da-f]+))?$/i.exec(url)
    if (!file || !/^\/(?:src|@fs|node_modules)\//.test(url)) return result
    return {
      ...result,
      code: `${result.code}\n//# sourceMappingURL=${file[1]}.map`,
      map: { mappings: '' }
    }
  }
}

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
  ['src/main/daemon/control.ts', 'daemon-control.js'],
  ['src/main/daemon/maintenance.ts', 'daemon-maintenance.js'],
  ['src/main/daemon/cli.ts', 'daemon-cli.js']
]

/** 仅在对应会话引擎首次启动时按需加载的重型协议内核（含 1.4 MiB 生成 schema 与 effect/rpc）。 */
const DAEMON_LAZY_TARGETS: ReadonlyArray<readonly [string, string]> = [
  ['src/main/services/conversation/providers/codex/app-server/runtime.ts', 'daemon-codex-app-server.js'],
  ['src/main/services/acp/core/runtime.ts', 'daemon-acp-core.js']
]

/** Daemon 按业务域懒加载的能力模块（独立 CJS 产物，由 DaemonCapabilityLoader 按需加载，启动期零解析零执行）。 */
const DAEMON_CAPABILITY_TARGETS = DAEMON_CAPABILITY_IDS.map(id =>
  [`src/main/daemon/capabilities/${id}.ts`, `daemon-cap-${id}.js`] as const
)

function resolveLocalAliasFile(basePath: string): string | null {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.mts`,
    `${basePath}.cts`,
    `${basePath}.js`,
    `${basePath}.mjs`,
    `${basePath}.cjs`,
    `${basePath}.json`,
    resolve(basePath, 'index.ts'),
    resolve(basePath, 'index.tsx'),
    resolve(basePath, 'index.mts'),
    resolve(basePath, 'index.js'),
    resolve(basePath, 'index.mjs')
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function resolveNodeAliasSpecifier(specifier: string): string | null {
  const queryIdx = specifier.indexOf('?')
  const clean = queryIdx >= 0 ? specifier.slice(0, queryIdx) : specifier
  const query = queryIdx >= 0 ? specifier.slice(queryIdx) : ''
  let basePath: string | null = null
  if (clean === '@kb-engine') basePath = resolve(__dirname, 'packages/kb-engine/src/index.ts')
  else if (clean.startsWith('@kb-engine/')) basePath = resolve(__dirname, 'packages/kb-engine/src', clean.slice('@kb-engine/'.length))
  else if (clean.startsWith('@main/')) basePath = resolve(__dirname, 'src/main', clean.slice('@main/'.length))
  else if (clean.startsWith('@preload/')) basePath = resolve(__dirname, 'src/preload', clean.slice('@preload/'.length))
  else if (clean.startsWith('@shared/')) basePath = resolve(__dirname, 'src/shared', clean.slice('@shared/'.length))
  if (!basePath) return null
  const resolved = resolveLocalAliasFile(basePath)
  if (!resolved) throw new Error(`Unable to resolve alias "${specifier}"`)
  return query ? `${resolved}${query}` : resolved
}

function createNodeAliasEsbuildPlugin(): esbuild.Plugin {
  return {
    name: 'resolve-node-aliases',
    setup(build) {
      build.onResolve({ filter: /^@(?:main|preload|shared|kb-engine)(?:\/.*)?$/ }, (args) => {
        const resolved = resolveNodeAliasSpecifier(args.path)
        return resolved ? { path: resolved } : null
      })
    }
  }
}

// All modules in this process share one cache, including schema objects and service ownership.
async function bundleDaemon(isDevServe: boolean, mainDir: string): Promise<string[]> {
  const input = Object.fromEntries(
    [['src/main/daemon/host.ts', 'daemon-host.js'], ...DAEMON_CAPABILITY_TARGETS, ...DAEMON_LAZY_TARGETS]
      .map(([entry, filename]) => [filename.slice(0, -3), resolve(__dirname, entry)])
  )
  const mainDirSrc = resolve(__dirname, 'src/main')
  const preloadDirSrc = resolve(__dirname, 'src/preload')
  const sharedDirSrc = resolve(__dirname, 'src/shared')
  const kbEngineDir = resolve(__dirname, 'packages/kb-engine/src')
  const internalDirs = [mainDirSrc, preloadDirSrc, sharedDirSrc, kbEngineDir]
  const isInternalAlias = (id: string): boolean =>
    id === '@kb-engine' || id.startsWith('@kb-engine/') || id.startsWith('@main/') || id.startsWith('@preload/') || id.startsWith('@shared/')
  const build = await rolldown({
    input,
    platform: 'node',
    plugins: [
      {
        name: 'resolve-daemon-aliases',
        resolveId(source) {
          return resolveNodeAliasSpecifier(source)
        }
      }
    ],
    external: id => !isInternalAlias(id) && !id.startsWith('.') && !isAbsolute(id) && !internalDirs.some(dir => id.startsWith(dir)),
    preserveEntrySignatures: 'strict'
  })
  try {
    const { output } = await build.write({
      dir: mainDir,
      format: 'cjs',
      charset: 'ascii',
      minify: !isDevServe,
      entryFileNames: '[name].js',
      chunkFileNames: 'daemon-shared-[name]-[hash].js'
    })
    const chunks = new Map(output.filter((item): item is OutputChunk => item.type === 'chunk')
      .map(chunk => [chunk.fileName, chunk]))
    const visited = new Set<string>()
    let bytes = 0
    function checkKernel(filename: string): void {
      if (visited.has(filename)) return
      visited.add(filename)
      const chunk = chunks.get(filename)
      if (!chunk) return
      bytes += Buffer.byteLength(chunk.code)
      if (chunk.moduleIds.some(id => /\/(?:daemon\/capabilities\/(?!ports\.)|shared\/daemon\/protocol\.ts$|services\/daemon-client\/)/.test(id.replaceAll('\\', '/')))
        || chunk.imports.some(id => id === 'effect' || id.startsWith('effect/'))) {
        throw new Error(`[daemon-artifact gate] Cold kernel eagerly imports a capability or Effect via ${filename}.`)
      }
      for (const dependency of chunk.imports) checkKernel(dependency)
    }
    checkKernel('daemon-host.js')
    if (!isDevServe && bytes > 550 * 1024) throw new Error(`[daemon-artifact gate] Cold kernel closure uses ${bytes} bytes (limit 550 KiB).`)
    return [...chunks.keys()].sort()
  } finally {
    await build.close()
  }
}

const WORKER_TARGETS: ReadonlyArray<readonly [string, string]> = [
  ['src/main/services/plugins/plugin-worker.mjs', 'plugin-worker.js'],
  ['src/main/services/knowledge-browse-worker.ts', 'knowledge-browse-worker.js'],
  ['src/main/services/doc-search-worker.ts', 'doc-search-worker.js'],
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
    else if (/\.(?:[cm]?ts|json)$/.test(item.name)) {
      out.push(file)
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

const NON_ASCII_RE = /[^\x00-\x7f]/

function escapeCodeUnitsToAscii(text: string, unicodeRegex = false): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const cu = text.charCodeAt(i)
    if (cu <= 0x7f) {
      out += text[i]
      continue
    }
    if (unicodeRegex && cu >= 0xd800 && cu <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = ((cu - 0xd800) << 10) + (low - 0xdc00) + 0x10000
        out += `\\u{${cp.toString(16)}}`
        i += 1
        continue
      }
    }
    out += `\\u${cu.toString(16).padStart(4, '0')}`
  }
  return out
}

function escapeNonAsciiRegexLiteral(literal: string): string {
  const lastSlash = literal.lastIndexOf('/')
  if (lastSlash <= 0) return literal
  const body = literal.slice(1, lastSlash)
  const flags = literal.slice(lastSlash + 1)
  const unicode = flags.includes('u') || flags.includes('v')
  return `/${escapeCodeUnitsToAscii(body, unicode)}/${flags}`
}

/**
 * 兜底将 esbuild / Rolldown 保留的非 ASCII 正则字面量与无插值 `String.raw` 模板转为等价纯 ASCII 源码，
 * 确保 V8 始终以 One-Byte（Latin-1）而非双倍 UTF-16 存储整份脚本源码。
 */
function ensureOneByteAsciiJs(code: string, filename: string): string {
  if (!NON_ASCII_RE.test(code)) return code
  const sourceFile = ts.createSourceFile(filename, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const replacements: Array<{ start: number; end: number; text: string }> = []
  const visit = (node: ts.Node): void => {
    if (ts.isRegularExpressionLiteral(node)) {
      const orig = node.getText(sourceFile)
      if (NON_ASCII_RE.test(orig)) {
        replacements.push({
          start: node.getStart(sourceFile),
          end: node.getEnd(),
          text: escapeNonAsciiRegexLiteral(orig)
        })
      }
      return
    }
    if (
      ts.isTaggedTemplateExpression(node) &&
      ts.isNoSubstitutionTemplateLiteral(node.template) &&
      ts.isPropertyAccessExpression(node.tag) &&
      ts.isIdentifier(node.tag.expression) &&
      node.tag.expression.text === 'String' &&
      node.tag.name.text === 'raw'
    ) {
      const templateRaw = node.template.rawText
      if (typeof templateRaw === 'string' && NON_ASCII_RE.test(templateRaw)) {
        const escapedLiteral = escapeCodeUnitsToAscii(JSON.stringify(templateRaw))
        replacements.push({
          start: node.getStart(sourceFile),
          end: node.getEnd(),
          text: escapedLiteral
        })
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  if (replacements.length === 0) return code
  replacements.sort((a, b) => b.start - a.start)
  let next = code
  for (const rep of replacements) {
    next = next.slice(0, rep.start) + rep.text + next.slice(rep.end)
  }
  return next
}

function ensureOneByteAsciiFile(filePath: string): void {
  if (!existsSync(filePath)) return
  const original = readFileSync(filePath, 'utf8')
  const updated = ensureOneByteAsciiJs(original, filePath)
  if (updated !== original) writeFileSync(filePath, updated, 'utf8')
}

function ensureOneByteAsciiChunkPlugin(enabled: boolean): Plugin {
  return {
    name: 'ensure-one-byte-ascii-chunks',
    apply: 'build',
    renderChunk(code, chunk) {
      if (!enabled || !NON_ASCII_RE.test(code)) return null
      const updated = ensureOneByteAsciiJs(code, chunk.fileName)
      return updated === code ? null : { code: updated, map: null }
    }
  }
}

/** 剔除独立 Worker 内未使用的 60+ 份 zod v4 多语言错误文案以及未调用的 compile / fromJSONSchema 引擎（每个 Worker 节省 ~480 KB 磁盘与解析开销）。 */
function stripUnusedZodLocalesEsbuildPlugin(): esbuild.Plugin {
  return {
    name: 'strip-unused-zod-locales',
    setup(build) {
      build.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.(?:m?js|cjs)$/ }, (args) => ({
        contents: 'export { default as en } from "./en.js";\nexport { default as zhCN } from "./zh-CN.js";\n',
        loader: 'js',
        resolveDir: dirname(args.path)
      }))
      build.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]core[\\/]compile\.(?:m?js|cjs)$/ }, (args) => ({
        contents: [
          'export const INVALID = Symbol.for("zod.compile.invalid");',
          'export class ZodCompileAsyncError extends Error { constructor(m = "zod compile is disabled in workers") { super(m); this.name = "ZodCompileAsyncError"; } }',
          'export class ZodCompileUnsupportedError extends Error { constructor(m = "zod compile is disabled in workers") { super(m); this.name = "ZodCompileUnsupportedError"; } }',
          'export function compile() { throw new ZodCompileUnsupportedError(); }',
          'export function withParser(schema) { return schema; }',
          'export function compileFn() { throw new ZodCompileUnsupportedError(); }',
          ''
        ].join('\n'),
        loader: 'js',
        resolveDir: dirname(args.path)
      }))
      build.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]classic[\\/]from-json-schema\.(?:m?js|cjs)$/ }, (args) => ({
        contents: 'export function fromJSONSchema() { throw new Error("zod fromJSONSchema is disabled in workers"); }\n',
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
function bundleMainCompanions(isDevServe: boolean, output: string): Plugin {
  const mainDir = resolve(output, 'main')
  const engineDir = resolve(output, 'pi-engine')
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
      scanSourceFiles(resolve(__dirname, 'packages/kb-engine/src'), files, manifestEntries)
      for (const extra of ['package.json', 'src/package.json', 'electron.vite.config.ts', 'scripts/desktop-output.mts', 'resources/brand/identity.json']) {
        try {
          const input = resolve(__dirname, extra)
          const st = statSync(input, { bigint: true })
          files.push(input)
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

      const nodeAliasPlugin = createNodeAliasEsbuildPlugin()
      const piEngineOut = resolve(engineDir, 'engine.mjs')
      const piCompletionOut = resolve(engineDir, 'text-completion.mjs')
      if (!freshOutput(piEngineOut) || !freshOutput(piCompletionOut)) {
        tasks.push(esbuild.build({
          entryPoints: {
            engine: resolve(__dirname, 'src/main/services/pi/engine.ts'),
            'text-completion': resolve(__dirname, 'src/main/services/pi/engine/text-completion.ts')
          },
          outdir: engineDir,
          outExtension: { '.js': '.mjs' },
          bundle: true,
          packages: 'external',
          platform: 'node',
          format: 'esm',
          target: 'node24',
          charset: 'ascii',
          minify: !isDevServe,
          treeShaking: true,
          plugins: [nodeAliasPlugin],
          logLevel: 'warning'
        }))
      }

      for (const [entry, filename] of ROLE_TARGETS) {
        const outfile = resolve(mainDir, filename)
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
          charset: 'ascii',
          minify: !isDevServe,
          treeShaking: true,
          plugins: [nodeAliasPlugin],
          logLevel: 'warning'
        }))
      }

      const zodLocalePlugin = stripUnusedZodLocalesEsbuildPlugin()
      for (const [entry, filename] of WORKER_TARGETS) {
        const outfile = resolve(mainDir, filename)
        if (freshOutput(outfile)) continue
        tasks.push(esbuild.build({
          entryPoints: [resolve(__dirname, entry)],
          outfile,
          bundle: true,
          format: 'cjs',
          platform: 'node',
          target: 'node22',
          charset: 'ascii',
          minify: !isDevServe,
          treeShaking: true,
          plugins: [nodeAliasPlugin, zodLocalePlugin],
          logLevel: 'warning'
        }))
      }

      const [daemonFiles] = await Promise.all([bundleDaemon(isDevServe, mainDir), ...tasks])
      if (!isDevServe) {
        ensureOneByteAsciiFile(piEngineOut)
        ensureOneByteAsciiFile(piCompletionOut)
        for (const [, filename] of ROLE_TARGETS) ensureOneByteAsciiFile(resolve(mainDir, filename))
        for (const filename of daemonFiles) ensureOneByteAsciiFile(resolve(mainDir, filename))
        for (const [, filename] of WORKER_TARGETS) ensureOneByteAsciiFile(resolve(mainDir, filename))
      }
      // 运行中的宿主以 daemon-host.js 的哈希判断是否需要切换版本。
      const companionsDigest = createHash('sha256')
      for (const filename of daemonFiles) {
        if (filename === 'daemon-host.js') continue
        const content = readFileSync(resolve(mainDir, filename))
        companionsDigest.update(filename).update('\0').update(createHash('sha256').update(content).digest())
      }
      const hostPath = resolve(mainDir, 'daemon-host.js')
      const originalHost = readFileSync(hostPath, 'utf8')
      const hostBody = originalHost.replace(/\n\/\/ crux-companions-sha256=[a-f0-9]{64}\n$/, '')
      const stampedHost = `${hostBody}\n// crux-companions-sha256=${companionsDigest.digest('hex')}\n`
      if (stampedHost !== originalHost) writeFileSync(hostPath, stampedHost, 'utf8')

      // 架构硬门禁：daemon-host、全部能力域及延迟加载内核以 ELECTRON_RUN_AS_NODE=1 纯 Node 运行，
      // 产物中严禁出现任何 require("electron") / require('electron')，防止回退引入第 2 套 Electron。
      const zeroElectronOutputs = ['index.js', ...daemonFiles]
      const electronRequireRe = /\brequire\(\s*["']electron(?:\/[^"']*)?["']\s*\)/g
      for (const filename of zeroElectronOutputs) {
        const outPath = resolve(mainDir, filename)
        const emitted = readFileSync(outPath, 'utf8')
        const matches = emitted.match(electronRequireRe)
        if (matches && matches.length > 0) {
          throw new Error(`[zero-electron gate] out/main/${filename} contains ${matches.length} forbidden require("electron") reference(s). Daemon bundles must remain pure Node.`)
        }
      }
      // 主进程启动产物门禁（生产构建）：防止 gui-scope 膨胀或回退拉入 protocol / effect。
      if (!isDevServe) {
        const guiScopePath = resolve(mainDir, 'gui-scope.js')
        if (!existsSync(guiScopePath)) {
          throw new Error('[main-artifact gate] out/main/gui-scope.js is missing.')
        }
        const guiScopeBytes = statSync(guiScopePath).size
        const MAX_GUI_SCOPE_BYTES = 64 * 1024
        if (guiScopeBytes > MAX_GUI_SCOPE_BYTES) {
          throw new Error(`[main-artifact gate] out/main/gui-scope.js is ${(guiScopeBytes / 1024).toFixed(1)} KB (limit ${(MAX_GUI_SCOPE_BYTES / 1024).toFixed(0)} KB).`)
        }
        const guiScopeSource = readFileSync(guiScopePath, 'utf8')
        if (/require\(\s*["']effect(?:\/[^"']*)?["']\s*\)/.test(guiScopeSource) || guiScopeSource.includes('daemonPayloads')) {
          throw new Error('[main-artifact gate] out/main/gui-scope.js must not pull in effect or shared/daemon/protocol.')
        }
        const guiPath = resolve(mainDir, 'gui.js')
        if (existsSync(guiPath)) {
          const guiSource = readFileSync(guiPath, 'utf8')
          const forbiddenTopRequire = guiSource.match(/require\(\s*["'](effect(?:\/[^"']*)?|marked|fflate|electron-updater|parse5|css-tree)["']\s*\)/)
          if (forbiddenTopRequire) {
            throw new Error(`[main-artifact gate] out/main/gui.js eagerly requires forbidden package "${forbiddenTopRequire[1]}".`)
          }
        }
        // Daemon 内核产物门禁（生产构建）：严控常驻内核体积并防止能力域或 GUI 客户端回流。
        const daemonHostPath = resolve(mainDir, 'daemon-host.js')
        if (!existsSync(daemonHostPath)) {
          throw new Error('[daemon-artifact gate] out/main/daemon-host.js is missing.')
        }
        const daemonHostBytes = statSync(daemonHostPath).size
        const MAX_DAEMON_HOST_BYTES = 550 * 1024
        if (daemonHostBytes > MAX_DAEMON_HOST_BYTES) {
          throw new Error(`[daemon-artifact gate] out/main/daemon-host.js is ${(daemonHostBytes / 1024).toFixed(1)} KB (limit ${(MAX_DAEMON_HOST_BYTES / 1024).toFixed(0)} KB).`)
        }
        const daemonHostSource = readFileSync(daemonHostPath, 'utf8')
        if (/require\(\s*["']effect(?:\/[^"']*)?["']\s*\)/.test(daemonHostSource)) {
          throw new Error('[daemon-artifact gate] out/main/daemon-host.js must not eagerly require effect.')
        }
        if (daemonHostSource.includes('daemonPayloads') || daemonHostSource.includes('daemonClientContext')) {
          throw new Error('[daemon-artifact gate] out/main/daemon-host.js must not pull in shared/daemon/protocol or services/daemon-client.')
        }
        for (const [, capFilename] of DAEMON_CAPABILITY_TARGETS) {
          const capPath = resolve(mainDir, capFilename)
          if (!existsSync(capPath) || statSync(capPath).size === 0) {
            throw new Error(`[daemon-artifact gate] Capability bundle out/main/${capFilename} is missing or empty.`)
          }
        }
      }
      if (isDevServe && sourceFingerprint) {
        try {
          mkdirSync(resolve(__dirname, 'node_modules/.cache/crux'), { recursive: true })
          writeFileSync(stampPath, JSON.stringify({ fingerprint: sourceFingerprint }))
        } catch { /* ignore */ }
      }
    }
  }
}

const desktopConfig = (command: 'serve' | 'build', output: string): UserConfig => ({
  main: {
    resolve: {
      alias: [
        { find: '@main', replacement: resolve(__dirname, 'src/main') },
        { find: '@preload', replacement: resolve(__dirname, 'src/preload') },
        { find: '@shared', replacement: resolve(__dirname, 'src/shared') },
        { find: /^@kb-engine$/, replacement: resolve(__dirname, 'packages/kb-engine/src/index.ts') },
        { find: '@kb-engine', replacement: resolve(__dirname, 'packages/kb-engine/src') }
      ]
    },
    plugins: [
      ensureOneByteAsciiChunkPlugin(command === 'build'),
      bundleMainCompanions(command === 'serve', output)
    ],
    build: {
      outDir: resolve(output, 'main'),
      externalizeDeps: true,
      minify: command === 'build',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/bootstrap.ts'),
          'gui-scope': resolve(__dirname, 'src/main/daemon/gui-scope.ts'),
          gui: resolve(__dirname, 'src/main/index.ts')
        },
        // Sibling role bundles emitted in closeBundle are resolved at runtime from out/main.
        // gui-scope + gui + desktop-runtime-deps are code-split by Rollup so module singletons stay unified.
        external: ['electron', 'node-pty', './daemon-host.js', './daemon-control.js', './daemon-maintenance.js'],
        // V8 stores an entire script as UTF-16 if any character is above U+00FF; ASCII escaping keeps sources one-byte.
        output: { format: 'cjs', charset: 'ascii', comments: command === 'build' ? false : undefined, entryFileNames: '[name].js', chunkFileNames: 'gui-shared-[name]-[hash].js' }
      }
    }
  },
  preload: {
    resolve: {
      alias: {
        '@preload': resolve(__dirname, 'src/preload'),
        '@shared': resolve(__dirname, 'src/shared')
      }
    },
    plugins: [ensureOneByteAsciiChunkPlugin(command === 'build'), {
      name: 'sandbox-preload', apply: 'build',
      generateBundle(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (!chunk.fileName.endsWith('.js')) continue
          const code = chunk.type === 'chunk' ? chunk.code : Buffer.from(chunk.source).toString()
          const source = ts.createSourceFile(chunk.fileName, code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
          function visit(node: ts.Node): void {
            if (ts.isCallExpression(node)) {
              const callee = node.expression
              const dependency = node.arguments[0]
              if (callee.kind === ts.SyntaxKind.ImportKeyword ||
                  (ts.isIdentifier(callee) && callee.text === 'require' &&
                    (!dependency || !ts.isStringLiteral(dependency) || dependency.text !== 'electron'))) {
                throw new Error(`沙箱预加载脚本 ${chunk.fileName} 含有未打包的依赖`)
              }
            }
            ts.forEachChild(node, visit)
          }
          visit(source)
        }
      }
    }],
    build: {
      outDir: resolve(output, 'preload'),
      isolatedEntries: true,
      externalizeDeps: false,
      minify: command === 'build',
      rollupOptions: {
        input: Object.fromEntries(preloadEntries.map(name => [name, resolve(__dirname, `src/preload/${name}.ts`)])),
        external: ['electron'],
        output: { format: 'cjs', charset: 'ascii', comments: command === 'build' ? false : undefined, entryFileNames: '[name].js' }
      }
    }
  },
  renderer: {
    environments: {
      client: {
        dev: {
          createEnvironment(name, config, { ws }) {
            // Preserve the client environment's websocket and server-only module restriction.
            const client = { hot: true, transport: ws, disableFetchModule: true }
            return new RendererDevEnvironment(name, config, client)
          }
        }
      }
    },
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
        '@workspace': resolve(__dirname, 'packages/workspace-ui/src'),
        '@': resolve(__dirname, 'src/renderer/src')
      }
    },
    server: {
      port: 5373,
      strictPort: true,
      fs: { allow: [resolve(__dirname, 'src/renderer'), resolve(__dirname, 'src/shared'), resolve(__dirname, 'packages/workspace-ui/src')] },
      // 仅预热轻量受限首屏入口 ./src/main.tsx（及其全局样式），
      // 避免一次性把 7 个巨型业务模块压入 Vite 单线程导致首窗请求排队阻塞数秒；
      // 主应用与对话工作台分包在首窗亮屏后、后台连接期间由 preloadApp 异步预取。
      warmup: {
        clientFiles: ['./src/main.tsx']
      }
    },
    plugins: [
      pruneRendererAssetsPlugin(),
      ensureOneByteAsciiChunkPlugin(command === 'build'),
      {
        name: 'verify-renderer-startup-artifacts',
        apply: 'build',
        closeBundle() {
          if (command !== 'build') return
          const indexHtmlPath = resolve(output, 'renderer/index.html')
          const html = readFileSync(indexHtmlPath, 'utf8')
          const preloads = [...html.matchAll(/<link rel="modulepreload"[^>]*href="([^"]+)"/g)].map((m) => m[1])
          const MAX_PRELOAD_COUNT = 16
          const MAX_PRELOAD_BYTES = 200 * 1024
          if (preloads.length > MAX_PRELOAD_COUNT) {
            throw new Error(`[renderer-artifact gate] out/renderer/index.html has ${preloads.length} modulepreload chunks (limit ${MAX_PRELOAD_COUNT}): ${preloads.join(', ')}`)
          }
          let totalBytes = 0
          for (const href of preloads) {
            const rel = href.replace(/^\.\//, '')
            if (/(?:^|\/)(?:vendor-effect|vendor-zod|vendor-tiptap|vendor-markdown|vendor-legend-list|vendor-base-ui|vendor-xterm|daemon)-[^/]+\.js$/.test(rel)) {
              throw new Error(`[renderer-artifact gate] out/renderer/index.html must not modulepreload heavy/protocol chunk "${href}".`)
            }
            const chunkPath = resolve(output, 'renderer', rel)
            totalBytes += statSync(chunkPath).size
            const content = readFileSync(chunkPath, 'utf8')
            if (content.includes('daemonPayloads') || content.includes('DAEMON_CONTROL_METHODS')) {
              throw new Error(`[renderer-artifact gate] First-paint preloaded chunk "${href}" is polluted with shared/daemon/protocol.`)
            }
          }
          if (totalBytes > MAX_PRELOAD_BYTES) {
            throw new Error(`[renderer-artifact gate] First-paint modulepreload total is ${(totalBytes / 1024).toFixed(1)} KB (limit ${(MAX_PRELOAD_BYTES / 1024).toFixed(0)} KB).`)
          }
        }
      },
      reactHookRefresh(resolve(__dirname, 'src/renderer/src'), resolve(__dirname, 'packages/workspace-ui/src')),
      react()
    ],
    worker: {
      rollupOptions: {
        output: { charset: 'ascii', comments: command === 'build' ? false : undefined }
      }
    },
    build: {
      outDir: resolve(output, 'renderer'),
      minify: command === 'build',
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/renderer/index.html'), 'docx-preview': resolve(__dirname, 'src/renderer/docx-preview.html') },
        output: {
          charset: 'ascii',
          comments: command === 'build' ? false : undefined,
          // 使用 Rolldown codeSplitting 显式分层并关闭递归吞并，防止下游库把 React/scheduler 抢进懒加载 vendor chunk 进而拖入首屏 modulepreload。
          codeSplitting: {
            includeDependenciesRecursively: false,
            groups: [
              {
                name: 'vendor-react',
                priority: 100,
                test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/
              },
              {
                name: 'bootstrap-icons',
                priority: 20,
                test: /[\\/]lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/](?:chevron-right|circle-alert|copy|loader-circle|triangle-alert)\.js$/
              },
              {
                name: 'vendor-tiptap',
                priority: 20,
                test: /[\\/]node_modules[\\/](?:@tiptap|prosemirror-|linkifyjs)/
              },
              {
                name: 'vendor-effect',
                priority: 20,
                test: /[\\/]node_modules[\\/]effect[\\/]/
              },
              {
                name: 'vendor-zod',
                priority: 20,
                test: /[\\/]node_modules[\\/]zod[\\/]/
              },
              {
                name: 'vendor-markdown',
                priority: 20,
                test: /[\\/]node_modules[\\/](?:react-markdown|remark-|rehype-|micromark|mdast-|hast-|unified|marked)[\\/]/
              },
              {
                name: 'vendor-legend-list',
                priority: 20,
                test: /[\\/]node_modules[\\/]@legendapp[\\/]list[\\/]/
              },
              {
                name: 'vendor-xterm',
                priority: 20,
                test: /[\\/]node_modules[\\/]@xterm[\\/]/
              }
            ]
          }
        }
      }
    }
  }
})

export default defineConfig(({ command }) => desktopConfig(command, desktopOutput(__dirname, command === 'build')))

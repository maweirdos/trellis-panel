import { globSync, readFileSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { dirname, resolve, sep } from 'node:path'
import { build } from 'esbuild'
import ts from 'typescript'
import { createBrowserApiRedirect } from '../packages/team-web/browser-api-redirect.mts'
import { preloadEntries } from '../src/main/platform/preload-entries.mts'

// Check literal references between the JS/TS sources below. Every team Web source seeds a second
// graph with Vite's API substitution. Both graphs check cycles of static imports and syntactically
// eager requires (including direct IIFEs). All reference kinds are subject to source boundaries.
// Type elision uses isolated emit. Computed paths, indirect calls, glob imports, external packages,
// IPC and process launches require the owning host's resolver or a runtime trace.
const root = process.cwd()
const dot = process.argv.includes('--dot')
const shared = 'src/shared'
const renderer = 'src/renderer'
const web = 'packages/team-web/src'
const mobileApp = 'packages/mobile-app/src'
const workspaceUi = 'packages/workspace-ui/src'
const kbEngine = 'packages/kb-engine/src'
const browserHost = renderer + '/src/hosts/web'
const daemonLifecycle = new Set(['src/main/services/gui-lifecycle.ts', 'src/main/services/daemon-lifecycle-dialog.ts'])
// These implementations are provided by the desktop host. Shared UI may use their types.
const desktopOnlyViews = new Set([
  'pages/Chat.tsx', 'conversation-workbench/ConversationWorkbench.tsx', 'components/ChatCodeBlock.tsx',
  'open-artifact/OpenArtifactFrame.tsx', 'creations/WhiteboardEntry.tsx'
].map(file => renderer + '/src/' + file))
const standalone = { node: true, imports: [] }
const hosts = new Map([
  [shared, { imports: [] }],
  [browserHost, { imports: [renderer, workspaceUi, shared] }],
  [renderer, { imports: [shared, workspaceUi] }],
  [workspaceUi, { imports: [shared] }],
  ['src/preload', { node: true, electron: true, imports: [shared] }],
  ['src/main', { node: true, electron: true, imports: [shared, kbEngine] }],
  ['packages/team-service/src', { node: true, imports: [shared, kbEngine] }],
  [kbEngine, { node: true, imports: [shared] }],
  [web, { imports: [browserHost, workspaceUi, shared] }],
  [mobileApp, { imports: [workspaceUi, shared, 'resources/brand'] }],
  ...globSync('adapters/*', { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => ['adapters/' + entry.name, standalone]),
  ['adapters', standalone],
  ['resources/speech', standalone],
  ['resources/daemon', standalone],
  ['resources/open-artifact', { imports: [] }],
  ['resources/brand', { imports: [] }]
])
const roots = [...hosts.keys()].filter(dir => !dir.startsWith('adapters/') && dir !== browserHost).concat('scripts')
const pattern = '**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}'
const files = globSync([
  ...roots.map(dir => dir + '/' + pattern), '*.{js,mjs,cjs,ts}', 'packages/*/*.{ts,mts,mjs}', 'packages/*/scripts/*.mjs'
], { exclude: ['**/node_modules/**', '**/dist/**', '**/out/**'] }).map(file => file.split(sep).join('/')).sort()
const hostRoots = [...hosts.keys()]
const layers = new Map(files.map(file => [file, hostRoots.find(dir => file.startsWith(dir + '/'))]))
const config = ts.readConfigFile(resolve('tsconfig.web.json'), ts.sys.readFile)
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'))
const { options, errors } = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, root)
if (errors.length) throw new Error(ts.flattenDiagnosticMessageText(errors[0].messageText, '\n'))
options.paths = {
  ...(options.paths ?? {}),
  '@main/*': ['src/main/*'],
  '@preload/*': ['src/preload/*'],
  '@mobile/*': ['packages/mobile-app/src/*'],
  '@brand/*': ['resources/brand/*'],
  '@kb-engine': ['packages/kb-engine/src/index.ts'],
  '@kb-engine/*': ['packages/kb-engine/src/*'],
  '@team-service/*': ['packages/team-service/src/*'],
  '@team-web/*': ['packages/team-web/src/*']
}
const canonical = name => ts.sys.useCaseSensitiveFileNames ? name : name.toLowerCase()
const paths = new Map(files.map(file => [canonical(resolve(file)), file]))
const declaration = /\.d\.[cm]?ts$/i
// Both hosts resolve only first-party modules. Package declarations in node_modules are not nodes.
const sourceHost = {
  ...ts.sys,
  directoryExists: name => !/(?:^|[/\\])node_modules(?:$|[/\\])/.test(name) && ts.sys.directoryExists(name),
  fileExists: name => paths.has(canonical(resolve(name))) || (name.endsWith('/package.json') && ts.sys.fileExists(name))
}
const runtimeHost = { ...sourceHost, fileExists: name => !declaration.test(name) && sourceHost.fileExists(name) }
const typeCache = ts.createModuleResolutionCache(root, canonical, options)
const runtimeCache = ts.createModuleResolutionCache(root, canonical, options)
const redirectApi = createBrowserApiRedirect(root)
const violations = new Set()

function localTarget(file, specifier, kind) {
  const typeOnly = kind === 'type'
  if (!typeOnly && specifier.startsWith('.')) {
    if (file.endsWith('.cjs') && (kind === 'require' || kind === 'lazy-require')) {
      try {
        return paths.get(canonical(createRequire(resolve(file)).resolve(specifier)))
      } catch (error) {
        if (error.code === 'MODULE_NOT_FOUND') return
        throw error
      }
    }
    const exact = paths.get(canonical(resolve(dirname(file), specifier)))
    if (exact && !declaration.test(exact)) return exact
  }
  const target = ts.resolveModuleName(specifier, resolve(file), options,
    typeOnly ? sourceHost : runtimeHost, typeOnly ? typeCache : runtimeCache).resolvedModule
  return target && paths.get(canonical(resolve(target.resolvedFileName)))
}

function literalReferences(source) {
  const refs = []
  function visit(node, deferred) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      const typeOnly = node.isTypeOnly || node.importClause?.isTypeOnly
      const binding = node.importClause || (node.exportClause && ts.isNamedExports(node.exportClause))
      refs.push({ specifier: node.moduleSpecifier.text, kind: typeOnly ? 'type' : binding ? 'binding' : 'static' })
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      refs.push({ specifier: node.moduleReference.expression.text, kind: node.isTypeOnly ? 'type' : 'import-equals' })
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      refs.push({ specifier: node.argument.literal.text, kind: 'type' })
    } else if (ts.isCallExpression(node)) {
      const [arg] = node.arguments
      if (arg && ts.isStringLiteralLike(arg)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) refs.push({ specifier: arg.text, kind: 'dynamic' })
        else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
          refs.push({ specifier: arg.text, kind: deferred ? 'lazy-require' : 'require' })
        }
      }
      // A direct IIFE runs in its caller's phase. Functions nested inside it still defer.
      let callee = ts.skipOuterExpressions(node.expression)
      if (ts.isPropertyAccessExpression(callee) && ['call', 'apply'].includes(callee.name.text)) {
        callee = ts.skipOuterExpressions(callee.expression)
      }
      if ((ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) && !callee.asteriskToken) {
        ts.forEachChild(callee, child => visit(child, deferred))
        for (const arg of node.arguments) visit(arg, deferred)
        return
      }
    }
    ts.forEachChild(node, child => visit(child, deferred || ts.isFunctionLike(node)))
  }
  visit(source, false)
  return refs
}

const parse = (name, code) => ts.createSourceFile(name, code, ts.ScriptTarget.Latest, false)
const references = new Map()
const typedEntries = []
for (const file of globSync([web + '/**/*.css', workspaceUi + '/**/*.css', mobileApp + '/**/*.css'])) {
  const source = readFileSync(file, 'utf8')
  const allowed = [workspaceUi, 'resources/brand']
  if (resolve(file).startsWith(resolve(web) + sep)) allowed.push(web)
  if (resolve(file).startsWith(resolve(mobileApp) + sep)) allowed.push(mobileApp)
  for (const match of source.matchAll(/(?:@import\s+(?:url\(\s*)?|url\(\s*)['"]?([^'"\s)]+)/g)) {
    const specifier = match[1]
    if (specifier.startsWith('@/') || specifier.includes('src/renderer/') ||
        (specifier.startsWith('.') && !allowed.some(directory => resolve(dirname(file), specifier).startsWith(resolve(directory) + sep)))) {
      violations.add(file + ' imports a stylesheet or asset outside its host: ' + specifier)
    }
  }
}
for (const file of files) {
  const content = readFileSync(file, 'utf8')
  if (file.startsWith('src/main/') && /\b(?:sandbox|contextIsolation|webSecurity)\s*:\s*false\b|\bnodeIntegration(?:InWorker)?\s*:\s*true\b/.test(content)) {
    violations.add(file + ' disables renderer isolation')
  }
  if (file.startsWith(workspaceUi + '/') && /(?:\bwindow\.crux\b|['"]@\/|src\/renderer\/)/.test(content)) {
    violations.add(file + ' must receive host capabilities through props or context')
  }
  if (file.startsWith('src/main/') && !['src/main/bootstrap.ts', 'src/main/platform/storage-paths.ts'].includes(file) &&
      /\bgetPath\s*\(\s*['"`]userData['"`]\s*\)/.test(content)) {
    violations.add(file + ' must resolve application data through platform/storage-paths')
  }
  if ((file.startsWith('src/') || file.startsWith(web + '/') || file.startsWith(mobileApp + '/') || file.startsWith(workspaceUi + '/')) && /\bwindow\.trellis\b|\bTrellisApi\b/.test(content)) {
    violations.add(file + ' must use window.crux and DesktopApi')
  }
  if (file.startsWith('src/') || file.startsWith('packages/')) {
    if (file !== 'src/main/platform/legacy-layout.ts' && /\b(?:t3code|orca|hifox)\b/i.test(content)) {
      violations.add(file + ' contains an external product reference outside the legacy layout adapter')
    }
    if (file !== 'src/shared/contracts/document-material.ts' && /['"`]trellis-(?:prd|file)['"`]/.test(content)) {
      violations.add(file + ' must use the document material contract')
    }
  }
  const refs = literalReferences(parse(file, content))
  references.set(file, refs)
  if (declaration.test(file)) {
    for (const ref of refs) ref.kind = 'type'
  } else if (/\.[cm]?tsx?$/.test(file)) {
    if (refs.some(ref => ref.kind === 'binding')) typedEntries.push(file)
    // TS elides unused import-equals bindings too. esbuild preserves the require's side effects.
    const aliases = refs.filter(ref => ref.kind === 'import-equals')
    if (aliases.length) {
      const { outputText } = ts.transpileModule(content, {
        fileName: file, compilerOptions: { ...options, module: ts.ModuleKind.Preserve }
      })
      const requires = literalReferences(parse('emitted.js', outputText)).filter(ref => ref.kind === 'require')
      for (const ref of aliases) ref.kind = requires.some(edge => edge.specifier === ref.specifier) ? 'require' : 'type'
    }
  } else {
    for (const ref of refs) if (ref.kind === 'binding') ref.kind = 'static'
  }
}

// Batch single-file transforms. No package resolution, linking, typechecking or disk output.
if (typedEntries.length) {
  const { metafile } = await build({
    entryPoints: typedEntries.map(file => ({ in: file, out: file })),
    outdir: '.', bundle: false, write: false, metafile: true, treeShaking: false,
    tsconfig: 'tsconfig.web.json', logLevel: 'silent'
  })
  for (const { entryPoint, imports } of Object.values(metafile.outputs)) {
    const refs = references.get(entryPoint)
    const retained = new Set(imports.filter(dep => dep.kind === 'import-statement').map(dep => dep.path))
    for (const ref of refs) {
      if (ref.kind === 'binding') ref.kind = retained.has(ref.specifier) ? 'static' : 'type'
    }
  }
}

function checkBoundary(file, layer, target) {
  if (file.startsWith('src/main/services/plugins/') && target.startsWith('src/main/services/') &&
      !target.startsWith('src/main/services/plugins/') && target !== 'src/main/services/worker-path.ts') {
    violations.add(file + ' must not depend on business services: ' + target)
  }
  if (target === 'src/main/services/plugins/plugin-worker.mjs') {
    violations.add(file + ' must launch the plugin worker through the isolated host')
  }
  if (layer === web && layers.get(target) === browserHost && !['state.ts', 'workspace.tsx'].some(name => target === browserHost + '/' + name)) {
    violations.add(file + ' must use a public browser host entry: ' + target)
  }
  if (file.startsWith('src/main/services/') && target.startsWith('src/main/daemon/') &&
      !file.startsWith('src/main/services/daemon-client/') && !daemonLifecycle.has(file)) {
    violations.add(file + ' must use an injected service port or the daemon client instead of ' + target)
  }
  if (file.startsWith('src/main/platform/') && !target.startsWith('src/main/platform/') && !target.startsWith(shared + '/')) {
    violations.add(file + ' imports application code from the platform layer: ' + target)
  }
  if (file.startsWith('src/shared/contracts/') && target === 'src/shared/types.ts') {
    violations.add(file + ' imports the desktop API from a domain contract')
  }
  if (file.startsWith('src/main/services/integrations/providers/') && target === 'src/main/services/integrations/providers/index.ts') {
    violations.add(file + ' must export its connector without importing the composition root')
  }
  if (target.startsWith('src/main/services/integrations/external-work/providers/') &&
      !file.startsWith('src/main/services/integrations/external-work/providers/') && file !== 'src/main/services/integrations/providers/index.ts') {
    violations.add(file + ' must resolve the task tracker through the connector registry')
  }
  const host = hosts.get(layer)
  if (host && layer !== layers.get(target) && !host.imports.includes(layers.get(target))) {
    violations.add(file + ' -> ' + target + ' crosses the ' + layer + ' boundary')
  }
}

function resolveReference(file, { specifier, kind }) {
  const [id, query] = specifier.split('?', 2)
  const host = hosts.get(layers.get(file))
  if (host && (((!host.node || file.startsWith('src/preload/')) && isBuiltin(id)) || ((!host.electron || file.startsWith('src/main/platform/')) && /^electron(?:\/|$)/.test(id)))) {
    violations.add(file + ' imports host module ' + id)
  }
  const target = localTarget(file, id, kind)
  if (!target) return
  checkBoundary(file, layers.get(file), target)
  if (kind !== 'type' && file.startsWith(renderer + '/src/store/') &&
      (target.endsWith('.tsx') || target === renderer + '/src/my/layout/page-registry.ts')) {
    violations.add(file + ' loads a view from the state store: ' + target)
  }
  return { specifier, target, kind, query }
}

function loadKind(kind, query) {
  if (!query || kind === 'type') return kind
  const flags = new URLSearchParams(query)
  if (flags.has('worker') || flags.has('sharedworker')) return 'worker'
  if (flags.has('url') || flags.has('raw')) return 'asset'
  return kind
}

// Bare package specifiers (npm packages) per file, classified by load kind (static / require / dynamic / lazy-require).
// Local resolution above only produces first-party nodes; closure gates below also need third-party leaves.
const packageReferences = new Map()
function packageName(id) {
  if (id.startsWith('.') || id.startsWith('/') || /^[a-zA-Z]:/.test(id) || isBuiltin(id) || /^electron(?:\/|$)/.test(id)) return null
  const parts = id.split('/')
  return id.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

const electronDirectImporters = new Map()
for (const [file, refs] of references) {
  const packages = []
  for (const ref of refs) {
    if (ref.kind !== 'type') {
      const [id] = ref.specifier.split('?', 2)
      if (/^electron(?:\/|$)/.test(id)) {
        if (!electronDirectImporters.has(file)) electronDirectImporters.set(file, new Set())
        electronDirectImporters.get(file).add(id)
      }
    }
  }
  const resolved = []
  for (const ref of refs) {
    const local = resolveReference(file, ref)
    if (local) { resolved.push(local); continue }
    const [id] = ref.specifier.split('?', 2)
    const name = ref.kind === 'type' ? null : packageName(id)
    if (name) packages.push({ name, specifier: id, kind: ref.kind })
  }
  packageReferences.set(file, packages)
  references.set(file, resolved)
}

// The standalone service installs only its own lockfile. Even a type import of the
// desktop IPC aggregate would pull the renderer and provider contracts into its compile.
const serviceSources = new Set(files.filter(file => layers.get(file) === 'packages/team-service/src'))
for (const file of serviceSources) {
  for (const { target } of references.get(file)) {
    if (target === 'src/shared/types.ts') {
      violations.add(file + ' links the standalone team service to the desktop IPC aggregate: ' + target)
    } else {
      serviceSources.add(target)
    }
  }
}

function checkCycles(graph, name) {
  const visited = new Set()
  const active = new Set()
  const chain = []
  function visit(file) {
    if (active.has(file)) {
      violations.add('Static import cycle (' + name + '): ' + [...chain.slice(chain.indexOf(file)), file].join(' -> '))
      return
    }
    if (visited.has(file)) return
    visited.add(file)
    active.add(file)
    chain.push(file)
    for (const target of graph.get(file)) visit(target)
    chain.pop()
    active.delete(file)
  }
  for (const file of graph.keys()) visit(file)
}

const dotLines = dot ? ['digraph modules {'] : null
function checkGraph(name, entries, teamWeb) {
  const reachable = new Set(entries)
  const graph = new Map()
  let count = 0
  const nodeId = file => JSON.stringify(teamWeb ? 'team-web:' + file : file)
  if (dot) dotLines.push('  subgraph "cluster_' + name + '" {', '    label=' + JSON.stringify(name) + ';')
  for (const file of reachable) {
    const synchronous = new Set()
    graph.set(file, synchronous)
    if (dot) dotLines.push('    ' + nodeId(file) + ' [label=' + JSON.stringify(file) + '];')
    for (const ref of references.get(file)) {
      let { target, query } = ref
      if (teamWeb && ref.kind !== 'type') {
        const id = resolve(target) + (query ? '?' + query : '')
        const redirected = redirectApi(ref.specifier, id)
        if (redirected) {
          const [path, redirectedQuery] = redirected.split('?', 2)
          target = paths.get(canonical(resolve(path)))
          query = redirectedQuery
          if (!target) {
            violations.add(file + ' redirects to missing team Web source ' + redirected)
            continue
          }
          checkBoundary(file, web, target)
        }
      }
      const kind = loadKind(ref.kind, query)
      if (teamWeb && kind !== 'type' && desktopOnlyViews.has(target)) {
        violations.add(file + ' loads a desktop-only view in team Web: ' + target)
      }
      if (kind === 'static' || kind === 'require') synchronous.add(target)
      if (kind !== 'type' && kind !== 'asset') reachable.add(target)
      if (dot) dotLines.push('    ' + nodeId(file) + ' -> ' + nodeId(target) + ' [label="' + kind + '"];')
      count++
    }
  }
  if (dot) dotLines.push('  }')
  checkCycles(graph, name)
  return count
}

const baseCount = checkGraph('source', files.filter(file => layers.get(file) !== web), false)
const webCount = checkGraph('team-web', files.filter(file => layers.get(file) === web), true)

// Both the daemon and the development GUI launcher execute without the Electron API.
for (const entry of ['src/main/daemon/host.ts', 'src/main/daemon/gui-scope.ts']) {
  if (references.has(entry)) {
    const parent = new Map([[entry, null]])
    const queue = [entry]
    while (queue.length > 0) {
      const current = queue.shift()
      if (electronDirectImporters.has(current)) {
        const chain = []
        let cursor = current
        while (cursor) {
          chain.unshift(cursor)
          cursor = parent.get(cursor)
        }
        const ids = [...electronDirectImporters.get(current)].join(', ')
        violations.add('Pure-Node boundary violation: ' + chain.join(' -> ') + ' imports ' + ids)
      }
      for (const ref of references.get(current) ?? []) {
        const kind = loadKind(ref.kind, ref.query)
        if (kind === 'type' || kind === 'asset') continue
        if (!parent.has(ref.target)) {
          parent.set(ref.target, current)
          queue.push(ref.target)
        }
      }
    }
  }
}
// Startup static-closure gate: synchronous (static import / eager require) closures of the startup entries
// must not reach the full daemon wire protocol or heavy leaf packages; those belong behind import()/lazy require.
const GUI_STARTUP_FORBIDDEN = {
  files: ['src/shared/daemon/protocol.ts', 'src/shared/daemon-runtime.ts'],
  packages: ['effect', '@tiptap/*', 'marked', 'fflate', 'electron-updater', 'undici', 'parse5', 'css-tree', 'js-yaml']
}
const DAEMON_KERNEL_FORBIDDEN = {
  files: [
    'src/shared/daemon/protocol.ts',
    'src/shared/daemon-runtime.ts',
    'src/shared/bot-domain.ts',
    'src/main/services/acp.ts',
    'src/main/services/workflow-desktop.ts',
    'src/main/daemon/integration-legacy.ts',
    'src/main/daemon/jira.ts',
    'src/main/daemon/gitlab.ts',
    'src/main/daemon/external-work.ts',
    'src/main/daemon/feishu.ts',
    'src/main/daemon/feishu-domain.ts',
    'src/main/daemon/dingtalk.ts',
    'src/main/daemon/dingtalk-domain.ts'
  ],
  prefixes: [
    'src/main/services/daemon-client/',
    'src/main/services/acp/',
    'src/main/services/integrations/providers/',
    'src/main/services/integrations/jira-workspace/',
    'src/main/services/integrations/gitlab-workspace/',
    'src/main/services/integrations/feishu-workspace/',
    'src/main/services/integrations/dingtalk-workspace/',
    'src/main/services/integrations/external-work/',
    'src/main/daemon/bot-domain/',
    'src/main/services/team-platform/',
    'src/main/services/conversation/',
    'src/main/services/workflow-application/',
    'src/main/services/workflow-cutover/',
    'src/main/services/crux/',
    'src/main/services/knowledge-access/',
    'src/main/services/pi/'
  ],
  packages: ['effect']
}
const STATIC_CLOSURE_RULES = [
  ...preloadEntries.filter(name => name !== 'index').map(name => ({
    entry: `src/preload/${name}.ts`,
    files: ['src/preload/index.ts', 'src/shared/ipc-channels.ts'],
    packages: ['zod', 'effect']
  })),
  { entry: 'src/main/bootstrap.ts', ...GUI_STARTUP_FORBIDDEN },
  { entry: 'src/main/daemon/gui-scope.ts', ...GUI_STARTUP_FORBIDDEN },
  { entry: 'src/main/index.ts', ...GUI_STARTUP_FORBIDDEN },
  { entry: 'src/main/desktop-runtime-deps.ts', files: [], packages: ['marked', 'fflate', '@tiptap/*', 'parse5', 'css-tree', 'electron-updater'] },
  { entry: 'src/renderer/src/main.tsx', files: ['src/shared/daemon/protocol.ts', 'src/shared/daemon-runtime.ts'], packages: ['effect', '@tiptap/*', 'marked', 'zod'] },
  {
    entry: 'src/renderer/src/conversation-workbench/ConversationWorkbench.tsx',
    files: [
      'src/renderer/src/conversation-workbench/ConversationTimeline.tsx',
      'src/renderer/src/conversation-workbench/TimelineMessageRows.tsx',
      'src/renderer/src/my/git/GitWorkbench.tsx',
      'src/renderer/src/crux/account/AccountFlow.tsx'
    ],
    packages: ['@legendapp/list', 'effect', 'marked']
  },
  { entry: 'src/renderer/src/my/git/GitWorkbench.tsx', files: ['src/renderer/src/my/git/WorkspaceView.tsx'], packages: [] },
  {
    entry: 'src/renderer/src/crux/TaskWorkspace.tsx',
    files: [
      'src/renderer/src/crux/pages/TaskDetailDrawer.tsx',
      'src/renderer/src/crux/TaskWorkflow.tsx',
      'src/renderer/src/crux/companion/WorkspaceCompanionShell.tsx',
      'src/renderer/src/external-work/ExternalWorkWorkspace.tsx'
    ],
    packages: []
  },
  {
    entry: 'src/renderer/src/pages/MachineRuntimeConsole.tsx',
    files: [
      'src/renderer/src/crux/execution/TaskExecutionStage.tsx',
      'src/renderer/src/conversation-workbench/ConversationWorkbench.tsx'
    ],
    packages: ['effect', '@tiptap/*']
  },
  { entry: 'src/shared/daemon/protocol.ts', files: ['src/shared/daemon-runtime.ts'], packages: ['effect'] },
  { entry: 'src/main/services/daemon-client/runtime.ts', files: ['src/shared/daemon-runtime.ts'], packages: ['effect'] },
  { entry: 'src/main/ipc/conversation.ts', files: [], packages: ['effect'] },
  {
    entry: 'src/main/services/integrations/providers/index.ts',
    files: ['src/main/services/integrations/providers/repositories.ts', 'src/main/services/integrations/providers/weknora.ts', 'src/main/services/integrations/providers/jira.ts'],
    prefixes: ['src/main/services/integrations/external-work/providers/'],
    packages: ['@octokit/rest', '@gitbeaker/rest', 'oauth4webapi']
  },
  {
    entry: 'src/main/daemon/capabilities/integrations.ts',
    files: ['src/main/daemon/jira.ts', 'src/main/daemon/gitlab.ts'],
    prefixes: ['src/main/services/integrations/jira-workspace/', 'src/main/services/integrations/gitlab-workspace/', 'src/main/services/integrations/external-work/providers/', 'src/main/services/plugins/'],
    packages: ['@octokit/rest', '@gitbeaker/rest']
  },
  {
    entry: 'src/main/daemon/capabilities/im-channels.ts',
    files: ['src/main/daemon/dingtalk-domain.ts', 'src/main/daemon/feishu-domain.ts'],
    packages: ['dingtalk-stream']
  },
  { entry: 'src/main/daemon/host.ts', ...DAEMON_KERNEL_FORBIDDEN }
]
const closureStats = []
function matchesPackage(name, pattern) {
  return pattern.endsWith('/*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern
}
for (const rule of STATIC_CLOSURE_RULES) {
  if (!references.has(rule.entry)) {
    violations.add('Static closure gate entry is missing: ' + rule.entry)
    continue
  }
  const parent = new Map([[rule.entry, null]])
  const queue = [rule.entry]
  const chainOf = (file) => {
    const chain = []
    for (let cursor = file; cursor; cursor = parent.get(cursor)) chain.unshift(cursor)
    return chain.join(' -> ')
  }
  let bytes = 0
  while (queue.length > 0) {
    const current = queue.shift()
    bytes += readFileSync(current).byteLength
    if (current !== rule.entry && (rule.files.includes(current) || (rule.prefixes ?? []).some(prefix => current.startsWith(prefix)))) {
      violations.add('Static closure violation (' + rule.entry + '): ' + chainOf(current))
    }
    for (const pkg of packageReferences.get(current) ?? []) {
      if (pkg.kind !== 'static' && pkg.kind !== 'require') continue
      if (rule.packages.some(pattern => matchesPackage(pkg.name, pattern))) {
        violations.add('Static closure violation (' + rule.entry + '): ' + chainOf(current) + ' -> ' + pkg.specifier)
      }
    }
    for (const ref of references.get(current) ?? []) {
      const kind = loadKind(ref.kind, ref.query)
      if (kind !== 'static' && kind !== 'require') continue
      if (!parent.has(ref.target)) {
        parent.set(ref.target, current)
        queue.push(ref.target)
      }
    }
  }
  closureStats.push(rule.entry.split('/').pop() + ' ' + parent.size + ' files/' + Math.round(bytes / 1024) + ' KB')
}

// Daemon capability isolation gate: no daemon capability module may reach services/daemon-client/** (even dynamically).
for (const capEntry of files.filter(f => f.startsWith('src/main/daemon/capabilities/') && f.endsWith('.ts'))) {
  const parent = new Map([[capEntry, null]])
  const queue = [capEntry]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current.startsWith('src/main/services/daemon-client/')) {
      const chain = []
      for (let cursor = current; cursor; cursor = parent.get(cursor)) chain.unshift(cursor)
      violations.add('Daemon capability layer-inversion violation (' + capEntry + '): ' + chain.join(' -> '))
      break
    }
    for (const ref of references.get(current) ?? []) {
      const kind = loadKind(ref.kind, ref.query)
      if (kind === 'type' || kind === 'asset') continue
      if (!parent.has(ref.target)) {
        parent.set(ref.target, current)
        queue.push(ref.target)
      }
    }
  }
}

if (dot) console.log([...dotLines, '}'].join('\n'))
if (violations.size) {
  for (const violation of violations) console.error(violation)
  process.exitCode = 1
} else if (!dot) {
  console.log('Architecture verified: ' + files.length + ' files, ' + baseCount + ' source and ' + webCount + ' team-web local references')
  console.log('Startup static closures: ' + closureStats.join('; '))
}

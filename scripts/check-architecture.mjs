import { globSync, readFileSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { dirname, resolve, sep } from 'node:path'
import { build } from 'esbuild'
import ts from 'typescript'
import { createBrowserApiRedirect } from '../packages/team-web/browser-api-redirect.mts'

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
// These implementations are provided by the desktop host. Shared UI may use their types.
const desktopOnlyViews = new Set([
  'pages/Chat.tsx', 'conversation-workbench/ConversationWorkbench.tsx', 'components/ChatCodeBlock.tsx',
  'open-artifact/OpenArtifactFrame.tsx', 'creations/WhiteboardEntry.tsx'
].map(file => renderer + '/src/' + file))
const standalone = { node: true, imports: [] }
const hosts = new Map([
  [shared, { imports: [] }],
  [renderer, { imports: [shared] }],
  ['src/preload', { node: true, electron: true, imports: [shared] }],
  ['src/main', { node: true, electron: true, imports: [shared] }],
  ['packages/team-service/src', { node: true, imports: [shared] }],
  [web, { imports: [renderer, shared] }],
  ...globSync('adapters/*', { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => ['adapters/' + entry.name, standalone]),
  ['adapters', standalone],
  ['resources/speech', standalone],
  ['resources/daemon', standalone],
  ['resources/open-artifact', { imports: [] }],
  ['resources/brand', { imports: [] }]
])
const roots = [...hosts.keys()].filter(dir => !dir.startsWith('adapters/')).concat('scripts')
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
for (const file of files) {
  const content = readFileSync(file, 'utf8')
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
  const host = hosts.get(layer)
  if (host && layer !== layers.get(target) && !host.imports.includes(layers.get(target))) {
    violations.add(file + ' -> ' + target + ' crosses the ' + layer + ' boundary')
  }
}

function resolveReference(file, { specifier, kind }) {
  const [id, query] = specifier.split('?', 2)
  const host = hosts.get(layers.get(file))
  if (host && ((!host.node && isBuiltin(id)) || (!host.electron && /^electron(?:\/|$)/.test(id)))) {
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

for (const [file, refs] of references) {
  references.set(file, refs.map(ref => resolveReference(file, ref)).filter(Boolean))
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
if (dot) console.log([...dotLines, '}'].join('\n'))
if (violations.size) {
  for (const violation of violations) console.error(violation)
  process.exitCode = 1
} else if (!dot) console.log('Architecture verified: ' + files.length + ' files, ' + baseCount + ' source and ' + webCount + ' team-web local references')

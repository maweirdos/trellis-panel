/**
 * Repository-wide static code standards check (path aliases, node: protocol,
 * import ordering & deduplication, and forbidden legacy directives).
 */
import { existsSync, globSync, readFileSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, posix, relative, resolve, sep } from 'node:path'
import ts from 'typescript'

const root = process.cwd()
const norm = (p) => p.split(sep).join('/')

function computeRuntimeExemptionSet() {
  const entries = globSync([
    'scripts/*.{mjs,mts}',
    'packages/*/scripts/*.mjs',
    'packages/*/build.mjs',
    'packages/plugin-sdk/cli.mjs',
    'packages/team-web/browser-api-redirect.mts',
    'electron.vite.config.ts'
  ]).map(norm)
  const queue = [...entries]
  const visited = new Set(queue)
  const exempt = new Set()
  while (queue.length > 0) {
    const cur = queue.shift()
    if (!existsSync(cur)) continue
    const code = readFileSync(cur, 'utf8')
    const sf = ts.createSourceFile(cur, code, ts.ScriptTarget.Latest, false)
    const visit = (node) => {
      let spec = null
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        if (!node.isTypeOnly && !node.importClause?.isTypeOnly) spec = node.moduleSpecifier.text
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
        spec = node.arguments[0].text
      }
      if (spec && spec.startsWith('.')) {
        const [clean] = spec.split('?', 2)
        const base = resolve(dirname(cur), clean)
        const candidates = [
          base,
          `${base}.ts`,
          `${base}.tsx`,
          `${base}.mts`,
          `${base}.cts`,
          `${base}.js`,
          `${base}.mjs`,
          `${base}/index.ts`,
          `${base}/index.mts`,
          `${base}/index.js`
        ]
        for (const cand of candidates) {
          if (existsSync(cand) && !cand.includes('node_modules') && statSync(cand).isFile()) {
            const rel = norm(relative(root, cand))
            if (!visited.has(rel)) {
              visited.add(rel)
              queue.push(rel)
              if (rel.startsWith('src/') || rel.startsWith('packages/')) exempt.add(rel)
            }
            break
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return exempt
}

const ALL_ALIASES = [
  { prefix: '@main/', dir: 'src/main/' },
  { prefix: '@preload/', dir: 'src/preload/' },
  { prefix: '@shared/', dir: 'src/shared/' },
  { prefix: '@/', dir: 'src/renderer/src/' },
  { prefix: '@workspace/', dir: 'packages/workspace-ui/src/' },
  { exact: '@kb-engine', dir: 'packages/kb-engine/src', prefix: '@kb-engine/' },
  { prefix: '@mobile/', dir: 'packages/mobile-app/src/' },
  { prefix: '@team-service/', dir: 'packages/team-service/src/' },
  { prefix: '@team-web/', dir: 'packages/team-web/src/' },
  { prefix: '@brand/', dir: 'resources/brand/' }
]

function allowedAliasPrefixesFor(file) {
  if (file.startsWith('src/main/')) return ['@main/', '@preload/', '@shared/', '@kb-engine']
  if (file.startsWith('src/preload/')) return ['@preload/', '@shared/']
  if (file.startsWith('src/shared/')) return ['@shared/']
  if (file.startsWith('src/renderer/src/')) return ['@/', '@shared/', '@workspace/']
  if (file.startsWith('packages/workspace-ui/src/')) return ['@workspace/', '@shared/']
  if (file.startsWith('packages/kb-engine/src/')) return ['@kb-engine', '@shared/']
  if (file.startsWith('packages/mobile-app/src/')) return ['@mobile/', '@shared/', '@workspace/', '@brand/']
  if (file.startsWith('packages/team-service/src/')) return ['@team-service/', '@shared/', '@kb-engine']
  if (file.startsWith('packages/team-web/src/')) return ['@team-web/', '@/', '@shared/', '@workspace/']
  return []
}

function mappedAliasForParentRelative(file, spec) {
  const [rawPath, query] = spec.split('?', 2)
  if (!rawPath.startsWith('../')) return null
  const fileDir = posix.dirname(file)
  const targetRel = posix.normalize(posix.join(fileDir, rawPath))
  const allowed = allowedAliasPrefixesFor(file)

  if (allowed.includes('@kb-engine')) {
    if (
      targetRel === 'packages/kb-engine/src' ||
      targetRel === 'packages/kb-engine/src/index' ||
      targetRel === 'packages/kb-engine/src/index.ts'
    ) {
      return `@kb-engine${query !== undefined ? `?${query}` : ''}`
    }
    if (targetRel.startsWith('packages/kb-engine/src/')) {
      const sub = targetRel.slice('packages/kb-engine/src/'.length)
      return `@kb-engine/${sub}${query !== undefined ? `?${query}` : ''}`
    }
  }

  for (const def of ALL_ALIASES) {
    if (def.exact || !allowed.includes(def.prefix)) continue
    if (targetRel.startsWith(def.dir)) {
      const sub = targetRel.slice(def.dir.length)
      if (sub.length > 0) return `${def.prefix}${sub}${query !== undefined ? `?${query}` : ''}`
    }
    if (`${targetRel}/` === def.dir) {
      return `${def.prefix}index${query !== undefined ? `?${query}` : ''}`
    }
  }
  return null
}

function importGroup(spec, isSideEffect) {
  if (isSideEffect) return 0
  if (spec.startsWith('node:') || isBuiltin(spec)) return 1
  if (
    spec.startsWith('@main/') ||
    spec.startsWith('@preload/') ||
    spec.startsWith('@shared/') ||
    spec.startsWith('@/') ||
    spec.startsWith('@workspace/') ||
    spec === '@kb-engine' ||
    spec.startsWith('@kb-engine/') ||
    spec.startsWith('@mobile/') ||
    spec.startsWith('@team-service/') ||
    spec.startsWith('@team-web/') ||
    spec.startsWith('@brand/')
  ) {
    return 3
  }
  if (spec.startsWith('../')) return 4
  if (spec.startsWith('./')) return 5
  return 2
}

function parseImportBindings(stmt) {
  const clause = stmt.importClause
  if (!clause) return { kind: 'side-effect' }
  if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
    return { kind: 'namespace', isTypeOnly: Boolean(clause.isTypeOnly) }
  }
  return {
    kind: 'regular',
    isTypeOnly: Boolean(clause.isTypeOnly),
    defaultName: clause.name ? clause.name.text : null
  }
}

function canMergeEntries(entries) {
  if (entries.length <= 1) return false
  for (const e of entries) {
    if (e.hasLeadingComment || e.hasTrailingComment || e.hasAttributes) return false
    if (e.parsed.kind !== 'regular') return false
  }
  const defaultNames = new Set(entries.map((e) => e.parsed.defaultName).filter(Boolean))
  if (defaultNames.size > 1) return false
  const hasTypeOnlyDefault = entries.some((e) => e.parsed.defaultName && e.parsed.isTypeOnly)
  const hasValueImport = entries.some((e) => !e.parsed.isTypeOnly)
  if (hasTypeOnlyDefault && hasValueImport) return false
  return true
}

function hasTsIgnoreComment(code, file) {
  const variant = file.endsWith('.tsx') || file.endsWith('.jsx')
    ? ts.LanguageVariant.JSX
    : ts.LanguageVariant.Standard
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, variant, code)
  const hits = []
  let token = scanner.scan()
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      const text = scanner.getTokenText()
      if (/@ts-ignore\b/.test(text)) {
        hits.push(scanner.getTokenPos())
      }
    }
    token = scanner.scan()
  }
  return hits
}

const exemptFiles = computeRuntimeExemptionSet()
const sourceFiles = globSync([
  'src/**/*.{ts,tsx,mts,cts}',
  'packages/{workspace-ui,kb-engine,mobile-app,team-service,team-web}/src/**/*.{ts,tsx,mts,cts}'
], { exclude: ['**/node_modules/**', '**/dist/**', '**/out/**', '**/*.d.ts'] }).map(norm).sort()

const scriptAndConfigFiles = globSync([
  'scripts/**/*.{mjs,mts,ts}',
  'packages/team-web/vite.config.ts',
  'packages/mobile-app/vite.config.ts',
  'packages/team-service/build.mjs',
  'electron.vite.config.ts'
], { exclude: ['**/node_modules/**', '**/dist/**', '**/out/**'] }).map(norm).sort()

const violations = []
const lineOf = (sf, pos) => sf.getLineAndCharacterOfPosition(pos).line + 1

function checkFile(file, options) {
  const code = readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)

  for (const pos of hasTsIgnoreComment(code, file)) {
    violations.push(`${file}:${lineOf(sf, pos)} uses forbidden @ts-ignore directive (fix type or use @ts-expect-error with reason)`)
  }

  let seenNonImport = false
  const importEntries = []
  const bySpec = new Map()

  for (let i = 0; i < sf.statements.length; i++) {
    const stmt = sf.statements[i]
    if (ts.isExpressionStatement(stmt) && ts.isStringLiteral(stmt.expression)) continue
    if (!ts.isImportDeclaration(stmt)) {
      seenNonImport = true
      continue
    }
    const start = stmt.getStart(sf)
    if (options.checkImports && seenNonImport) {
      violations.push(`${file}:${lineOf(sf, start)} has import declaration after non-import statement`)
    }
    if (ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text
      const [rawPath] = spec.split('?', 2)
      if (isBuiltin(rawPath) && !rawPath.startsWith('node:')) {
        violations.push(`${file}:${lineOf(sf, start)} imports Node built-in "${rawPath}" without "node:" prefix`)
      }
      if (options.checkAlias) {
        const alias = mappedAliasForParentRelative(file, spec)
        if (alias) {
          violations.push(`${file}:${lineOf(sf, start)} uses parent-relative import "${spec}" instead of "${alias}"`)
        }
      }

      if (options.checkImports) {
        const end = stmt.getEnd()
        let lineEnd = end
        while (lineEnd < code.length && code[lineEnd] !== '\r' && code[lineEnd] !== '\n') lineEnd++
        const hasTrailingComment = /\/\/|\/\*/.test(code.slice(end, lineEnd))
        let hasLeadingComment = false
        if (importEntries.length > 0) {
          const ranges = ts.getLeadingCommentRanges(code, stmt.pos) || []
          if (ranges.length > 0) {
            const last = ranges[ranges.length - 1]
            if (!/\r?\n\s*\r?\n/.test(code.slice(last.end, start))) hasLeadingComment = true
          }
        }
        const entry = {
          line: lineOf(sf, start),
          spec,
          group: importGroup(spec, !stmt.importClause),
          hasLeadingComment,
          hasTrailingComment,
          hasAttributes: Boolean(stmt.attributes),
          parsed: parseImportBindings(stmt)
        }
        importEntries.push(entry)
        if (entry.group !== 0) {
          if (!bySpec.has(spec)) bySpec.set(spec, [])
          bySpec.get(spec).push(entry)
        }
      }
    }
  }

  if (options.checkImports) {
    for (const [spec, entries] of bySpec) {
      if (canMergeEntries(entries)) {
        violations.push(`${file}:${entries[1].line} has duplicate import from "${spec}" (merge with line ${entries[0].line})`)
      }
    }
    let prev = null
    for (const entry of importEntries) {
      if (entry.group === 0) {
        if (prev && prev.group !== 0) {
          violations.push(`${file}:${entry.line} places side-effect import "${entry.spec}" after grouped imports`)
        }
        prev = entry
        continue
      }
      if (prev && prev.group !== 0) {
        if (entry.group < prev.group || (entry.group === prev.group && entry.spec < prev.spec)) {
          violations.push(`${file}:${entry.line} import "${entry.spec}" is out of canonical order (follows "${prev.spec}")`)
        }
      }
      prev = entry
    }
  }

  const walk = (node) => {
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text
      const [rawPath] = spec.split('?', 2)
      if (isBuiltin(rawPath) && !rawPath.startsWith('node:')) {
        violations.push(`${file}:${lineOf(sf, node.moduleSpecifier.getStart(sf))} re-exports Node built-in "${rawPath}" without "node:" prefix`)
      }
      if (options.checkAlias) {
        const alias = mappedAliasForParentRelative(file, spec)
        if (alias) {
          violations.push(`${file}:${lineOf(sf, node.moduleSpecifier.getStart(sf))} uses parent-relative re-export "${spec}" instead of "${alias}"`)
        }
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      if (options.checkAlias) {
        const spec = node.argument.literal.text
        const alias = mappedAliasForParentRelative(file, spec)
        if (alias) {
          violations.push(`${file}:${lineOf(sf, node.argument.literal.getStart(sf))} uses parent-relative type import "${spec}" instead of "${alias}"`)
        }
      }
    } else if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      const arg = node.arguments[0]
      const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const isReq = ts.isIdentifier(node.expression) && node.expression.text === 'require'
      if (isDynImport || isReq) {
        const spec = arg.text
        const [rawPath] = spec.split('?', 2)
        if (isBuiltin(rawPath) && !rawPath.startsWith('node:')) {
          violations.push(`${file}:${lineOf(sf, arg.getStart(sf))} loads Node built-in "${rawPath}" without "node:" prefix`)
        }
        if (isDynImport && options.checkAlias) {
          const alias = mappedAliasForParentRelative(file, spec)
          if (alias) {
            violations.push(`${file}:${lineOf(sf, arg.getStart(sf))} uses parent-relative dynamic import "${spec}" instead of "${alias}"`)
          }
        }
      }
    } else if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0) {
      violations.push(`${file}:${lineOf(sf, node.getStart(sf))} uses forbidden "var" declaration`)
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
}

for (const file of sourceFiles) {
  checkFile(file, { checkAlias: !exemptFiles.has(file), checkImports: true })
}
for (const file of scriptAndConfigFiles) {
  checkFile(file, { checkAlias: false, checkImports: false })
}

if (violations.length > 0) {
  console.error(`Code standards check failed with ${violations.length} violation(s):`)
  for (const v of violations) console.error(v)
  process.exitCode = 1
} else {
  console.log(
    `Code standards verified: ${sourceFiles.length} source files (${exemptFiles.size} plain-Node exempt) + ${scriptAndConfigFiles.length} script/config files (aliases, node: prefix, import order & dedup, no @ts-ignore/var)`
  )
}

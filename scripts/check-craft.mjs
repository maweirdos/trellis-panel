/**
 * Craft gate: blocks newly added explanatory UI copy, off-token motion and legacy-compat patches.
 * Only lines added relative to a base ref are judged, so existing debt never blocks unrelated work.
 *
 * Usage:
 *   node scripts/check-craft.mjs                    # Working tree vs HEAD; when clean, the last commit
 *   node scripts/check-craft.mjs --base main        # Added lines vs the merge base with main
 *   node scripts/check-craft.mjs <file...>          # Limit the check to the files you changed
 *   node scripts/check-craft.mjs --audit <file...>  # Before editing: who still uses each export
 *
 * Intentional exception, on the same or the previous line (always listed in the output):
 *   craft-ok: <data|risk|error|contract|motion> <reason>
 */
import { execFileSync } from 'node:child_process'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import postcss from 'postcss'
import ts from 'typescript'

const UI_ROOTS = ['src/renderer/src/', 'packages/workspace-ui/src/', 'packages/team-web/src/', 'packages/mobile-app/src/']
const TOKEN_FILE = 'packages/workspace-ui/src/styles/my-tokens.css'
const SOURCE_GLOBS = ['src/**/*.{ts,tsx,mts,cts}', 'packages/*/src/**/*.{ts,tsx,mts,cts}', 'scripts/**/*.{mjs,mts,ts}']
const IGNORED = ['**/node_modules/**', '**/dist/**', '**/out/**', '**/*.d.ts']

const norm = (file) => file.replace(/\\/g, '/')
const git = (...args) => execFileSync('git', ['-c', 'core.quotepath=off', ...args], {
  encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true
})
const isUi = (file) => UI_ROOTS.some((dir) => file.startsWith(dir))
const isSource = (file) => /^(?:src|packages\/[^/]+\/src)\/.*\.(?:tsx?|mts|cts|css)$/.test(file) && !file.endsWith('.d.ts')

/* ---------- Added lines ---------- */

function collectAddedLines(base) {
  const added = new Map()
  const newFiles = new Set()
  let file = null
  for (const line of git('diff', '-U0', '-M', '--no-color', '--no-ext-diff', base, '--', 'src', 'packages').split('\n')) {
    if (line.startsWith('--- ')) {
      file = line.startsWith('--- /dev/null') ? 'new' : null
    } else if (line.startsWith('+++ ')) {
      const isNew = file === 'new'
      const target = line.slice(4).trim().replace(/^b\//, '')
      file = target !== '/dev/null' && isSource(target) ? target : null
      if (file) added.set(file, new Set())
      if (file && isNew) newFiles.add(file)
    } else if (file && file !== 'new' && line.startsWith('@@')) {
      const [, start, count = '1'] = line.match(/\+(\d+)(?:,(\d+))?/) ?? []
      for (let i = 0; i < Number(count); i += 1) added.get(file).add(Number(start) + i)
    }
  }
  for (const raw of git('ls-files', '--others', '--exclude-standard', '--', 'src', 'packages').split('\n')) {
    const path = norm(raw.trim())
    if (!path || !isSource(path) || !existsSync(path)) continue
    added.set(path, new Set(readFileSync(path, 'utf8').split('\n').map((_, i) => i + 1)))
    newFiles.add(path)
  }
  return { added, newFiles }
}

/* ---------- Rules ---------- */

const TEACHING = [
  /点击.{0,14}(?:即可|将会?|可以?|后)/, /(?:在此|在这里|此处|本页)(?:可以?|管理|查看|配置|设置|编辑)/,
  /(?:您|你)(?:可以?|将|需要|能够)/, /(?:将|会)(?:自动)?为(?:您|你)/, /帮助(?:您|你)/, /欢迎(?:使用|来到)/,
  /(?:温馨提示|小贴士|请注意|使用说明|功能介绍)/, /后(?:会|将)?自动|即可(?:开始|加入|使用)|(?:会|将)(?:自动|汇总|显示在)/,
  /(?:不占|不影响|不包含|不会(?:影响|保存|上传)|仅(?:影响|保存|用于|显示|统计|约束)|可直接(?:点击|转为|使用))/,
  /(?:该|此|本)(?:功能|页面|模块)(?:用于|支持|可以?|提供)/,
  /\b(?:click|tap) .{1,40}\bto\b/i, /\byou can\b/i, /\bthis (?:page|section|feature|panel)\b/i
]
const RISK = /(?:不可(?:撤销|恢复|逆)|无法(?:撤销|恢复)|永久|丢失|(?:将|会|后)[^，。；]{0,8}(?:删除|覆盖|清空|清除|移除|吊销|停用|停止|中断|发布到|直接修改)|不再接受|不可再|重新授权)/
/** "What happened, what to do next" is actionable feedback, not an explanation. */
const STATE_THEN_ACTION = /^[^，。；]{0,18}(?:已|未|尚未|暂未|无法|正在)[^，。；]{1,18}[，。；]\s*(?:请|可)?(?:重新|重试|检查|核对|稍后|关闭后|等待|改用)/
const FAILURE = /(?:失败|无法|未能|错误|超时|失效|过期|中断|被拒绝|不可用)/
const COPY_PROPS = new Set(['title', 'description', 'subtitle', 'hint', 'helper', 'helperText', 'placeholder', 'note', 'caption', 'help', 'tip', 'label', 'emptyText'])
const COPY_KEYS = new Set(['description', 'subtitle', 'hint', 'helper', 'helperText', 'help', 'tip'])

function judgeCopy(raw) {
  const text = raw.replace(/\s+/g, ' ').trim()
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
  const words = (text.match(/[A-Za-z]{2,}/g) ?? []).length
  if (cjk < 4 && words < 5) return null
  if (/^(?:例如|比如|如)[：:\s]/.test(text) && cjk <= 20) return null
  if (/^[^，。；]{0,12}中[，…]/.test(text) && cjk <= 20) return null
  if (RISK.test(text) && cjk <= 48) return null
  if (STATE_THEN_ACTION.test(text) && cjk <= 32) return null
  if (TEACHING.some((pattern) => pattern.test(text))) return 'teaches the user how the UI works'
  if (FAILURE.test(text) && cjk <= 32) return null
  if (cjk >= 24 || (cjk >= 10 && /[，。；：]/.test(text) && !/^[^，。；]{0,12}(?:已|未|暂无|正在|无法)[^，。；]*[，。；]?[^，。；]{0,8}[。…]?$/.test(text)) || (cjk < 4 && words >= 12)) return 'is an explanatory sentence'
  return null
}

const MOTION_LIBRARIES = /^(?:framer-motion|motion(?:\/.*)?|gsap(?:\/.*)?|animejs|@react-spring\/.*|react-spring|react-transition-group|lottie-.*|@lottiefiles\/.*|auto-animate|@formkit\/auto-animate)$/
const COMPAT_COMMENT = /(?:向[前后]兼容|(?:兼容|保留)[^\n，。；]{0,6}(?:旧|老|历史|以前|原有)|(?:旧|老)(?:版|逻辑|代码|接口|实现|格式)[^\n，。；]{0,8}(?:兼容|兜底|回退|保留)|临时(?:兼容|绕过|方案|处理)|先这样|\bbackwards?[- ]compat|\blegacy\b|\bdeprecated\b|\bworkaround\b|\bfor now\b)/i
const COMPAT_NAME = /(?:^legacy(?:[A-Z_]|$)|^deprecated(?:[A-Z_]|$)|Legacy(?:[A-Z_]|$)|Deprecated(?:[A-Z_]|$)|Compat(?:[A-Z_]|$))/
const PARALLEL_NAME = /[a-z](?:V[2-9]|Backup)$/
const COMPAT_FILE = /(?:^|[-_.])(?:legacy|old|deprecated|compat|backup|copy|v[2-9])\.(?:tsx?|mts|cts|css)$/i

const violations = []
const exemptions = []
const stats = { lines: 0, copy: 0, styles: 0 }
const exemptionsSeen = new Set()

function createReporter(file, code, addedLines) {
  const lines = code.split('\n')
  return (rule, startLine, message, endLine = startLine) => {
    let hit = false
    for (let line = startLine; line <= endLine && !hit; line += 1) hit = addedLines.has(line)
    if (!hit) return
    for (const at of [startLine, startLine - 1]) {
      const match = lines[at - 1]?.match(/craft-ok:\s*(data|risk|error|contract|motion)\s+(\S.{3,}?)\s*(?:\*\/\}?|-->)?\s*$/)
      if (!match) continue
      const key = `${file}:${at}`
      if (!exemptionsSeen.has(key)) exemptions.push(`${file}:${startLine} [${rule}] ${match[1]}: ${match[2]}`)
      exemptionsSeen.add(key)
      return
    }
    violations.push({ rule, text: `${file}:${startLine} ${message}` })
  }
}

function literalTexts(expr, constants) {
  const found = []
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) found.push({ node, text: node.text })
    else if (ts.isTemplateExpression(node)) {
      found.push({ node, text: node.head.text + node.templateSpans.map((span) => `…${span.literal.text}`).join('') })
    } else if (ts.isIdentifier(node) && constants.has(node.text)) found.push(constants.get(node.text))
    else if (ts.isParenthesizedExpression(node)) visit(node.expression)
    else if (ts.isConditionalExpression(node)) { visit(node.whenTrue); visit(node.whenFalse) }
    else if (ts.isBinaryExpression(node)) { visit(node.left); visit(node.right) }
  }
  visit(expr)
  return found
}

function checkScript(file, code, report) {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
  const lineAt = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1
  const ui = isUi(file)
  const usesPresence = /<Modal\b|usePresence\(/.test(code)

  const constants = new Map()
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue
    for (const { name, initializer } of stmt.declarationList.declarations) {
      if (ts.isIdentifier(name) && initializer && ts.isStringLiteralLike(initializer)) constants.set(name.text, { node: initializer, text: initializer.text })
    }
  }

  const judge = (node, text) => {
    stats.copy += 1
    const reason = judgeCopy(text)
    if (!reason) return
    const start = node.getStart(sf) + (ts.isJsxText(node) ? node.text.length - node.text.trimStart().length : 0)
    report('copy', lineAt(start), `"${text.replace(/\s+/g, ' ').trim().slice(0, 48)}" ${reason}`, lineAt(node.getEnd()))
  }

  const visit = (node) => {
    if (ui) {
      if (ts.isJsxText(node) && node.text.trim()) judge(node, node.text)
      else if (ts.isJsxExpression(node) && node.expression && !ts.isJsxAttribute(node.parent)) {
        for (const item of literalTexts(node.expression, constants)) judge(item.node, item.text)
      } else if (ts.isJsxAttribute(node) && COPY_PROPS.has(node.name.getText(sf)) && node.initializer) {
        const value = ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer
        if (value) for (const item of literalTexts(value, constants)) judge(item.node, item.text)
      } else if (ts.isPropertyAssignment(node) && COPY_KEYS.has(node.name.getText(sf))) {
        for (const item of literalTexts(node.initializer, constants)) judge(item.node, item.text)
      }

      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && MOTION_LIBRARIES.test(node.moduleSpecifier.text)) {
        report('motion', lineAt(node.getStart(sf)), `imports animation library "${node.moduleSpecifier.text}"; use workspace-ui motion primitives`)
      }
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
        const cls = node.text.match(/(?:^|\s)(?:[\w-]+:)*(transition-all|animate-fade-in|duration-(?:\d+|\[\d[^\]]*\])|ease-\[[^\]]+\]|animate-\[[^\]]+\])(?=\s|$)/)
        if (cls) report('motion', lineAt(node.getStart(sf)), `class "${cls[1]}" bypasses motion tokens`, lineAt(node.getEnd()))
        if (/cubic-bezier\(/.test(node.text)) report('motion', lineAt(node.getStart(sf)), 'hardcodes cubic-bezier(); use a --my-ease-* token')
      }
      if (usesPresence && ts.isIfStatement(node) && ts.isPrefixUnaryExpression(node.expression) &&
        /^!(?:\w+\.)?(?:open|isOpen|visible|isVisible|show)$/.test(node.expression.getText(sf)) &&
        /^\{?\s*return null;?\s*\}?$/.test(node.thenStatement.getText(sf))) {
        report('motion', lineAt(node.getStart(sf)), 'early "return null" unmounts before the exit motion; pass open to Modal/usePresence')
      }
    }

    if (ts.isCatchClause(node) && node.block.statements.length === 0 && !/\/[/*]/.test(node.block.getText(sf))) {
      report('legacy', lineAt(node.getStart(sf)), 'swallows the error in an empty catch')
    }
    const named = (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) ||
      ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isMethodDeclaration(node) ||
      ts.isPropertySignature(node) || ts.isParameter(node)) && node.name && ts.isIdentifier(node.name) ? node.name : null
    const definesUnit = ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)
    if (named && (COMPAT_NAME.test(named.text) || (definesUnit && PARALLEL_NAME.test(named.text)))) {
      report('legacy', lineAt(named.getStart(sf)), `declares "${named.text}": a second version living beside the first`)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  const seen = new Set()
  const visitComments = (node) => {
    for (const range of [
      ...(ts.getLeadingCommentRanges(code, node.getFullStart()) ?? []),
      ...(ts.getTrailingCommentRanges(code, node.getEnd()) ?? [])
    ]) {
      if (seen.has(range.pos)) continue
      seen.add(range.pos)
      code.slice(range.pos, range.end).split('\n').forEach((text, index) => {
        const match = !text.includes('craft-ok:') && text.match(COMPAT_COMMENT)
        if (match) report('legacy', lineAt(range.pos) + index, `comment admits a compat patch ("${match[0].trim()}")`)
      })
    }
    // JSX text is not trivia: scanning it for comments would misread "//" inside copy.
    for (const child of node.getChildren(sf)) if (!ts.isJsxText(child)) visitComments(child)
  }
  visitComments(sf)
}

function checkStyles(file, code, report) {
  if (file === TOKEN_FILE) return
  postcss.parse(code).walkDecls((decl) => {
    const prop = decl.prop.toLowerCase()
    const line = decl.source.start.line
    const end = decl.source.end?.line ?? line
    if (/cubic-bezier\(/i.test(decl.value)) report('motion', line, 'hardcodes cubic-bezier(); use a --my-ease-* token', end)
    if (!/^(?:transition|animation)(?:-duration)?$/.test(prop)) return
    stats.styles += 1
    for (const part of postcss.list.comma(decl.value)) {
      // The first time value is the duration; a later one is a delay and may be choreographed freely.
      const first = part.match(/var\(--my-(?:motion|dur)-[\w-]+\)|(?<![\w-])\d*\.?\d+m?s\b/)?.[0]
      const literal = first && !first.startsWith('var(') && parseFloat(first) > 0 && !/^0?\.01ms$/.test(first)
      if (literal && !/\binfinite\b/.test(part)) report('motion', line, `hardcodes ${first} in ${prop}; use a --my-motion-* token`, end)
      if (prop === 'transition' && /^(?:all|width|height|top|left|right|bottom|margin[\w-]*|font-weight)\b/.test(part.trim())) {
        report('motion', line, `animates layout via "${part.trim().split(/\s/)[0]}"; use transform, opacity or a shared primitive`, end)
      }
    }
  })
}

/* ---------- Audit: evidence for keep / replace / delete ---------- */

function audit(files) {
  const sources = globSync(SOURCE_GLOBS, { exclude: IGNORED }).map((file) => [norm(file), readFileSync(file, 'utf8')])
  const tokenCounts = sources.map(([file, code]) => {
    const counts = new Map()
    for (const [word] of code.matchAll(/[A-Za-z_$][\w$]*/g)) counts.set(word, (counts.get(word) ?? 0) + 1)
    return [file, counts]
  })
  for (const input of files) {
    const file = norm(input)
    if (!existsSync(file)) {
      console.error(`Not found: ${file}`)
      process.exitCode = 1
      continue
    }
    const code = readFileSync(file, 'utf8')
    const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
    const names = new Set()
    for (const stmt of sf.statements) {
      const exported = ts.canHaveModifiers(stmt) && ts.getModifiers(stmt)?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)
      if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const item of stmt.exportClause.elements) names.add(item.name.text)
      } else if (exported && ts.isVariableStatement(stmt)) {
        for (const item of stmt.declarationList.declarations) if (ts.isIdentifier(item.name)) names.add(item.name.text)
      } else if (exported && stmt.name) names.add(stmt.name.text)
    }
    const commits = git('log', '--format=%ad', '--date=short', '--', file).split('\n').filter(Boolean)
    const compat = code.split('\n').filter((line) => /\/[/*]|^\s*\*/.test(line) && COMPAT_COMMENT.test(line)).length
    console.log(`\n${file}`)
    console.log(`  ${code.split('\n').length} lines · ${commits.length} commits · last ${commits[0] ?? 'uncommitted'} · ${compat} compat comment(s)`)
    const rows = [...names].map((name) => {
      const users = tokenCounts.filter(([path, counts]) => path !== file && counts.has(name)).map(([path]) => path)
      const own = tokenCounts.find(([path]) => path === file)?.[1].get(name) ?? 0
      return { name, users, own }
    }).sort((a, b) => a.users.length - b.users.length)
    for (const { name, users, own } of rows) {
      const verdict = users.length ? `${users.length} file(s): ${users.slice(0, 3).map((path) => basename(path)).join(', ')}${users.length > 3 ? ', …' : ''}` : own > 1 ? 'only used inside this file' : 'NO USERS'
      console.log(`  ${name.padEnd(36)} ${verdict}`)
    }
  }
  console.log('\nCounts are textual name matches: zero is strong evidence of dead code; a hit may be a namesake.')
}

/* ---------- Entry ---------- */

const args = process.argv.slice(2)
if (args[0] === '--audit') {
  if (args.length < 2) {
    console.error('Usage: check-craft.mjs --audit <file...>')
    process.exit(1)
  }
  audit(args.slice(1))
} else {
  const ref = args[0] === '--base' ? args[1] : null
  const only = new Set(args.slice(args[0] === '--base' ? 2 : 0).map((file) => norm(file).replace(/^\.\//, '')))
  const unknown = [...only].filter((file) => file.startsWith('-') || !existsSync(file))
  if (unknown.length || (args[0] === '--base' && !ref)) {
    console.error(`Unknown option or file: ${unknown.join(' ') || '--base'}. Usage: [--base <ref>] [file...] | --audit <file...>`)
    process.exit(1)
  }
  const scan = (base) => {
    const result = collectAddedLines(base)
    for (const [file, lines] of result.added) if ((only.size && !only.has(file)) || lines.size === 0) result.added.delete(file)
    return result
  }
  let scope = ref ? `${ref}...working tree` : 'working tree vs HEAD'
  let { added, newFiles } = scan(ref ? git('merge-base', 'HEAD', ref).trim() : 'HEAD')
  if (!added.size && !ref) {
    scope = 'last commit (no pending changes)'
    ;({ added, newFiles } = scan('HEAD~1'))
  }
  for (const [file, lines] of added) {
    if (!existsSync(file)) continue
    stats.lines += lines.size
    const code = readFileSync(file, 'utf8')
    const report = createReporter(file, code, lines)
    if (newFiles.has(file) && COMPAT_FILE.test(basename(file))) {
      report('legacy', 1, 'adds a parallel version of a file instead of replacing the original')
    }
    if (file.endsWith('.css')) checkStyles(file, code, report)
    else checkScript(file, code, report)
  }

  console.log(`Scope: ${scope} · ${added.size} file(s), ${stats.lines} added line(s); files contain ${stats.copy} UI text(s), ${stats.styles} motion declaration(s)`)
  if (exemptions.length) {
    console.log(`Declared exceptions (${exemptions.length}), confirm each one is justified:`)
    for (const item of exemptions) console.log(`  ${item}`)
  }
  if (violations.length) {
    const FIX = {
      copy: 'Explanatory UI copy → delete it, or express it with structure, state or motion (ui-and-motion/references/flow-expression.md)',
      motion: 'Off-system motion → use MOTION.md tokens and workspace-ui primitives',
      legacy: 'Compat patch → fix the source and switch every caller; keep compat only for external contracts'
    }
    console.error(`Craft check failed with ${violations.length} violation(s) in added lines:`)
    for (const rule of Object.keys(FIX)) {
      const items = [...new Set(violations.filter((item) => item.rule === rule).map((item) => item.text))]
      if (!items.length) continue
      console.error(`\n[${rule}] ${FIX[rule]}`)
      for (const item of items) console.error(`  ${item}`)
    }
    process.exitCode = 1
  } else if (!added.size) {
    console.log('SKIPPED craft: no added source lines in scope, so nothing was verified')
  } else {
    console.log('PASS craft: no new explanatory copy, off-token motion or compat patches found')
  }
}

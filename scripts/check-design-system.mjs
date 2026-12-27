/** Static design-rule checks for source tokens and shared brand assets. */
import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import postcss from 'postcss'
import tailwindConfig from '../tailwind.config.js'
import { BRAND_ICON_SIZES, BRAND_ICO_SIZES, BRAND_COMPACT_SIZES, brandMarkSvg, brandTileSvg, validateBrandGeometry } from './brand-asset-source.mjs'

// Assertion dumps can include whole stylesheets; the message alone is what the reader needs.
process.on('uncaughtException', error => {
  const text = error instanceof assert.AssertionError ? error.message : error.stack ?? String(error)
  console.error(`FAIL ${text.length > 600 ? `${text.slice(0, 600)}…` : text}`)
  process.exit(1)
})

const read = file => readFileSync(file, 'utf8')
const root = 'src/renderer/src/'
const webRoot = 'packages/team-web/src/'
const workspaceRoot = 'packages/workspace-ui/src/'
const mobileRoot = 'packages/mobile-app/src/'
const uiRoots = [root, webRoot, workspaceRoot, mobileRoot]
const uiFiles = pattern => uiRoots.flatMap(dir => globSync(dir + pattern))
const tokenFile = workspaceRoot + 'styles/my-tokens.css'
const tokens = read(tokenFile)
const sources = uiFiles('**/*.{ts,tsx,css}').map(read).join('\n') + read('tailwind.config.js')
const allowedRoots = new Set([
  root + 'App.tsx', root + 'daemon/BootstrapGate.tsx', root + 'daemon/QuitDialog.tsx', root + 'daemon/LifecycleDialog.tsx',
  webRoot + 'CruxWorkspace.tsx', webRoot + 'People.tsx', webRoot + 'Documents.tsx',
  mobileRoot + 'App.tsx'
])
for (const file of uiFiles('**/*.tsx')) {
  const normalized = file.replace(/\\/g, '/')
  const content = read(file)
  if (!allowedRoots.has(normalized)) assert.doesNotMatch(content, /className=["'][^"']*\bmy-root\b/, `only declared host shells own typography roots: ${file}`)
  if (normalized.startsWith(root) || normalized.startsWith(workspaceRoot) || normalized.startsWith(mobileRoot)) assert.doesNotMatch(content, /<select\b/, `use theme-aware Select component instead of native select: ${file}`)
  for (const match of content.matchAll(/<thead\b[^>]*className=(?:["']([^"']*)["']|\{`([^`]*)`\})/g)) {
    const cls = match[1] ?? match[2] ?? ''
    if (/\bsticky\b/.test(cls)) {
      assert.doesNotMatch(cls, /\bbackdrop-blur(?:-[\w[\]]+)?\b/, `sticky thead must use solid surface (--my-bg-panel-header), never backdrop-blur: ${file}`)
    }
  }
  for (const match of content.matchAll(/className=(?:["']([^"']*)["']|\{`([^`]*)`\})/g)) {
    const cls = match[1] ?? match[2] ?? ''
    if (/\b(?:my-modal-backdrop|my-modal-fullscreen-backdrop)\b/.test(cls) || (/\bfixed\b/.test(cls) && /\binset-0\b/.test(cls))) {
      assert.doesNotMatch(cls, /\bbackdrop-blur(?:-[\w[\]]+)?\b/, `full-viewport backdrop must not use backdrop-blur: ${file}`)
    }
  }
}
assert.doesNotMatch(sources, /border-(?:left|inline-start)(?:-color)?\s*:[^;}]*--my-(?:txt|border|bg)-(?:danger|warning|success|info|blue)/, 'severity never uses a colored leading border')
assert.doesNotMatch(sources, /--leaf-|(?:bg|text|border)-leaf\b|@fontsource-variable\/inter/)
assert.doesNotMatch(sources, /(?:text-\[\d+(?:\.\d+)?px\]|rounded-\[\d+(?:\.\d+)?px\])/)
for (const sheet of [
  root + 'acp/workspace.css',
  workspaceRoot + 'styles/my-components.css',
  workspaceRoot + 'styles/my-scrollbar.css',
  workspaceRoot + 'styles/my-feedback.css',
  workspaceRoot + 'styles/my-motion.css',
  root + 'my/my-motion.css',
  root + 'my/my-applications.css',
  root + 'git-workspace/git-workspace.css'
]) {
  assert.doesNotMatch(read(sheet), /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, `palette values must come from my-tokens.css: ${sheet}`)
}
const declared = new Set([...sources.matchAll(/(--my-[\w-]+)['"]?\s*:/g)].map(match => match[1]))
for (const [, reference] of sources.matchAll(/var\((--my-[\w-]+)\s*\)/g)) assert.ok(declared.has(reference), `undefined token ${reference}`)
const tokenTree = postcss.parse(tokens)
const base = Object.fromEntries(tokenTree.nodes.find(node => node.type === 'rule' && node.selector.replace(/\s/g, '') === ':root,.my-root').nodes.map(node => [node.prop, node.value]))
const themes = Object.fromEntries(['light', 'dark', 'midnight'].map(theme => {
  const rule = tokenTree.nodes.find(node => node.type === 'rule' && node.selector.includes(`[data-my-theme='${theme}']`))
  assert.ok(rule, `missing theme token rule for ${theme}`)
  return [theme, { ...base, ...Object.fromEntries(rule.nodes.map(node => [node.prop, node.value])) }]
}))
for (const name of Object.keys(themes.dark)) {
  assert.ok(name in themes.midnight, `midnight theme missing dark token ${name}`)
}
for (const [theme, values] of Object.entries(themes)) {
  const visit = (name, trail = []) => {
    assert.ok(!trail.includes(name), `${theme} circular token ${[...trail, name].join(' -> ')}`)
    for (const [, next] of (values[name] ?? '').matchAll(/var\((--my-[\w-]+)/g)) visit(next, [...trail, name])
  }
  for (const name of Object.keys(values)) visit(name)
}

const radiusNames = new Set(Object.keys(base).filter(name => /^--my-.*radius(?:-|$)/.test(name)))
const functionalRadii = new Set(['--my-radius-none', '--my-radius-full', '--my-radius-round', '--my-radius-composer'])
const resolveRadius = (name, values, trail = []) => {
  assert.ok(!trail.includes(name), `circular radius ${[...trail, name].join(' -> ')}`)
  const value = values[name]?.trim()
  const alias = value?.match(/^var\((--my-[\w-]+)\)$/)
  return alias ? resolveRadius(alias[1], values, [...trail, name]) : value
}
const densityRules = tokenTree.nodes.filter(node => node.type === 'rule' && node.selector.includes('data-my-font-size'))
for (const [theme, values] of Object.entries(themes)) {
  for (const preset of [null, ...densityRules]) {
    const context = { ...values, ...Object.fromEntries((preset?.nodes ?? []).filter(node => node.type === 'decl').map(node => [node.prop, node.value])) }
    const scope = `${theme} ${preset?.selector ?? 'standard'}`
    assert.equal(context['--my-radius-base'], '10px', `single radius source: ${scope}`)
    for (const name of radiusNames) {
      if (!functionalRadii.has(name)) assert.equal(resolveRadius(name, context), '10px', `ordinary radius ${name}: ${scope}`)
    }
    assert.match(resolveRadius('--my-radius-none', context), /^0(?:px)?$/)
    assert.equal(resolveRadius('--my-radius-full', context), '9999px')
    assert.equal(resolveRadius('--my-radius-round', context), '50%')
    assert.equal(resolveRadius('--my-radius-composer', context), '16px')
  }
}
const canonicalRadius = value => /^0(?:px|rem|em|%)?$/.test(value) || value === 'inherit' || radiusNames.has(value.match(/^var\((--my-[\w-]+)\)$/)?.[1])
const requiredMotionTokens = [
  '--my-motion-press', '--my-dur-micro', '--my-motion-fast', '--my-motion-exit', '--my-motion-page',
  '--my-motion-disclosure', '--my-motion-reveal', '--my-motion-clamp',
  '--my-motion-normal', '--my-motion-slow',
  '--my-motion-feedback', '--my-motion-sweep', '--my-motion-attention', '--my-motion-shimmer',
  '--my-motion-signal', '--my-motion-preview-short', '--my-motion-preview',
  '--my-motion-loading-delay', '--my-motion-hold-confirm',
  '--my-motion-shift-xs', '--my-motion-shift-sm', '--my-motion-shift-md', '--my-motion-shift-drawer',
  '--my-motion-pop-scale', '--my-motion-modal-scale', '--my-motion-tooltip-scale',
  '--my-tactile-press-y', '--my-tactile-press-scale', '--my-control-press-scale', '--my-icon-hover-scale',
  '--my-ease-standard', '--my-ease-out', '--my-ease-spring', '--my-ease-spring-subtle', '--my-ease-snappy', '--my-ease-exit'
]
for (const token of requiredMotionTokens) {
  assert.ok(base[token], `missing canonical motion token ${token} in my-tokens.css`)
}
assert.equal(base['--my-tactile-press-y'], '0px', 'zero-jitter press contract: --my-tactile-press-y must be 0px')
assert.equal(base['--my-tactile-press-scale'], '1', 'zero-jitter press contract: --my-tactile-press-scale must be 1')
assert.equal(base['--my-control-press-scale'], '1', 'zero-jitter press contract: --my-control-press-scale must be 1')
assert.equal(base['--my-icon-hover-scale'], '1', 'zero-jitter press contract: --my-icon-hover-scale must be 1')

const motionDoc = read('MOTION.md')
const motionFrontmatterMatch = motionDoc.match(/^---\r?\n([\s\S]*?)\r?\n---/)
assert.ok(motionFrontmatterMatch, 'MOTION.md must have YAML frontmatter')
const motionSections = new Set(['durations', 'easings', 'shifts', 'scales', 'thresholds', 'tactile'])
const motionFrontmatterTokens = {}
let activeMotionSection = null
for (const line of motionFrontmatterMatch[1].split(/\r?\n/)) {
  const secMatch = line.match(/^([a-zA-Z][\w-]*):\s*$/)
  if (secMatch) {
    activeMotionSection = motionSections.has(secMatch[1]) ? secMatch[1] : null
    continue
  }
  if (!activeMotionSection) continue
  const kvMatch = line.match(/^  ([\w-]+):\s*"([^"]+)"\s*$/)
  if (!kvMatch) continue
  const cssVar = `--my-${kvMatch[1]}`
  motionFrontmatterTokens[cssVar] = kvMatch[2]
  assert.equal(base[cssVar], kvMatch[2], `MOTION.md ${activeMotionSection}.${kvMatch[1]} must match my-tokens.css ${cssVar}`)
}
assert.ok(Object.keys(motionFrontmatterTokens).length >= 26, `MOTION.md frontmatter motion tokens checked (${Object.keys(motionFrontmatterTokens).length})`)

const presenceSrc = read(workspaceRoot + 'controls/presence.ts')
const presenceExports = Object.fromEntries(
  [...presenceSrc.matchAll(/export const (MOTION_[A-Z_]+_MS)\s*=\s*(\d+)/g)].map(m => [m[1], `${m[2]}ms`])
)
const presenceToCssToken = {
  MOTION_PRESS_MS: '--my-motion-press',
  MOTION_MICRO_MS: '--my-dur-micro',
  MOTION_EXIT_MS: '--my-motion-exit',
  MOTION_FAST_MS: '--my-motion-fast',
  MOTION_PAGE_MS: '--my-motion-page',
  MOTION_REVEAL_MS: '--my-motion-reveal',
  MOTION_NORMAL_MS: '--my-motion-normal',
  MOTION_DISCLOSURE_MS: '--my-motion-disclosure',
  MOTION_CLAMP_MS: '--my-motion-clamp',
  MOTION_SLOW_MS: '--my-motion-slow',
  MOTION_ATTENTION_MS: '--my-motion-attention',
  MOTION_LOADING_DELAY_MS: '--my-motion-loading-delay',
  MOTION_HOLD_CONFIRM_MS: '--my-motion-hold-confirm'
}
for (const [tsConst, cssVar] of Object.entries(presenceToCssToken)) {
  assert.equal(presenceExports[tsConst], base[cssVar], `presence.ts ${tsConst} must match my-tokens.css ${cssVar}`)
}
const declaredKeyframes = new Set(['spin', 'ping', 'pulse', 'bounce'])
const referencedAnimations = []
const animationKeywords = new Set([
  'none', 'initial', 'inherit', 'unset', 'revert', 'revert-layer',
  'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end',
  'infinite', 'normal', 'reverse', 'alternate', 'alternate-reverse',
  'forwards', 'backwards', 'both', 'running', 'paused'
])
const extractAnimationNames = value => {
  const names = []
  for (const part of postcss.list.comma(value)) {
    const cleaned = part.replace(/\b(?:cubic-bezier|steps|var)\([^)]*\)/gi, ' ')
    for (const token of postcss.list.space(cleaned)) {
      const lower = token.toLowerCase()
      if (animationKeywords.has(lower)) continue
      if (/^-?(?:\d+\.?\d*|\.\d+)(?:ms|s)?$/i.test(token)) continue
      if (/^[a-zA-Z_-][\w-]*$/.test(token)) names.push(token)
    }
  }
  return names
}
const motionSheets = new Set([
  (workspaceRoot + 'styles/my-motion.css').replace(/\\/g, '/'),
  (workspaceRoot + 'styles/my-feedback.css').replace(/\\/g, '/'),
  (root + 'my/my-motion.css').replace(/\\/g, '/')
])
const componentsSheet = (workspaceRoot + 'styles/my-components.css').replace(/\\/g, '/')
for (const file of uiFiles('**/*.css')) {
  const normalizedFile = file.replace(/\\/g, '/')
  const tree = postcss.parse(read(file))
  tree.walkAtRules('keyframes', atRule => {
    const name = atRule.params.trim()
    if (name) declaredKeyframes.add(name)
    if (motionSheets.has(normalizedFile) && /(?:^|-)in$|(?:^|-)reveal$|pop$|focus$/i.test(name)) {
      atRule.walkRules(kfRule => {
        if (!/(?:^|,)\s*(?:to|100%)\s*(?:$|,)/i.test(kfRule.selector)) return
        kfRule.walkDecls('transform', decl => {
          assert.equal(
            decl.value.trim().toLowerCase(),
            'none',
            `enter keyframe "${name}" must settle at "transform: none" (ClearType & sticky guard): ${file}:${decl.source.start.line}`
          )
        })
      })
    }
  })
  tree.walkAtRules('font-face', atRule => {
    assert.doesNotMatch(
      atRule.toString(),
      /SourceHanSansSC(?:-VF)?/i,
      `global CSS must not eagerly declare @font-face for SourceHanSansSC (use runtime FontFace under [data-my-font='brand']): ${file}:${atRule.source.start.line}`
    )
  })
  tree.walkRules(rule => {
    let hasSticky = false
    let backdropDecl = null
    const decls = new Map()
    rule.walkDecls(decl => {
      decls.set(decl.prop.toLowerCase(), decl.value.trim())
      if (decl.prop === 'position' && /\bsticky\b/i.test(decl.value)) hasSticky = true
      if (/^(?:-webkit-)?backdrop-filter$/i.test(decl.prop) && !/^none$/i.test(decl.value.trim())) {
        backdropDecl = decl
      }
      if (/^animation(?:-name)?$/i.test(decl.prop)) {
        for (const name of extractAnimationNames(decl.value)) {
          referencedAnimations.push({ file, line: decl.source.start.line, name })
        }
      }
    })
    if (/::(?:before|after)\b/.test(rule.selector)) {
      const pos = decls.get('position')
      const start = decls.get('inset-inline-start') ?? decls.get('left')
      const width = decls.get('width') ?? ''
      const bg = decls.get('background') ?? decls.get('background-color') ?? ''
      const isZeroStart = start !== undefined && /^0(?:px|rem|em|%)?$/.test(start)
      const isNarrowStripe = /^(?:[1-6](?:\.\d+)?px|var\(--my-space-[1-6]\))$/.test(width)
      const isSemanticColor = /--my-(?:txt|border|bg)-(?:danger|warning|success|info|blue)/.test(bg)
      if (pos === 'absolute' && isZeroStart && isNarrowStripe && isSemanticColor) {
        assert.fail(`severity never uses a colored leading stripe pseudo-element: ${file}:${rule.source.start.line} ${rule.selector}`)
      }
    }
    if (backdropDecl && (hasSticky || /(?:modal-backdrop|fullscreen-backdrop|\bbackdrop\b|\bthead\b)/i.test(rule.selector))) {
      assert.fail(`sticky headers and full-viewport backdrops must not use ${backdropDecl.prop}: ${file}:${backdropDecl.source.start.line} ${rule.selector}`)
    }
    if (!/:(?:hover|focus|focus-within|focus-visible|active)\b/.test(rule.selector)) return
    if (normalizedFile === componentsSheet && /:active\b/.test(rule.selector) && /\.(?:my-control|my-icon-control|my-composer-control|my-module-button|my-segment|my-tab)\b/.test(rule.selector)) {
      rule.walkDecls(decl => {
        assert.doesNotMatch(
          decl.prop,
          /^(?:transform|scale)$/,
          `zero-jitter press guard: standard button :active must not mutate ${decl.prop} (${file}:${decl.source.start.line} ${rule.selector})`
        )
      })
    }
    rule.walkDecls(decl => {
      assert.doesNotMatch(
        decl.prop,
        /^(?:scrollbar-width|scrollbar-gutter|overflow|overflow-x|overflow-y)$/,
        `interactive state must never mutate layout-shifting scroll properties (${decl.prop}): ${file}:${decl.source.start.line} ${rule.selector}`
      )
    })
  })
  tree.walkDecls(declaration => {
    if (/^--my-(?:motion|ease)-/.test(declaration.prop)) {
      assert.equal(normalizedFile, tokenFile, `motion tokens belong only in my-tokens.css: ${file}:${declaration.source.start.line} ${declaration.prop}`)
    }
    if (/^--my-.*radius(?:-|$)/.test(declaration.prop)) {
      assert.equal(normalizedFile, tokenFile, `radius tokens belong only in my-tokens.css: ${file}:${declaration.source.start.line} ${declaration.prop}`)
    }
    if (!/^border(?:-[a-z]+)*-radius$/.test(declaration.prop)) return
    assert.ok(postcss.list.space(declaration.value).every(canonicalRadius), `radius must use a canonical token, zero or inherit: ${file}:${declaration.source.start.line} ${declaration.value}`)
  })
}
for (const ref of referencedAnimations) {
  assert.ok(declaredKeyframes.has(ref.name), `dangling animation keyframe "${ref.name}" (no matching @keyframes): ${ref.file}:${ref.line}`)
}

const designDoc = read('DESIGN.md')
const frontmatterMatch = designDoc.match(/^---\r?\n([\s\S]*?)\r?\n---/)
assert.ok(frontmatterMatch, 'DESIGN.md must have YAML frontmatter')
let inTypography = false
let currentRole = null
let checkedSansRoles = 0
let checkedMonoRoles = 0
for (const line of frontmatterMatch[1].split(/\r?\n/)) {
  if (/^[a-zA-Z][\w-]*:\s*$/.test(line)) {
    inTypography = line.startsWith('typography:')
    currentRole = null
    continue
  }
  if (!inTypography) continue
  const roleMatch = line.match(/^  ([\w-]+):\s*$/)
  if (roleMatch) {
    currentRole = roleMatch[1]
    continue
  }
  const familyMatch = line.match(/^    fontFamily:\s*"([^"]+)"\s*$/)
  if (familyMatch && currentRole) {
    if (currentRole === 'mono') {
      assert.equal(familyMatch[1], base['--my-font-mono'], `DESIGN.md typography.${currentRole}.fontFamily must match my-tokens.css --my-font-mono`)
      checkedMonoRoles += 1
    } else {
      assert.equal(familyMatch[1], base['--my-font-sans'], `DESIGN.md typography.${currentRole}.fontFamily must match my-tokens.css --my-font-sans`)
      checkedSansRoles += 1
    }
  }
}
assert.ok(checkedSansRoles >= 18, `DESIGN.md typography sans roles checked (${checkedSansRoles})`)
assert.equal(checkedMonoRoles, 1, 'DESIGN.md typography.mono.fontFamily must be checked')
const colorLines = frontmatterMatch[1].match(/^colors:\s*\r?\n((?:  .*\r?\n)+)/m)?.[1] ?? ''
let checkedColors = 0
for (const [, theme, name, value] of colorLines.matchAll(/^  (light|dark|midnight)-([\w-]+):\s*"([^"]+)"/gm)) {
  let actual = themes[theme][`--my-${name}`]
  while (/^var\(--my-[\w-]+\)$/.test(actual ?? '')) actual = themes[theme][actual.slice(4, -1)]
  if (actual === undefined) continue
  assert.equal(value, actual, `DESIGN.md colors.${theme}-${name} must match my-tokens.css`)
  checkedColors += 1
}
assert.ok(checkedColors >= 200, `DESIGN.md colors checked (${checkedColors})`)
for (const file of ['.trellis/spec/frontend/css-design.md', ...globSync('.agents/skills/ui-and-motion/**/*.md')]) {
  assert.doesNotMatch(read(file), /#[0-9a-f]{6}\b[^\n]*(?:shell|sidebar|canvas|panel|elevated)/i, `do not copy surface colors into guidance (they go stale); point to my-tokens.css: ${file}`)
}
for (const file of uiFiles('**/*.{ts,tsx}')) {
  assert.doesNotMatch(read(file), /(?:["'`]--my-[\w-]*radius[\w-]*["'`]\s*:|\.setProperty\(\s*["'`]--my-[\w-]*radius[\w-]*["'`])/, `do not override radius tokens in UI code: ${file}`)
}
assert.doesNotMatch(sources, /\brounded(?:-[a-z]+)?-\[[^\]]+\]/, 'use shared rounded utilities rather than arbitrary radius classes')
const registeredMyRadii = new Set(Object.keys(tailwindConfig.theme?.extend?.borderRadius ?? {}).filter(key => key.startsWith('my-')))
for (const key of registeredMyRadii) {
  const mapped = tailwindConfig.theme.extend.borderRadius[key]
  assert.ok(canonicalRadius(mapped), `tailwind rounded-${key} must map to a canonical radius token: ${mapped}`)
}
for (const file of uiFiles('**/*.{ts,tsx,css}')) {
  for (const match of read(file).matchAll(/\brounded-(?:[trblse]{1,2}-)?(my-[\w-]+)\b/g)) {
    assert.ok(registeredMyRadii.has(match[1]), `unregistered Tailwind radius class "${match[0]}" (missing "${match[1]}" in tailwind.config.js): ${file}`)
  }
}
for (const match of sources.matchAll(/\bborderRadius\s*:\s*(?:(-?\d+(?:\.\d+)?)|(["'`])([^"'`]*)\2)/g)) {
  assert.ok(match[1] !== undefined ? Number(match[1]) === 0 : canonicalRadius(match[3]), `inline radius must use a canonical token or zero: ${match[0]}`)
}
const geometry = JSON.parse(read('resources/brand/geometry.json'))
validateBrandGeometry(geometry)
assert.equal(read('resources/brand/mark.svg'), brandMarkSvg(geometry), 'mark derives from canonical geometry')
for (const size of BRAND_COMPACT_SIZES) {
  const file = size === 24 ? 'mark-compact.svg' : `mark-${size}.svg`
  assert.equal(read(`resources/brand/${file}`), brandMarkSvg(geometry, { size, optical: true }), `compact mark derives from canonical geometry: ${size}`)
}
for (const file of ['resources/brand/favicon.svg', 'src/renderer/public/favicon.svg', 'packages/team-web/public/favicon.svg']) {
  assert.equal(read(file), brandTileSvg(geometry, 16), `favicon derives from canonical geometry: ${file}`)
}
assert.doesNotMatch(read('resources/brand/wordmark.svg'), /<(?:script|image|text|foreignObject|font)\b/i, 'wordmark uses only local vector outlines')
assert.ok(read('src/renderer/src/my/BrandMark.tsx').includes('resources/brand/mark.svg?url'))
const ico = readFileSync('resources/brand/icon.ico')
const appId = read('electron-builder.yml').match(/^appId:\s*(\S+)/m)[1]
assert.ok(read('src/main/services/window-branding.ts').includes(`APPLICATION_ID = '${appId}'`), 'native taskbar identity matches the packaged application')
assert.equal(ico.readUInt16LE(2), 1)
assert.equal(ico.readUInt16LE(4), BRAND_ICO_SIZES.length)
let iconOffset = 6 + BRAND_ICO_SIZES.length * 16
for (const [index, size] of BRAND_ICO_SIZES.entries()) {
  const at = 6 + index * 16
  assert.equal(ico[at] || 256, size)
  assert.equal(ico[at + 1] || 256, size)
  assert.equal(ico.readUInt16LE(at + 4), 1)
  assert.equal(ico.readUInt16LE(at + 6), 32)
  assert.equal(ico.readUInt32LE(at + 12), iconOffset)
  const frame = readFileSync(`resources/brand/icon-${size}.png`)
  assert.equal(ico.readUInt32LE(at + 8), frame.length)
  assert.ok(ico.subarray(iconOffset, iconOffset + frame.length).equals(frame), `ICO frame uses canonical ${size}px PNG`)
  iconOffset += frame.length
}
assert.equal(iconOffset, ico.length)
for (const size of BRAND_ICON_SIZES) {
  const png = readFileSync(`resources/brand/icon-${size}.png`)
  assert.equal(png.readUInt32BE(16), size)
  assert.equal(png.readUInt32BE(20), size)
}
console.log('PASS canonical tokens, dependency graph, native CJK font contract, GPU backdrop guard, MOTION.md parity & zero-jitter tactile contract, keyframes, no legacy brand, same-source brand assets, unified 10px radius (desktop + team-web + mobile-app)')

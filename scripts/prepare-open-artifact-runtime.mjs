/**
 * Ship @open-artifact/cli (or a future custom Fork via CRUX_OPEN_ARTIFACT_SOURCE_DIR)
 * outside ASAR so Crux's managed Node 24 runtime executes it directly.
 *
 * Also handles localization negotiation:
 * - Plan B (current): injects lightweight non-invasive zh-CN UI overlay into bundled editors
 *   when the runtime does not declare native locale support.
 * - Plan C (future Fork): auto-switches to `native` mode (skips overlay) once the Fork runtime
 *   declares `"cruxNativeLocales": ["zh-CN"]` in package.json or `"nativeLocales"` in crux-runtime.json.
 */
import { createHash } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PACKAGE_NAME = '@open-artifact/cli'
const EXPECTED_VERSION = '0.17.0'
const DEFAULT_LOCALE = 'zh-CN'
const OVERLAY_SCRIPT_FILENAME = 'crux-i18n-overlay.js'
const OVERLAY_TAG_MARKER = 'data-crux-open-artifact-i18n="overlay"'

const REQUIRED_FILES = [
  'package.json',
  'scripts/open-artifact.mjs',
  'vendor/open-artifact.mjs'
]

const COPIED_ENTRIES = [
  'package.json',
  'crux-runtime.json',
  'scripts',
  'vendor',
  'reference',
  'SKILL.md',
  'LICENSE',
  'NOTICE'
]

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function normalizeLocaleMode(raw) {
  const value = String(raw ?? 'auto').trim().toLowerCase()
  if (value === 'overlay' || value === 'native' || value === 'off') return value
  return 'auto'
}

function detectNativeLocales(sourceDir, pkgManifest) {
  const set = new Set()
  const addList = (list) => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) set.add(item.trim())
    }
  }
  addList(pkgManifest?.cruxNativeLocales)
  addList(pkgManifest?.openArtifact?.nativeLocales)
  const runtimeMeta = readJsonSafe(join(sourceDir, 'crux-runtime.json'))
  addList(runtimeMeta?.nativeLocales)
  addList(runtimeMeta?.localization?.nativeLocales)
  return Array.from(set)
}

function localeMatches(nativeLocales, targetLocale) {
  const lower = targetLocale.toLowerCase()
  const base = lower.split('-')[0]
  return nativeLocales.some((tag) => {
    const t = tag.toLowerCase()
    return t === lower || t.split('-')[0] === base
  })
}

function loadOverlayCatalog(root, locale, editorType) {
  const i18nDir = join(root, 'resources', 'open-artifact', 'i18n')
  const runtimeScriptPath = join(i18nDir, 'overlay-runtime.js')
  if (!existsSync(runtimeScriptPath)) {
    return null
  }
  const runtimeCode = readFileSync(runtimeScriptPath, 'utf8')
  const localeDir = join(i18nDir, locale)
  const commonCatalog = readJsonSafe(join(localeDir, 'common.json'))
  const editorCatalog = readJsonSafe(join(localeDir, `${editorType}.json`))
  if (!commonCatalog && !editorCatalog) {
    return null
  }

  const exact = {
    ...(commonCatalog?.exact ?? {}),
    ...(editorCatalog?.exact ?? {})
  }
  const patterns = [
    ...(Array.isArray(editorCatalog?.patterns) ? editorCatalog.patterns : []),
    ...(Array.isArray(commonCatalog?.patterns) ? commonCatalog.patterns : [])
  ]
  return { runtimeCode, exact, patterns }
}

function injectEditorLocalizationOverlay(root, outputDir, locale) {
  const editorsRoot = join(outputDir, 'vendor', 'type-server', 'editors')
  if (!existsSync(editorsRoot)) {
    return { editors: [], fingerprint: '' }
  }

  const hash = createHash('sha256')
  hash.update(`locale:${locale}\n`)
  const injectedEditors = []

  const entries = readdirSync(editorsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()

  for (const editorType of entries) {
    const editorDir = join(editorsRoot, editorType)
    const indexHtmlPath = join(editorDir, 'index.html')
    const assetsDir = join(editorDir, 'assets')
    if (!existsSync(indexHtmlPath) || !existsSync(assetsDir)) continue

    const catalog = loadOverlayCatalog(root, locale, editorType)
    if (!catalog) continue

    const editorHash = createHash('sha256')
      .update(catalog.runtimeCode)
      .update(JSON.stringify(catalog.exact))
      .update(JSON.stringify(catalog.patterns))
      .digest('hex')
      .slice(0, 12)

    const payload = {
      locale,
      editorType,
      fingerprint: editorHash,
      exact: catalog.exact,
      patterns: catalog.patterns
    }

    const scriptContent = [
      `/* Crux Open Artifact i18n overlay (${locale}/${editorType}) */`,
      `globalThis.__CRUX_OA_I18N_PAYLOAD__ = ${JSON.stringify(payload)};`,
      catalog.runtimeCode
    ].join('\n')

    writeFileSync(join(assetsDir, OVERLAY_SCRIPT_FILENAME), scriptContent, 'utf8')

    let html = readFileSync(indexHtmlPath, 'utf8')
    html = html.replace(/<html(\s[^>]*)?\blang=["'][^"']*["']/i, (match) =>
      match.replace(/\blang=["'][^"']*["']/i, `lang="${locale}"`)
    )
    const scriptSrc = `./assets/${OVERLAY_SCRIPT_FILENAME}?v=${editorHash}`
    if (!html.includes(OVERLAY_TAG_MARKER)) {
      const tag = `    <script ${OVERLAY_TAG_MARKER} src="${scriptSrc}" defer></script>\n`
      if (/<\/head>/i.test(html)) {
        html = html.replace(/<\/head>/i, `${tag}  </head>`)
      } else {
        html = `${tag}${html}`
      }
    } else {
      html = html.replace(
        new RegExp(`(<script\\s+[^>]*${OVERLAY_TAG_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^>]*\\bsrc=)(["'])[^"']*\\2`, 'i'),
        `$1$2${scriptSrc}$2`
      )
    }
    writeFileSync(indexHtmlPath, html, 'utf8')

    hash.update(`${editorType}:${editorHash}\n`)
    injectedEditors.push(editorType)
  }

  return {
    editors: injectedEditors,
    fingerprint: hash.digest('hex').slice(0, 16)
  }
}

export function prepareOpenArtifactRuntime(root = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  const customSourceEnv = process.env['CRUX_OPEN_ARTIFACT_SOURCE_DIR']?.trim()
  const isCustomFork = Boolean(customSourceEnv)
  const source = isCustomFork
    ? resolve(root, customSourceEnv)
    : join(root, 'node_modules', ...PACKAGE_NAME.split('/'))
  const output = join(root, 'out', 'open-artifact')
  const local = relative(root, output)
  if (!local || local.startsWith('..') || isAbsolute(local)) {
    throw new Error('Open Artifact runtime output is outside the project')
  }
  const manifestPath = join(source, 'package.json')
  if (!existsSync(manifestPath)) {
    throw new Error(
      isCustomFork
        ? `Missing custom Open Artifact Fork package.json at: ${source}`
        : `Missing installed ${PACKAGE_NAME}; run npm install first`
    )
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!isCustomFork && (manifest.name !== PACKAGE_NAME || manifest.version !== EXPECTED_VERSION)) {
    throw new Error(`Expected ${PACKAGE_NAME}@${EXPECTED_VERSION}, got ${manifest.name}@${manifest.version}`)
  }
  const required = isCustomFork ? REQUIRED_FILES : [...REQUIRED_FILES, 'LICENSE']
  for (const asset of required) {
    if (!existsSync(join(source, asset))) {
      throw new Error(`Missing required Open Artifact runtime asset: ${asset}`)
    }
  }
  const parent = dirname(output)
  mkdirSync(parent, { recursive: true })
  const physicalParent = relative(realpathSync(root), realpathSync(parent))
  if (!physicalParent || physicalParent.startsWith('..') || isAbsolute(physicalParent)
    || (existsSync(output) && lstatSync(output).isSymbolicLink())) {
    throw new Error('Open Artifact runtime output is redirected outside the build directory')
  }
  if (existsSync(output)) rmSync(output, { recursive: true, force: true })
  mkdirSync(output, { recursive: true })
  for (const entry of COPIED_ENTRIES) {
    const entrySource = join(source, entry)
    if (!existsSync(entrySource)) continue
    cpSync(entrySource, join(output, entry), { recursive: true, dereference: true })
  }

  // Negotiate localization strategy (Plan B overlay vs Plan C native Fork i18n)
  const requestedLocale = (process.env['CRUX_OPEN_ARTIFACT_LOCALE'] || DEFAULT_LOCALE).trim() || DEFAULT_LOCALE
  const requestedMode = normalizeLocaleMode(process.env['CRUX_OPEN_ARTIFACT_LOCALE_MODE'])
  const nativeLocales = detectNativeLocales(source, manifest)
  const hasNativeSupport = localeMatches(nativeLocales, requestedLocale)

  let effectiveMode = 'off'
  if (requestedMode === 'overlay') {
    effectiveMode = 'overlay'
  } else if (requestedMode === 'native') {
    effectiveMode = 'native'
  } else if (requestedMode === 'auto') {
    effectiveMode = hasNativeSupport ? 'native' : 'overlay'
  }

  let overlayResult = { editors: [], fingerprint: '' }
  if (effectiveMode === 'overlay') {
    overlayResult = injectEditorLocalizationOverlay(root, output, requestedLocale)
    if (overlayResult.editors.length === 0) {
      effectiveMode = 'off'
    }
  }

  const runtimeFingerprint = createHash('sha256')
    .update(`${manifest.name}@${manifest.version}`)
    .update(`:${isCustomFork ? 'custom-fork' : 'upstream-npm'}`)
    .update(`:${effectiveMode}:${requestedLocale}:${overlayResult.fingerprint}`)
    .digest('hex')
    .slice(0, 16)

  const runtimeManifest = {
    schemaVersion: 2,
    provider: isCustomFork ? 'custom-fork' : 'upstream-npm',
    name: manifest.name,
    version: manifest.version,
    entry: 'scripts/open-artifact.mjs',
    daemonEntry: 'vendor/open-artifact.mjs',
    localization: {
      mode: effectiveMode,
      locale: requestedLocale,
      nativeLocales,
      overlayEditors: overlayResult.editors,
      fingerprint: runtimeFingerprint
    }
  }
  writeFileSync(join(output, 'runtime-manifest.json'), JSON.stringify(runtimeManifest, null, 2))
  console.log(
    `Prepared Open Artifact ${manifest.version} (${runtimeManifest.provider}, i18n=${effectiveMode}:${requestedLocale}, editors=${overlayResult.editors.length}): ${output}`
  )
  return runtimeManifest
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes('--overlay-only')) {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const output = join(root, 'out', 'open-artifact')
    const locale = (process.env['CRUX_OPEN_ARTIFACT_LOCALE'] || DEFAULT_LOCALE).trim() || DEFAULT_LOCALE
    const result = injectEditorLocalizationOverlay(root, output, locale)
    console.log(`Updated Open Artifact overlay (${locale}, editors=${result.editors.length}, fp=${result.fingerprint})`)
  } else {
    prepareOpenArtifactRuntime()
  }
}

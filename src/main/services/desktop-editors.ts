import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { app, nativeImage, type NativeImage } from 'electron'
import { z } from 'zod'
import { fileVersion, readBounded, writeAtomic } from '@main/platform/files'
import { profileDirectory, profilePaths, profileRoot } from '@main/platform/storage-paths'
import { pathKey } from '@main/services/private-conversations/files'
import type { TaskEditorCandidate } from '@shared/task-editor'

export interface ValidatedDesktopEditor {
  readonly executable: string
  readonly version: string
  readonly name: string
}

export interface DetectedDesktopEditorsResult {
  readonly saved: TaskEditorCandidate | null
  readonly candidates: readonly TaskEditorCandidate[]
}

const preferenceSchema = z.strictObject({
  executable: z.string().min(1).max(4096),
  version: z.string().min(1),
  name: z.string().min(1).max(120).optional(),
})

const editorNames = new Map([
  ['idea', 'IntelliJ IDEA'], ['idea64', 'IntelliJ IDEA'],
  ['code', 'VS Code'], ['code - insiders', 'VS Code Insiders'], ['code-insiders', 'VS Code Insiders'],
  ['codium', 'VSCodium'], ['cursor', 'Cursor'], ['windsurf', 'Windsurf'],
  ['trae', 'Trae'], ['antigravity', 'Antigravity'],
  ['webstorm', 'WebStorm'], ['webstorm64', 'WebStorm'],
  ['pycharm', 'PyCharm'], ['pycharm64', 'PyCharm'],
  ['goland', 'GoLand'], ['goland64', 'GoLand'],
  ['rider', 'Rider'], ['rider64', 'Rider'],
  ['clion', 'CLion'], ['clion64', 'CLion'],
  ['phpstorm', 'PhpStorm'], ['phpstorm64', 'PhpStorm'],
  ['datagrip', 'DataGrip'], ['datagrip64', 'DataGrip'],
  ['rubymine', 'RubyMine'], ['rubymine64', 'RubyMine'],
  ['rustrover', 'RustRover'], ['rustrover64', 'RustRover'],
  ['studio', 'Android Studio'], ['studio64', 'Android Studio'],
  ['fleet', 'Fleet'],
  ['devenv', 'Visual Studio'], ['zed', 'Zed'], ['sublime_text', 'Sublime Text'],
])

const WINDOWS_KNOWN_EXES = [
  'idea64.exe', 'webstorm64.exe', 'pycharm64.exe', 'goland64.exe', 'rider64.exe',
  'clion64.exe', 'phpstorm64.exe', 'datagrip64.exe', 'rubymine64.exe', 'rustrover64.exe',
  'studio64.exe', 'Code.exe', 'Code - Insiders.exe', 'Cursor.exe', 'Windsurf.exe',
  'Trae.exe', 'Antigravity.exe', 'Zed.exe', 'devenv.exe', 'sublime_text.exe', 'VSCodium.exe',
] as const

const DETECT_CACHE_TTL_MS = 5 * 60 * 1000
const EDITOR_ICON_CACHE_MAX = 64

let detectedEditorsCache: {
  readonly expiresAt: number
  readonly items: readonly { executable: string; name: string; mtimeMs: number }[]
} | null = null
let inFlightDetect: Promise<readonly { executable: string; name: string; mtimeMs: number }[]> | null = null
const editorIconCache = new Map<string, string | null>()
const inFlightEditorIcons = new Map<string, Promise<string | undefined>>()

export function desktopEditorPreferenceFile(): string {
  const root = profileRoot(app)
  const paths = profilePaths(root, app.isPackaged ? 'production' : 'development')
  return join(profileDirectory(root, paths.state), 'task-editor.json')
}

export function isPathInsideRoots(targetPath: string, roots: readonly string[]): boolean {
  return roots.some(root => {
    if (!root) return false
    const part = relative(root, targetPath)
    return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`)
  })
}

export function desktopEditorName(executable: string): string | undefined {
  if (process.platform === 'darwin') {
    const bundle = executable.match(/\/(Visual Studio Code(?: - Insiders)?|Cursor|Windsurf|Trae|Antigravity|Zed|IntelliJ IDEA[^/]*|WebStorm|PyCharm[^/]*|GoLand|Rider|CLion|PhpStorm|Android Studio)\.app\/Contents\/MacOS\//i)
    if (bundle) {
      const appName = bundle[1]
      if (/^IntelliJ IDEA/i.test(appName)) return 'IntelliJ IDEA'
      if (/^PyCharm/i.test(appName)) return 'PyCharm'
      if (/^Visual Studio Code - Insiders$/i.test(appName)) return 'VS Code Insiders'
      if (/^Visual Studio Code$/i.test(appName)) return 'VS Code'
      return appName
    }
  }
  const file = basename(executable).toLowerCase()
  if (process.platform !== 'win32') return editorNames.get(file)
  return file.endsWith('.exe') ? editorNames.get(file.slice(0, -4)) : undefined
}

export function validateDesktopEditorProgram(
  selected: string,
  excludedRoots: readonly string[],
): ValidatedDesktopEditor {
  if (!isAbsolute(selected) || selected.length > 4096 || /[\0\r\n]/.test(selected) ||
    (process.platform === 'win32' && !/^[A-Za-z]:\\[^:]+$/.test(selected))) {
    throw new Error('请选择本机 IDE 安装目录中的程序。')
  }
  let candidate = selected
  if (process.platform === 'darwin' && selected.endsWith('.app')) {
    const appBase = basename(selected, '.app')
    const binary = appBase.startsWith('Visual Studio Code') || ['Cursor', 'Windsurf', 'Trae', 'Antigravity'].includes(appBase)
      ? 'Electron'
      : appBase.toLowerCase().startsWith('webstorm') ? 'webstorm'
        : appBase.toLowerCase().startsWith('pycharm') ? 'pycharm'
          : appBase.toLowerCase().startsWith('goland') ? 'goland'
            : appBase.toLowerCase().startsWith('clion') ? 'clion'
              : appBase.toLowerCase().startsWith('rider') ? 'rider'
                : appBase.toLowerCase().startsWith('android studio') ? 'studio'
                  : 'idea'
    candidate = join(selected, 'Contents', 'MacOS', binary)
  }
  const executable = realpathSync.native(candidate)
  if (pathKey(executable) !== pathKey(candidate) || isPathInsideRoots(executable, excludedRoots)) {
    throw new Error('请选择工程目录外的本机 IDE 程序。')
  }
  const name = desktopEditorName(executable)
  if (!name) throw new Error('请选择 IDEA、VS Code 等 IDE 的启动程序。')
  const version = fileVersion(executable)
  if (!version) throw new Error('找不到所选 IDE 程序。')
  accessSync(executable, constants.X_OK)
  return { executable, version, name }
}

async function resolveEditorIconDataUrl(executable: string): Promise<string | undefined> {
  const key = pathKey(executable)
  if (editorIconCache.has(key)) return editorIconCache.get(key) ?? undefined
  const existing = inFlightEditorIcons.get(key)
  if (existing) return existing

  const pending = (async (): Promise<string | undefined> => {
    try {
      let image: NativeImage | undefined
      if (process.platform === 'darwin') {
        const bundleMatch = /^(.+\.app)(?:\/|$)/i.exec(executable)
        const target = bundleMatch?.[1] ?? executable
        const thumb = await nativeImage.createThumbnailFromPath(target, { width: 64, height: 64 }).catch(() => undefined)
        if (thumb && !thumb.isEmpty()) image = thumb
      }
      if (!image || image.isEmpty()) {
        const target = process.platform === 'darwin'
          ? (/^(.+\.app)(?:\/|$)/i.exec(executable)?.[1] ?? executable)
          : executable
        image = await app.getFileIcon(target, { size: 'normal' }).catch(() => undefined)
      }
      if (!image || image.isEmpty()) {
        editorIconCache.set(key, null)
        return undefined
      }
      const { width, height } = image.getSize()
      const finalImage = width > 32 || height > 32
        ? image.resize({ width: 32, height: 32, quality: 'best' })
        : image
      const dataUrl = finalImage.toDataURL()
      const valid = dataUrl.startsWith('data:image/png;base64,') ? dataUrl : null
      if (editorIconCache.size >= EDITOR_ICON_CACHE_MAX) {
        const oldest = editorIconCache.keys().next()
        if (!oldest.done) editorIconCache.delete(oldest.value)
      }
      editorIconCache.set(key, valid)
      return valid ?? undefined
    } catch {
      editorIconCache.set(key, null)
      return undefined
    }
  })().finally(() => {
    if (inFlightEditorIcons.get(key) === pending) inFlightEditorIcons.delete(key)
  })

  inFlightEditorIcons.set(key, pending)
  return pending
}

export async function attachDesktopEditorIcons(
  candidates: readonly TaskEditorCandidate[],
): Promise<TaskEditorCandidate[]> {
  return Promise.all(candidates.map(async item => {
    const iconDataUrl = await resolveEditorIconDataUrl(item.executable)
    return iconDataUrl ? { ...item, iconDataUrl } : item
  }))
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function tryRegisterExecutable(
  candidate: string,
  bucket: Map<string, { executable: string; name: string; mtimeMs: number }>,
): void {
  if (!candidate || !isAbsolute(candidate) || candidate.length > 4096 || /[\0\r\n]/.test(candidate)) return
  try {
    const resolved = realpathSync.native(candidate)
    if (pathKey(resolved) !== pathKey(candidate)) return
    const stat = statSync(resolved)
    if (!stat.isFile()) return
    const name = desktopEditorName(resolved)
    if (!name) return
    accessSync(resolved, constants.X_OK)
    const key = pathKey(resolved)
    if (!bucket.has(key)) {
      bucket.set(key, { executable: resolved, name, mtimeMs: stat.mtimeMs })
    }
  } catch {
    // Ignore non-existent or inaccessible candidate paths.
  }
}

function extractExeFromRegistryValue(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const quoted = /^"([^"]+\.exe)"/i.exec(trimmed)
  if (quoted?.[1]) return quoted[1]
  const plain = /^([A-Za-z]:\\[^,;"\r\n]+\.exe)/i.exec(trimmed)
  if (plain?.[1]) return plain[1].trim()
  return undefined
}

function queryWindowsRegistry(keyPath: string, args: readonly string[]): Promise<string> {
  return new Promise(resolvePromise => {
    execFile(
      'reg',
      ['query', keyPath, ...args],
      { windowsHide: true, timeout: 2500, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        resolvePromise(error ? '' : (stdout ?? ''))
      },
    )
  })
}

async function detectWindowsEditors(
  bucket: Map<string, { executable: string; name: string; mtimeMs: number }>,
): Promise<void> {
  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
  const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'

  const directCandidates = [
    join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe'),
    join(localAppData, 'Programs', 'Microsoft VS Code Insiders', 'Code - Insiders.exe'),
    join(localAppData, 'Programs', 'cursor', 'Cursor.exe'),
    join(localAppData, 'Programs', 'Windsurf', 'Windsurf.exe'),
    join(localAppData, 'Programs', 'Trae', 'Trae.exe'),
    join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
    join(localAppData, 'Programs', 'Zed', 'Zed.exe'),
    join(localAppData, 'Programs', 'VSCodium', 'VSCodium.exe'),
    join(programFiles, 'Microsoft VS Code', 'Code.exe'),
    join(programFilesX86, 'Microsoft VS Code', 'Code.exe'),
    join(programFiles, 'Android', 'Android Studio', 'bin', 'studio64.exe'),
    join(programFiles, 'Sublime Text', 'sublime_text.exe'),
    join(programFiles, 'Sublime Text 3', 'sublime_text.exe'),
  ]
  for (const path of directCandidates) tryRegisterExecutable(path, bucket)

  for (const jbRoot of [join(programFiles, 'JetBrains'), join(localAppData, 'Programs'), join(localAppData, 'JetBrains')]) {
    for (const dirName of safeReaddir(jbRoot)) {
      const binDir = join(jbRoot, dirName, 'bin')
      if (!existsSync(binDir)) continue
      for (const exe of safeReaddir(binDir)) {
        if (exe.toLowerCase().endsWith('.exe')) tryRegisterExecutable(join(binDir, exe), bucket)
      }
    }
  }
  const toolboxScripts = join(localAppData, 'JetBrains', 'Toolbox', 'scripts')
  for (const script of safeReaddir(toolboxScripts)) {
    if (!/\.(?:cmd|bat)$/i.test(script)) continue
    try {
      const text = readFileSync(join(toolboxScripts, script), 'utf8').slice(0, 2048)
      const match = /"([A-Za-z]:\\[^"]+\.exe)"/i.exec(text)
      if (match?.[1]) tryRegisterExecutable(match[1], bucket)
    } catch { /* ignore */ }
  }
  const toolboxApps = join(localAppData, 'JetBrains', 'Toolbox', 'apps')
  for (const product of safeReaddir(toolboxApps)) {
    const productDir = join(toolboxApps, product)
    for (const channel of safeReaddir(productDir)) {
      const channelDir = join(productDir, channel)
      for (const build of safeReaddir(channelDir)) {
        const binDir = join(channelDir, build, 'bin')
        if (!existsSync(binDir)) continue
        for (const exe of safeReaddir(binDir)) {
          if (exe.toLowerCase().endsWith('.exe')) tryRegisterExecutable(join(binDir, exe), bucket)
        }
      }
    }
  }

  const pathDirs = (process.env.PATH ?? '').split(';').map(entry => entry.trim()).filter(Boolean).slice(0, 64)
  for (const dir of pathDirs) {
    for (const exe of WINDOWS_KNOWN_EXES) {
      tryRegisterExecutable(join(dir, exe), bucket)
    }
  }

  const [hkcuUninstall, hklmUninstall, wowUninstall, hkcuAppPaths, hklmAppPaths] = await Promise.all([
    queryWindowsRegistry('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', ['/s', '/v', 'DisplayIcon']),
    queryWindowsRegistry('HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', ['/s', '/v', 'DisplayIcon']),
    queryWindowsRegistry('HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall', ['/s', '/v', 'DisplayIcon']),
    queryWindowsRegistry('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths', ['/s', '/ve']),
    queryWindowsRegistry('HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths', ['/s', '/ve']),
  ])
  for (const output of [hkcuUninstall, hklmUninstall, wowUninstall, hkcuAppPaths, hklmAppPaths]) {
    if (!output) continue
    for (const line of output.split(/\r?\n/)) {
      const valMatch = /REG_(?:SZ|EXPAND_SZ)\s+(.+)$/i.exec(line)
      if (!valMatch?.[1]) continue
      const exe = extractExeFromRegistryValue(valMatch[1])
      if (exe) tryRegisterExecutable(exe, bucket)
    }
  }
}

function detectPosixEditors(
  bucket: Map<string, { executable: string; name: string; mtimeMs: number }>,
): void {
  if (process.platform === 'darwin') {
    const appRoots = ['/Applications', join(homedir(), 'Applications')]
    for (const root of appRoots) {
      for (const entry of safeReaddir(root)) {
        if (!entry.endsWith('.app')) continue
        const macOsDir = join(root, entry, 'Contents', 'MacOS')
        for (const bin of safeReaddir(macOsDir)) {
          tryRegisterExecutable(join(macOsDir, bin), bucket)
        }
      }
    }
    return
  }
  const dirs = ['/usr/bin', '/usr/local/bin', '/snap/bin', join(homedir(), '.local', 'bin'), join(homedir(), '.local', 'share', 'JetBrains', 'Toolbox', 'scripts')]
  for (const dir of dirs) {
    for (const name of editorNames.keys()) {
      tryRegisterExecutable(join(dir, name), bucket)
    }
  }
}

async function detectInstalledEditorsRaw(): Promise<readonly { executable: string; name: string; mtimeMs: number }[]> {
  if (detectedEditorsCache && detectedEditorsCache.expiresAt > Date.now()) {
    return detectedEditorsCache.items
  }
  if (inFlightDetect) return inFlightDetect

  inFlightDetect = (async () => {
    const bucket = new Map<string, { executable: string; name: string; mtimeMs: number }>()
    if (process.platform === 'win32') {
      await detectWindowsEditors(bucket)
    } else {
      detectPosixEditors(bucket)
    }
    const isWinGui64 = (exe: string): boolean => process.platform === 'win32' && /64\.exe$/i.test(exe)
    const byName = new Map<string, { executable: string; name: string; mtimeMs: number }>()
    for (const item of bucket.values()) {
      const existing = byName.get(item.name)
      if (
        !existing ||
        item.mtimeMs > existing.mtimeMs ||
        (item.mtimeMs === existing.mtimeMs && isWinGui64(item.executable) && !isWinGui64(existing.executable))
      ) {
        byName.set(item.name, item)
      }
    }
    const items = Array.from(byName.values())
    detectedEditorsCache = { expiresAt: Date.now() + DETECT_CACHE_TTL_MS, items }
    return items
  })().finally(() => {
    inFlightDetect = null
  })

  return inFlightDetect
}

function projectEditorPriority(projectRoot: string): readonly string[] {
  const has = (name: string): boolean => existsSync(join(projectRoot, name))
  if (has('.idea') || has('pom.xml') || has('build.gradle') || has('build.gradle.kts')) {
    return ['IntelliJ IDEA', 'WebStorm', 'Cursor', 'VS Code', 'Windsurf', 'Trae']
  }
  if (has('package.json') || has('tsconfig.json') || has('vite.config.ts') || has('vue.config.js')) {
    return ['IntelliJ IDEA', 'WebStorm', 'VS Code', 'Cursor', 'Windsurf', 'Trae']
  }
  if (has('pyproject.toml') || has('requirements.txt')) {
    return ['PyCharm', 'VS Code', 'Cursor', 'IntelliJ IDEA', 'Windsurf']
  }
  if (has('go.mod')) {
    return ['GoLand', 'VS Code', 'Cursor', 'IntelliJ IDEA']
  }
  if (has('Cargo.toml')) {
    return ['RustRover', 'CLion', 'VS Code', 'Cursor', 'Zed']
  }
  return ['IntelliJ IDEA', 'VS Code', 'Cursor', 'WebStorm', 'Windsurf', 'Trae']
}

export async function detectDesktopEditorCandidates(
  excludedRoots: readonly string[],
  primaryRoot: string,
): Promise<TaskEditorCandidate[]> {
  const raw = await detectInstalledEditorsRaw()
  const safe = raw.filter(item => !isPathInsideRoots(item.executable, excludedRoots))
  const priority = projectEditorPriority(primaryRoot)
  const rank = (name: string): number => {
    const idx = priority.indexOf(name)
    return idx >= 0 ? idx : priority.length + 1
  }
  safe.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
  return safe.map((item, idx) => ({
    executable: item.executable,
    name: item.name,
    ...(idx === 0 ? { recommended: true } : {}),
  }))
}

export function persistDesktopEditorPreference(program: ValidatedDesktopEditor, file = desktopEditorPreferenceFile()): void {
  writeAtomic(file, JSON.stringify({ executable: program.executable, version: program.version, name: program.name }), {
    retryWindowsRename: true,
  })
}

export async function resolveSavedDesktopEditor(
  excludedRoots: readonly string[],
  primaryRoot: string,
  file = desktopEditorPreferenceFile(),
): Promise<ValidatedDesktopEditor | null> {
  if (!fileVersion(file)) return null
  let saved: z.infer<typeof preferenceSchema>
  try {
    saved = preferenceSchema.parse(JSON.parse(readBounded(file, 32 * 1024)))
  } catch {
    return null
  }
  try {
    const current = validateDesktopEditorProgram(saved.executable, excludedRoots)
    if (current.version !== saved.version || current.name !== saved.name) {
      persistDesktopEditorPreference(current, file)
    }
    return current
  } catch {
    const expectedName = saved.name ?? desktopEditorName(saved.executable)
    if (expectedName) {
      const candidates = await detectDesktopEditorCandidates(excludedRoots, primaryRoot)
      const healed = candidates.find(item => item.name === expectedName)
      if (healed) {
        try {
          const program = validateDesktopEditorProgram(healed.executable, excludedRoots)
          persistDesktopEditorPreference(program, file)
          return program
        } catch { /* fall through */ }
      }
    }
    return null
  }
}

export async function detectDesktopEditorsWithIcons(
  excludedRoots: readonly string[],
  primaryRoot: string,
): Promise<DetectedDesktopEditorsResult> {
  const file = desktopEditorPreferenceFile()
  const prefSafe = !isPathInsideRoots(file, excludedRoots)
  const [saved, candidates] = await Promise.all([
    prefSafe ? resolveSavedDesktopEditor(excludedRoots, primaryRoot, file) : Promise.resolve(null),
    detectDesktopEditorCandidates(excludedRoots, primaryRoot),
  ])
  const savedBase: TaskEditorCandidate | null = saved
    ? { executable: saved.executable, name: saved.name }
    : null
  const mergedBase = savedBase && !candidates.some(item => pathKey(item.executable) === pathKey(savedBase.executable))
    ? [savedBase, ...candidates]
    : candidates
  const merged = await attachDesktopEditorIcons(mergedBase)
  const savedCandidate = savedBase
    ? (merged.find(item => pathKey(item.executable) === pathKey(savedBase.executable)) ?? savedBase)
    : null
  return { saved: savedCandidate, candidates: merged }
}

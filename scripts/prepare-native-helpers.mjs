/**
 * Build windowless Rust daemon native helpers (`crux-guardian.exe`, `crux-pipe.exe`)
 * into `out/daemon-native/` when a local Rust/Cargo toolchain is available.
 *
 * - Uses a deterministic SHA-256 source fingerprint in `out/daemon-native/manifest.json`
 *   so repeated `predev` / `prebuild` / `dist` invocations are near-instant no-ops.
 * - Keeps Cargo build artifacts inside `node_modules/.cache/crux-native-target` so
 *   `native/` stays clean and untracked build artifacts never pollute git or app.asar.
 * - Verifies every compiled PE binary uses `IMAGE_SUBSYSTEM_WINDOWS_GUI (2)` (zero conhost).
 * - Gracefully skips if `cargo` is not installed (or on non-Windows hosts), allowing
 *   the runtime to fall back seamlessly to the existing C#/PowerShell path.
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit'
import { nativeBinaries, nativeBuildId, nativeBuildSchema, selectedNativeBuild, verifyNativeBuild } from '../src/main/platform/native-build.mts'
import { desktopOutput } from './desktop-output.mts'
import { useBuild } from '../src/main/platform/build-use.mts'

const IMAGE_SUBSYSTEM_WINDOWS_GUI = 2
const SCHEMA_VERSION = nativeBuildSchema

const CRATES = [
  {
    name: 'crux-guardian',
    role: 'Process Guardian',
    dir: 'native/crux-guardian',
    binary: 'crux-guardian.exe'
  },
  {
    name: 'crux-pipe',
    role: 'IPC Bridge',
    dir: 'native/crux-pipe',
    binary: 'crux-pipe.exe'
  }
]

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function readPeSubsystem(buf, filePath) {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error(`Invalid MZ header in ${filePath}`)
  }
  const peOffset = buf.readUInt32LE(0x3c)
  if (peOffset + 24 + 70 > buf.length || buf.readUInt32LE(peOffset) !== 0x00004550) {
    throw new Error(`Invalid PE signature in ${filePath}`)
  }
  const optOffset = peOffset + 24
  const magic = buf.readUInt16LE(optOffset)
  if (magic !== 0x010b && magic !== 0x020b) {
    throw new Error(`Unsupported PE optional header magic 0x${magic.toString(16)} in ${filePath}`)
  }
  return buf.readUInt16LE(optOffset + 68)
}

/** Stamp the published copy, leaving Cargo's build cache intact. Windows uses
 * ProductName for process rows and FileDescription for the Details tab. */
function brandHelper(binary, crate, brand) {
  const executable = NtExecutable.from(binary)
  const resources = NtExecutableResource.from(executable)
  const lang = 1033
  const name = `${brand.name} ${crate.role}`
  const version = Resource.VersionInfo.create({
    lang,
    fixedInfo: { fileOS: Resource.VersionFileOS.NT_Windows32, fileType: Resource.VersionFileType.App },
    strings: [{
      lang,
      codepage: 1200,
      values: {
        FileDescription: name,
        ProductName: name,
        InternalName: crate.name,
        OriginalFilename: crate.binary
      }
    }]
  })
  version.setFileVersion(brand.version, lang)
  version.setProductVersion(brand.version, lang)
  version.outputToResourceEntries(resources.entries)
  const icons = Data.IconFile.from(brand.icon).icons.map(entry => entry.data)
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, 1, lang, icons)
  resources.outputResource(executable)
  return Buffer.from(executable.generate())
}

function collectCrateSourceFiles(crateDir) {
  const files = []
  for (const top of ['Cargo.toml', 'Cargo.lock']) {
    const candidate = join(crateDir, top)
    if (existsSync(candidate)) files.push(candidate)
  }
  const srcDir = join(crateDir, 'src')
  if (existsSync(srcDir)) {
    const stack = [srcDir]
    while (stack.length > 0) {
      const current = stack.pop()
      const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      )
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const full = join(current, entry.name)
        if (entry.isDirectory()) {
          stack.push(full)
        } else if (entry.isFile() && entry.name.endsWith('.rs')) {
          files.push(full)
        }
      }
    }
  }
  files.sort((a, b) => a.localeCompare(b))
  return files
}

function computeSourceFingerprint(root, rustcVersion, brand) {
  const hash = createHash('sha256')
  hash.update(`schema:${SCHEMA_VERSION}\n`)
  hash.update(`platform:${process.platform}:${process.arch}\n`)
  hash.update(`rustc:${rustcVersion}\n`)
  hash.update(readFileSync(fileURLToPath(import.meta.url)))
  hash.update(JSON.stringify([brand.name, brand.version, brand.resedit]))
  hash.update(brand.icon)
  for (const crate of CRATES) {
    const crateDir = join(root, crate.dir)
    const files = collectCrateSourceFiles(crateDir)
    hash.update(`crate:${crate.name}:${files.length}\n`)
    for (const file of files) {
      const rel = relative(root, file).replace(/\\/g, '/')
      hash.update(`file:${rel}\n`)
      hash.update(readFileSync(file))
      hash.update('\n')
    }
  }
  return hash.digest('hex')
}

function assertOwnedDirectory(root, targetDir, label) {
  const rel = relative(root, targetDir)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`${label} is outside the project root: ${targetDir}`)
  }
  const parent = dirname(targetDir)
  mkdirSync(parent, { recursive: true })
  const canonicalRoot = realpathSync.native(root)
  const canonicalParent = realpathSync.native(parent)
  const parentRel = relative(canonicalRoot, canonicalParent)
  if (parentRel.startsWith('..') || isAbsolute(parentRel)) {
    throw new Error(`${label} parent is redirected outside the project root`)
  }
  if (existsSync(targetDir)) {
    const st = lstatSync(targetDir)
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error(`${label} is not a real directory: ${targetDir}`)
    }
  } else {
    mkdirSync(targetDir, { recursive: true })
  }
  const canonicalTarget = realpathSync.native(targetDir)
  const targetRel = relative(canonicalRoot, canonicalTarget)
  if (!targetRel || targetRel.startsWith('..') || isAbsolute(targetRel)) {
    throw new Error(`${label} resolved outside the project root`)
  }
}

function detectToolchain() {
  const cargoRes = spawnSync('cargo', ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  if (cargoRes.error || cargoRes.status !== 0) return null
  const rustcRes = spawnSync('rustc', ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  if (rustcRes.error || rustcRes.status !== 0) return null
  return {
    cargoVersion: cargoRes.stdout.trim(),
    rustcVersion: rustcRes.stdout.trim()
  }
}

function publishManifest(outputDir, manifest) {
  const file = join(outputDir, 'manifest.json')
  const temporary = `${file}.${randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', flush: true })
  try {
    renameSync(temporary, file)
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary)
  }
}

function publishBuild(outputDir, manifest, images) {
  const directory = join(outputDir, nativeBuildId(manifest))
  if (!existsSync(directory)) {
    const staging = join(outputDir, `.preparing-${randomUUID()}`)
    mkdirSync(staging)
    let published = false
    try {
      for (const binary of nativeBinaries) {
        writeFileSync(join(staging, binary), images.get(binary), { flag: 'wx', flush: true })
      }
      verifyNativeBuild(staging, manifest)
      try {
        renameSync(staging, directory)
        published = true
      } catch (error) {
        if (!existsSync(directory)) throw error
      }
    } finally {
      if (!published) {
        if (realpathSync.native(staging) !== staging) throw new Error('原生组件暂存目录已变更')
        for (const binary of nativeBinaries) {
          const file = join(staging, binary)
          if (existsSync(file)) unlinkSync(file)
        }
        rmdirSync(staging)
      }
    }
  }
  verifyNativeBuild(directory, manifest)
  publishManifest(outputDir, manifest)
  return directory
}

export function prepareNativeHelpers(options = {}) {
  const root = realpathSync.native(options.root ?? resolve(dirname(fileURLToPath(import.meta.url)), '..'))
  const force = options.force === true
  const outputDir = join(desktopOutput(root), 'daemon-native')

  if (process.platform !== 'win32') {
    console.log(`[prepare-native-helpers] Skipped on non-Windows platform (${process.platform}).`)
    return { status: 'skipped', reason: 'non-windows' }
  }

  assertOwnedDirectory(root, outputDir, 'Native helpers output directory')
  if (realpathSync.native(outputDir) !== outputDir) throw new Error('原生组件目录已重定向')
  const skip = reason => {
    publishManifest(outputDir, { schemaVersion: SCHEMA_VERSION, arch: process.arch, available: false })
    return { status: 'skipped', reason }
  }

  for (const crate of CRATES) {
    const manifestPath = join(root, crate.dir, 'Cargo.toml')
    if (!existsSync(manifestPath)) {
      console.log(`[prepare-native-helpers] Missing ${crate.dir}/Cargo.toml; skipping Rust helpers.`)
      return skip('missing-source')
    }
  }

  const toolchain = detectToolchain()
  if (!toolchain) {
    console.log(
      '[prepare-native-helpers] Rust/Cargo toolchain not found; skipping native helpers (runtime will fall back to C#/PowerShell).'
    )
    return skip('missing-toolchain')
  }

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const identity = JSON.parse(readFileSync(join(root, 'resources/brand/identity.json'), 'utf8'))
  const brand = {
    name: identity.name,
    version: pkg.version,
    resedit: pkg.devDependencies.resedit,
    icon: readFileSync(join(root, 'resources/brand/icon.ico'))
  }
  const fingerprint = computeSourceFingerprint(root, toolchain.rustcVersion, brand)
  let selected
  if (!force) {
    try { selected = selectedNativeBuild(outputDir) } catch { selected = undefined }
  }
  if (selected?.manifest.fingerprint === fingerprint) {
    console.log(`[prepare-native-helpers] Up to date (${fingerprint.slice(0, 12)}): ${selected.directory}`)
    return { status: 'cached', fingerprint, outputDir: selected.directory }
  }

  const targetDir = join(root, 'node_modules', '.cache', 'crux-native-target')
  assertOwnedDirectory(root, targetDir, 'Rust target cache directory')

  const binaries = {}
  const images = new Map()
  for (const crate of CRATES) {
    const manifestPath = join(root, crate.dir, 'Cargo.toml')
    console.log(`[prepare-native-helpers] Building ${crate.name} (release, windows_subsystem=windows)...`)
    const result = spawnSync(
      'cargo',
      ['build', '--release', '--manifest-path', manifestPath, '--target-dir', targetDir],
      {
        cwd: root,
        stdio: 'inherit',
        windowsHide: true
      }
    )
    if (result.error) {
      throw new Error(`Failed to run cargo for ${crate.name}: ${result.error.message}`)
    }
    if (result.status !== 0) {
      throw new Error(`cargo build failed for ${crate.name} (exit ${result.status ?? 1})`)
    }

    const builtExe = join(targetDir, 'release', crate.binary)
    if (!existsSync(builtExe)) {
      throw new Error(`Expected built binary not found: ${builtExe}`)
    }

    const bytes = brandHelper(readFileSync(builtExe), crate, brand)
    const subsystem = readPeSubsystem(bytes, builtExe)
    if (subsystem !== IMAGE_SUBSYSTEM_WINDOWS_GUI) {
      throw new Error(
        `Refusing ${crate.binary}: PE Subsystem is ${subsystem}, expected WINDOWS_GUI (${IMAGE_SUBSYSTEM_WINDOWS_GUI})`
      )
    }

    const sha256 = sha256Buffer(bytes)
    images.set(crate.binary, bytes)

    binaries[crate.binary] = {
      size: bytes.length,
      sha256,
      subsystem
    }
    console.log(
      `[prepare-native-helpers] Ready ${crate.binary} (${(bytes.length / 1024).toFixed(1)} KiB, PE Subsystem=WINDOWS_GUI)`
    )
  }

  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    fingerprint,
    rustcVersion: toolchain.rustcVersion,
    arch: process.arch,
    binaries
  }
  if (computeSourceFingerprint(root, toolchain.rustcVersion, brand) !== fingerprint) throw new Error('原生组件源码在构建期间发生变化，请重新构建')
  const directory = publishBuild(outputDir, manifest, images)
  return { status: 'built', fingerprint, outputDir: directory, binaries }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const force = process.argv.includes('--force')
  try {
    useBuild(resolve(import.meta.dirname, '..'))
    prepareNativeHelpers({ force })
  } catch (error) {
    console.error(
      `[prepare-native-helpers] Failed: ${error instanceof Error ? error.message : String(error)}`
    )
    process.exitCode = 1
  }
}

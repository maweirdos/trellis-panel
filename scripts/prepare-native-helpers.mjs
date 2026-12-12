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
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit'

const IMAGE_SUBSYSTEM_WINDOWS_GUI = 2
const SCHEMA_VERSION = 2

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

function isCacheValid(outputDir, expectedFingerprint) {
  const manifestPath = join(outputDir, 'manifest.json')
  if (!existsSync(manifestPath)) return false
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return false
  }
  if (manifest?.schemaVersion !== SCHEMA_VERSION || manifest?.fingerprint !== expectedFingerprint) {
    return false
  }
  for (const crate of CRATES) {
    const exePath = join(outputDir, crate.binary)
    if (!existsSync(exePath)) return false
    const st = lstatSync(exePath)
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) return false
    const expected = manifest.binaries?.[crate.binary]
    if (!expected || expected.subsystem !== IMAGE_SUBSYSTEM_WINDOWS_GUI || expected.size !== st.size) {
      return false
    }
    const actualSha = sha256Buffer(readFileSync(exePath))
    if (actualSha !== expected.sha256) return false
  }
  return true
}

function installBinaryAtomic(bytes, targetExe, expectedSha) {
  if (existsSync(targetExe)) {
    const st = lstatSync(targetExe)
    if (st.isFile() && !st.isSymbolicLink()) {
      const currentSha = sha256Buffer(readFileSync(targetExe))
      if (currentSha === expectedSha) return
    }
  }
  const tempPath = `${targetExe}.${randomUUID()}.tmp`
  writeFileSync(tempPath, bytes, { flag: 'wx' })
  try {
    renameSync(tempPath, targetExe)
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
      // On Windows a running executable cannot be unlinked directly, but can be renamed aside.
      const backupPath = `${targetExe}.${randomUUID()}.old`
      try {
        renameSync(targetExe, backupPath)
        renameSync(tempPath, targetExe)
        try {
          rmSync(backupPath, { force: true })
        } catch {
          // Best-effort cleanup; electron-builder filter only packages the two exact .exe names.
        }
        return
      } catch {
        try {
          rmSync(tempPath, { force: true })
        } catch {
          // ignore
        }
        throw error
      }
    }
    try {
      rmSync(tempPath, { force: true })
    } catch {
      // ignore
    }
    throw error
  }
}

export function prepareNativeHelpers(options = {}) {
  const root = options.root ?? resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const force = options.force === true
  const outputDir = join(root, 'out', 'daemon-native')

  if (process.platform !== 'win32') {
    console.log(`[prepare-native-helpers] Skipped on non-Windows platform (${process.platform}).`)
    return { status: 'skipped', reason: 'non-windows' }
  }

  assertOwnedDirectory(root, outputDir, 'Native helpers output directory')

  for (const crate of CRATES) {
    const manifestPath = join(root, crate.dir, 'Cargo.toml')
    if (!existsSync(manifestPath)) {
      console.log(`[prepare-native-helpers] Missing ${crate.dir}/Cargo.toml; skipping Rust helpers.`)
      return { status: 'skipped', reason: 'missing-source' }
    }
  }

  const toolchain = detectToolchain()
  if (!toolchain) {
    console.log(
      '[prepare-native-helpers] Rust/Cargo toolchain not found; skipping native helpers (runtime will fall back to C#/PowerShell).'
    )
    return { status: 'skipped', reason: 'missing-toolchain' }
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
  if (!force && isCacheValid(outputDir, fingerprint)) {
    console.log(`[prepare-native-helpers] Up to date (${fingerprint.slice(0, 12)}): ${outputDir}`)
    return { status: 'cached', fingerprint, outputDir }
  }

  const targetDir = join(root, 'node_modules', '.cache', 'crux-native-target')
  assertOwnedDirectory(root, targetDir, 'Rust target cache directory')

  const binaries = {}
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
    const targetExe = join(outputDir, crate.binary)
    installBinaryAtomic(bytes, targetExe, sha256)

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
  const manifestPath = join(outputDir, 'manifest.json')
  const manifestTmp = `${manifestPath}.${randomUUID()}.tmp`
  writeFileSync(manifestTmp, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  renameSync(manifestTmp, manifestPath)

  return { status: 'built', fingerprint, outputDir, binaries }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const force = process.argv.includes('--force')
  try {
    prepareNativeHelpers({ force })
  } catch (error) {
    console.error(
      `[prepare-native-helpers] Failed: ${error instanceof Error ? error.message : String(error)}`
    )
    process.exitCode = 1
  }
}

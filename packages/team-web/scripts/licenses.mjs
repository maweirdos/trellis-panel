/** Retain the original notices from the independently installed Web dependency tree. */
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, copyFileSync, cpSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'

const distOnly = process.argv.includes('--dist-only')
const checkOnly = process.argv.includes('--check')
if (distOnly && checkOnly) throw Error('Use either --dist-only or --check, not both')
const SCRIPT_SUFFIX = /\.(?:[cm]?js|[cm]?tsx?|sh|ps1|bat|cmd|py|rb|pl)$/i
const NOTICE_NAME = /^(licen[sc]e|copying|notice)([.-]|$)/i
const RENDERER_NOTICES = [
  'fonts', 'tool-brands', 'T3-Code-MIT.txt', 'oil-git.txt',
  'integrations/LICENSE.devicon.txt', 'integrations/LICENSE.WeKnora.txt',
  'integrations/provenance.json', 'integrations/README.md'
]

const sha256 = body => createHash('sha256').update(body).digest('hex')
const normalizeLf = text => text.replaceAll('\r\n', '\n')

function installedNotices(path, pkg) {
  const files = readdirSync(path, { withFileTypes: true })
    .filter(entry => entry.isFile() && NOTICE_NAME.test(entry.name) && !SCRIPT_SUFFIX.test(entry.name))
    .map(entry => entry.name)
    .sort()
  if (files.length) return files.map(name => ({ name, body: readFileSync(join(path, name)) }))

  // These two upstream archives publish their complete MIT notice at the end of the README.
  if (pkg.name === 'fastdom' || pkg.name === 'strictdom') {
    const readme = readFileSync(join(path, 'README.md'), 'utf8')
    const section = /^## License\r?\n[\s\S]+/m.exec(readme)?.[0]
    if (section?.includes('Copyright') && section.includes('Permission is hereby granted') && section.includes('DEALINGS IN THE SOFTWARE')) {
      return [{ name: 'README-License.md', body: Buffer.from(section) }]
    }
  }
  throw Error(`Missing original license notice: ${pkg.name}@${pkg.version}`)
}

function collectNotices() {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
  const notices = [], metadata = [], files = new Map()
  for (const [path, item] of Object.entries(lock.packages)) {
    if (!path || item.dev) continue
    const pkg = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
    const copied = []
    for (const { name, body } of installedNotices(path, pkg)) {
      const fileName = `${pkg.name.replaceAll('/', '__').replaceAll('@', '')}-${pkg.version}-${name}`
      const relative = `licenses/${fileName}`
      files.set(fileName, { relative, body })
      copied.push({ file: relative, digest: sha256(body) })
      notices.push(`${pkg.name}@${pkg.version} · ${pkg.license ?? item.license ?? 'see original notice'}\nSource: ${item.resolved ?? pkg.repository?.url ?? 'installed package'}\n${body}`)
    }
    metadata.push({ name: pkg.name, version: pkg.version, license: pkg.license ?? item.license, integrity: item.integrity, notices: copied })
  }
  const summary = Buffer.from('crux team Web — installed runtime dependency notices\n\n' + notices.join('\n\n----------------------------------------\n\n'), 'utf8')
  const manifest = Buffer.from(JSON.stringify(metadata, null, 2) + '\n', 'utf8')
  return { metadata, files, summary, manifest }
}

function writeIfChanged(path, body) {
  if (existsSync(path) && readFileSync(path).equals(body)) return
  writeFileSync(path, body)
}

function writeSourceNotices({ files, summary, manifest }) {
  mkdirSync('licenses', { recursive: true })
  for (const { relative, body } of files.values()) writeIfChanged(relative, body)
  for (const entry of readdirSync('licenses', { withFileTypes: true })) {
    if (!files.has(entry.name)) rmSync(join('licenses', entry.name), { recursive: true, force: true })
  }
  writeIfChanged('THIRD-PARTY-LICENSES.txt', summary)
  writeIfChanged('dependency-notices.json', manifest)
}

function verifySourceNotices({ files, summary, manifest }) {
  const hint = 'Run "npm run licenses" in packages/team-web to regenerate checked-in notices.'
  const expectedManifest = manifest.toString('utf8')
  if (!existsSync('dependency-notices.json') || normalizeLf(readFileSync('dependency-notices.json', 'utf8')) !== expectedManifest) {
    throw Error(`packages/team-web/dependency-notices.json is out of date with package-lock.json. ${hint}`)
  }
  if (!existsSync('THIRD-PARTY-LICENSES.txt') || !readFileSync('THIRD-PARTY-LICENSES.txt').equals(summary)) {
    throw Error(`packages/team-web/THIRD-PARTY-LICENSES.txt is out of date with package-lock.json. ${hint}`)
  }
  if (!existsSync('licenses')) throw Error(`packages/team-web/licenses is missing. ${hint}`)
  for (const { relative, body } of files.values()) {
    if (!existsSync(relative) || !readFileSync(relative).equals(body)) {
      throw Error(`Checked-in notice does not match installed package: ${relative}. ${hint}`)
    }
  }
  const stale = readdirSync('licenses').filter(name => !files.has(name))
  if (stale.length) throw Error(`Stale license files found in packages/team-web/licenses: ${stale.join(', ')}. ${hint}`)
}

function copyNoticesToDist({ metadata, manifest }) {
  if (!existsSync('dist')) return
  rmSync('dist/licenses', { recursive: true, force: true })
  const noticeFiles = metadata.flatMap(pkg => pkg.notices.map(notice => notice.file))
  for (const name of ['THIRD-PARTY-LICENSES.txt', ...noticeFiles]) {
    const destination = join('dist', name)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(name, destination)
  }
  writeFileSync('dist/dependency-notices.json', manifest)
  copyFileSync('../../LICENSE', 'dist/LICENSE.txt')
  for (const name of RENDERER_NOTICES) {
    cpSync(join('../../resources/licenses', name), join('dist/licenses', name), { recursive: true })
  }
}

const collected = collectNotices()
if (checkOnly) {
  verifySourceNotices(collected)
  console.log(`Verified ${collected.metadata.length} installed runtime package notices`)
} else if (distOnly) {
  verifySourceNotices(collected)
  copyNoticesToDist(collected)
  console.log(`Verified and copied ${collected.metadata.length} installed runtime package notices`)
} else {
  writeSourceNotices(collected)
  copyNoticesToDist(collected)
  console.log(`Retained ${collected.metadata.length} installed runtime package notices`)
}

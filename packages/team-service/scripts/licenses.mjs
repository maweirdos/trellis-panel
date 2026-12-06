/** Retain actual installed production dependency notices; no third-party application source copied. */
import { createRequire } from 'node:module'
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const checkOnly = process.argv.includes('--check')
const SCRIPT_SUFFIX = /\.(?:[cm]?js|[cm]?tsx?|sh|ps1|bat|cmd|py|rb|pl)$/i
const NOTICE_NAME = /^(?:licen[sc]e|copying|copyright)(?:\.|$)/i
const normalizeLf = text => text.replaceAll('\r\n', '\n')

function collectRecords() {
  const root = resolve('.')
  const start = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const queue = Object.keys(start.dependencies).map((name) => ({ name, from: root }))
  const visited = new Set(), records = []
  while (queue.length) {
    const { name, from } = queue.shift()
    const resolver = createRequire(join(from, 'package.json'))
    let entry
    try { entry = resolver.resolve(name + '/package.json') } catch { entry = resolver.resolve(name) }
    let directory = dirname(entry)
    for (;;) {
      const file = join(directory, 'package.json')
      if (existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).name === name) break
      const parent = dirname(directory); if (parent === directory) throw Error(`Installed package root missing: ${name}`); directory = parent
    }
    if (visited.has(directory)) continue
    visited.add(directory)
    const metadata = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
    const licenses = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && NOTICE_NAME.test(entry.name) && !SCRIPT_SUFFIX.test(entry.name))
      .map((entry) => entry.name)
      .sort()
    const override = join(root, 'licenses', `${metadata.name.replaceAll('/', '__')}-${metadata.version}.txt`)
    if (!licenses.length && !existsSync(override)) throw Error(`Missing installed license notice: ${metadata.name}@${metadata.version}`)
    records.push({
      name: metadata.name,
      version: metadata.version,
      license: metadata.license,
      notices: licenses.length
        ? licenses.map((file) => ({ file, text: readFileSync(join(directory, file), 'utf8') }))
        : [{ file: `licenses/${metadata.name.replaceAll('/', '__')}-${metadata.version}.txt`, text: readFileSync(override, 'utf8') }]
    })
    queue.push(...Object.keys(metadata.dependencies ?? {}).map((dependency) => ({ name: dependency, from: directory })))
  }
  records.sort((a, b) => (a.name + '@' + a.version).localeCompare(b.name + '@' + b.version))
  const summary = normalizeLf([
    'Trellis team-service production dependency notices',
    'Installed versions from package-lock.json; native Node runtime has its own license.',
    '',
    ...records.flatMap((record) => [`=== ${record.name}@${record.version} (${record.license}) ===`, ...record.notices.map((notice) => notice.text), ''])
  ].join('\n'))
  const manifest = JSON.stringify(records.map(({ notices, ...record }) => ({ ...record, files: notices.map(({ file }) => file) })), null, 2) + '\n'
  return { count: records.length, summary, manifest }
}

function writeIfChanged(path, content) {
  const bytes = Buffer.from(content, 'utf8')
  if (existsSync(path) && readFileSync(path).equals(bytes)) return
  writeFileSync(path, bytes)
}

function verifyCheckedIn(summary, manifest) {
  const hint = 'Run "npm run licenses" in packages/team-service to regenerate checked-in notices.'
  if (!existsSync('THIRD-PARTY-LICENSES.txt') || normalizeLf(readFileSync('THIRD-PARTY-LICENSES.txt', 'utf8')) !== summary) {
    throw Error(`packages/team-service/THIRD-PARTY-LICENSES.txt is out of date with installed dependencies. ${hint}`)
  }
  if (!existsSync('dependency-notices.json') || normalizeLf(readFileSync('dependency-notices.json', 'utf8')) !== manifest) {
    throw Error(`packages/team-service/dependency-notices.json is out of date with installed dependencies. ${hint}`)
  }
}

const { count, summary, manifest } = collectRecords()
if (checkOnly) {
  verifyCheckedIn(summary, manifest)
  console.log(`Verified ${count} installed production dependency notices`)
} else {
  writeIfChanged('THIRD-PARTY-LICENSES.txt', summary)
  writeIfChanged('dependency-notices.json', manifest)
  console.log(`Retained ${count} installed production dependency notices`)
}

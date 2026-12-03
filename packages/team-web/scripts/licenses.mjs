/** Retain the original notices from the independently installed Web dependency tree. */
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, copyFileSync, cpSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
const notices = [], metadata = []
mkdirSync('licenses', { recursive: true })

function installedNotices(path, pkg) {
  const files = readdirSync(path).filter(name => /^(licen[sc]e|copying|notice)([.-]|$)/i.test(name)).sort()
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

for (const [path, item] of Object.entries(lock.packages)) {
  if (!path || item.dev) continue
  const pkg = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
  const copied = []
  for (const { name, body } of installedNotices(path, pkg)) {
    const relative = `licenses/${pkg.name.replaceAll('/', '__').replaceAll('@', '')}-${pkg.version}-${name}`
    writeFileSync(relative, body)
    copied.push({ file: relative, digest: createHash('sha256').update(body).digest('hex') })
    notices.push(`${pkg.name}@${pkg.version} · ${pkg.license ?? item.license ?? 'see original notice'}\nSource: ${item.resolved ?? pkg.repository?.url ?? 'installed package'}\n${body}`)
  }
  metadata.push({ name: pkg.name, version: pkg.version, license: pkg.license ?? item.license, integrity: item.integrity, notices: copied })
}
writeFileSync('THIRD-PARTY-LICENSES.txt', 'Crux team Web — installed runtime dependency notices\n\n' + notices.join('\n\n----------------------------------------\n\n'))
writeFileSync('dependency-notices.json', JSON.stringify(metadata, null, 2) + '\n')

if (existsSync('dist')) {
  const files = metadata.flatMap(pkg => pkg.notices.map(notice => notice.file))
  for (const name of ['THIRD-PARTY-LICENSES.txt', 'dependency-notices.json', ...files]) {
    const destination = join('dist', name)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(name, destination)
  }
  copyFileSync('../../LICENSE', 'dist/LICENSE.txt')
  const sources = '../../resources/licenses'
  const rendererNotices = [
    'fonts', 'tool-brands', 'T3-Code-MIT.txt', 'oil-git.txt',
    'integrations/LICENSE.devicon.txt', 'integrations/LICENSE.WeKnora.txt',
    'integrations/provenance.json', 'integrations/README.md'
  ]
  for (const name of rendererNotices) {
    cpSync(join(sources, name), join('dist/licenses', name), { recursive: true })
  }
}
console.log(`Retained ${metadata.length} installed runtime package notices`)

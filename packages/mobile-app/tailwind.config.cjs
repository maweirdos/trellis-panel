const { resolve } = require('node:path')
const rootConfig = require('../../tailwind.config.js')

const pkgDir = __dirname
const repoRoot = resolve(pkgDir, '../..')

/** @type {import('tailwindcss').Config} */
module.exports = {
  ...rootConfig,
  content: [
    resolve(pkgDir, 'index.html'),
    resolve(pkgDir, 'src/**/*.{ts,tsx}'),
    resolve(repoRoot, 'packages/workspace-ui/src/**/*.{ts,tsx}')
  ]
}

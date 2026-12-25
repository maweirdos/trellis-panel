/**
 * Unified repository verification entrypoint for desktop, team-service and team-web.
 *
 * Usage:
 *   node scripts/check-all.mjs                # Run desktop + team-service + team-web checks
 *   node scripts/check-all.mjs --desktop-only # Run desktop checks only
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = new Set(process.argv.slice(2))
const desktopOnly = args.has('--desktop-only')
for (const arg of args) {
  if (arg !== '--desktop-only') {
    console.error(`Unknown option: ${arg}. Supported option: --desktop-only`)
    process.exit(1)
  }
}

const requireFromRoot = createRequire(join(root, 'package.json'))
const tscBin = resolve(dirname(requireFromRoot.resolve('typescript/package.json')), 'bin/tsc')
const teamServiceDir = join(root, 'packages/team-service')
const teamWebDir = join(root, 'packages/team-web')

function assertTeamModules(pkgDir, pkgName) {
  if (!existsSync(join(pkgDir, 'node_modules/typescript/package.json'))) {
    throw new Error(`${pkgName} dependencies are not installed in ${pkgDir}. Run "npm run team:build" or "npm ci" inside packages/${pkgName} first (or pass --desktop-only).`)
  }
}

const steps = [
  { label: 'ACP v2 dependency guard', cwd: root, args: ['scripts/check-acp-v2.mjs'] },
  { label: 'Dual-host architecture graph', cwd: root, args: ['scripts/check-architecture.mjs'] },
  { label: 'Code standards (aliases, imports, node: protocol)', cwd: root, args: ['scripts/check-code-standards.mjs'] },
  { label: 'Design system & brand assets (desktop + team-web)', cwd: root, args: ['scripts/check-design-system.mjs'] },
  { label: 'Desktop main/preload typecheck', cwd: root, args: [tscBin, '--noEmit', '-p', 'tsconfig.node.json'] },
  { label: 'Desktop renderer typecheck', cwd: root, args: [tscBin, '--noEmit', '-p', 'tsconfig.web.json'] },
  ...(desktopOnly ? [] : [
    { label: 'team-service typecheck', cwd: teamServiceDir, preflight: () => assertTeamModules(teamServiceDir, 'team-service'), args: ['../../scripts/typecheck-team-package.mjs'] },
    { label: 'team-service license verification', cwd: teamServiceDir, preflight: () => assertTeamModules(teamServiceDir, 'team-service'), args: ['scripts/licenses.mjs', '--check'] },
    { label: 'team-web typecheck', cwd: teamWebDir, preflight: () => assertTeamModules(teamWebDir, 'team-web'), args: ['../../scripts/typecheck-team-package.mjs'] },
    { label: 'team-web license verification', cwd: teamWebDir, preflight: () => assertTeamModules(teamWebDir, 'team-web'), args: ['scripts/licenses.mjs', '--check'] }
  ])
]

const startedAt = Date.now()
for (const [index, step] of steps.entries()) {
  const prefix = `[${index + 1}/${steps.length}]`
  console.log(`${prefix} ${step.label}`)
  const stepStart = Date.now()
  try {
    step.preflight?.()
  } catch (error) {
    console.error(`${prefix} FAILED: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  const result = spawnSync(process.execPath, step.args, { cwd: step.cwd, stdio: 'inherit', windowsHide: true })
  if (result.error) {
    console.error(`${prefix} FAILED: ${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error(`${prefix} FAILED (exit ${result.status ?? 1}): ${step.label}`)
    process.exit(result.status ?? 1)
  }
  console.log(`${prefix} OK (${((Date.now() - stepStart) / 1000).toFixed(2)}s)`)
}
console.log(`All ${steps.length} checks passed in ${((Date.now() - startedAt) / 1000).toFixed(2)}s`)

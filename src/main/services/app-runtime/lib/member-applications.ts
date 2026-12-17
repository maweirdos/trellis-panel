import { lstatSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ApplicationConfig } from '../../../../shared/app-runtime'
import { tokenizeSimpleShell } from '../../../../shared/conversation/command-summary'
import type { WorkcopyIdentity } from '../../../../shared/workcopy-use'
import { IpcErrorCode } from '../../../../shared/ipc-errors'
import { AppRuntimeError, type RuntimeEntry, type StoredApplication } from '../types'
import { canonicalDirectory } from './persistence'

export type MemberRoots = { root: string; originalRoot: string; projectRoot: string; copy: WorkcopyIdentity }

export function newApplicationEntry(root: string, stored: StoredApplication): RuntimeEntry {
  return {
    root, stored, processState: 'stopped', run: null,
    readiness: { state: stored.config.readiness.kind === 'none' ? 'not-configured' : 'unknown', checkedAt: null },
    ports: stored.config.ports.map(port => ({ ...port, state: 'unknown' })),
    identities: [], childClosed: true, rootExited: true, pendingApproval: false,
    output: '', outputBytes: 0, cursor: 0, outputTruncated: false, queue: Promise.resolve(), stopping: false
  }
}

function within(root: string, file: string): boolean {
  const path = relative(root, file)
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)
}

/** A base configuration belongs to the member containing its original cwd. */
export function memberConfig(roots: MemberRoots, sourceRoot: string, config: ApplicationConfig): ApplicationConfig | null {
  const cwd = resolve(sourceRoot, config.cwd)
  if (sourceRoot === roots.root) return config
  if (!within(roots.originalRoot, cwd) && sourceRoot !== roots.originalRoot) return null
  // Absolute paths are pinned by the user. Never silently reinterpret an old checkout.
  if (isAbsolute(config.cwd) || !within(roots.originalRoot, cwd)) return { ...config, cwd }
  return { ...config, cwd: relative(roots.originalRoot, cwd) || '.' }
}

export function requireMemberPath(root: string, file: string, label: string): void {
  const reject = (): never => {
    throw new AppRuntimeError(`${label}超出当前成员范围或无法核实，请在应用配置中重新绑定相对路径`, IpcErrorCode.Denied)
  }
  if (!within(root, file)) reject()
  try {
    // A build may create an artifact later. Resolve its nearest existing parent,
    // including junctions, and stop at independent repositories inside the member.
    let current = file
    while (relative(root, current) && !lstatSync(current, { throwIfNoEntry: false })) {
      current = dirname(current)
    }
    const actual = realpathSync.native(current)
    if (!within(root, actual)) reject()
    let directory = statSync(actual).isDirectory() ? actual : dirname(actual)
    if (!within(root, directory)) reject()
    while (relative(root, directory)) {
      if (lstatSync(join(directory, '.git'), { throwIfNoEntry: false })) reject()
      directory = dirname(directory)
    }
  } catch { reject() }
}

function assertEntryArguments(root: string, cwd: string, args: string[]): void {
  for (const [index, argument] of args.entries()) {
    const value = argument.replace(/^-{1,2}[^=]+=/, '')
    const explicitPath = args[index - 1] === '-jar' || /^(?:cd|pushd)$/i.test(args[index - 1])
    if (!explicitPath && /^[a-z][a-z0-9+.-]+:\/\//i.test(value)) continue
    if (explicitPath || /[\\/]/.test(value) || value === '..' || /\.(?:jar|js|mjs|cjs|py|ps1|sh|cmd|bat)$/i.test(value)) {
      requireMemberPath(root, resolve(cwd, value), '启动参数')
    }
  }
}

export function assertMemberPaths(root: string, config: ApplicationConfig): void {
  const cwd = resolve(root, config.cwd)
  requireMemberPath(root, cwd, '工作目录')
  const actual = canonicalDirectory(cwd)
  for (const file of config.envFiles) requireMemberPath(root, resolve(actual, file), '环境文件')
  const launch = config.launch
  if (launch.kind === 'npm-script') {
    requireMemberPath(root, resolve(actual, 'package.json'), 'npm 脚本')
    return
  }
  if (launch.kind === 'argv') {
    if (/[\\/]/.test(launch.executable)) requireMemberPath(root, resolve(actual, launch.executable), '启动程序')
    assertEntryArguments(root, actual, launch.args)
    return
  }
  // Check literal paths only. Shell expansion still requires native launch review.
  if (/(?:^|[\s"'=;&|])(?:[a-z]:[\\/]|[\\/]{2}|\.\.[\\/]|\/[^/\s])|[\\/]\.\.[\\/]/i.test(launch.command)) {
    throw new AppRuntimeError('脚本含绝对路径或上级目录，请核对并改用任务副本内的相对路径', IpcErrorCode.Denied)
  }
  assertEntryArguments(root, actual, tokenizeSimpleShell(launch.command.replace(/[;&|]/g, ' ')))
}

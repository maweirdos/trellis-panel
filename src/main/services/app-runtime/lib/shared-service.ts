import { createHash } from 'node:crypto'
import { createReadStream, realpathSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import type { ApplicationConfig } from '../../../../shared/app-runtime'
import { fileVersion } from '../../../platform/files'
import { IpcErrorCode } from '../../../../shared/ipc-errors'
import { AppRuntimeError, type RuntimeEntry } from '../types'
import type { LaunchPlan } from './launch'
import { requireMemberPath } from './member-applications'
import { diagnosePorts, probeOnce } from './ports'

/** Private comparison only. Never copy provider secrets or approval into the consumer. */
export function sameServiceInputs(provider: LaunchPlan, consumer: LaunchPlan): boolean {
  const source = provider.workcopy
  const target = consumer.workcopy
  return Boolean(source.commonId && source.commonId === target.commonId && source.id !== target.id &&
    source.head && source.head === target.head &&
    relative(source.canonicalRoot, provider.cwd) === relative(target.canonicalRoot, consumer.cwd) &&
    provider.executable === consumer.executable && JSON.stringify(provider.args) === JSON.stringify(consumer.args) &&
    JSON.stringify(provider.env) === JSON.stringify(consumer.env))
}

/** The Git commit alone cannot identify ignored artifacts. Unreadable inputs disable sharing only. */
export async function sharedEntryDigest(config: ApplicationConfig, plan: LaunchPlan): Promise<string | undefined> {
  if (config.workcopyAccess !== 'consumer' || !plan.workcopy.head || !config.ports.length ||
      config.readiness.kind === 'none') return
  const launch = config.launch
  let entry: string | undefined
  if (launch.kind === 'npm-script') entry = 'package.json'
  if (launch.kind === 'argv') {
    const jar = launch.args.indexOf('-jar')
    entry = jar >= 0 ? launch.args[jar + 1] : launch.args.find(arg => !arg.startsWith('-') && /\.(?:js|mjs|cjs|py|ps1|sh|cmd|bat)$/i.test(arg))
  }
  if (!entry) return
  try {
    const file = realpathSync.native(resolve(plan.cwd, entry))
    requireMemberPath(plan.workcopy.canonicalRoot, file, '共享入口')
    const version = fileVersion(file)
    if (!version) return
    const hash = createHash('sha256')
    let size = 0
    for await (const bytes of createReadStream(file)) {
      size += bytes.length
      if (size > 512 * 1024 * 1024) return
      hash.update(bytes)
    }
    if (size && fileVersion(file) === version) return hash.digest('hex')
  } catch { return }
}

export function ownedServicePorts(entry: RuntimeEntry): boolean {
  const probe = entry.runPolicy?.readiness
  if (!probe || probe.kind === 'none' || !entry.ports.length || entry.readiness.state !== 'ready') return false
  const url = probe.kind === 'http' ? new URL(probe.url) : undefined
  const port = probe.kind === 'tcp' ? probe.port : Number(url?.port || (url?.protocol === 'https:' ? 443 : 80))
  const host = probe.kind === 'tcp' ? probe.host : url?.hostname.replace(/^\[|\]$/g, '')
  return entry.ports.some(item => item.port === port && (item.host === host ||
    (host === '127.0.0.1' && item.host === '0.0.0.0') || (host === '::1' && item.host === '::') ||
    (host === 'localhost' && (item.host === '127.0.0.1' || item.host === '::1')))) &&
    entry.ports.every(item => item.state === 'owned')
}

export async function checkSharedListener(entry: RuntimeEntry): Promise<void> {
  const policy = entry.runPolicy
  if (policy && ownedServicePorts(entry)) {
    const ports = await diagnosePorts(policy.ports, entry.identities.map(identity => identity.pid))
    if (ports.every(port => port.state === 'owned') && await probeOnce(policy.readiness, new AbortController().signal)) return
  }
  throw new AppRuntimeError('无法确认服务监听归属或就绪状态，请刷新后重试', IpcErrorCode.Conflict)
}

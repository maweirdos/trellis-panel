import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { readBounded, writeAtomic } from '../../platform/files'
import { hostPaths } from '../../platform/host-env'
import { profileDirectory } from '../../platform/storage-paths'
import type { AcpAgentConfig, AcpAgentStatus, AcpConnectionProbeResult, AcpRuntimeDefaults } from '../../../shared/types'
import { runtimeProtocolVersions } from './runtime-definitions'

export type RuntimeConnectionProbeResult = AcpConnectionProbeResult & { errorCode?: number }
type Verification = { identity: string; checkedAt: number; probe: RuntimeConnectionProbeResult }
const verifications = new Map<string, Verification>()
const MAX_VERIFICATIONS = 64
const VERIFICATION_TTL_MS = 5 * 60_000
type HistoryEntry = NonNullable<AcpAgentStatus['lastVerification']>

function historyFile(create: boolean): string {
  const paths = hostPaths()
  return join(profileDirectory(paths.root, paths.cache, create), 'acp-verification-v1.json')
}

export function readRuntimeVerificationHistory(): Map<string, HistoryEntry> {
  const history = new Map<string, HistoryEntry>()
  try {
    const data: unknown = JSON.parse(readBounded(historyFile(false), 16 * 1024))
    if (!data || typeof data !== 'object' || Array.isArray(data)) return history
    const entries: [string, unknown][] = Object.entries(data)
    for (const [identity, entry] of entries.slice(-MAX_VERIFICATIONS)) {
      if (!/^[a-f0-9]{64}$/.test(identity) || !entry || typeof entry !== 'object' || !('checkedAt' in entry) || !('ok' in entry)) continue
      const { checkedAt, ok } = entry
      if (typeof checkedAt === 'number' && Number.isSafeInteger(checkedAt) && checkedAt > 0 && checkedAt <= Date.now() && typeof ok === 'boolean') {
        history.set(identity, { checkedAt, ok })
      }
    }
  } catch { return history }
  return history
}

function currentVerification(id: string): Verification | undefined {
  const verification = verifications.get(id)
  if (verification && (verification.checkedAt > Date.now() || Date.now() - verification.checkedAt >= VERIFICATION_TTL_MS)) {
    verifications.delete(id)
    return undefined
  }
  return verification
}

export function runtimeVerificationIdentity(config: AcpAgentConfig, argv: string[] | undefined, selection: {
  nodePath?: string; nativePath?: string; enableAutomationTools?: boolean; runtimeDefaults?: AcpRuntimeDefaults; localProviderEnv?: Record<string, string>
  builtinIdentity?: string
}): string {
  const files = argv?.filter(isAbsolute).map(path => {
    try {
      const file = statSync(path, { bigint: true })
      return [path, realpathSync.native(path), String(file.dev), String(file.ino), String(file.size), String(file.mtimeNs), String(file.ctimeNs)]
    } catch { return [path, 'unavailable'] }
  })
  return createHash('sha256').update(JSON.stringify({ config, argv, selection, files, allowedVersions: runtimeProtocolVersions(config), platform: process.platform,
    path: process.env.PATH ?? process.env.Path, pathExt: process.env.PATHEXT, systemRoot: process.env.SystemRoot })).digest('hex')
}

export function rememberRuntimeVerification(id: string, identity: string, probe: RuntimeConnectionProbeResult, persist = true): void {
  const checkedAt = Date.now()
  verifications.delete(id)
  verifications.set(id, { identity, checkedAt, probe })
  while (verifications.size > MAX_VERIFICATIONS) {
    const oldest = verifications.keys().next().value
    if (oldest === undefined) break
    verifications.delete(oldest)
  }
  if (!persist || !/^[a-f0-9]{64}$/.test(identity)) return
  try {
    const history = readRuntimeVerificationHistory()
    history.delete(identity)
    history.set(identity, { checkedAt, ok: probe.ok })
    writeAtomic(historyFile(true), JSON.stringify(Object.fromEntries([...history].slice(-MAX_VERIFICATIONS))))
  } catch { return }
}

export function hasRuntimeVerification(id: string): boolean {
  return currentVerification(id) !== undefined
}

export function applyRuntimeVerification(agent: AcpAgentStatus, identity: string, history = readRuntimeVerificationHistory()): AcpAgentStatus {
  const lastVerification = history.get(identity)
  if (lastVerification) agent = { ...agent, lastVerification }
  const verification = currentVerification(agent.id)
  if (!verification) return agent
  if (verification.identity !== identity) {
    verifications.delete(agent.id)
    return agent
  }
  const { checkedAt, probe } = verification
  const compatible = runtimeProtocolVersions(agent).some(version => version === probe.protocolVersion)
  const ok = probe.ok && compatible
  const detail = ok
    ? `ACP initialize 握手成功（协议 v${probe.protocolVersion}）；登录状态和模型请求尚未验证`
    : `连接验证失败：${probe.error ?? '未收到有效的 initialize 响应'}`
  return { ...agent,
    verification: { checkedAt, ok, protocolVersion: probe.protocolVersion, capabilitiesSummary: ok ? probe.capabilitiesSummary : undefined },
    health: !agent.available ? agent.health : ok ? 'ready' : probe.errorCode === -32000 ? 'auth_required'
      : probe.protocolVersion !== undefined && !compatible ? 'incompatible' : 'launch_error',
    diagnostics: [...(agent.diagnostics ?? []), `${new Date(checkedAt).toISOString()} · ${detail}`]
  }
}

export function runtimeVerificationEvidenceForLaunch(id: string, identity: string): RuntimeConnectionProbeResult | undefined {
  const verification = currentVerification(id)
  return verification?.identity === identity ? verification.probe : undefined
}

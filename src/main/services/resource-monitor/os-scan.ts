import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { getUserDataPath, isPackagedApp } from '@main/platform/host-env'
import { profilePaths } from '@main/platform/storage-paths'
import { powershellPath } from '@main/platform/windows-native'
import type { MonitoredProcessKind } from '@shared/resource-monitor'

export interface OsProcessRow {
  pid: number
  ppid: number
  name: string
  /** Lower-case command line; strictly stays in main process for classification. */
  cmdLineLower: string
  memoryBytes: number
  cpuPercent: number | null
  cpuTimeMs: number | null
  startIdentity: string | null
}

export interface OsNetworkSample {
  name: string
  rxBytes: number
  txBytes: number
}

export interface OsBatteryInfo {
  percent: number | null
  charging: boolean | null
}

export interface OsScanSnapshot {
  rows: OsProcessRow[]
  childrenByParent: Map<number, number[]>
  network: OsNetworkSample[]
  battery: OsBatteryInfo | null
  scannedAtMs: number
}

export interface DaemonLeaseSummary {
  pid: number
  startedAt: string
  executable: string
  userId: string
}

export const WINDOWS_SCAN_FAILURE_BACKOFF_MS = 30_000
const SCAN_TIMEOUT_MS = 8_000
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

/** Read-only inspection of the Integration Daemon lease file without starting or touching it. */
export function readDaemonLeaseSummary(): DaemonLeaseSummary | null {
  try {
    const rawUserData = resolve(getUserDataPath())
    if (!existsSync(rawUserData)) return null
    const canonical = realpathSync(rawUserData)
    const mode = isPackagedApp() ? 'production' : 'development'
    const dir = join(profilePaths(canonical, mode).runtime, 'owner')
    if (!existsSync(dir)) return null
    const dirStat = lstatSync(dir)
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null
    const leaseFile = join(dir, 'lease.json')
    if (!existsSync(leaseFile)) return null
    const parsed = JSON.parse(readFileSync(leaseFile, 'utf8')) as {
      owner?: { pid?: unknown; startedAt?: unknown; executable?: unknown; userId?: unknown }
    }
    const owner = parsed?.owner
    if (
      !owner ||
      typeof owner.pid !== 'number' ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 ||
      typeof owner.startedAt !== 'string' ||
      typeof owner.executable !== 'string' ||
      typeof owner.userId !== 'string'
    ) {
      return null
    }
    return {
      pid: owner.pid,
      startedAt: owner.startedAt,
      executable: owner.executable,
      userId: owner.userId
    }
  } catch {
    return null
  }
}

export function buildProcessInstanceToken(pid: number, startIdentity: string | null): string | undefined {
  if (!startIdentity) return undefined
  return createHash('sha256').update(`${pid}\0${startIdentity}`).digest('hex').slice(0, 24)
}

export function buildChildrenByParent(rows: readonly OsProcessRow[]): Map<number, number[]> {
  const map = new Map<number, number[]>()
  for (const row of rows) {
    const siblings = map.get(row.ppid)
    if (siblings) siblings.push(row.pid)
    else map.set(row.ppid, [row.pid])
  }
  return map
}

export function collectSubtreePids(rootPid: number, childrenByParent: Map<number, number[]>): number[] {
  const out: number[] = []
  const seen = new Set<number>()
  const stack = [rootPid]
  while (stack.length > 0) {
    const current = stack.pop()!
    if (seen.has(current)) continue
    seen.add(current)
    out.push(current)
    const kids = childrenByParent.get(current)
    if (kids) {
      for (const kid of kids) stack.push(kid)
    }
  }
  return out
}

export function isOsHelperProcess(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === 'conhost.exe' || lower === 'dllhost.exe'
}

export function isOwnedAgentKind(kind: MonitoredProcessKind): boolean {
  return (
    kind === 'agent-claude' ||
    kind === 'agent-codex' ||
    kind === 'agent-pi' ||
    kind === 'agent-zcode' ||
    kind === 'agent-opencode' ||
    kind === 'agent-acp'
  )
}

export function classifyDescendantAgent(name: string, cmdLineLower: string): MonitoredProcessKind | null {
  const lowerName = name.toLowerCase()
  if (lowerName === 'claude.exe' || lowerName === 'claude' || cmdLineLower.includes('claude-code') || cmdLineLower.includes('@anthropic-ai/claude')) {
    return 'agent-claude'
  }
  if (lowerName === 'codex.exe' || lowerName === 'codex' || cmdLineLower.includes('\\codex\\') || cmdLineLower.includes('/codex/') || cmdLineLower.includes('codex app-server')) {
    return 'agent-codex'
  }
  if (lowerName === 'pi.exe' || lowerName === 'pi' || cmdLineLower.includes('pi-coding-agent') || cmdLineLower.includes('\\pi\\') || cmdLineLower.includes('/pi/') || cmdLineLower.includes('conversation-pi')) {
    return 'agent-pi'
  }
  if (lowerName === 'zcode.exe' || lowerName === 'zcode' || cmdLineLower.includes('zcode')) {
    return 'agent-zcode'
  }
  if (lowerName === 'opencode.exe' || lowerName === 'opencode' || cmdLineLower.includes('opencode')) {
    return 'agent-opencode'
  }
  if (cmdLineLower.includes('acp') && (lowerName === 'node.exe' || lowerName === 'node' || lowerName.includes('acp'))) {
    return 'agent-acp'
  }
  return null
}

export function friendlyProcessLabel(kind: MonitoredProcessKind, fallbackName: string): string {
  switch (kind) {
    case 'agent-claude': return 'Claude Code'
    case 'agent-codex': return 'Codex'
    case 'agent-pi': return 'Pi Runtime'
    case 'agent-zcode': return 'ZCode'
    case 'agent-opencode': return 'OpenCode'
    case 'agent-acp': return 'ACP Adapter'
    case 'daemon': return 'Integration Daemon'
    case 'main': return 'Electron Main'
    case 'gpu': return 'GPU 进程'
    case 'renderer': return fallbackName || 'Renderer'
    case 'utility': return fallbackName || 'Utility'
    default: return fallbackName || '子进程'
  }
}

const WINDOWS_SCAN_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
  'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,WorkingSetSize,UserModeTime,KernelModeTime,CreationDate,CommandLine | ForEach-Object {',
  '  $cmd = ([string]$_.CommandLine) -replace "`r|`n", " "',
  '  $ticks = if ($_.CreationDate) { [string]$_.CreationDate.ToUniversalTime().Ticks } else { "" }',
  '  $cpu100ns = [int64]$_.UserModeTime + [int64]$_.KernelModeTime',
  '  Write-Output ("P|{0}|{1}|{2}|{3}|{4}|{5}|{6}" -f $_.ProcessId, $_.ParentProcessId, $_.WorkingSetSize, $cpu100ns, $ticks, $_.Name, $cmd)',
  '}',
  'Get-CimInstance Win32_PerfRawData_Tcpip_NetworkInterface -Property Name,BytesReceivedPersec,BytesSentPersec | ForEach-Object {',
  '  Write-Output ("N|{0}|{1}|{2}" -f $_.BytesReceivedPersec, $_.BytesSentPersec, $_.Name)',
  '}',
  'Get-CimInstance Win32_Battery -Property EstimatedChargeRemaining,BatteryStatus | Select-Object -First 1 | ForEach-Object {',
  '  Write-Output ("B|{0}|{1}" -f $_.EstimatedChargeRemaining, $_.BatteryStatus)',
  '}'
].join('\n')

const POSIX_PS_ARGS = ['-Aww', '-o', 'pid=,ppid=,stat=,%cpu=,rss=,lstart=,command=']
const POSIX_PS_ROW_RE =
  /^(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(\S+\s+\S+\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/

function parseWindowsOutput(stdout: string, scannedAtMs: number): OsScanSnapshot {
  const rows: OsProcessRow[] = []
  const network: OsNetworkSample[] = []
  let battery: OsBatteryInfo | null = null

  for (const rawLine of stdout.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('P|')) {
      const parts = line.split('|')
      if (parts.length < 7) continue
      const pid = Number.parseInt(parts[1] ?? '', 10)
      const ppid = Number.parseInt(parts[2] ?? '', 10)
      const workingSetBytes = Number.parseInt(parts[3] ?? '', 10)
      const cpu100ns = Number.parseInt(parts[4] ?? '', 10)
      if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue
      const startIdentity = (parts[5] ?? '').trim() || null
      const name = (parts[6] ?? '').trim()
      const cmdLineLower = parts.slice(7).join('|').toLowerCase()
      rows.push({
        pid,
        ppid,
        name,
        cmdLineLower,
        memoryBytes: Number.isFinite(workingSetBytes) && workingSetBytes > 0 ? workingSetBytes : 0,
        cpuPercent: null,
        cpuTimeMs: Number.isFinite(cpu100ns) && cpu100ns >= 0 ? cpu100ns / 10_000 : null,
        startIdentity
      })
    } else if (line.startsWith('N|')) {
      const parts = line.split('|')
      if (parts.length < 4) continue
      const rx = Number(parts[1])
      const tx = Number(parts[2])
      const nicName = parts.slice(3).join('|').trim()
      if (!nicName || !Number.isFinite(rx) || !Number.isFinite(tx)) continue
      network.push({ name: nicName, rxBytes: rx, txBytes: tx })
    } else if (line.startsWith('B|')) {
      const parts = line.split('|')
      if (parts.length < 3) continue
      const pct = Number.parseInt(parts[1] ?? '', 10)
      const status = Number.parseInt(parts[2] ?? '', 10)
      battery = {
        percent: Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : null,
        // CIM BatteryStatus: 2 = AC/Unknown, 3 = Fully Charged, 6..9 = Charging
        charging: status === 2 || status === 3 || (status >= 6 && status <= 9)
      }
    }
  }

  return { rows, childrenByParent: buildChildrenByParent(rows), network, battery, scannedAtMs }
}

function parsePosixOutput(stdout: string, scannedAtMs: number): OsScanSnapshot {
  const rows: OsProcessRow[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = line.match(POSIX_PS_ROW_RE)
    if (!match) continue
    const pid = Number.parseInt(match[1], 10)
    const ppid = Number.parseInt(match[2], 10)
    const cpuPercent = Number.parseFloat(match[4])
    const rssKb = Number.parseInt(match[5], 10)
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue
    const cmdRaw = match[7]
    const firstToken = cmdRaw.trim().split(/\s+/)[0] ?? ''
    const name = firstToken.split('/').pop() ?? firstToken
    rows.push({
      pid,
      ppid,
      name,
      cmdLineLower: cmdRaw.toLowerCase(),
      memoryBytes: Number.isFinite(rssKb) && rssKb > 0 ? rssKb * 1024 : 0,
      cpuPercent: Number.isFinite(cpuPercent) && cpuPercent >= 0 ? cpuPercent : 0,
      cpuTimeMs: null,
      startIdentity: match[6].replace(/\s+/g, ' ')
    })
  }
  return { rows, childrenByParent: buildChildrenByParent(rows), network: [], battery: null, scannedAtMs }
}

function runCommandAsync(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      file,
      args,
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: SCAN_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES,
        ...(env ? { env } : {})
      },
      (error, stdout) => {
        if (error) rejectPromise(error)
        else resolvePromise(stdout)
      }
    )
  })
}

let retryAfterMs = 0

export async function scanOsSnapshot(): Promise<OsScanSnapshot> {
  const now = Date.now()
  if (now < retryAfterMs) {
    throw new Error('OS 扫描暂时退避中')
  }
  try {
    if (process.platform === 'win32') {
      const stdout = await runCommandAsync(powershellPath(), [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        WINDOWS_SCAN_SCRIPT
      ])
      retryAfterMs = 0
      return parseWindowsOutput(stdout, Date.now())
    }
    const stdout = await runCommandAsync('ps', POSIX_PS_ARGS, {
      ...process.env,
      LC_ALL: 'C',
      TZ: 'UTC0'
    })
    retryAfterMs = 0
    return parsePosixOutput(stdout, Date.now())
  } catch (error) {
    retryAfterMs = Date.now() + WINDOWS_SCAN_FAILURE_BACKOFF_MS
    throw error
  }
}

/** Fresh synchronous snapshot for atomic ownership verification right before killing an agent tree. */
export function scanOsSnapshotSync(): OsScanSnapshot {
  if (process.platform === 'win32') {
    const stdout = execFileSync(
      powershellPath(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCAN_SCRIPT],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: SCAN_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES
      }
    )
    return parseWindowsOutput(stdout, Date.now())
  }
  const stdout = execFileSync('ps', POSIX_PS_ARGS, {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: MAX_OUTPUT_BYTES,
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' }
  })
  return parsePosixOutput(stdout, Date.now())
}

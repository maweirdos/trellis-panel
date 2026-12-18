import { spawn } from 'node:child_process'
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { writeAtomic } from '@main/platform/files'
import { decryptKeyOf } from '@main/services/ai'
import { resolveClaudeSdkExecutablePath } from '@main/services/conversation/providers/claude/config'
import { resolveCodexCommand } from '@main/services/conversation/providers/codex/config'
import { readConversationUsageLimits } from '@main/services/conversation/providers/usage-limits'
import { proxiedFetch } from '@main/services/proxy'
import { getSettings } from '@main/services/store'
import type {
  CustomUsageSourceInput,
  ProviderQuotaSnapshot,
  UsageCreditBalance,
  UsageLifetimeSummary,
  UsageQuotaWindow,
  UsageResetCreditSummary,
} from '@shared/model-usage'
import type { ModelProvider } from '@shared/types'
import { decryptUsageSecret, modelUsageDirectory, type StoredCustomUsageSource, type StoredModelUsageConfig } from './config'

const CODEX_TTL_MS = 2 * 60_000
const CODEX_COOLDOWN_MS = 15_000
const CLAUDE_TTL_MS = 2 * 60_000
const CLAUDE_COOLDOWN_MS = 20_000
// Antigravity 严格限频：5 分钟缓存 + 60 秒手动冷却，防止高频触发风控
const ANTIGRAVITY_TTL_MS = 5 * 60_000
const ANTIGRAVITY_COOLDOWN_MS = 60_000
const API_BALANCE_TTL_MS = 3 * 60_000
const API_BALANCE_COOLDOWN_MS = 15_000
const HTTP_TIMEOUT_MS = 10_000
const NEW_API_QUOTA_PER_USD = 500_000

interface CachedQuotaEntry {
  readonly snapshot: ProviderQuotaSnapshot
  readonly fetchedAtMs: number
  readonly ttlMs: number
  readonly cooldownMs: number
}

const memoryQuotaCache = new Map<string, CachedQuotaEntry>()
const inFlightProbes = new Map<string, Promise<ProviderQuotaSnapshot>>()
let diskCacheLoaded = false

function quotaCacheFile(baseUserDataDir?: string): string {
  return join(modelUsageDirectory(baseUserDataDir), 'quota-cache.json')
}

function ensureProbeWorkdir(baseUserDataDir?: string): string {
  try {
    const dir = join(modelUsageDirectory(baseUserDataDir), '.probe-cwd')
    mkdirSync(dir, { recursive: true })
    return dir
  } catch {
    return tmpdir()
  }
}

function normalizeCachedSnapshot(snapshot: ProviderQuotaSnapshot): ProviderQuotaSnapshot {
  let next = snapshot
  if (next.providerId === 'codex') {
    const plan = formatCodexPlan(next.plan)
    const credits = next.credits && next.credits.remaining === null && !next.credits.unlimited && next.credits.detail === '余额已耗尽'
      ? { ...next.credits, remaining: 0 }
      : next.credits
    next = { ...next, plan, credits }
  } else if (next.providerId === 'claude') {
    if (next.status === 'partial' && next.message && next.message.length > 36) {
      next = { ...next, message: 'API Key 模式 · 无订阅限额' }
    }
  } else if (next.providerId === 'antigravity') {
    const windows = next.windows.map((win) => ({
      ...win,
      groupDescription: cleanAntigravityGroupDescription(win.groupDescription),
      resetsAt: sanitizeResetTimestamp(win.resetsAt),
    }))
    next = { ...next, windows }
  }
  if ((next.status === 'available' || next.status === 'partial') && next.message?.startsWith('为避免高频触发官方限流')) {
    next = { ...next, message: undefined }
  }
  return next
}

function loadDiskQuotaCache(baseUserDataDir?: string): void {
  if (diskCacheLoaded) return
  diskCacheLoaded = true
  try {
    const file = quotaCacheFile(baseUserDataDir)
    if (!existsSync(file)) return
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, CachedQuotaEntry>
    if (!parsed || typeof parsed !== 'object') return
    for (const [key, entry] of Object.entries(parsed)) {
      if (entry && typeof entry.fetchedAtMs === 'number' && entry.snapshot) {
        memoryQuotaCache.set(key, {
          ...entry,
          snapshot: normalizeCachedSnapshot(entry.snapshot),
        })
      }
    }
  } catch {
    // 缓存文件损坏时忽略并重建
  }
}

function saveDiskQuotaCache(baseUserDataDir?: string): void {
  try {
    const payload: Record<string, CachedQuotaEntry> = {}
    for (const [key, entry] of memoryQuotaCache.entries()) {
      payload[key] = entry
    }
    writeAtomic(quotaCacheFile(baseUserDataDir), JSON.stringify(payload, null, 2), { retryWindowsRename: true })
  } catch {
    // 磁盘快照为尽力而为，不阻断主流程
  }
}

function clampPercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10))
}

function toIsoTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000
    const d = new Date(ms)
    return Number.isFinite(d.getTime()) ? d.toISOString() : null
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
  }
  return null
}

function formatWindowMinutesLabel(minutes: number | null | undefined, fallback: string): string {
  if (!minutes || !Number.isFinite(minutes) || minutes <= 0) return fallback
  if (minutes >= 24 * 60) {
    const days = Math.round(minutes / (24 * 60))
    return days === 7 ? '周限' : `${days} 天限额`
  }
  if (minutes >= 60) {
    const hours = Math.round(minutes / 60)
    return `${hours} 小时限额`
  }
  return `${Math.round(minutes)} 分钟限额`
}

function sanitizeResetTimestamp(iso: string | null | undefined): string | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  // 过滤 Unix Epoch (1970-01-01) 占位时间，表示窗口尚未被触发
  if (!Number.isFinite(ms) || ms <= 86_400_000) return null
  return new Date(ms).toISOString()
}

function cleanAntigravityGroupDescription(desc: string | undefined): string | undefined {
  if (!desc) return undefined
  const cleaned = desc.replace(/^Models within this group:\s*/i, '').trim()
  return cleaned || undefined
}

export function formatCodexPlan(planType: string | null | undefined): string | null {
  if (!planType) return null
  const normalized = planType.trim().toLowerCase()
  const map: Record<string, string> = {
    prolite: 'ChatGPT Pro Lite',
    pro_lite: 'ChatGPT Pro Lite',
    pro: 'ChatGPT Pro',
    plus: 'ChatGPT Plus',
    team: 'ChatGPT Team',
    business: 'ChatGPT Business',
    business_profile: 'ChatGPT Business',
    self_serve_business_profile: 'ChatGPT Business',
    business_premium: 'ChatGPT Business Premium',
    enterprise: 'ChatGPT Enterprise',
    enterprise_cbp: 'ChatGPT Enterprise',
    enterprise_profile: 'ChatGPT Enterprise',
    edu: 'ChatGPT Edu',
    free: 'ChatGPT Free',
    go: 'ChatGPT Go',
  }
  if (map[normalized]) return map[normalized]
  if (normalized.includes('business')) return 'ChatGPT Business'
  if (normalized.includes('enterprise')) return 'ChatGPT Enterprise'
  if (normalized.includes('_')) {
    return normalized
      .split('_')
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ')
  }
  return planType
}

/**
 * Windows 下 npm 安装的 `@openai/codex` 入口 `codex.js` 会以 `stdio: "inherit"` 且不带
 * `windowsHide: true` 启动原生 `codex.exe`，在无控制台的 Electron 主进程中会触发 CMD 黑窗闪现。
 * 直接定位到同包内的原生 `codex.exe` 并配合 `windowsHide: true` 启动，可彻底消除弹窗并减少 Node 启动开销。
 */
export function resolveDirectCodexLaunch(
  launch: { readonly command: string; readonly args: readonly string[] },
): { readonly command: string; readonly args: readonly string[] } {
  if (process.platform !== 'win32') return launch
  const scriptPath = launch.args[0]
  if (!scriptPath || !scriptPath.toLowerCase().endsWith('codex.js')) return launch

  const targetTriple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
  const platformPkgName = process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64'
  const platformPkg = `@openai/${platformPkgName}`
  const pkgRoot = join(dirname(scriptPath), '..')
  const candidates: string[] = [
    // 直接按文件系统枚举 nested / hoisted / bundled 布局，避免打包环境下 createRequire 失败回退
    join(pkgRoot, 'node_modules', '@openai', platformPkgName, 'vendor', targetTriple, 'bin', 'codex.exe'),
    join(pkgRoot, '..', platformPkgName, 'vendor', targetTriple, 'bin', 'codex.exe'),
    join(pkgRoot, 'vendor', targetTriple, 'bin', 'codex.exe'),
  ]
  try {
    const pkgRequire = createRequire(scriptPath)
    const pkgJsonPath = pkgRequire.resolve(`${platformPkg}/package.json`)
    candidates.unshift(join(dirname(pkgJsonPath), 'vendor', targetTriple, 'bin', 'codex.exe'))
  } catch {
    // 打包态或非标准布局使用上方文件系统候选
  }

  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK)
      return { command: candidate, args: launch.args.slice(1) }
    } catch {
      continue
    }
  }
  return launch
}

function resolveDirectCodexBinaryFromEnv(env: NodeJS.ProcessEnv): { readonly command: string; readonly args: readonly string[] } | null {
  if (process.platform !== 'win32') return null
  const explicit = env.CODEX_EXECUTABLE?.trim()
  if (explicit && isAbsolute(explicit) && explicit.toLowerCase().endsWith('.exe')) {
    try {
      accessSync(explicit, constants.X_OK)
      return { command: explicit, args: ['app-server'] }
    } catch {
      // fall through
    }
  }
  const targetTriple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
  const platformPkgName = process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64'
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(isAbsolute)
  for (const dir of dirs) {
    const candidates = [
      join(dir, 'codex.exe'),
      join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', platformPkgName, 'vendor', targetTriple, 'bin', 'codex.exe'),
      join(dir, 'node_modules', '@openai', platformPkgName, 'vendor', targetTriple, 'bin', 'codex.exe'),
      join(dir, 'node_modules', '@openai', 'codex', 'vendor', targetTriple, 'bin', 'codex.exe'),
    ]
    for (const candidate of candidates) {
      try {
        accessSync(candidate, constants.X_OK)
        return { command: candidate, args: ['app-server'] }
      } catch {
        continue
      }
    }
  }
  return null
}

function formatClaudePlan(subType: string | null | undefined): string | null {
  if (!subType) return null
  const normalized = subType.trim().toLowerCase()
  const map: Record<string, string> = {
    pro: 'Claude Pro',
    max: 'Claude Max',
    team: 'Claude Team',
    enterprise: 'Claude Enterprise',
    free: 'Claude Free',
  }
  return map[normalized] ?? subType
}

function maskEmail(email: string | null | undefined): string | null {
  if (!email || !email.includes('@')) return email?.trim() || null
  return email.trim()
}

function redactErrorText(message: string, secrets: readonly string[]): string {
  let text = message
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      text = text.split(secret).join('[已脱敏]')
    }
  }
  return text.replace(/\bBearer\s+\S+/gi, 'Bearer [已脱敏]').slice(0, 320)
}

function parseSafeHttpUrl(rawUrl: string): URL | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  try {
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
    const parsed = new URL(normalized)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed
  } catch {
    return null
  }
}

async function fetchJsonWithTimeout(
  url: string,
  headers: Record<string, string>,
  secretsToRedact: readonly string[],
  timeoutMs = HTTP_TIMEOUT_MS,
): Promise<{ readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly error: string; readonly status?: number }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await proxiedFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: redactErrorText(`HTTP ${res.status}${text ? `: ${text.slice(0, 180)}` : ''}`, secretsToRedact),
      }
    }
    try {
      return { ok: true, data: JSON.parse(text) }
    } catch {
      return { ok: false, error: '接口返回了非 JSON 响应。' }
    }
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      error: rawMsg.includes('abort') ? '请求超时，请检查网络或代理设置。' : redactErrorText(rawMsg, secretsToRedact),
    }
  } finally {
    clearTimeout(timer)
  }
}

/* ---------------- 1. Codex 官方 app-server RPC 配额 ---------------- */

async function probeCodexOfficialQuota(): Promise<ProviderQuotaSnapshot> {
  const fetchedAt = new Date().toISOString()
  const complianceNote = '仅通过本机未修改的 codex app-server 官方 JSON-RPC（account/read、account/rateLimits/read、account/usage/read）查询。'

  const buildFallback = (reason?: string): ProviderQuotaSnapshot => {
    const localReport = readConversationUsageLimits({ bypassCache: true })
    const codexLocal = localReport.providers.find((p) => p.provider === 'codex')
    if (codexLocal && codexLocal.windows.length > 0) {
      return {
        id: 'official:codex',
        providerId: 'codex',
        category: 'official-cli',
        label: 'Codex',
        brand: 'codex',
        status: 'partial',
        channel: 'local-logs',
        channelLabel: '本地会话回退',
        complianceNote,
        plan: formatCodexPlan(codexLocal.plan),
        windows: codexLocal.windows.map((win) => ({
          id: win.id,
          label: win.label,
          usedPercent: win.usedPercent,
          remainingPercent: win.usedPercent !== null ? clampPercent(100 - win.usedPercent) : null,
          resetsAt: win.resetsAt,
        })),
        fetchedAt,
        cached: false,
        message: reason ? `官方 RPC 暂不可用（${reason}），已回退展示本地会话记录中的最近限额。` : undefined,
      }
    }
    return {
      id: 'official:codex',
      providerId: 'codex',
      category: 'official-cli',
      label: 'Codex',
      brand: 'codex',
      status: 'unconfigured',
      channel: 'official-rpc',
      channelLabel: '官方 RPC · codex app-server',
      complianceNote,
      windows: [],
      fetchedAt,
      cached: false,
      message: reason ?? '未检测到本机 Codex CLI，安装并登录后即可读取官方配额。',
    }
  }

  let launch: { readonly command: string; readonly args: readonly string[] }
  try {
    launch = resolveDirectCodexBinaryFromEnv(process.env)
      ?? resolveDirectCodexLaunch(await resolveCodexCommand(process.env))
  } catch (error) {
    return buildFallback(error instanceof Error ? error.message : '未找到 Codex CLI')
  }

  return new Promise<ProviderQuotaSnapshot>((resolve) => {
    const child = spawn(launch.command, [...launch.args], {
      cwd: ensureProbeWorkdir(),
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      env: buildCliSubprocessEnv(),
    })

    let settled = false
    let buffer = ''
    let accountResult: Record<string, unknown> | null = null
    let limitsResult: Record<string, unknown> | null = null
    let usageResult: Record<string, unknown> | null = null
    let answeredCount = 0
    let rpcError: string | null = null

    const finish = (snapshot: ProviderQuotaSnapshot): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill() } catch { /* ignore */ }
      resolve(snapshot)
    }

    const send = (payload: Record<string, unknown>): void => {
      try {
        if (!child.killed && child.stdin.writable) {
          child.stdin.write(`${JSON.stringify(payload)}\n`)
        }
      } catch {
        // ignore write errors on exit
      }
    }

    const finalizeRpc = (): void => {
      if (!limitsResult) {
        finish(buildFallback(rpcError ?? 'Codex 未返回配额数据'))
        return
      }
      const accountObj = accountResult?.account && typeof accountResult.account === 'object'
        ? (accountResult.account as Record<string, unknown>)
        : null
      const accountType = typeof accountObj?.type === 'string' ? accountObj.type : null
      const email = maskEmail(typeof accountObj?.email === 'string' ? accountObj.email : null)
      const rateLimits = limitsResult.rateLimits && typeof limitsResult.rateLimits === 'object'
        ? (limitsResult.rateLimits as Record<string, unknown>)
        : null
      const planRaw = (typeof rateLimits?.planType === 'string' ? rateLimits.planType : null)
        ?? (typeof accountObj?.planType === 'string' ? accountObj.planType : null)

      const windows: UsageQuotaWindow[] = []
      const pushWindow = (id: string, raw: unknown, fallbackLabel: string, group?: string): void => {
        if (!raw || typeof raw !== 'object') return
        const win = raw as Record<string, unknown>
        const usedPercent = clampPercent(win.usedPercent ?? win.used_percent)
        if (usedPercent === null) return
        const rawMinutes = typeof win.windowDurationMins === 'number' && Number.isFinite(win.windowDurationMins)
          ? win.windowDurationMins
          : null
        const label = formatWindowMinutesLabel(rawMinutes, fallbackLabel)
        const windowMinutes = rawMinutes
          ?? (label.includes('周') ? 7 * 24 * 60 : label.includes('5 小时') ? 5 * 60 : null)
        windows.push({
          id,
          ...(group ? { group } : {}),
          label,
          usedPercent,
          remainingPercent: clampPercent(100 - usedPercent),
          resetsAt: toIsoTimestamp(win.resetsAt ?? win.resets_at),
          windowMinutes,
        })
      }

      if (rateLimits) {
        pushWindow('primary', rateLimits.primary, '主限额')
        pushWindow('secondary', rateLimits.secondary, '周限')
      }
      const byLimitId = limitsResult.rateLimitsByLimitId && typeof limitsResult.rateLimitsByLimitId === 'object'
        ? (limitsResult.rateLimitsByLimitId as Record<string, unknown>)
        : null
      if (byLimitId) {
        for (const [limitId, rawSnap] of Object.entries(byLimitId)) {
          if (limitId === 'codex' || !rawSnap || typeof rawSnap !== 'object') continue
          const snap = rawSnap as Record<string, unknown>
          const groupLabel = typeof snap.limitName === 'string' && snap.limitName.trim() ? snap.limitName.trim() : limitId
          pushWindow(`${limitId}:primary`, snap.primary, `${groupLabel} 限额`, groupLabel)
          pushWindow(`${limitId}:secondary`, snap.secondary, `${groupLabel} 周限`, groupLabel)
        }
      }

      let credits: UsageCreditBalance | null = null
      const rawCredits = rateLimits?.credits && typeof rateLimits.credits === 'object'
        ? (rateLimits.credits as Record<string, unknown>)
        : null
      if (rawCredits) {
        const balanceNum = typeof rawCredits.balance === 'string' || typeof rawCredits.balance === 'number'
          ? Number(rawCredits.balance)
          : null
        const unlimited = rawCredits.unlimited === true
        const remaining = balanceNum !== null && Number.isFinite(balanceNum)
          ? balanceNum
          : !unlimited && rawCredits.hasCredits === false
            ? 0
            : null
        credits = {
          currency: 'credits',
          remaining,
          used: null,
          limit: null,
          unlimited,
          label: 'Credits 余额',
          detail: unlimited
            ? '不限量 Credits'
            : rawCredits.hasCredits === false
              ? '余额已耗尽'
              : undefined,
        }
      }

      let resetCredits: UsageResetCreditSummary | null = null
      const rawReset = limitsResult.rateLimitResetCredits && typeof limitsResult.rateLimitResetCredits === 'object'
        ? (limitsResult.rateLimitResetCredits as Record<string, unknown>)
        : null
      if (rawReset && typeof rawReset.availableCount === 'number' && rawReset.availableCount > 0) {
        const items = Array.isArray(rawReset.credits) ? (rawReset.credits as Array<Record<string, unknown>>) : []
        const expiresList = items
          .map((item) => toIsoTimestamp(item.expiresAt))
          .filter((iso): iso is string => Boolean(iso))
          .sort()
        resetCredits = {
          availableCount: rawReset.availableCount,
          earliestExpiresAt: expiresList[0] ?? null,
          title: typeof items[0]?.title === 'string' ? items[0].title : undefined,
        }
      }

      let lifetime: UsageLifetimeSummary | null = null
      const usageSummary = usageResult?.summary && typeof usageResult.summary === 'object'
        ? (usageResult.summary as Record<string, unknown>)
        : null
      if (usageSummary) {
        lifetime = {
          lifetimeTokens: typeof usageSummary.lifetimeTokens === 'number' ? usageSummary.lifetimeTokens : undefined,
          peakDailyTokens: typeof usageSummary.peakDailyTokens === 'number' ? usageSummary.peakDailyTokens : undefined,
          currentStreakDays: typeof usageSummary.currentStreakDays === 'number' ? usageSummary.currentStreakDays : undefined,
          longestStreakDays: typeof usageSummary.longestStreakDays === 'number' ? usageSummary.longestStreakDays : undefined,
        }
      }

      const accountLabel = email
        ? `本机 Codex 账号 · ${email}`
        : accountType === 'apikey'
          ? '本机 Codex · API Key 模式'
          : accountType
            ? `本机 Codex · ${accountType}`
            : '本机 Codex 账号'

      finish({
        id: 'official:codex',
        providerId: 'codex',
        category: 'official-cli',
        label: 'Codex',
        brand: 'codex',
        status: windows.length > 0 || credits !== null ? 'available' : 'partial',
        channel: 'official-rpc',
        channelLabel: '官方 RPC · codex app-server',
        complianceNote,
        accountLabel,
        plan: formatCodexPlan(planRaw),
        ordinaryUsageAllowed: typeof limitsResult.ordinaryUsageAllowed === 'boolean' ? limitsResult.ordinaryUsageAllowed : null,
        windows,
        credits,
        resetCredits,
        lifetime,
        fetchedAt,
        cached: false,
      })
    }

    const timer = setTimeout(() => {
      finish(buildFallback('官方 RPC 响应超时'))
    }, 10_000)

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline < 0) break
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        if (msg.id === 1) {
          send({ method: 'initialized', params: {} })
          send({ id: 2, method: 'account/read', params: { refreshToken: false } })
          send({ id: 3, method: 'account/rateLimits/read', params: null })
          send({ id: 4, method: 'account/usage/read', params: null })
          continue
        }
        if (msg.id === 2 || msg.id === 3 || msg.id === 4) {
          answeredCount += 1
          if (msg.result && typeof msg.result === 'object') {
            if (msg.id === 2) accountResult = msg.result as Record<string, unknown>
            if (msg.id === 3) limitsResult = msg.result as Record<string, unknown>
            if (msg.id === 4) usageResult = msg.result as Record<string, unknown>
          } else if (msg.error && typeof msg.error === 'object' && msg.id === 3) {
            const errObj = msg.error as Record<string, unknown>
            rpcError = typeof errObj.message === 'string' ? errObj.message : '官方配额查询失败'
          }
          if (answeredCount >= 3) {
            finalizeRpc()
          }
        }
      }
    })

    child.on('error', (error) => {
      finish(buildFallback(error.message))
    })
    child.once('exit', () => {
      if (!settled) finish(buildFallback(rpcError ?? 'Codex 进程提前退出'))
    })

    send({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'crux-usage', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      },
    })
  })
}

/* ---------------- 2. Claude Code 官方 Agent SDK 配额 ---------------- */

async function probeClaudeOfficialQuota(): Promise<ProviderQuotaSnapshot> {
  const fetchedAt = new Date().toISOString()
  const complianceNote = '仅通过官方 @anthropic-ai/claude-agent-sdk 控制接口（accountInfo / get_usage）读取，不提取本地私有 OAuth 凭据直连。'

  let executable: string
  try {
    executable = resolveClaudeSdkExecutablePath(process.env)
  } catch {
    return {
      id: 'official:claude',
      providerId: 'claude',
      category: 'official-cli',
      label: 'Claude Code',
      brand: 'claude-code',
      status: 'unconfigured',
      channel: 'official-sdk',
      channelLabel: '官方 SDK · Claude Code',
      complianceNote,
      windows: [],
      fetchedAt,
      cached: false,
      message: '未检测到本机 Claude Code 可执行文件，安装后可查看账号与订阅限额。',
    }
  }

  const ac = new AbortController()
  const timeout = setTimeout(() => ac.abort(), 12_000)
  let queryHandle: { close: () => void } | null = null

  try {
    const sdk = await import('@anthropic-ai/claude-agent-sdk')
    async function* idlePrompt(): AsyncGenerator<never> {
      await new Promise<void>((resolve) => {
        ac.signal.addEventListener('abort', () => resolve(), { once: true })
      })
    }
    const probeCwd = ensureProbeWorkdir()
    const q = sdk.query({
      prompt: idlePrompt(),
      options: {
        cwd: probeCwd,
        pathToClaudeCodeExecutable: executable,
        abortController: ac,
        persistSession: false,
        // 严格禁用 MCP、工具与用户 Hooks，防止探测配额时拉起用户 MCP 或 SessionStart bash/conhost 导致黑窗闪现
        tools: [],
        mcpServers: {},
        strictMcpConfig: true,
        settingSources: ['user'],
        settings: { disableAllHooks: true },
        // 自定义静默启动器，确保 Windows 下始终附带 windowsHide: true，避免闪现 CMD 窗口
        spawnClaudeCodeProcess: (opts: SpawnOptions): SpawnedProcess => {
          const child = spawn(opts.command, opts.args, {
            cwd: opts.cwd ?? probeCwd,
            env: { ...buildCliSubprocessEnv(), ...opts.env },
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true,
            signal: opts.signal,
          })
          return child as SpawnedProcess
        },
      },
    })
    queryHandle = q

    const accountInfo = await q.accountInfo()
    const usageFn = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET
    const usageResp = typeof usageFn === 'function'
      ? await usageFn.call(q, { skipBehaviors: true }).catch(() => null)
      : null

    const plan = formatClaudePlan(usageResp?.subscription_type ?? accountInfo.subscriptionType)
    const email = maskEmail(accountInfo.email)
    const tokenMode = accountInfo.tokenSource || accountInfo.apiKeySource
    const accountLabel = email
      ? `本机 Claude 账号 · ${email}${accountInfo.organization ? ` (${accountInfo.organization})` : ''}`
      : tokenMode
        ? `自定义 API 认证 · ${tokenMode}`
        : '本机 Claude Code'

    const windows: UsageQuotaWindow[] = []
    let credits: UsageCreditBalance | null = null

    if (usageResp?.rate_limits_available && usageResp.rate_limits) {
      const rl = usageResp.rate_limits
      const pushClaudeWindow = (
        id: string,
        label: string,
        win: { readonly utilization: number | null; readonly resets_at: string | null } | null | undefined,
        windowMinutes: number,
      ): void => {
        if (!win) return
        const usedPercent = clampPercent(win.utilization)
        if (usedPercent === null) return
        windows.push({
          id,
          label,
          usedPercent,
          remainingPercent: clampPercent(100 - usedPercent),
          resetsAt: toIsoTimestamp(win.resets_at),
          windowMinutes,
        })
      }
      pushClaudeWindow('five_hour', '5 小时限额', rl.five_hour, 5 * 60)
      pushClaudeWindow('seven_day', '周限（全模型）', rl.seven_day, 7 * 24 * 60)
      pushClaudeWindow('seven_day_sonnet', '周限（Sonnet）', rl.seven_day_sonnet, 7 * 24 * 60)
      pushClaudeWindow('seven_day_opus', '周限（Opus）', rl.seven_day_opus, 7 * 24 * 60)
      pushClaudeWindow('seven_day_oauth_apps', '周限（外部应用）', rl.seven_day_oauth_apps, 7 * 24 * 60)
      if (Array.isArray(rl.model_scoped)) {
        for (const scoped of rl.model_scoped) {
          const usedPercent = clampPercent(scoped.utilization)
          if (usedPercent === null) continue
          windows.push({
            id: `model:${scoped.display_name}`,
            label: `周限（${scoped.display_name}）`,
            usedPercent,
            remainingPercent: clampPercent(100 - usedPercent),
            resetsAt: toIsoTimestamp(scoped.resets_at),
            windowMinutes: 7 * 24 * 60,
          })
        }
      }
      if (rl.extra_usage && rl.extra_usage.is_enabled) {
        const limit = typeof rl.extra_usage.monthly_limit === 'number' ? rl.extra_usage.monthly_limit : null
        const used = typeof rl.extra_usage.used_credits === 'number' ? rl.extra_usage.used_credits : null
        credits = {
          currency: rl.extra_usage.currency || 'USD',
          used,
          limit,
          remaining: limit !== null && used !== null ? Math.max(0, limit - used) : null,
          label: '超额付费额度 (Extra Usage)',
        }
      }
    }

    const available = windows.length > 0 || credits !== null
    return {
      id: 'official:claude',
      providerId: 'claude',
      category: 'official-cli',
      label: 'Claude Code',
      brand: 'claude-code',
      status: available ? 'available' : 'partial',
      channel: 'official-sdk',
      channelLabel: '官方 SDK · Claude Code',
      complianceNote,
      accountLabel,
      plan,
      windows,
      credits,
      fetchedAt,
      cached: false,
      message: available
        ? undefined
        : 'API Key 模式 · 无订阅限额',
    }
  } catch (error) {
    return {
      id: 'official:claude',
      providerId: 'claude',
      category: 'official-cli',
      label: 'Claude Code',
      brand: 'claude-code',
      status: 'error',
      channel: 'official-sdk',
      channelLabel: '官方 SDK · Claude Code',
      complianceNote,
      windows: [],
      fetchedAt,
      cached: false,
      message: error instanceof Error && error.message.includes('abort')
        ? 'Claude Code 官方配额读取超时，请稍后重试。'
        : `Claude Code 官方配额读取失败：${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    clearTimeout(timeout)
    try { queryHandle?.close() } catch { /* ignore */ }
    ac.abort()
  }
}

/* ---------------- 3. Antigravity 官方未修改 CLI (`agy usage --json`) ---------------- */

function resolveAgyExecutable(): string | null {
  const candidates: string[] = []
  const envExe = process.env.AGY_EXECUTABLE?.trim()
  if (envExe && isAbsolute(envExe)) candidates.push(envExe)

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local')
    candidates.push(join(localAppData, 'agy', 'bin', 'agy.EXE'))
    candidates.push(join(localAppData, 'agy', 'bin', 'agy.exe'))
  }

  const dirs = (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(isAbsolute)
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.EXE'] : ['agy']
  for (const dir of dirs) {
    for (const name of names) candidates.push(join(dir, name))
  }

  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      continue
    }
  }
  return null
}

function buildCliSubprocessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  try {
    const proxy = getSettings().proxy
    if (proxy?.enabled && proxy.url?.trim()) {
      const url = proxy.url.trim()
      if (!env.HTTP_PROXY && !env.http_proxy) env.HTTP_PROXY = url
      if (!env.HTTPS_PROXY && !env.https_proxy) env.HTTPS_PROXY = url
    }
  } catch {
    // 独立验证环境无 settings 时保持现有环境变量
  }
  return env
}

const AGY_DISABLE_AUTO_UPDATE_ENV = 'AGY_CLI_DISABLE_AUTO_UPDATE'
const AGY_SIGN_IN_PROMPT_RE = /Authentication required|Please sign in to view account usage/i

/**
 * 构造静默轮询 `agy` 时的环境变量：
 * Google `agy` 每 15 分钟会拉起一个 detached `--bg-updater` 子进程，Windows 下会闪现黑色终端窗口；
 * `agy` 官方支持 `AGY_CLI_DISABLE_AUTO_UPDATE=true`（必须为精确字符串 `'true'`）以禁用该后台更新检查。
 */
function buildAgyPollEnv(): NodeJS.ProcessEnv {
  const base = buildCliSubprocessEnv()
  const next: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (process.platform === 'win32' && key.toUpperCase() === AGY_DISABLE_AUTO_UPDATE_ENV) continue
    next[key] = value
  }
  next[AGY_DISABLE_AUTO_UPDATE_ENV] = 'true'
  return next
}

/**
 * 仅只读扫描 `~/.gemini/antigravity-cli/log/` 最新日志尾部提取当前登录邮箱，
 * 不触碰系统钥匙串、不读取或转发任何 OAuth 令牌。
 */
function readAntigravityObservedEmail(): string | null {
  try {
    const logDir = join(homedir(), '.gemini', 'antigravity-cli', 'log')
    if (!existsSync(logDir)) return null
    const entries = readdirSync(logDir)
      .filter((name) => name.endsWith('.log') && (name.startsWith('acp-') || name.startsWith('cli-')))
      .map((name) => {
        const full = join(logDir, name)
        try {
          const st = statSync(full)
          return st.isFile() && st.size > 0 ? { full, mtimeMs: st.mtimeMs, size: st.size } : null
        } catch {
          return null
        }
      })
      .filter((item): item is { full: string; mtimeMs: number; size: number } => item !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 6)

    const maxTail = 32 * 1024
    for (const entry of entries) {
      let text = ''
      try {
        if (entry.size <= maxTail) {
          text = readFileSync(entry.full, 'utf8')
        } else {
          const fd = openSync(entry.full, 'r')
          try {
            const buf = Buffer.allocUnsafe(maxTail)
            const read = readSync(fd, buf, 0, maxTail, Math.max(0, entry.size - maxTail))
            text = buf.subarray(0, read).toString('utf8')
          } finally {
            closeSync(fd)
          }
        }
      } catch {
        continue
      }
      const lines = text.split(/\r?\n/)
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i] ?? ''
        const idx = line.indexOf('applyAuthResult: email=')
        if (idx < 0) continue
        const raw = line
          .slice(idx + 'applyAuthResult: email='.length)
          .split(/\s+/)[0]
          ?.replace(/^["',;]+|["',;]+$/g, '')
        const cleaned = maskEmail(raw)
        if (cleaned) return cleaned
      }
    }
  } catch {
    // 日志不存在或无权限时静默回退默认文案
  }
  return null
}

export function parseAntigravityUsageJson(
  stdout: string,
  fetchedAt: string,
  complianceNote: string,
  observedEmail?: string | null,
): ProviderQuotaSnapshot {
  try {
    const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>
    const cmd = parsed.command && typeof parsed.command === 'object'
      ? (parsed.command as Record<string, unknown>)
      : null
    const data = cmd?.data && typeof cmd.data === 'object'
      ? (cmd.data as Record<string, unknown>)
      : null
    const groups = Array.isArray(data?.groups) ? (data.groups as Array<Record<string, unknown>>) : []

    const windows: UsageQuotaWindow[] = []
    for (const group of groups) {
      const groupName = typeof group.name === 'string' ? group.name : '模型组'
      const groupDescription = cleanAntigravityGroupDescription(
        typeof group.description === 'string' ? group.description : undefined,
      )
      const buckets = Array.isArray(group.buckets) ? (group.buckets as Array<Record<string, unknown>>) : []
      for (const bucket of buckets) {
        const resetsAt = sanitizeResetTimestamp(toIsoTimestamp(bucket.reset_time))
        let frac: number | null = typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)
          ? Math.max(0, Math.min(1, bucket.remaining_fraction))
          : null
        // Proto3 会省略默认值 0：当桶已禁用或存在未来重置时间却缺省 remaining_fraction 时，按 0% 剩余处理
        if (frac === null && (bucket.disabled === true || (resetsAt !== null && Date.parse(resetsAt) > Date.now()))) {
          frac = 0
        }
        if (frac === null) continue
        const remainingPercent = clampPercent(frac * 100)
        const usedPercent = clampPercent((1 - frac) * 100)
        const winType = typeof bucket.window === 'string' ? bucket.window : ''
        const label = winType === 'weekly'
          ? '周限'
          : winType === '5h'
            ? '5 小时限额'
            : typeof bucket.name === 'string'
              ? bucket.name
              : '配额窗口'
        windows.push({
          id: typeof bucket.id === 'string' ? bucket.id : `${groupName}:${winType}`,
          group: groupName,
          groupDescription,
          label,
          usedPercent,
          remainingPercent,
          resetsAt,
          windowMinutes: winType === 'weekly' ? 7 * 24 * 60 : winType === '5h' ? 5 * 60 : null,
          detail: typeof bucket.description === 'string' ? bucket.description : undefined,
        })
      }
    }

    return {
      id: 'official:antigravity',
      providerId: 'antigravity',
      category: 'official-cli',
      label: 'Antigravity',
      brand: 'antigravity',
      status: windows.length > 0 ? 'available' : 'partial',
      channel: 'official-cli',
      channelLabel: '官方 CLI · agy usage',
      complianceNote,
      accountLabel: observedEmail ? `本机 Antigravity 账号 · ${observedEmail}` : '本机 Antigravity CLI 账号',
      windows,
      fetchedAt,
      cached: false,
      message: windows.length === 0 ? 'agy usage 未返回配额分组，请确认已在 agy 中完成登录。' : undefined,
    }
  } catch {
    return {
      id: 'official:antigravity',
      providerId: 'antigravity',
      category: 'official-cli',
      label: 'Antigravity',
      brand: 'antigravity',
      status: 'error',
      channel: 'official-cli',
      channelLabel: '官方 CLI · agy usage',
      complianceNote,
      windows: [],
      fetchedAt,
      cached: false,
      message: 'agy usage 输出格式无法解析，请升级 agy CLI 至最新版本。',
    }
  }
}

async function probeAntigravityOfficialQuota(): Promise<ProviderQuotaSnapshot> {
  const fetchedAt = new Date().toISOString()
  const complianceNote = '严格调用官方未修改 agy usage --json 子命令（禁用后台自动更新弹窗并执行 5 分钟缓存与 60 秒冷却）；不提取 OAuth 凭据，符合 Google Antigravity 服务条款。'

  const agyExe = resolveAgyExecutable()
  if (!agyExe) {
    return {
      id: 'official:antigravity',
      providerId: 'antigravity',
      category: 'official-cli',
      label: 'Antigravity',
      brand: 'antigravity',
      status: 'unconfigured',
      channel: 'official-cli',
      channelLabel: '官方 CLI · agy usage',
      complianceNote,
      windows: [],
      fetchedAt,
      cached: false,
      message: '未检测到本机 agy CLI 可执行文件；安装并登录后即可通过官方命令安全读取配额。',
    }
  }

  return new Promise<ProviderQuotaSnapshot>((resolve) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let signInPrompted = false

    const child = spawn(agyExe, ['usage', '--json'], {
      cwd: ensureProbeWorkdir(),
      env: buildAgyPollEnv(),
      stdio: 'pipe',
      detached: false,
      windowsHide: true,
    })

    const finish = (snapshot: ProviderQuotaSnapshot): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(snapshot)
    }

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish({
        id: 'official:antigravity',
        providerId: 'antigravity',
        category: 'official-cli',
        label: 'Antigravity',
        brand: 'antigravity',
        status: 'error',
        channel: 'official-cli',
        channelLabel: '官方 CLI · agy usage',
        complianceNote,
        windows: [],
        fetchedAt,
        cached: false,
        message: 'agy usage 响应超时，请稍后重试。',
      })
    }, 25_000)

    // 立即关闭 stdin，防止未登录态阻塞等待交互输入
    child.stdin.on('error', () => {})
    child.stdin.end()

    const checkSignIn = (text: string): void => {
      if (signInPrompted || !AGY_SIGN_IN_PROMPT_RE.test(text)) return
      signInPrompted = true
      try { child.kill() } catch { /* ignore */ }
    }

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += chunk
      checkSignIn(chunk)
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 256 * 1024) stderr += chunk
      checkSignIn(chunk)
    })

    child.on('error', (error) => {
      finish({
        id: 'official:antigravity',
        providerId: 'antigravity',
        category: 'official-cli',
        label: 'Antigravity',
        brand: 'antigravity',
        status: 'error',
        channel: 'official-cli',
        channelLabel: '官方 CLI · agy usage',
        complianceNote,
        windows: [],
        fetchedAt,
        cached: false,
        message: `agy usage 启动失败：${error.message.slice(0, 180)}`,
      })
    })

    child.once('close', (code) => {
      if (signInPrompted) {
        finish({
          id: 'official:antigravity',
          providerId: 'antigravity',
          category: 'official-cli',
          label: 'Antigravity',
          brand: 'antigravity',
          status: 'unconfigured',
          channel: 'official-cli',
          channelLabel: '官方 CLI · agy usage',
          complianceNote,
          windows: [],
          fetchedAt,
          cached: false,
          message: '本机 agy 尚未登录，请在终端运行 agy login 完成后刷新。',
        })
        return
      }
      if (code !== 0 && !stdout.trim()) {
        const detail = (stderr || `退出码 ${String(code)}`).trim().slice(0, 220)
        finish({
          id: 'official:antigravity',
          providerId: 'antigravity',
          category: 'official-cli',
          label: 'Antigravity',
          brand: 'antigravity',
          status: 'error',
          channel: 'official-cli',
          channelLabel: '官方 CLI · agy usage',
          complianceNote,
          windows: [],
          fetchedAt,
          cached: false,
          message: `agy usage 执行失败：${detail}`,
        })
        return
      }
      const email = readAntigravityObservedEmail()
      finish(parseAntigravityUsageJson(stdout, fetchedAt, complianceNote, email))
    })
  })
}

/* ---------------- 4. 已配置官方 API 供应商公开余额查询 ---------------- */

function detectSupportedApiBalanceKind(provider: ModelProvider): 'deepseek' | 'moonshot' | 'openrouter' | null {
  const url = parseSafeHttpUrl(provider.baseUrl)
  if (!url) return null
  const host = url.hostname.toLowerCase()
  if (host === 'api.deepseek.com') return 'deepseek'
  if (host === 'api.moonshot.cn' || host === 'api.moonshot.ai') return 'moonshot'
  if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) return 'openrouter'
  return null
}

async function probeConfiguredApiProviderBalance(provider: ModelProvider): Promise<ProviderQuotaSnapshot | null> {
  const kind = detectSupportedApiBalanceKind(provider)
  if (!kind) return null
  const fetchedAt = new Date().toISOString()

  let apiKey: string
  try {
    apiKey = decryptKeyOf(provider.apiKey ?? '', provider.apiKeyEncrypted).trim()
  } catch {
    return {
      id: `api:${provider.id}`,
      providerId: kind,
      category: 'configured-api',
      label: provider.name,
      brand: kind === 'deepseek' ? 'deepseek-dsh' : kind === 'moonshot' ? 'kimi-code' : kind,
      status: 'error',
      channel: 'official-api',
      channelLabel: '官方余额 API',
      complianceNote: '使用您在「模型供应商」中保存的官方 API 密钥请求公开余额接口。',
      windows: [],
      fetchedAt,
      cached: false,
      message: '无法解密该供应商的 API 密钥，请在模型供应商中重新保存。',
    }
  }
  if (!apiKey) return null

  if (kind === 'deepseek') {
    const res = await fetchJsonWithTimeout('https://api.deepseek.com/user/balance', { Authorization: `Bearer ${apiKey}` }, [apiKey])
    if (!res.ok) {
      return {
        id: `api:${provider.id}`,
        providerId: 'deepseek',
        category: 'configured-api',
        label: provider.name,
        brand: 'deepseek-dsh',
        status: 'error',
        channel: 'official-api',
        channelLabel: '官方余额 API · DeepSeek',
        complianceNote: '调用 DeepSeek 公开文档接口 GET /user/balance。',
        windows: [],
        fetchedAt,
        cached: false,
        message: res.error,
      }
    }
    const body = res.data as Record<string, unknown>
    const infos = Array.isArray(body?.balance_infos) ? (body.balance_infos as Array<Record<string, unknown>>) : []
    const primary = infos[0]
    const total = primary ? Number(primary.total_balance) : NaN
    const granted = primary ? Number(primary.granted_balance) : NaN
    const toppedUp = primary ? Number(primary.topped_up_balance) : NaN
    const currency = typeof primary?.currency === 'string' ? primary.currency : 'CNY'
    return {
      id: `api:${provider.id}`,
      providerId: 'deepseek',
      category: 'configured-api',
      label: provider.name,
      brand: 'deepseek-dsh',
      status: Number.isFinite(total) ? 'available' : 'partial',
      channel: 'official-api',
      channelLabel: '官方余额 API · DeepSeek',
      complianceNote: '调用 DeepSeek 公开文档接口 GET /user/balance。',
      windows: [],
      credits: {
        currency,
        remaining: Number.isFinite(total) ? total : null,
        used: null,
        limit: null,
        label: '账户可用余额',
        detail: Number.isFinite(toppedUp) && Number.isFinite(granted)
          ? `充值 ${toppedUp.toFixed(2)} · 赠金 ${granted.toFixed(2)}`
          : undefined,
      },
      fetchedAt,
      cached: false,
    }
  }

  if (kind === 'moonshot') {
    const parsedUrl = parseSafeHttpUrl(provider.baseUrl)
    const host = parsedUrl?.hostname.toLowerCase() ?? 'api.moonshot.cn'
    const currency = host.endsWith('.ai') ? 'USD' : 'CNY'
    const res = await fetchJsonWithTimeout(`https://${host}/v1/users/me/balance`, { Authorization: `Bearer ${apiKey}` }, [apiKey])
    if (!res.ok) {
      return {
        id: `api:${provider.id}`,
        providerId: 'moonshot',
        category: 'configured-api',
        label: provider.name,
        brand: 'kimi-code',
        status: 'error',
        channel: 'official-api',
        channelLabel: '官方余额 API · Moonshot',
        complianceNote: '调用 Moonshot 公开文档接口 GET /v1/users/me/balance。',
        windows: [],
        fetchedAt,
        cached: false,
        message: res.error,
      }
    }
    const body = res.data as Record<string, unknown>
    const data = body?.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : body
    const availableBalance = Number(data?.available_balance)
    const cash = Number(data?.cash_balance)
    const voucher = Number(data?.voucher_balance)
    return {
      id: `api:${provider.id}`,
      providerId: 'moonshot',
      category: 'configured-api',
      label: provider.name,
      brand: 'kimi-code',
      status: Number.isFinite(availableBalance) ? 'available' : 'partial',
      channel: 'official-api',
      channelLabel: '官方余额 API · Moonshot',
      complianceNote: '调用 Moonshot 公开文档接口 GET /v1/users/me/balance。',
      windows: [],
      credits: {
        currency,
        remaining: Number.isFinite(availableBalance) ? availableBalance : null,
        used: null,
        limit: null,
        label: '账户可用余额',
        detail: Number.isFinite(cash) && Number.isFinite(voucher)
          ? `现金 ${cash.toFixed(2)} · 代金券 ${voucher.toFixed(2)}`
          : undefined,
      },
      fetchedAt,
      cached: false,
    }
  }

  // OpenRouter
  const res = await fetchJsonWithTimeout('https://openrouter.ai/api/v1/credits', { Authorization: `Bearer ${apiKey}` }, [apiKey])
  if (!res.ok) {
    return {
      id: `api:${provider.id}`,
      providerId: 'openrouter',
      category: 'configured-api',
      label: provider.name,
      brand: 'openrouter',
      status: 'error',
      channel: 'official-api',
      channelLabel: '官方余额 API · OpenRouter',
      complianceNote: '调用 OpenRouter 公开文档接口 GET /api/v1/credits。',
      windows: [],
      fetchedAt,
      cached: false,
      message: res.error,
    }
  }
  const body = res.data as Record<string, unknown>
  const data = body?.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : body
  const totalCredits = Number(data?.total_credits)
  const totalUsage = Number(data?.total_usage)
  const remaining = Number.isFinite(totalCredits) && Number.isFinite(totalUsage) ? Math.max(0, totalCredits - totalUsage) : null
  const usedPercent = Number.isFinite(totalCredits) && totalCredits > 0 && Number.isFinite(totalUsage)
    ? clampPercent((totalUsage / totalCredits) * 100)
    : null
  return {
    id: `api:${provider.id}`,
    providerId: 'openrouter',
    category: 'configured-api',
    label: provider.name,
    brand: 'openrouter',
    status: remaining !== null ? 'available' : 'partial',
    channel: 'official-api',
    channelLabel: '官方余额 API · OpenRouter',
    complianceNote: '调用 OpenRouter 公开文档接口 GET /api/v1/credits。',
    windows: usedPercent !== null
      ? [{ id: 'credits', label: '已购额度使用率', usedPercent, remainingPercent: clampPercent(100 - usedPercent), resetsAt: null }]
      : [],
    credits: {
      currency: 'USD',
      remaining,
      used: Number.isFinite(totalUsage) ? totalUsage : null,
      limit: Number.isFinite(totalCredits) ? totalCredits : null,
      label: 'OpenRouter Credits',
    },
    fetchedAt,
    cached: false,
  }
}

/* ---------------- 5. 用户自配中转站 / 官方 Admin API 余额查询 ---------------- */

async function probeOpenAiCompatibleBilling(
  baseUrl: string,
  apiKey: string,
  meta: { readonly id: string; readonly name: string; readonly channelLabel: string; readonly complianceNote: string },
  fetchedAt: string,
): Promise<ProviderQuotaSnapshot> {
  const root = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
  const subUrl = `${root}/v1/dashboard/billing/subscription`
  const subRes = await fetchJsonWithTimeout(subUrl, { Authorization: `Bearer ${apiKey}` }, [apiKey])
  if (!subRes.ok) {
    return {
      id: meta.id,
      providerId: meta.id,
      category: 'custom-source',
      label: meta.name,
      brand: 'relay',
      status: 'error',
      channel: 'user-relay',
      channelLabel: meta.channelLabel,
      complianceNote: meta.complianceNote,
      windows: [],
      fetchedAt,
      cached: false,
      message: subRes.error,
    }
  }
  const subData = subRes.data as Record<string, unknown>
  const hardLimit = Number(subData?.hard_limit_usd ?? subData?.system_hard_limit_usd)
  const now = new Date()
  const start = new Date(now.getTime() - 90 * 24 * 60 * 60_000)
  const fmt = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const usageUrl = `${root}/v1/dashboard/billing/usage?start_date=${fmt(start)}&end_date=${fmt(now)}`
  const usageRes = await fetchJsonWithTimeout(usageUrl, { Authorization: `Bearer ${apiKey}` }, [apiKey])
  const usageData = usageRes.ok ? (usageRes.data as Record<string, unknown>) : null
  const usedUsd = usageData && Number.isFinite(Number(usageData.total_usage)) ? Number(usageData.total_usage) / 100 : null
  const limitUsd = Number.isFinite(hardLimit) ? hardLimit : null
  const remaining = limitUsd !== null && usedUsd !== null ? Math.max(0, limitUsd - usedUsd) : null
  const usedPercent = limitUsd !== null && limitUsd > 0 && usedUsd !== null ? clampPercent((usedUsd / limitUsd) * 100) : null

  return {
    id: meta.id,
    providerId: meta.id,
    category: 'custom-source',
    label: meta.name,
    brand: 'relay',
    status: limitUsd !== null || usedUsd !== null ? 'available' : 'partial',
    channel: 'user-relay',
    channelLabel: meta.channelLabel,
    complianceNote: meta.complianceNote,
    windows: usedPercent !== null
      ? [{ id: 'quota', label: '额度消耗', usedPercent, remainingPercent: clampPercent(100 - usedPercent), resetsAt: null }]
      : [],
    credits: {
      currency: 'USD',
      remaining,
      used: usedUsd,
      limit: limitUsd,
      label: '中转站余额',
    },
    fetchedAt,
    cached: false,
  }
}

export async function probeCustomUsageSource(
  source: StoredCustomUsageSource | (CustomUsageSourceInput & { readonly id: string }),
  existingStored?: StoredCustomUsageSource,
): Promise<ProviderQuotaSnapshot> {
  const fetchedAt = new Date().toISOString()
  const url = parseSafeHttpUrl(source.baseUrl)
  if (!url) {
    return {
      id: `custom:${source.id}`,
      providerId: source.id,
      category: 'custom-source',
      label: source.name,
      brand: source.kind === 'openai-admin' ? 'codex' : source.kind === 'anthropic-admin' ? 'claude-code' : 'relay',
      status: 'error',
      channel: source.kind === 'openai-admin' || source.kind === 'anthropic-admin' ? 'official-api' : 'user-relay',
      channelLabel: source.kind,
      complianceNote: '用户自行配置的用量数据提供方。',
      windows: [],
      fetchedAt,
      cached: false,
      message: '接口地址格式无效，请填写以 http:// 或 https:// 开头的地址。',
    }
  }

  let apiKey = ''
  try {
    if ('apiKeyEncrypted' in source) {
      apiKey = decryptUsageSecret(source)
    } else if (source.apiKey?.trim()) {
      apiKey = source.apiKey.trim()
    } else if (source.keepExistingSecret && existingStored) {
      apiKey = decryptUsageSecret(existingStored)
    }
  } catch (error) {
    return {
      id: `custom:${source.id}`,
      providerId: source.id,
      category: 'custom-source',
      label: source.name,
      brand: 'relay',
      status: 'error',
      channel: 'user-relay',
      channelLabel: '自定义数据源',
      complianceNote: '用户自行配置的用量数据提供方。',
      windows: [],
      fetchedAt,
      cached: false,
      message: error instanceof Error ? error.message : '密钥解密失败。',
    }
  }

  if (!apiKey) {
    return {
      id: `custom:${source.id}`,
      providerId: source.id,
      category: 'custom-source',
      label: source.name,
      brand: 'relay',
      status: 'unconfigured',
      channel: 'user-relay',
      channelLabel: '自定义数据源',
      complianceNote: '用户自行配置的用量数据提供方。',
      windows: [],
      fetchedAt,
      cached: false,
      message: '尚未填写访问密钥或令牌。',
    }
  }

  const baseUrl = url.toString().replace(/\/+$/, '')

  if (source.kind === 'new-api' || source.kind === 'one-api') {
    const channelLabel = source.kind === 'new-api' ? '中转站 · New-API' : '中转站 · One-API'
    const complianceNote = '使用您主动配置的中转站地址与令牌查询账户额度。'
    if (source.userId?.trim()) {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${apiKey}`,
        'New-Api-User': source.userId.trim(),
      }
      const res = await fetchJsonWithTimeout(`${baseUrl}/api/user/self`, headers, [apiKey])
      if (!res.ok) {
        return {
          id: `custom:${source.id}`,
          providerId: source.id,
          category: 'custom-source',
          label: source.name,
          brand: 'relay',
          status: 'error',
          channel: 'user-relay',
          channelLabel,
          complianceNote,
          windows: [],
          fetchedAt,
          cached: false,
          message: res.error,
        }
      }
      const body = res.data as Record<string, unknown>
      const data = body?.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : null
      if (!data) {
        return {
          id: `custom:${source.id}`,
          providerId: source.id,
          category: 'custom-source',
          label: source.name,
          brand: 'relay',
          status: 'error',
          channel: 'user-relay',
          channelLabel,
          complianceNote,
          windows: [],
          fetchedAt,
          cached: false,
          message: typeof body?.message === 'string' ? body.message : '未返回账户额度字段。',
        }
      }
      const quotaRaw = Number(data.quota)
      const usedRaw = Number(data.used_quota)
      const remainingUsd = Number.isFinite(quotaRaw) ? quotaRaw / NEW_API_QUOTA_PER_USD : null
      const usedUsd = Number.isFinite(usedRaw) ? usedRaw / NEW_API_QUOTA_PER_USD : null
      const totalUsd = remainingUsd !== null && usedUsd !== null ? remainingUsd + usedUsd : null
      const usedPercent = totalUsd !== null && totalUsd > 0 && usedUsd !== null ? clampPercent((usedUsd / totalUsd) * 100) : null
      const username = typeof data.username === 'string' && data.username.trim() ? data.username.trim() : null
      return {
        id: `custom:${source.id}`,
        providerId: source.id,
        category: 'custom-source',
        label: source.name,
        brand: 'relay',
        status: remainingUsd !== null ? 'available' : 'partial',
        channel: 'user-relay',
        channelLabel,
        complianceNote,
        accountLabel: username ? `${username} (ID ${source.userId.trim()})` : `用户 ID ${source.userId.trim()}`,
        windows: usedPercent !== null
          ? [{ id: 'quota', label: '总额度使用率', usedPercent, remainingPercent: clampPercent(100 - usedPercent), resetsAt: null }]
          : [],
        credits: {
          currency: 'USD',
          remaining: remainingUsd,
          used: usedUsd,
          limit: totalUsd,
          label: '账户剩余额度',
        },
        fetchedAt,
        cached: false,
      }
    }
    return probeOpenAiCompatibleBilling(baseUrl, apiKey, {
      id: `custom:${source.id}`,
      name: source.name,
      channelLabel,
      complianceNote,
    }, fetchedAt)
  }

  if (source.kind === 'openai-billing') {
    return probeOpenAiCompatibleBilling(baseUrl, apiKey, {
      id: `custom:${source.id}`,
      name: source.name,
      channelLabel: '兼容账单接口',
      complianceNote: '使用您配置的接口地址与密钥查询标准 /v1/dashboard/billing 接口。',
    }, fetchedAt)
  }

  if (source.kind === 'openai-admin') {
    const startSec = Math.floor((Date.now() - 30 * 24 * 60 * 60_000) / 1000)
    const endpoint = `${baseUrl.replace(/\/v1$/, '')}/v1/organization/costs?start_time=${startSec}&limit=31`
    const res = await fetchJsonWithTimeout(endpoint, { Authorization: `Bearer ${apiKey}` }, [apiKey])
    if (!res.ok) {
      return {
        id: `custom:${source.id}`,
        providerId: source.id,
        category: 'custom-source',
        label: source.name,
        brand: 'codex',
        status: 'error',
        channel: 'official-api',
        channelLabel: '官方组织 API · OpenAI Admin',
        complianceNote: '调用 OpenAI 官方组织费用接口 GET /v1/organization/costs。',
        windows: [],
        fetchedAt,
        cached: false,
        message: res.error,
      }
    }
    const body = res.data as Record<string, unknown>
    const buckets = Array.isArray(body?.data) ? (body.data as Array<Record<string, unknown>>) : []
    let total30d = 0
    for (const bucket of buckets) {
      const results = Array.isArray(bucket.results) ? (bucket.results as Array<Record<string, unknown>>) : []
      for (const item of results) {
        const amount = item.amount && typeof item.amount === 'object' ? (item.amount as Record<string, unknown>) : null
        const val = Number(amount?.value)
        if (Number.isFinite(val)) total30d += val
      }
    }
    return {
      id: `custom:${source.id}`,
      providerId: source.id,
      category: 'custom-source',
      label: source.name,
      brand: 'codex',
      status: 'available',
      channel: 'official-api',
      channelLabel: '官方组织 API · OpenAI Admin',
      complianceNote: '调用 OpenAI 官方组织费用接口 GET /v1/organization/costs。',
      windows: [],
      credits: {
        currency: 'USD',
        remaining: null,
        used: total30d,
        limit: null,
        label: '近 30 天组织消费',
      },
      fetchedAt,
      cached: false,
    }
  }

  // anthropic-admin
  const nowIso = new Date().toISOString()
  const startIso = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString()
  const endpoint = `${baseUrl.replace(/\/v1$/, '')}/v1/organizations/cost_report?starting_at=${encodeURIComponent(startIso)}&ending_at=${encodeURIComponent(nowIso)}`
  const res = await fetchJsonWithTimeout(
    endpoint,
    { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    [apiKey],
  )
  if (!res.ok) {
    return {
      id: `custom:${source.id}`,
      providerId: source.id,
      category: 'custom-source',
      label: source.name,
      brand: 'claude-code',
      status: 'error',
      channel: 'official-api',
      channelLabel: '官方组织 API · Anthropic Admin',
      complianceNote: '调用 Anthropic 官方组织费用接口 GET /v1/organizations/cost_report。',
      windows: [],
      fetchedAt,
      cached: false,
      message: res.error,
    }
  }
  const body = res.data as Record<string, unknown>
  const buckets = Array.isArray(body?.data) ? (body.data as Array<Record<string, unknown>>) : []
  let totalCents = 0
  for (const bucket of buckets) {
    const results = Array.isArray(bucket.results) ? (bucket.results as Array<Record<string, unknown>>) : []
    for (const item of results) {
      const amount = Number(item.amount)
      if (Number.isFinite(amount)) totalCents += amount
    }
  }
  return {
    id: `custom:${source.id}`,
    providerId: source.id,
    category: 'custom-source',
    label: source.name,
    brand: 'claude-code',
    status: 'available',
    channel: 'official-api',
    channelLabel: '官方组织 API · Anthropic Admin',
    complianceNote: '调用 Anthropic 官方组织费用接口 GET /v1/organizations/cost_report。',
    windows: [],
    credits: {
      currency: 'USD',
      remaining: null,
      used: totalCents / 100,
      limit: null,
      label: '近 30 天组织消费',
    },
    fetchedAt,
    cached: false,
  }
}

/* ---------------- 缓存、冷却与单飞去重调度 ---------------- */

async function resolveWithCache(
  cacheKey: string,
  ttlMs: number,
  cooldownMs: number,
  forceRefresh: boolean,
  fetcher: () => Promise<ProviderQuotaSnapshot>,
  baseUserDataDir?: string,
): Promise<ProviderQuotaSnapshot> {
  loadDiskQuotaCache(baseUserDataDir)
  const nowMs = Date.now()
  const cached = memoryQuotaCache.get(cacheKey)

  if (cached) {
    const effectiveTtlMs = cached.ttlMs
    const effectiveCooldownMs = cached.cooldownMs
    const ageMs = nowMs - cached.fetchedAtMs
    if (!forceRefresh && ageMs < effectiveTtlMs) {
      return {
        ...cached.snapshot,
        cached: true,
        nextRefreshAllowedAt: ageMs < effectiveCooldownMs ? new Date(cached.fetchedAtMs + effectiveCooldownMs).toISOString() : null,
      }
    }
    if (forceRefresh && ageMs < effectiveCooldownMs) {
      return {
        ...cached.snapshot,
        cached: true,
        nextRefreshAllowedAt: new Date(cached.fetchedAtMs + effectiveCooldownMs).toISOString(),
      }
    }
  }

  const pending = inFlightProbes.get(cacheKey)
  if (pending) return pending

  const promise = fetcher()
    .then((snapshot) => {
      const doneAtMs = Date.now()
      const isError = snapshot.status === 'error'
      const effectiveTtlMs = isError ? Math.min(ttlMs, 30_000) : ttlMs
      const effectiveCooldownMs = isError ? Math.min(cooldownMs, 20_000) : cooldownMs

      // 刷新遭遇瞬时网络错误时，若存在上次成功缓存，保留有效配额并提示刷新失败原因
      const mergedSnapshot: ProviderQuotaSnapshot = isError && cached && cached.snapshot.status === 'available'
        ? {
            ...cached.snapshot,
            cached: true,
            nextRefreshAllowedAt: new Date(doneAtMs + effectiveCooldownMs).toISOString(),
            message: `当前展示上次缓存；最新刷新未成功：${snapshot.message ?? '网络或 CLI 请求失败'}`,
          }
        : {
            ...snapshot,
            cached: false,
            nextRefreshAllowedAt: new Date(doneAtMs + effectiveCooldownMs).toISOString(),
          }

      const nextEntry: CachedQuotaEntry = {
        snapshot: mergedSnapshot,
        fetchedAtMs: doneAtMs,
        ttlMs: effectiveTtlMs,
        cooldownMs: effectiveCooldownMs,
      }
      memoryQuotaCache.set(cacheKey, nextEntry)
      saveDiskQuotaCache(baseUserDataDir)
      return nextEntry.snapshot
    })
    .finally(() => {
      inFlightProbes.delete(cacheKey)
    })

  inFlightProbes.set(cacheKey, promise)
  return promise
}

export function getCachedOfficialQuotaSnapshots(baseUserDataDir?: string): readonly ProviderQuotaSnapshot[] {
  loadDiskQuotaCache(baseUserDataDir)
  const keys = ['official:codex', 'official:claude', 'official:antigravity']
  const out: ProviderQuotaSnapshot[] = []
  for (const key of keys) {
    const entry = memoryQuotaCache.get(key)
    if (entry) out.push({ ...entry.snapshot, cached: true })
  }
  return out
}

export async function collectAllUsageQuotas(
  config: StoredModelUsageConfig,
  options?: {
    readonly refresh?: boolean
    readonly cachedOnly?: boolean
    readonly providerIds?: readonly string[]
    readonly baseUserDataDir?: string
  },
): Promise<{
  readonly officialProviders: readonly ProviderQuotaSnapshot[]
  readonly apiBalances: readonly ProviderQuotaSnapshot[]
  readonly customSources: readonly ProviderQuotaSnapshot[]
}> {
  const forceRefresh = options?.refresh === true
  const cachedOnly = options?.cachedOnly === true
  const filterSet = options?.providerIds?.length ? new Set(options.providerIds) : null
  const shouldFetch = (id: string): boolean => !filterSet || filterSet.has(id)
  const baseDir = options?.baseUserDataDir
  const nowIso = new Date().toISOString()

  if (cachedOnly) {
    loadDiskQuotaCache(baseDir)
    const nowMs = Date.now()
    const pickCached = (key: string): ProviderQuotaSnapshot | null => {
      const entry = memoryQuotaCache.get(key)
      if (!entry) return null
      const ageMs = nowMs - entry.fetchedAtMs
      return {
        ...entry.snapshot,
        cached: true,
        nextRefreshAllowedAt: ageMs < entry.cooldownMs
          ? new Date(entry.fetchedAtMs + entry.cooldownMs).toISOString()
          : null,
      }
    }
    const officialProviders: ProviderQuotaSnapshot[] = []
    for (const [id, enabled] of [
      ['official:codex', config.enableOfficialQuotaProbes.codex],
      ['official:claude', config.enableOfficialQuotaProbes.claude],
      ['official:antigravity', config.enableOfficialQuotaProbes.antigravity],
    ] as const) {
      if (!enabled) continue
      const snap = pickCached(id)
      if (snap) officialProviders.push(snap)
    }
    const apiBalances: ProviderQuotaSnapshot[] = []
    if (config.enableOfficialQuotaProbes.configuredApiProviders) {
      for (const provider of getSettings().ai.providers ?? []) {
        if (!provider.enabled || !detectSupportedApiBalanceKind(provider)) continue
        const snap = pickCached(`api:${provider.id}`)
        if (snap) apiBalances.push(snap)
      }
    }
    const customSources: ProviderQuotaSnapshot[] = []
    for (const source of config.customSources) {
      if (!source.enabled) continue
      const snap = pickCached(`custom:${source.id}`)
      if (snap) customSources.push(snap)
    }
    return { officialProviders, apiBalances, customSources }
  }

  // 1. 官方 CLI / SDK / RPC 配额（并发执行，受单飞 + 冷却保护）
  const officialTasks: Array<Promise<ProviderQuotaSnapshot>> = []

  const pushOfficial = (
    id: string,
    providerId: string,
    label: string,
    brand: string,
    enabled: boolean,
    channel: ProviderQuotaSnapshot['channel'],
    channelLabel: string,
    complianceNote: string,
    ttlMs: number,
    cooldownMs: number,
    probe: () => Promise<ProviderQuotaSnapshot>,
  ): void => {
    if (!enabled) {
      officialTasks.push(Promise.resolve({
        id,
        providerId,
        category: 'official-cli',
        label,
        brand,
        status: 'disabled',
        channel,
        channelLabel,
        complianceNote,
        windows: [],
        fetchedAt: nowIso,
        cached: false,
        message: '已在「数据源」中关闭官方配额探测。',
      }))
      return
    }
    officialTasks.push(
      resolveWithCache(id, ttlMs, cooldownMs, forceRefresh && shouldFetch(providerId), probe, baseDir),
    )
  }

  pushOfficial(
    'official:codex',
    'codex',
    'Codex',
    'codex',
    config.enableOfficialQuotaProbes.codex,
    'official-rpc',
    '官方 RPC · codex app-server',
    '通过本机未修改的 codex app-server 官方 JSON-RPC 查询，不读取或转发私有凭据。',
    CODEX_TTL_MS,
    CODEX_COOLDOWN_MS,
    probeCodexOfficialQuota,
  )
  pushOfficial(
    'official:claude',
    'claude',
    'Claude Code',
    'claude-code',
    config.enableOfficialQuotaProbes.claude,
    'official-sdk',
    '官方 SDK · Claude Code',
    '通过官方 Claude Agent SDK 控制接口查询，绝不提取本地私有 OAuth 凭据直连。',
    CLAUDE_TTL_MS,
    CLAUDE_COOLDOWN_MS,
    probeClaudeOfficialQuota,
  )
  pushOfficial(
    'official:antigravity',
    'antigravity',
    'Antigravity',
    'antigravity',
    config.enableOfficialQuotaProbes.antigravity,
    'official-cli',
    '官方 CLI · agy usage',
    '严格调用官方未修改 agy usage --json 并限制刷新频率（5 分钟缓存 / 60 秒冷却），符合官方条款。',
    ANTIGRAVITY_TTL_MS,
    ANTIGRAVITY_COOLDOWN_MS,
    probeAntigravityOfficialQuota,
  )

  // 2. 已配置的官方 API 供应商余额
  const apiTasks: Array<Promise<ProviderQuotaSnapshot | null>> = []
  if (config.enableOfficialQuotaProbes.configuredApiProviders) {
    const aiProviders = getSettings().ai.providers ?? []
    for (const provider of aiProviders) {
      if (!provider.enabled) continue
      const kind = detectSupportedApiBalanceKind(provider)
      if (!kind) continue
      const key = `api:${provider.id}`
      apiTasks.push(
        resolveWithCache(
          key,
          API_BALANCE_TTL_MS,
          API_BALANCE_COOLDOWN_MS,
          forceRefresh && shouldFetch(key),
          async () => (await probeConfiguredApiProviderBalance(provider)) ?? {
            id: key,
            providerId: kind,
            category: 'configured-api',
            label: provider.name,
            brand: kind,
            status: 'unconfigured',
            channel: 'official-api',
            channelLabel: '官方余额 API',
            complianceNote: '使用模型供应商中保存的 API Key 查询官方余额。',
            windows: [],
            fetchedAt: nowIso,
            cached: false,
            message: '未配置 API 密钥。',
          },
          baseDir,
        ),
      )
    }
  }

  // 3. 用户自定义中转站 / 官方 Admin API
  const customTasks: Array<Promise<ProviderQuotaSnapshot>> = []
  for (const source of config.customSources) {
    const key = `custom:${source.id}`
    if (!source.enabled) {
      customTasks.push(Promise.resolve({
        id: key,
        providerId: source.id,
        category: 'custom-source',
        label: source.name,
        brand: source.kind === 'openai-admin' ? 'codex' : source.kind === 'anthropic-admin' ? 'claude-code' : 'relay',
        status: 'disabled',
        channel: source.kind === 'openai-admin' || source.kind === 'anthropic-admin' ? 'official-api' : 'user-relay',
        channelLabel: source.kind,
        complianceNote: '用户自行配置的用量数据提供方。',
        windows: [],
        fetchedAt: nowIso,
        cached: false,
        message: '已停用。',
      }))
      continue
    }
    customTasks.push(
      resolveWithCache(
        key,
        API_BALANCE_TTL_MS,
        API_BALANCE_COOLDOWN_MS,
        forceRefresh && shouldFetch(key),
        () => probeCustomUsageSource(source),
        baseDir,
      ),
    )
  }

  const [officialProviders, apiRaw, customSources] = await Promise.all([
    Promise.all(officialTasks),
    Promise.all(apiTasks),
    Promise.all(customTasks),
  ])

  return {
    officialProviders,
    apiBalances: apiRaw.filter((item): item is ProviderQuotaSnapshot => item !== null),
    customSources,
  }
}

export function clearQuotaCacheFor(id?: string, baseUserDataDir?: string): void {
  if (!id) {
    memoryQuotaCache.clear()
  } else {
    memoryQuotaCache.delete(id)
  }
  saveDiskQuotaCache(baseUserDataDir)
}

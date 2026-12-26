import { execFile } from 'node:child_process'
import { integrationFetch, recordOf, textOf } from '@main/services/integrations/transport'
import { IntegrationError } from '@main/services/integrations/types'
import { codeRepositoryIdentity } from '@shared/code-repository-identity'
import { GITHUB_DEFAULT_API_URL, type DetectedLocalCredential, type LocalCredentialSource } from '@shared/integrations'

const CLI_TIMEOUT_MS = 3000
const CLI_MAX_BUFFER = 256 * 1024
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/i

export interface ExecCommandResult {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}

export type CommandRunner = (
  file: string,
  args: readonly string[],
  options?: { cwd?: string; input?: string; timeoutMs?: number }
) => Promise<ExecCommandResult>

/** Non-interactive environment prevents Windows GCM popups or terminal hangs. */
function safeProcessEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GH_PROMPT_DISABLED: '1',
    NO_COLOR: '1'
  }
}

export const defaultCommandRunner: CommandRunner = (file, args, options = {}) => {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        env: safeProcessEnv(),
        timeout: options.timeoutMs ?? CLI_TIMEOUT_MS,
        maxBuffer: CLI_MAX_BUFFER,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? '')
        })
      }
    )
    if (options.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(options.input)
    }
  })
}

export function normalizeHost(raw: string): string | null {
  const host = raw.trim().toLowerCase()
  if (!host || host.length > 255 || !HOST_PATTERN.test(host)) return null
  return host
}

/** Strictly bind target API baseUrl to the credential host so a local token can never be sent to an unrelated origin. */
export function resolveBoundCredentialTarget(
  providerId: 'github' | 'gitlab' | 'gitee',
  rawHost: string,
  rawBaseUrl: string
): { host: string; baseUrl: string; protocol: 'http' | 'https' } {
  const host = normalizeHost(rawHost)
  if (!host) throw new IntegrationError('本机凭据主机地址无效', 'denied')

  let parsed: URL
  try {
    parsed = new URL(rawBaseUrl.trim())
  } catch {
    throw new IntegrationError('实例地址无效', 'invalid')
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new IntegrationError('实例地址只能包含 HTTP(S) 协议、主机和路径', 'denied')
  }

  const baseHost = parsed.host.toLowerCase()
  const protocol: 'http' | 'https' = parsed.protocol === 'http:' ? 'http' : 'https'

  if (providerId === 'gitee') {
    const cleanPath = parsed.pathname.replace(/\/+$/, '')
    if (host !== 'gitee.com' || protocol !== 'https' || baseHost !== 'gitee.com' || cleanPath !== '') {
      throw new IntegrationError('Gitee 本机凭据主机与地址不匹配，已拒绝导入', 'denied')
    }
    return { host: 'gitee.com', baseUrl: 'https://gitee.com', protocol: 'https' }
  }

  if (providerId === 'github') {
    if (host === 'github.com') {
      if (protocol !== 'https' || (baseHost !== 'api.github.com' && baseHost !== 'github.com')) {
        throw new IntegrationError('GitHub 本机凭据主机与 API 地址不匹配，已拒绝导入', 'denied')
      }
      return { host: 'github.com', baseUrl: GITHUB_DEFAULT_API_URL, protocol: 'https' }
    }
    if (baseHost !== host) {
      throw new IntegrationError('GitHub Enterprise 本机凭据主机与实例地址不匹配，已拒绝导入', 'denied')
    }
    return { host, baseUrl: parsed.href.replace(/\/+$/, ''), protocol }
  }

  if (baseHost !== host) {
    throw new IntegrationError('GitLab 本机凭据主机与实例地址不匹配，已拒绝导入', 'denied')
  }
  return { host, baseUrl: parsed.href.replace(/\/+$/, ''), protocol }
}

function baseUrlForGitHubHost(host: string): string {
  return host === 'github.com' ? GITHUB_DEFAULT_API_URL : `https://${host}/api/v3`
}

/** Parse `git remote -v` output into unique normalized hosts and origins (zero secrets). */
export function parseGitRemoteHosts(stdout: string): Array<{ host: string; origin: string }> {
  const seen = new Map<string, string>()
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\S+\s+(\S+)(?:\s+\((?:fetch|push)\))?/.exec(line.trim())
    if (!match) continue
    const rawUrl = match[1]
    const repoId = codeRepositoryIdentity(rawUrl)
    if (!repoId) continue
    const slash = repoId.indexOf('/')
    const host = normalizeHost(slash > 0 ? repoId.slice(0, slash) : repoId)
    if (!host || seen.has(host)) continue
    let protocol = 'https:'
    try {
      if (rawUrl.startsWith('http://')) protocol = 'http:'
    } catch {
      // default https
    }
    seen.set(host, `${protocol}//${host}`)
  }
  return [...seen.entries()].map(([host, origin]) => ({ host, origin }))
}

/** Parse `gh auth status` output (metadata only: host and active account username). */
export function parseGhAuthStatus(output: string): Array<{ host: string; account?: string }> {
  const entries: Array<{ host: string; account?: string }> = []
  let currentHost = ''
  let current: { host: string; account?: string; active: boolean } | null = null
  const flush = (): void => {
    if (current && current.active && !entries.some((item) => item.host === current!.host && item.account === current!.account)) {
      entries.push({ host: current.host, ...(current.account ? { account: current.account } : {}) })
    }
    current = null
  }
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t') && HOST_PATTERN.test(line)) {
      flush()
      currentHost = normalizeHost(line) ?? ''
      continue
    }
    const loggedIn = /Logged in to\s+(\S+)\s+(?:account|as)\s+([^\s(]+)/i.exec(line)
    if (loggedIn) {
      flush()
      const host = normalizeHost(loggedIn[1]) ?? currentHost
      const account = loggedIn[2].trim().slice(0, 100)
      if (host) current = { host, account: account || undefined, active: true }
      continue
    }
    const activeMatch = /Active account:\s*(true|false)/i.exec(line)
    if (activeMatch && current) {
      current.active = activeMatch[1].toLowerCase() === 'true'
    }
  }
  flush()
  return entries
}

/** Parse `glab auth status` output (metadata only: host and logged-in username). */
export function parseGlabAuthStatus(output: string): Array<{ host: string; account?: string }> {
  const entries: Array<{ host: string; account?: string }> = []
  let currentHost = ''
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t') && HOST_PATTERN.test(line)) {
      currentHost = normalizeHost(line) ?? ''
      continue
    }
    const loggedIn = /Logged in to\s+(\S+)\s+as\s+([^\s(]+)/i.exec(line)
    if (loggedIn) {
      const host = normalizeHost(loggedIn[1]) ?? currentHost
      const account = loggedIn[2].trim().slice(0, 100)
      if (host && !entries.some((item) => item.host === host)) {
        entries.push({ host, ...(account ? { account } : {}) })
      }
    }
  }
  return entries
}

export async function detectProjectGitRemotes(
  projectRoot: string | null,
  runner: CommandRunner = defaultCommandRunner
): Promise<Array<{ host: string; origin: string }>> {
  if (!projectRoot) return []
  const result = await runner('git', ['remote', '-v'], { cwd: projectRoot, timeoutMs: CLI_TIMEOUT_MS })
  if (!result.ok) return []
  return parseGitRemoteHosts(result.stdout)
}

/** Presence-only local detection: never invokes `gh auth token` or `git credential fill`. */
export async function detectLocalCredentialsForProvider(
  providerId: 'github' | 'gitlab' | 'gitee',
  options: {
    projectRoot: string | null
    deployment?: 'hosted' | 'self-managed'
    remotes?: ReadonlyArray<{ host: string; origin: string }>
    runner?: CommandRunner
  }
): Promise<DetectedLocalCredential[]> {
  const runner = options.runner ?? defaultCommandRunner
  const remotes = options.remotes ?? await detectProjectGitRemotes(options.projectRoot, runner)
  const remoteMap = new Map(remotes.map((item) => [item.host, item.origin]))
  const candidates: DetectedLocalCredential[] = []
  const seenKeys = new Set<string>()
  const push = (item: DetectedLocalCredential): void => {
    const key = `${item.source}:${item.host}`
    if (seenKeys.has(key) || candidates.length >= 8) return
    seenKeys.add(key)
    candidates.push(item)
  }

  if (providerId === 'github') {
    const ghStatus = await runner('gh', ['auth', 'status'], { timeoutMs: CLI_TIMEOUT_MS })
    const ghAccounts = parseGhAuthStatus(`${ghStatus.stdout}\n${ghStatus.stderr}`)
    for (const entry of ghAccounts) {
      push({
        source: 'gh-cli',
        host: entry.host,
        baseUrl: baseUrlForGitHubHost(entry.host),
        ...(entry.account ? { account: entry.account } : {}),
        label: entry.account ? `${entry.host} (@${entry.account})` : entry.host,
        fromProjectRemote: remoteMap.has(entry.host)
      })
    }
    if (remoteMap.has('github.com') && !ghAccounts.some((item) => item.host === 'github.com')) {
      push({
        source: 'git-credential',
        host: 'github.com',
        baseUrl: GITHUB_DEFAULT_API_URL,
        label: 'github.com · Git 凭据',
        fromProjectRemote: true
      })
    }
    candidates.sort((left, right) => Number(right.fromProjectRemote) - Number(left.fromProjectRemote))
    return candidates
  }

  if (providerId === 'gitlab') {
    const glabStatus = await runner('glab', ['auth', 'status'], { timeoutMs: CLI_TIMEOUT_MS })
    const glabAccounts = parseGlabAuthStatus(`${glabStatus.stdout}\n${glabStatus.stderr}`)
    for (const entry of glabAccounts) {
      const origin = remoteMap.get(entry.host) ?? `https://${entry.host}`
      push({
        source: 'git-credential',
        host: entry.host,
        baseUrl: origin,
        ...(entry.account ? { account: entry.account } : {}),
        label: entry.account ? `${entry.host} (@${entry.account})` : entry.host,
        fromProjectRemote: remoteMap.has(entry.host)
      })
    }
    for (const remote of remotes) {
      if (remote.host === 'github.com' || remote.host === 'gitee.com') continue
      if (options.deployment === 'hosted' && remote.host !== 'jihulab.com' && !remote.host.endsWith('.jihulab.com')) continue
      push({
        source: 'git-credential',
        host: remote.host,
        baseUrl: remote.origin,
        label: `${remote.host} · Git 凭据`,
        fromProjectRemote: true
      })
    }
    candidates.sort((left, right) => {
      if (options.deployment === 'hosted') {
        const leftJihu = left.host === 'jihulab.com' ? 1 : 0
        const rightJihu = right.host === 'jihulab.com' ? 1 : 0
        if (leftJihu !== rightJihu) return rightJihu - leftJihu
      }
      return Number(right.fromProjectRemote) - Number(left.fromProjectRemote)
    })
    return candidates
  }

  if (providerId === 'gitee') {
    if (remoteMap.has('gitee.com')) {
      push({
        source: 'git-credential',
        host: 'gitee.com',
        baseUrl: 'https://gitee.com',
        label: 'gitee.com · Git 凭据',
        fromProjectRemote: true
      })
    }
    return candidates
  }

  return []
}

/** Explicit user-clicked token extraction only. Strictly reads stdout and rejects unsafe output. */
export async function extractLocalCredentialToken(
  input: { providerId: 'github' | 'gitlab' | 'gitee'; source: LocalCredentialSource; host: string; protocol?: 'http' | 'https' },
  runner: CommandRunner = defaultCommandRunner
): Promise<string> {
  const host = normalizeHost(input.host)
  if (!host) throw new IntegrationError('本机凭据主机地址无效')

  if (input.source === 'gh-cli') {
    if (input.providerId !== 'github') throw new IntegrationError('仅 GitHub 支持从 gh CLI 导入', 'denied')
    const result = await runner('gh', ['auth', 'token', '--hostname', host], { timeoutMs: CLI_TIMEOUT_MS })
    if (!result.ok) throw new IntegrationError(`无法从 gh CLI 读取 ${host} 凭据，请先执行 gh auth login 或使用访问令牌`, 'denied')
    // Strictly read stdout only; stderr may contain CLI upgrade notices.
    const token = result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''
    if (!token || /[\s\u0000-\u001f\u007f]/.test(token) || token.length > 8192) {
      throw new IntegrationError('gh CLI 未返回有效的访问令牌', 'denied')
    }
    return token
  }

  const protocol = input.protocol === 'http' ? 'http' : 'https'
  const stdin = `protocol=${protocol}\nhost=${host}\n\n`
  const result = await runner('git', ['credential', 'fill'], { input: stdin, timeoutMs: CLI_TIMEOUT_MS })
  if (!result.ok) throw new IntegrationError(`未在 Git 凭据管理器中找到 ${host} 的已保存凭据`, 'denied')
  let password = ''
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith('password=')) {
      password = line.slice('password='.length).trim()
      break
    }
  }
  if (!password || /[\r\n\u0000-\u001f\u007f]/.test(password) || password.length > 8192) {
    throw new IntegrationError(`未找到 ${host} 的可用 Git 凭据，请使用访问令牌连接`, 'denied')
  }
  return password
}

/** Minimal read-only identity check before any credential is persisted. */
export async function verifyImportedToken(
  providerId: 'github' | 'gitlab' | 'gitee',
  baseUrl: string,
  token: string,
  signal?: AbortSignal
): Promise<{ login: string; normalizedBaseUrl: string }> {
  let normalized: string
  try {
    const parsed = new URL(baseUrl.trim())
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('invalid')
    }
    normalized = parsed.href.replace(/\/+$/, '')
  } catch {
    throw new IntegrationError('实例地址无效')
  }

  if (providerId === 'github') {
    const response = await integrationFetch(`${normalized}/user`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'crux'
      },
      signal
    })
    if (!response.ok) throw new IntegrationError(`GitHub 凭据校验失败（HTTP ${response.status}），未保存`, 'denied')
    const body = recordOf(await response.json().catch(() => ({})))
    const login = textOf(body.login).trim()
    if (!login) throw new IntegrationError('GitHub 未返回有效的登录账号，未保存', 'upstream')
    return { login, normalizedBaseUrl: normalized }
  }

  if (providerId === 'gitlab') {
    const patResponse = await integrationFetch(`${normalized}/api/v4/user`, {
      headers: { 'PRIVATE-TOKEN': token, Accept: 'application/json' },
      signal
    })
    if (patResponse.ok) {
      const body = recordOf(await patResponse.json().catch(() => ({})))
      const username = textOf(body.username).trim()
      if (!username) throw new IntegrationError('GitLab 未返回有效的登录账号，未保存', 'upstream')
      return { login: username, normalizedBaseUrl: normalized }
    }
    if (patResponse.status === 401) {
      const bearerResponse = await integrationFetch(`${normalized}/api/v4/user`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal
      })
      if (bearerResponse.ok) {
        throw new IntegrationError('本机 Git 凭据为临时 OAuth 令牌，不支持直接复用；请使用访问令牌或浏览器授权连接', 'denied')
      }
    }
    throw new IntegrationError(`GitLab 凭据校验失败（HTTP ${patResponse.status}），未保存`, 'denied')
  }

  const response = await integrationFetch('https://gitee.com/api/v5/user', {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal
  })
  if (!response.ok) throw new IntegrationError(`Gitee 凭据校验失败（HTTP ${response.status}），未保存`, 'denied')
  const body = recordOf(await response.json().catch(() => ({})))
  const login = textOf(body.login).trim()
  if (!login) throw new IntegrationError('Gitee 未返回有效的登录账号，未保存', 'upstream')
  return { login, normalizedBaseUrl: 'https://gitee.com' }
}

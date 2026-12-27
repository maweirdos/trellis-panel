import { accessSync, constants, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, normalize } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { z } from 'zod'
import { compareReleaseVersions, parseReleaseVersion } from './native-releases'
import type { AcpStartup } from './v2/client'
import { AcpProtocolError } from './v2/errors'

const MAX_SIGN_IN_LINE = 32 * 1024
const AUTH_STDOUT_PREFIX = 'Open the following link to authenticate the ACP server: '
const NO_BROWSER_PREFIX = /^No browser is available here/i
const MANIFEST_BASE = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'
const MANIFEST_TIMEOUT_MS = 8_000

/** 1.5.1 起 `agy acp` 向任意 ACP 客户端开放完整模型目录，更早版本仅限白名单编辑器。 */
export const MIN_ANTIGRAVITY_ACP_VERSION = '1.5.1'

const SIGN_IN_REQUIRED = {
  code: -32000,
  message: 'Antigravity CLI 未登录，请在本机终端运行 agy login 登录后重试。',
}

const manifestSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/u),
  url: z.string(),
  sha512: z.string().regex(/^[a-fA-F0-9]{128}$/u),
})

function terminalText(line: string): string {
  return stripVTControlCharacters(line.replaceAll('\x1b[<u', '')).trim()
}

function isGoogleSignInUrl(text: string): boolean {
  if (!/^https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s#\\]+$/u.test(text)) return false
  try {
    const parsed = new URL(text)
    return parsed.origin === 'https://accounts.google.com' && parsed.searchParams.get('response_type') === 'code'
  } catch {
    return false
  }
}

function extractSignInUrl(text: string): string | undefined {
  if (text.startsWith(AUTH_STDOUT_PREFIX)) {
    const candidate = text.slice(AUTH_STDOUT_PREFIX.length).trim()
    return isGoogleSignInUrl(candidate) ? candidate : undefined
  }
  return isGoogleSignInUrl(text) ? text : undefined
}

export function normalizeAntigravityVersion(version: string | null | undefined): string | undefined {
  const match = /^(?:v|agy_acp_server_)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/u.exec(version?.trim() ?? '')
  return match?.[1]
}

export function assertAntigravityVersionSupported(version: string | null | undefined): void {
  const normalized = normalizeAntigravityVersion(version)
  if (!normalized) return
  const comparison = compareReleaseVersions(normalized, MIN_ANTIGRAVITY_ACP_VERSION)
  if (comparison !== undefined && comparison < 0) {
    throw new AcpProtocolError(
      'E_INCOMPATIBLE',
      `Antigravity CLI ${normalized} 版本过旧，需要 ${MIN_ANTIGRAVITY_ACP_VERSION} 或更高版本才能通过 ACP 开放完整模型，请升级 agy 后重试。`,
    )
  }
}

export function isAntigravitySignInError(error: AcpProtocolError): boolean {
  const text = terminalText(error.message)
  return error.details.code === -32000
    || (error.details.code === -32603 && NO_BROWSER_PREFIX.test(text))
    || /accounts\.google\.com\/o\/oauth2/iu.test(text)
}

function sanitizeError(error: AcpProtocolError): AcpProtocolError {
  if (error.type !== 'E_REMOTE') return error
  const { method, code } = error.details
  const text = terminalText(error.message)
  if (isAntigravitySignInError(error)) {
    return new AcpProtocolError(error.type, SIGN_IN_REQUIRED.message, { method, code: SIGN_IN_REQUIRED.code })
  }
  if (/SUBSCRIPTION_REQUIRED/i.test(text)) {
    return new AcpProtocolError(error.type, '当前 Google 账号缺少可用的 Antigravity 订阅权限。', { method, code })
  }
  const message = /https?:|accounts\.google\.com/iu.test(text) ? 'Antigravity CLI 拒绝了连接请求。' : text
  return new AcpProtocolError(error.type, message, { method, code })
}

export function antigravityStartup(stderr: NodeJS.ReadableStream | null): AcpStartup {
  const decoder = new TextDecoder()
  let tail = ''
  let cut = false
  let signedOut: () => void
  const failure = new Promise<typeof SIGN_IN_REQUIRED>(resolve => {
    signedOut = () => resolve(SIGN_IN_REQUIRED)
  })
  const dispose = (): void => {
    stderr?.off('data', onData)
    stderr?.off('end', finishLine)
    stderr?.off('close', dispose)
    tail = ''
  }
  const finishLine = (): void => {
    if (!cut && extractSignInUrl(terminalText(tail))) signedOut()
    tail = ''
    cut = false
  }
  const onData = (chunk: Uint8Array | string): void => {
    const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let offset = 0
    for (const match of text.matchAll(/[\r\n]/gu)) {
      if (!cut && tail.length + match.index - offset <= MAX_SIGN_IN_LINE) {
        tail += text.slice(offset, match.index)
      } else cut = true
      finishLine()
      offset = match.index + 1
    }
    if (tail.length + text.length - offset > MAX_SIGN_IN_LINE) cut = true
    if (!cut) tail += text.slice(offset)
  }
  stderr?.on('data', onData)
  stderr?.once('end', finishLine)
  stderr?.once('close', dispose)
  return {
    failure,
    dispose,
    sanitizeError,
    inspectLine(line) {
      if (line.length <= MAX_SIGN_IN_LINE) {
        const text = terminalText(line)
        if (!text) return 'pending'
        if (extractSignInUrl(text)) return SIGN_IN_REQUIRED
      }
      dispose()
      return undefined
    },
  }
}

export function antigravityReleaseTarget(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | undefined {
  if (!['darwin', 'linux', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)) return undefined
  const os = platform === 'win32' ? 'windows' : platform
  return `${os}_${arch === 'x64' ? 'amd64' : arch}`
}

export function parseAntigravityManifest(
  raw: unknown,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  if (!antigravityReleaseTarget(platform, arch)) return undefined
  const parsed = manifestSchema.safeParse(raw)
  if (!parsed.success) return undefined
  const { version, url } = parsed.data
  if (!parseReleaseVersion(version)) return undefined
  const os = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : 'linux'
  const cpu = arch === 'x64' ? 'x64' : 'arm64'
  const extension = platform === 'win32' ? 'exe' : 'tar.gz'
  const folder = `${platform === 'win32' ? 'windows' : platform}-${arch === 'arm64' ? 'arm' : 'x64'}`
  const prefix = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-`
  const rest = url.startsWith(prefix) ? url.slice(prefix.length) : ''
  if (!/^\d+\//u.test(rest) || rest.replace(/^\d+\//u, '') !== `${folder}/cli_${os}_${cpu}.${extension}`) {
    return undefined
  }
  return version
}

export async function fetchLatestAntigravityVersion(): Promise<string | undefined> {
  const target = antigravityReleaseTarget()
  if (!target) return undefined
  try {
    const response = await fetch(`${MANIFEST_BASE}/${target}.json`, {
      signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
      redirect: 'error',
    })
    if (!response.ok) return undefined
    return parseAntigravityManifest(await response.json())
  } catch {
    return undefined
  }
}

function canonicalComparePath(filePath: string): string {
  const normalized = normalize(filePath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function tryRealPath(filePath: string): string | undefined {
  try { return realpathSync.native(filePath) } catch { return undefined }
}

/** 仅允许官方标准独立安装路径（可写）执行一键 `agy update`，排除包管理器、包装脚本与自定义路径。 */
export function isAntigravityStandardInstallPath(executablePath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const realExecutable = tryRealPath(executablePath)
  if (!realExecutable) return false
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
  const realHome = tryRealPath(home) ?? home
  const candidates: string[] = []
  if (process.platform === 'win32') {
    const localAppData = Object.entries(env).findLast(([key]) => key.toUpperCase() === 'LOCALAPPDATA')?.[1]?.trim()
    const roots = [
      localAppData,
      localAppData ? tryRealPath(localAppData) : undefined,
      join(home, 'AppData', 'Local'),
      join(realHome, 'AppData', 'Local'),
    ].filter((value): value is string => Boolean(value))
    for (const root of roots) candidates.push(join(root, 'agy', 'bin', 'agy.exe'))
  } else {
    candidates.push(join(home, '.local', 'bin', 'agy'), join(realHome, '.local', 'bin', 'agy'))
  }
  const actualKey = canonicalComparePath(realExecutable)
  if (!candidates.some(candidate => canonicalComparePath(candidate) === actualKey)) return false
  try {
    accessSync(realExecutable, constants.W_OK)
    accessSync(dirname(realExecutable), constants.W_OK)
    return true
  } catch {
    return false
  }
}

import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { delimiter, dirname, extname, isAbsolute, join } from 'node:path'
import { DaemonError } from '@main/platform/errors'
import { driverConfigurationKey } from '@main/services/conversation/providers/core/catalog'
import { claudeProvenanceStatPaths, readClaudeBindingMetadata } from '@main/services/conversation/providers/core/model-provenance'

export const comparePath = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path

export function physicalExecutable(file: string): string {
  const unpacked = file.replace(/\.asar(?=[\\/])/i, '.asar.unpacked')
  if (!isAbsolute(unpacked) || !statSync(unpacked).isFile()) throw new Error('Claude native executable is unavailable.')
  accessSync(unpacked, constants.X_OK)
  return realpathSync.native(unpacked)
}

export function claudeConfigurationKey(env: NodeJS.ProcessEnv = process.env, fingerprintKey?: Buffer): string {
  const home = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const files = [
    ...['settings.json', '.credentials.json'].map(file => join(home, file)),
    ...claudeProvenanceStatPaths(env),
  ].map(file => {
    try { const info = statSync(file); return [info.ino, info.size, info.mtimeMs] } catch { return null }
  })
  let resolvedBinary: unknown = null
  try {
    const exe = realpathSync.native(resolveClaudeSdkExecutablePath(env))
    const info = statSync(exe)
    resolvedBinary = [comparePath(exe), info.size, info.mtimeMs]
  } catch { /* unavailable */ }
  return driverConfigurationKey([home, files, env.CLAUDE_EXECUTABLE ?? null, resolvedBinary, env.ANTHROPIC_BASE_URL,
    env.ANTHROPIC_API_KEY, env.CLAUDE_CODE_OAUTH_TOKEN, env.ANTHROPIC_AUTH_TOKEN, env.CLAUDE_CODE_USE_BEDROCK, env.CLAUDE_CODE_USE_VERTEX], fingerprintKey)
}

/**
 * 稳定的 Claude 会话账号/端点绑定指纹：不绑定易变文件 mtime/size、OAuth access_token 刷新或二进制版本。
 */
export function claudeBindingKey(env: NodeJS.ProcessEnv = process.env, fingerprintKey?: Buffer): string {
  const meta = readClaudeBindingMetadata(env)
  return driverConfigurationKey([meta.configHome, meta.baseUrl, meta.useBedrock, meta.useVertex, meta.accountIdentity], fingerprintKey)
}

/**
 * 稳定的 Claude 同存储/同后端续接域标识：不绑定单次 API Key 或账号轮换，
 * 允许同后端切换凭据后优先尝试原生会话恢复；跨官方/代理/Bedrock/Vertex 后端时主动隔离，避免思维签名校验冲突。
 */
export function claudeContinuationKey(env: NodeJS.ProcessEnv = process.env, fingerprintKey?: Buffer): string {
  const meta = readClaudeBindingMetadata(env)
  return driverConfigurationKey(['claude:home', meta.configHome, meta.baseUrl, meta.useBedrock, meta.useVertex], fingerprintKey)
}

export function resolveClaudeSdkExecutablePath(env: NodeJS.ProcessEnv): string {
  const explicit = env.CLAUDE_EXECUTABLE
  const directories = (env.PATH ?? env.Path ?? '').split(delimiter).filter(isAbsolute)
  const nativePackage = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`
  const nativeName = process.platform === 'win32' ? 'claude.exe' : 'claude'
  const candidates = explicit ? [explicit] : directories.flatMap(directory => process.platform === 'win32' ? [
    join(directory, 'claude.exe'),
    join(directory, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    join(directory, '..', 'Packages', 'Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe', 'claude.exe'),
  ] : [join(directory, 'claude')])
  if (!explicit) {
    if (process.resourcesPath) candidates.push(join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', nativePackage, nativeName))
    try { candidates.push(join(dirname(createRequire(__filename).resolve(`${nativePackage}/package.json`)), nativeName)) } catch { }
  }
  for (const candidate of candidates) {
    if (!isAbsolute(candidate) || (process.platform === 'win32' && extname(candidate).toLowerCase() !== '.exe')) continue
    try { return physicalExecutable(candidate) } catch { continue }
  }
  throw new DaemonError('E_UNAVAILABLE', '没有找到已配置的 Claude CLI 原生可执行文件。')
}

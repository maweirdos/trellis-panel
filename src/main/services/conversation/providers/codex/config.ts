import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { resolveNodeRuntime } from '@main/platform/managed-node'
import { driverConfigurationKey } from '@main/services/conversation/providers/core/catalog'
import { codexProvenanceStatPaths, readCodexBindingMetadata } from '@main/services/conversation/providers/core/model-provenance'

function resolveCodexBinaryStamp(environment: NodeJS.ProcessEnv): unknown {
  const executable = environment.CODEX_EXECUTABLE
  if (executable && isAbsolute(executable)) {
    try {
      const info = statSync(executable)
      return [realpathSync.native(executable).toLowerCase(), info.size, info.mtimeMs]
    } catch { /* fall through */ }
  }
  const directories = (environment.PATH ?? environment.Path ?? '').split(delimiter).filter(isAbsolute)
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd'] : ['']
  for (const directory of directories) {
    for (const suffix of suffixes) {
      const candidate = join(directory, `codex${suffix}`)
      try { accessSync(candidate, constants.X_OK) } catch { continue }
      const target = suffix === '.cmd' ? join(directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js') : candidate
      try {
        const info = statSync(target)
        return [realpathSync.native(target).toLowerCase(), info.size, info.mtimeMs]
      } catch { continue }
    }
  }
  return null
}

export function hasCodexInstallation(environment: NodeJS.ProcessEnv): boolean {
  return resolveCodexBinaryStamp(environment) !== null
}

export function codexConfigurationKey(environment: NodeJS.ProcessEnv = process.env, fingerprintKey?: Buffer): string {
  const home = environment.CODEX_HOME || join(homedir(), '.codex')
  const artifacts = [
    ...['config.toml', 'auth.json'].map(file => join(home, file)),
    ...codexProvenanceStatPaths(environment),
  ].map(file => {
    try {
      const info = statSync(file)
      return [info.ino, info.mtimeMs, info.size]
    } catch { return null }
  })
  return driverConfigurationKey([home, artifacts, environment.CODEX_EXECUTABLE ?? null, resolveCodexBinaryStamp(environment),
    environment.OPENAI_BASE_URL, environment.OPENAI_API_KEY, environment.CODEX_API_KEY], fingerprintKey)
}

/**
 * 稳定的会话账号/端点绑定指纹：仅覆盖配置目录、当前 provider/base_url 与稳定账号标识，
 * 不包含易变文件 mtime/size、OAuth access_token 刷新或 CC Switch 目录缓存变动。
 */
export function codexBindingKey(environment: NodeJS.ProcessEnv = process.env, fingerprintKey?: Buffer): string {
  const meta = readCodexBindingMetadata(environment)
  return driverConfigurationKey([meta.configHome, meta.activeProvider, meta.activeBaseUrl, meta.authMode, meta.accountIdentity], fingerprintKey)
}

/**
 * 原生会话续接域标识：仅覆盖 CODEX_HOME 与当前生效的 model_provider。
 * 同一 CODEX_HOME + 同一 model_provider 下切换账号、API Key 或中转地址时允许直接尝试原生 thread/resume；
 * 切换不同 model_provider 时因 Codex rollout 固定记录原 provider，不复用旧原生线程而改走新线程 + 结构化历史注入。
 */
export function codexContinuationKey(environment: NodeJS.ProcessEnv = process.env, fingerprintKey?: Buffer): string {
  const meta = readCodexBindingMetadata(environment)
  return driverConfigurationKey(['codex:home', meta.configHome, meta.activeProvider ?? 'openai'], fingerprintKey)
}

/**
 * Windows npm shims are `.cmd`/`.ps1`; a bare `codex` cannot be spawned without a shell.
 * Resolve the real Node entry so the daemon never relies on shell argument parsing.
 */
export const resolveCodexCommand = async (environment: NodeJS.ProcessEnv = process.env): Promise<{ readonly command: string; readonly args: readonly string[] }> => {
  const executable = environment.CODEX_EXECUTABLE
  if (executable && isAbsolute(executable)) {
    try { accessSync(executable, constants.X_OK); return { command: executable, args: ['app-server'] } } catch { /* fall through to PATH */ }
  }
  const directories = (environment.PATH ?? environment.Path ?? '').split(delimiter).filter(isAbsolute)
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd'] : ['']
  for (const directory of directories) {
    for (const suffix of suffixes) {
      const candidate = join(directory, `codex${suffix}`)
      try { accessSync(candidate, constants.X_OK) } catch { continue }
      if (suffix !== '.cmd') return { command: candidate, args: ['app-server'] }
      const script = join(directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
      try { accessSync(script, constants.R_OK) } catch { continue }
      const pathNode = directories.map(path => join(path, 'node.exe')).find(path => {
        try { accessSync(path, constants.X_OK); return true } catch { return false }
      })
      const node = await resolveNodeRuntime({ resourcesPath: process.resourcesPath, pathNode })
      return { command: node.path, args: [script, 'app-server'] }
    }
  }
  throw new Error('Codex executable was not found. Install the Codex CLI or set CODEX_EXECUTABLE to its absolute path.')
}

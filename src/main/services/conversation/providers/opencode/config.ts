import { fileStamp } from '@main/services/acp/builtin-executables'
import { resolveOpenCodeExecutable } from '@main/services/acp/opencode-executable'
import { driverConfigurationKey } from '@main/services/conversation/providers/core/catalog'
import { settingsPersistence } from '@main/services/store-port'

export function openCodeExecutable(env: NodeJS.ProcessEnv): string | undefined {
  return resolveOpenCodeExecutable(settingsPersistence()?.read().acp?.nativePaths?.opencode, env)?.path
}

export function openCodeConfigurationKey(env: NodeJS.ProcessEnv = process.env, fingerprintKey?: Buffer): string {
  const command = env.CRUX_OPENCODE_SERVER_URL ? undefined : openCodeExecutable(env)
  return driverConfigurationKey([command && fileStamp(command), env.CRUX_OPENCODE_SERVER_URL, env.OPENCODE_PASSWORD, env.OPENCODE_SERVER_PASSWORD,
    env.OPENCODE_EXECUTABLE, env.PATH ?? env.Path, env.OPENCODE_CONFIG, env.OPENCODE_CONFIG_DIR, env.OPENCODE_CONFIG_CONTENT], fingerprintKey)
}

export function openCodeBindingKey(env: NodeJS.ProcessEnv = process.env, fingerprintKey?: Buffer): string {
  const normalizePath = (value: string | undefined): string | null => {
    const trimmed = value?.trim()
    if (!trimmed) return null
    return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
  }
  return driverConfigurationKey([
    env.CRUX_OPENCODE_SERVER_URL?.trim().replace(/\/+$/, '') || null,
    normalizePath(env.OPENCODE_CONFIG_DIR),
    normalizePath(env.OPENCODE_CONFIG),
  ], fingerprintKey)
}

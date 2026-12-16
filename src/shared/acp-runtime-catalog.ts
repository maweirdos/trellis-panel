export const OPENCODE_V2_PACKAGE = '@opencode/cli'
export const OPENCODE_V2_VERSION = '2.3.2'

export const BUILTINS = {
  codex: { name: 'Codex', packageName: '@agentclientprotocol/codex-acp', version: '2.9.0', bin: 'codex-acp' },
  claude: { name: 'Claude Code', packageName: '@agentclientprotocol/claude-agent-acp', version: '0.109.1', bin: 'claude-agent-acp' },
} as const
export const MANAGED_ADAPTERS = {
  ...BUILTINS,
  zcode: { name: 'ZCode 社区适配器', packageName: 'zcode-acp-server', version: '0.116.5', bin: 'zcode-acp-server' },
} as const
export type ManagedAdapterId = keyof typeof MANAGED_ADAPTERS
const DIRECT_VERSIONS = [1, 2] as const
export const ACP_PRESETS = {
  gemini: {
    name: 'Gemini CLI', commandName: 'gemini', launchArgs: ['--acp', '--approval-mode', 'default'],
    allowedVersions: DIRECT_VERSIONS, npmPackage: '@google/gemini-cli', version: undefined,
    installHint: 'npm install -g @google/gemini-cli', missingHint: '未找到 Gemini CLI，请安装后重新探测或指定程序路径',
  },
  'pi-acp': {
    name: 'Pi ACP', commandName: 'pi-acp', launchArgs: [], allowedVersions: DIRECT_VERSIONS,
    npmPackage: 'pi-acp', version: undefined,
    dependency: { commandName: 'pi', npmPackage: '@earendil-works/pi-coding-agent' },
    installHint: 'npm install -g pi-acp @earendil-works/pi-coding-agent', missingHint: '未找到 pi-acp，使用 Pi ACP 需要社区适配器和独立 Pi CLI',
  },
  dsh: {
    name: 'DeepSeek DSH', commandName: 'dsh', launchArgs: ['--profile', 'acp'], allowedVersions: DIRECT_VERSIONS,
    npmPackage: '@deepseek-ai/dsh', version: undefined,
    installHint: 'npm install -g @deepseek-ai/dsh', missingHint: '未找到 dsh，请安装 DeepSeek DSH 后重新探测或指定程序路径',
  },
  zcode: {
    name: 'ZCode', commandName: 'zcode', launchArgs: ['--experimental-strip-types'],
    allowedVersions: DIRECT_VERSIONS, adapter: 'zcode-acp',
  },
} as const
export type AcpPresetId = keyof typeof ACP_PRESETS
export function isAcpPresetId(id: string): id is AcpPresetId {
  return Object.hasOwn(ACP_PRESETS, id)
}
export const BUNDLED = { zcode: ACP_PRESETS.zcode } as const
export const NATIVES = {
  opencode: { name: 'OpenCode', commandName: 'opencode', launchArgs: ['serve'], npmPackage: OPENCODE_V2_PACKAGE, version: OPENCODE_V2_VERSION, installHint: `npm install -g ${OPENCODE_V2_PACKAGE}@${OPENCODE_V2_VERSION}`, missingHint: '未找到可用的 OpenCode CLI，请安装或指定 OpenCode 2.x 可执行文件' },
  dsh: ACP_PRESETS.dsh,
  gemini: ACP_PRESETS.gemini,
  'pi-acp': ACP_PRESETS['pi-acp'],
} as const
export const CLI_UPDATE_TARGETS = {
  'codex-cli': {
    runtimeId: 'codex',
    name: 'Codex',
    commandName: 'codex',
    npmPackage: '@openai/codex',
    brand: 'codex',
    envOverrideKey: 'CODEX_EXECUTABLE',
  },
  'claude-cli': {
    runtimeId: 'claude',
    name: 'Claude Code',
    commandName: 'claude',
    npmPackage: '@anthropic-ai/claude-code',
    brand: 'claude-code',
    envOverrideKey: 'CLAUDE_EXECUTABLE',
  },
} as const
export type CliUpdateTargetId = keyof typeof CLI_UPDATE_TARGETS
export function isCliUpdateTargetId(id: string): id is CliUpdateTargetId {
  return Object.hasOwn(CLI_UPDATE_TARGETS, id)
}
export type BuiltinId = keyof typeof BUILTINS
export type NativeId = keyof typeof NATIVES
export type BundledId = keyof typeof BUNDLED
export const RESERVED_RUNTIME_IDS = new Set<string>(
  [...Object.keys(BUILTINS), ...Object.keys(NATIVES), ...Object.keys(BUNDLED), 'pi'].map(id => id.toLowerCase()),
)

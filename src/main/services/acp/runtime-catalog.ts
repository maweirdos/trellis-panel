import { OPENCODE_V2_PACKAGE, OPENCODE_V2_VERSION } from './native-releases'

export const BUILTINS = {
  codex: { name: 'Codex', packageName: '@agentclientprotocol/codex-acp', version: '2.9.0', bin: 'codex-acp' },
  claude: { name: 'Claude Code', packageName: '@agentclientprotocol/claude-agent-acp', version: '0.109.1', bin: 'claude-agent-acp' },
} as const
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
  opencode: { name: 'OpenCode', commandName: 'opencode', launchArgs: ['acp'], npmPackage: OPENCODE_V2_PACKAGE, version: OPENCODE_V2_VERSION, installHint: 'OpenCode 2.3.2 不支持 ACP v2，不能作为 ACP provider 安装', missingHint: '未找到 opencode；OpenCode 2.3.2 的 ACP server 不支持 ACP v2' },
  dsh: ACP_PRESETS.dsh,
  gemini: ACP_PRESETS.gemini,
  'pi-acp': ACP_PRESETS['pi-acp'],
} as const
export type BuiltinId = keyof typeof BUILTINS
export type NativeId = keyof typeof NATIVES
export type BundledId = keyof typeof BUNDLED
export const RESERVED_RUNTIME_IDS = new Set<string>(
  [...Object.keys(BUILTINS), ...Object.keys(NATIVES), ...Object.keys(BUNDLED), 'pi'].map(id => id.toLowerCase()),
)

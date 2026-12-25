import { getToolBrand, type ToolBrandId } from '@shared/tool-brands'
import type { CustomRuntimeConfig } from './collaboration-platform-store'

export type BrandedRuntime = CustomRuntimeConfig & { brandId?: ToolBrandId }

interface RuntimePreset {
  id: ToolBrandId
  name: string
  command: string
  args: string
  base: CustomRuntimeConfig['base']
}

export const runtimePresets: readonly RuntimePreset[] = [
  { id: 'gemini-cli', name: 'Gemini CLI', base: 'acp', command: 'gemini', args: '--acp\n--approval-mode\ndefault' },
  { id: 'opencode', name: 'OpenCode', base: 'acp', command: 'opencode', args: 'acp' },
  { id: 'qwen-code', name: 'Qwen Code', base: 'acp', command: 'qwen', args: '--acp' },
  { id: 'cursor', name: 'Cursor CLI', base: 'custom', command: 'cursor-agent', args: '' },
  { id: 'github-copilot', name: 'GitHub Copilot', base: 'custom', command: 'copilot', args: '' },
  { id: 'kimi-code', name: 'Kimi Code', base: 'custom', command: 'kimi', args: '' },
  { id: 'ollama', name: 'Ollama', base: 'custom', command: 'ollama', args: 'run' },
  { id: 'aider', name: 'Aider', base: 'custom', command: 'aider', args: '' },
  { id: 'goose', name: 'Goose', base: 'custom', command: 'goose', args: '' },
  { id: 'amp', name: 'Amp', base: 'custom', command: 'amp', args: '' },
  { id: 'factory-droid', name: 'Factory Droid', base: 'custom', command: 'droid', args: '' },
  { id: 'kiro', name: 'Kiro CLI', base: 'custom', command: 'kiro-cli', args: '' }
]

export function customRuntimeBrand(runtime: BrandedRuntime): ToolBrandId | undefined {
  if (runtime.brandId) return getToolBrand(runtime.brandId)?.id
  const preset = runtimePresets.find(item => item.command === runtime.command && item.base === runtime.base)
  if (!preset) return undefined
  const legacyName = preset.id === 'opencode' ? 'OpenCode CLI' : preset.id === 'ollama' ? 'Ollama 本地' : preset.name
  return runtime.displayName === legacyName ? preset.id : undefined
}

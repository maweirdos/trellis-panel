import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { PlatformProfile } from '../../shared/types'

// Catalog order is the Studio display order.
const PLATFORM_CATALOG = {
  claude: {
    name: 'Claude Code', marker: '.claude', installFlag: '—（基础平台）',
    capabilities: ['commands', 'agents', 'skills', 'hooks', 'workflows'],
    dirs: ['.claude'], invocationHint: '/trellis:{name}'
  },
  cursor: {
    name: 'Cursor', marker: '.cursor', installFlag: '--cursor',
    capabilities: ['commands', 'agents', 'skills', 'hooks', 'workflows'],
    dirs: ['.cursor'], invocationHint: '/trellis-{name}'
  },
  opencode: {
    name: 'OpenCode', marker: '.opencode', installFlag: '--opencode',
    capabilities: ['commands', 'agents', 'skills', 'hooks', 'workflows'],
    dirs: ['.opencode'], invocationHint: '/trellis:{name}'
  },
  codex: {
    name: 'Codex', marker: '.codex', installFlag: '--codex',
    capabilities: ['agents', 'skills', 'hooks', 'workflows'],
    dirs: ['.codex', '.agents'], invocationHint: '/trellis-{name}（skills）'
  },
  gemini: {
    name: 'Gemini CLI', marker: '.gemini', installFlag: '--gemini',
    capabilities: ['commands', 'agents', 'skills', 'hooks'],
    dirs: ['.gemini'], invocationHint: '/trellis:{name}'
  },
  copilot: {
    name: 'GitHub Copilot', marker: '.github/copilot-instructions.md', installFlag: '--copilot',
    capabilities: ['commands', 'agents', 'skills', 'hooks'],
    dirs: ['.github'], invocationHint: 'prompt 文件选择器'
  },
  kiro: {
    name: 'Kiro', marker: '.kiro', installFlag: '--kiro',
    capabilities: ['agents', 'skills'],
    dirs: ['.kiro'], invocationHint: '@trellis:{name}'
  },
  qoder: {
    name: 'Qoder', marker: '.qoder', installFlag: '--qoder',
    capabilities: ['commands', 'skills', 'agents'],
    dirs: ['.qoder'], invocationHint: '/trellis-{name}（CLI）'
  },
  codebuddy: {
    name: 'CodeBuddy', marker: '.codebuddy', installFlag: '--codebuddy',
    capabilities: ['commands', 'agents', 'skills', 'hooks'],
    dirs: ['.codebuddy'], invocationHint: '/trellis:{name}'
  },
  droid: {
    name: 'Factory Droid', marker: '.factory', installFlag: '--droid',
    capabilities: ['commands', 'agents', 'skills', 'hooks'],
    dirs: ['.factory'], invocationHint: '/trellis:{name}'
  },
  pi: {
    name: 'Pi Agent', marker: '.pi', installFlag: '--pi',
    capabilities: ['commands', 'agents', 'hooks'],
    dirs: ['.pi'], invocationHint: '/trellis-{name}'
  },
  omp: {
    name: 'Oh My Pi', marker: '.omp', installFlag: '--omp',
    capabilities: ['agents', 'skills'],
    dirs: ['.omp'], invocationHint: '@trellis:{name}'
  },
  kilo: {
    name: 'Kilo', marker: '.kilocode', installFlag: '--kilo',
    capabilities: ['workflows', 'skills'],
    dirs: ['.kilocode'], invocationHint: '/{name}.md'
  },
  antigravity: {
    name: 'Antigravity', marker: '.agent', installFlag: '--antigravity',
    capabilities: ['workflows', 'skills'],
    dirs: ['.agent'], invocationHint: 'workflow 目录'
  },
  devin: {
    name: 'Devin', marker: '.devin', installFlag: '--devin',
    capabilities: ['workflows', 'skills'],
    dirs: ['.devin'], invocationHint: '/trellis-{name}'
  },
  zcode: {
    name: 'ZCode', marker: '.zcode', installFlag: '--zcode',
    capabilities: ['skills'],
    dirs: ['.zcode'], invocationHint: 'skill 匹配'
  },
  trae: {
    name: 'Trae', marker: '.trae', installFlag: '--trae',
    capabilities: ['skills'],
    dirs: ['.trae'], invocationHint: 'skill 匹配'
  },
  grok: {
    name: 'Grok Build', marker: '.grok', installFlag: '--grok',
    capabilities: ['skills'],
    dirs: ['.grok'], invocationHint: 'skill 匹配'
  },
  kimi: {
    name: 'Kimi Code', marker: '.kimi', installFlag: '--kimi',
    capabilities: ['skills'],
    dirs: ['.kimi'], invocationHint: 'skill 匹配'
  },
  snow: {
    name: 'Snow CLI', marker: '.snow', installFlag: '--snow',
    capabilities: ['skills'],
    dirs: ['.snow'], invocationHint: 'skill 匹配'
  },
  reasonix: {
    name: 'Reasonix', marker: '.reasonix', installFlag: '--reasonix',
    capabilities: ['skills'],
    dirs: ['.reasonix'], invocationHint: 'skill 匹配'
  },
  windsurf: {
    name: 'Windsurf（已弃用）', marker: '.windsurf', installFlag: '--windsurf',
    capabilities: ['skills'],
    dirs: ['.windsurf'], invocationHint: '—'
  }
} satisfies Record<string, Omit<PlatformProfile, 'id'>>

export const STUDIO_PLATFORMS: PlatformProfile[] = Object.entries(PLATFORM_CATALOG)
  .map(([id, profile]) => ({ id, ...profile }))

function projectMarker(
  id: keyof typeof PLATFORM_CATALOG,
  overrides: { name?: string; marker?: string } = {}
): Pick<PlatformProfile, 'id' | 'name' | 'marker'> {
  const { name, marker } = PLATFORM_CATALOG[id]
  return { id, name, marker, ...overrides }
}

// Project chips keep their own order, short labels and legacy marker paths.
export const PROJECT_PLATFORM_MARKERS = [
  projectMarker('claude'),
  projectMarker('cursor'),
  projectMarker('opencode'),
  projectMarker('codex'),
  projectMarker('gemini'),
  projectMarker('copilot', { name: 'Copilot' }),
  projectMarker('trae'),
  projectMarker('qoder'),
  projectMarker('codebuddy'),
  projectMarker('kiro'),
  projectMarker('kilo', { marker: '.kilo' }),
  projectMarker('devin'),
  projectMarker('droid'),
  projectMarker('zcode'),
  projectMarker('grok', { name: 'Grok' }),
  projectMarker('kimi', { name: 'Kimi' }),
  projectMarker('snow', { name: 'Snow' }),
  projectMarker('reasonix'),
  projectMarker('antigravity', { marker: '.antigravity' }),
  projectMarker('pi', { name: 'Pi' }),
  projectMarker('windsurf', { name: 'Windsurf' })
]

export function hasPlatformMarker(root: string, marker: string): boolean {
  return existsSync(join(root, marker))
}

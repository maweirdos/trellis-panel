export type IdentityTone = 'indigo' | 'emerald' | 'purple' | 'orange' | 'pink'
export type SemanticTone = IdentityTone | 'crimson' | 'yellow' | 'grey'

const TONES: readonly IdentityTone[] = ['emerald', 'indigo', 'purple', 'orange', 'pink']

/** 按实体名称生成稳定的低饱和语义识别色（复用 my-tokens.css 的 --my-label-* 双主题令牌）。 */
export function identityTone(seed: string): IdentityTone {
  let hash = 0
  const normalized = seed.trim().toLowerCase()
  for (let i = 0; i < normalized.length; i++) {
    hash = ((hash << 5) - hash + normalized.charCodeAt(i)) | 0
  }
  return TONES[Math.abs(hash) % TONES.length]
}

/** 组织单字符徽标：统一取首字符（英文字母自动大写），保证全应用一致且干净。 */
export function orgMonogram(name: string, fallback = 'O'): string {
  const trimmed = name.trim()
  if (!trimmed) return fallback
  const first = Array.from(trimmed)[0] ?? fallback
  return /^[a-z]$/.test(first) ? first.toUpperCase() : first
}

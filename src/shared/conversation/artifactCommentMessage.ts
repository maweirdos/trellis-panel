export interface ArtifactCommentMessageItem {
  readonly id: string
  readonly index: number
  readonly label: string
  readonly text: string
}

const META_OPEN = '[[CRUX_ARTIFACT_COMMENTS_META]]'
const META_CLOSE = '[[/CRUX_ARTIFACT_COMMENTS_META]]'

const META_BLOCK_RE = /(?:^|\n)(?:>\s*)?\[\[CRUX_ARTIFACT_COMMENTS_META\]\][\s\S]*?\[\[\/CRUX_ARTIFACT_COMMENTS_META\]\][^\n]*/gu
const LEGACY_HEADER_RE = /^(>\s*)?以下是我对产物「([^」]+)」[（(]open-artifact:\/\/[^\s）)]+[）)]的\s*\d+\s*条画布原生批注[^\n]*$/gmu
const LEGACY_ITEM_RE = /^(>\s*)?(\d+)\.\s*\[([^\]]+)\][（(]批注\s*ID:\s*[^）)]+[）)]\s*(.+)$/gmu
const HTML_TAG_TOKEN_RE = /^(?:div|span|a|p|button|h[1-6]|section|article|header|footer|nav|aside|main|form|ul|ol|li|img|svg|input|textarea|label|table|tr|td|th)(?:[.#][^\s]+)?$/i

/**
 * Turn technical editor anchor strings like `我的任务 > span "高优先级"` into
 * concise human-readable labels like `高优先级`.
 */
export function humanizeArtifactAnchorLabel(rawLabel: string): string {
  const cleaned = rawLabel.replace(/\s+/g, ' ').trim()
  if (!cleaned) return '画布区域'

  const quoted = /["“「]([^"”」]{1,48})["”」]/.exec(cleaned)
  if (quoted && quoted[1]?.trim()) {
    return quoted[1].trim()
  }

  const parts = cleaned
    .split(/\s*>\s*/)
    .map((segment) => segment.replace(/^(?:div|span|a|p|button|h[1-6]|section|article|header|footer|nav|aside|main|form|ul|ol|li|img|svg|input|textarea|label)\s+/i, '').trim())
    .filter((segment) => segment && !HTML_TAG_TOKEN_RE.test(segment))

  if (parts.length > 0) {
    return parts[parts.length - 1].slice(0, 48)
  }
  return cleaned.slice(0, 48)
}

export function buildArtifactCommentsReference(input: {
  readonly surfaceId: string
  readonly title: string
  readonly url: string
  readonly items: readonly ArtifactCommentMessageItem[]
}): { readonly id: string; readonly label: string; readonly text: string } {
  const cleanTitle = input.title.trim()
  const label = cleanTitle
    ? `${input.items.length} 条画布批注 · ${cleanTitle}`
    : `${input.items.length} 条画布批注`

  const readableLines = input.items.map((item) => {
    const anchor = humanizeArtifactAnchorLabel(item.label)
    return `${item.index}. ${anchor}：${item.text}`
  })

  const metaLines = [
    META_OPEN,
    `artifact: ${cleanTitle || '未命名产物'} (${input.url})`,
    'instruction: 请按以下画布原生批注逐条调整，完成后通过 ArtifactComments 回复并标记为已解决。',
    'items:',
    ...input.items.map((item) => `- id=${item.id} | anchor=${item.label} | comment=${item.text}`),
    META_CLOSE,
  ]

  return {
    id: `artifact-annotations:${input.surfaceId}`,
    label,
    text: [...readableLines, ...metaLines].join('\n'),
  }
}

/**
 * Strip internal artifact comment protocol metadata from user-visible message text
 * and tooltips, while keeping full metadata intact in what was sent to the model.
 * Also sanitizes previously sent legacy comment messages for consistent history display.
 */
export function formatArtifactCommentsTextForDisplay(raw: string): string {
  if (!raw) return raw
  const hasNewMeta = raw.includes(META_OPEN)
  const hasLegacyMeta = raw.includes('open-artifact://') && raw.includes('画布原生批注')
  if (!hasNewMeta && !hasLegacyMeta) return raw

  let next = raw
  if (hasNewMeta) {
    next = next.replace(META_BLOCK_RE, '')
  }

  if (hasLegacyMeta) {
    let legacyTitle = ''
    next = next.replace(LEGACY_HEADER_RE, (_match, _quotePrefix, title: string) => {
      legacyTitle = title.trim()
      return ''
    })
    next = next.replace(LEGACY_ITEM_RE, (_match, quotePrefix = '', num: string, anchor: string, comment: string) => {
      return `${quotePrefix}${num}. ${humanizeArtifactAnchorLabel(anchor)}：${comment.trim()}`
    })
    if (legacyTitle) {
      next = next.replace(/^(\d+\s*条画布批注)(?!\s*·)/mu, `$1 · ${legacyTitle}`)
    }
  }

  return next
    .replace(/\n(?:>\s*\n)+/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

import { getResolvedOrResolveTheme, registerCustomTheme } from '@pierre/diffs'

export const READABLE_DIFF_THEME = 'crux-light'
export const READABLE_CODE_DARK_THEME = 'crux-dark'

const DARKER_SYNTAX_COLORS = new Set(['#1ca1c7', '#636363', '#1a85d4'])
const DELETED_LINE_LUMINANCE = 0.69

function channelLuminance(channel: number): number {
  const value = channel / 255
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

const MIDNIGHT_PANEL_LUMINANCE = 0.021

function syntaxContrast(channels: readonly number[], dark: boolean): number {
  const [red, green, blue] = channels.map(channelLuminance)
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue
  return dark ? (luminance + 0.05) / (MIDNIGHT_PANEL_LUMINANCE + 0.05)
    : (DELETED_LINE_LUMINANCE + 0.05) / (luminance + 0.05)
}

function readableSyntaxColor(color: string, dark: boolean): string {
  const match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color)
  if (!match) return color
  const rgbHex = match[1]
  const minContrast = !dark && DARKER_SYNTAX_COLORS.has(color.toLowerCase()) ? 6 : 4.5
  let channels = [0, 2, 4].map(offset => Number.parseInt(rgbHex.slice(offset, offset + 2), 16))
  if (syntaxContrast(channels, dark) >= minContrast) return color
  while (syntaxContrast(channels, dark) < minContrast) {
    channels = channels.map(channel => dark ? Math.ceil(channel + (255 - channel) * 0.04) : Math.floor(channel * 0.96))
  }
  return `#${channels.map(channel => channel.toString(16).padStart(2, '0')).join('')}${match[2] ?? ''}`
}

async function readableTheme(dark: boolean) {
  const { textmate } = await getResolvedOrResolveTheme(dark ? 'pierre-dark' : 'pierre-light', 'shiki-js')
  if (!textmate) throw new Error('Pierre requires a TextMate theme for Shiki')
  return {
    ...textmate,
    name: dark ? READABLE_CODE_DARK_THEME : READABLE_DIFF_THEME,
    settings: textmate.settings.map(rule => {
      const { foreground } = rule.settings
      return foreground ? { ...rule, settings: { ...rule.settings, foreground: readableSyntaxColor(foreground, dark) } } : rule
    }),
  }
}

registerCustomTheme(READABLE_DIFF_THEME, () => readableTheme(false))
registerCustomTheme(READABLE_CODE_DARK_THEME, () => readableTheme(true))

/**
 * Bridges Crux CSS design tokens (`--my-term-*` in `my-tokens.css`) to xterm.js
 * `ITheme`, search decoration colors, and density-calibrated typography.
 *
 * Chromium 130+ returns `oklab(...)` / `color(srgb ...)` for `color-mix(in oklab, ...)`,
 * and xterm.js `css.toColor()` rejects translucent non-rgb formats. Normalizing every
 * resolved token through a 1x1 Canvas2D probe yields canonical `#rrggbb` / `rgba(...)`
 * values that both DOM and WebGL renderers parse identically without fallback glitches.
 */

export interface ResolvedTerminalTheme {
  readonly background: string
  readonly foreground: string
  readonly cursor: string
  readonly cursorAccent: string
  readonly selectionBackground: string
  readonly selectionInactiveBackground: string
  readonly overviewRulerBorder: string
  readonly scrollbarSliderBackground: string
  readonly scrollbarSliderHoverBackground: string
  readonly scrollbarSliderActiveBackground: string
  readonly black: string
  readonly red: string
  readonly green: string
  readonly yellow: string
  readonly blue: string
  readonly magenta: string
  readonly cyan: string
  readonly white: string
  readonly brightBlack: string
  readonly brightRed: string
  readonly brightGreen: string
  readonly brightYellow: string
  readonly brightBlue: string
  readonly brightMagenta: string
  readonly brightCyan: string
  readonly brightWhite: string
}

export interface ResolvedSearchDecorations {
  readonly matchBackground: string
  readonly matchBorder: string
  readonly matchOverviewRuler: string
  readonly activeMatchBackground: string
  readonly activeMatchBorder: string
  readonly activeMatchColorOverviewRuler: string
}

export interface ResolvedTerminalTypography {
  readonly fontFamily: string
  readonly fontSize: number
  readonly lineHeight: number
  readonly fontWeight: '400'
  readonly fontWeightBold: '600'
  readonly letterSpacing: 0
}

export interface ResolvedTerminalAppearance {
  readonly theme: ResolvedTerminalTheme
  readonly search: ResolvedSearchDecorations
  readonly typography: ResolvedTerminalTypography
}

const DEFAULT_FALLBACK_FONT = "'Cascadia Mono', Consolas, 'SFMono-Regular', Menlo, 'Microsoft YaHei UI', 'PingFang SC', monospace"

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function toHexByte(channel: number): string {
  return Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, '0')
}

function createColorResolver(rootEl: HTMLElement): { resolve: (token: string, fallback: string) => string; dispose: () => void } {
  const probe = document.createElement('span')
  probe.setAttribute('aria-hidden', 'true')
  probe.style.position = 'fixed'
  probe.style.top = '-9999px'
  probe.style.left = '-9999px'
  probe.style.width = '0'
  probe.style.height = '0'
  probe.style.visibility = 'hidden'
  probe.style.pointerEvents = 'none'
  rootEl.appendChild(probe)

  let ctx: CanvasRenderingContext2D | null = null
  try {
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    ctx = canvas.getContext('2d', { willReadFrequently: true })
  } catch {
    ctx = null
  }

  const normalizeCssColor = (cssColor: string, fallback: string): string => {
    if (!cssColor) return fallback
    if (/^#[\da-f]{6}$/iu.test(cssColor) || /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|\d?\.\d+)\s*)?\)$/u.test(cssColor)) {
      return cssColor
    }
    if (!ctx) return fallback
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillStyle = '#000000'
    ctx.fillStyle = cssColor
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
    if (a === 255) {
      return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`
    }
    const alpha = Number((a / 255).toFixed(3))
    return `rgba(${r}, ${g}, ${b}, ${alpha})`
  }

  const resolve = (token: string, fallback: string): string => {
    probe.style.color = ''
    probe.style.color = `var(${token})`
    const computed = window.getComputedStyle(probe).color.trim()
    return normalizeCssColor(computed, fallback)
  }

  return {
    resolve,
    dispose: () => {
      probe.remove()
    },
  }
}

export function findThemeRoot(node?: HTMLElement | null): HTMLElement {
  return node?.closest<HTMLElement>('.my-root')
    ?? document.querySelector<HTMLElement>('.my-root')
    ?? document.documentElement
}

export function resolveTerminalTypography(rootEl: HTMLElement): ResolvedTerminalTypography {
  const styles = window.getComputedStyle(rootEl)
  const rawFamily = styles.getPropertyValue('--my-term-font-family').trim()
  const rawLineHeight = Number.parseFloat(styles.getPropertyValue('--my-term-line-height').trim())

  const probe = document.createElement('span')
  probe.setAttribute('aria-hidden', 'true')
  probe.style.position = 'fixed'
  probe.style.top = '-9999px'
  probe.style.visibility = 'hidden'
  probe.style.pointerEvents = 'none'
  probe.style.fontSize = 'var(--my-term-font-size)'
  rootEl.appendChild(probe)
  const computedFontSize = Number.parseFloat(window.getComputedStyle(probe).fontSize)
  probe.remove()

  return {
    fontFamily: rawFamily || DEFAULT_FALLBACK_FONT,
    fontSize: Math.round(clampNumber(computedFontSize, 11, 18, 13)),
    lineHeight: clampNumber(rawLineHeight, 1.2, 1.65, 1.4),
    fontWeight: '400',
    fontWeightBold: '600',
    letterSpacing: 0,
  }
}

export function resolveTerminalAppearance(rootEl: HTMLElement): ResolvedTerminalAppearance {
  const { resolve, dispose } = createColorResolver(rootEl)
  try {
    const background = resolve('--my-term-bg', '#1b1b1f')
    const foreground = resolve('--my-term-fg', '#ececec')
    const theme: ResolvedTerminalTheme = {
      background,
      foreground,
      cursor: resolve('--my-term-cursor', foreground),
      cursorAccent: resolve('--my-term-cursor-accent', background),
      selectionBackground: resolve('--my-term-selection-bg', 'rgba(255, 255, 255, 0.18)'),
      selectionInactiveBackground: resolve('--my-term-selection-inactive-bg', 'rgba(255, 255, 255, 0.1)'),
      overviewRulerBorder: 'rgba(0, 0, 0, 0)',
      scrollbarSliderBackground: resolve('--my-term-scrollbar', 'rgba(255, 255, 255, 0.20)'),
      scrollbarSliderHoverBackground: resolve('--my-term-scrollbar-hover', 'rgba(255, 255, 255, 0.34)'),
      scrollbarSliderActiveBackground: resolve('--my-term-scrollbar-active', 'rgba(255, 255, 255, 0.46)'),
      black: resolve('--my-term-ansi-0', 'rgb(39, 39, 44)'),
      red: resolve('--my-term-ansi-1', 'rgb(234, 131, 122)'),
      green: resolve('--my-term-ansi-2', 'rgb(99, 199, 128)'),
      yellow: resolve('--my-term-ansi-3', 'rgb(232, 162, 74)'),
      blue: resolve('--my-term-ansi-4', 'rgb(126, 181, 247)'),
      magenta: resolve('--my-term-ansi-5', 'rgb(198, 186, 242)'),
      cyan: resolve('--my-term-ansi-6', 'rgb(94, 234, 212)'),
      white: resolve('--my-term-ansi-7', 'rgb(223, 223, 223)'),
      brightBlack: resolve('--my-term-ansi-8', 'rgb(135, 135, 135)'),
      brightRed: resolve('--my-term-ansi-9', 'rgb(252, 165, 165)'),
      brightGreen: resolve('--my-term-ansi-10', 'rgb(110, 231, 183)'),
      brightYellow: resolve('--my-term-ansi-11', 'rgb(251, 191, 36)'),
      brightBlue: resolve('--my-term-ansi-12', 'rgb(190, 219, 255)'),
      brightMagenta: resolve('--my-term-ansi-13', 'rgb(165, 160, 255)'),
      brightCyan: resolve('--my-term-ansi-14', 'rgb(125, 211, 252)'),
      brightWhite: resolve('--my-term-ansi-15', 'rgb(244, 244, 244)'),
    }

    const search: ResolvedSearchDecorations = {
      matchBackground: resolve('--my-term-match-bg', 'rgba(245, 158, 11, 0.26)'),
      matchBorder: resolve('--my-term-match-border', 'rgba(245, 158, 11, 0.35)'),
      matchOverviewRuler: resolve('--my-term-match-ruler', 'rgb(245, 158, 11)'),
      activeMatchBackground: resolve('--my-term-match-active-bg', 'rgba(96, 165, 250, 0.34)'),
      activeMatchBorder: resolve('--my-term-match-active-border', 'rgb(96, 165, 250)'),
      activeMatchColorOverviewRuler: resolve('--my-term-match-active-ruler', 'rgb(96, 165, 250)'),
    }

    return {
      theme,
      search,
      typography: resolveTerminalTypography(rootEl),
    }
  } finally {
    dispose()
  }
}

export function observeTerminalAppearance(
  rootEl: HTMLElement,
  onChange: (appearance: ResolvedTerminalAppearance) => void,
): () => void {
  let frameId: number | null = null
  const schedule = (): void => {
    if (frameId !== null) return
    frameId = window.requestAnimationFrame(() => {
      frameId = null
      onChange(resolveTerminalAppearance(rootEl))
    })
  }

  const attributes = ['data-my-theme', 'data-my-font-size', 'data-my-code-font', 'data-my-code-size', 'class']
  const observer = new MutationObserver(schedule)
  observer.observe(rootEl, { attributes: true, attributeFilter: attributes })
  if (rootEl !== document.documentElement) {
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-my-theme', 'class'] })
  }

  return () => {
    observer.disconnect()
    if (frameId !== null) {
      window.cancelAnimationFrame(frameId)
      frameId = null
    }
  }
}

/**
 * Crux 官方像素标识几何（源自 resources/brand/mark.svg 与 geometry.json 四象限分区）：
 * - CRUX_LOGO_ZONES: nw / ne / se / sw 四个顺时针像素区组成完整的 Crux 轮廓；
 * - CRUX_LOGO_CORE_PIXELS: 中心四枚观测核心像素；
 * - CRUX_GRID_QUADRANTS: 小尺寸（<=20px）下高清晰四象限微点阵。
 * 供 BrandLoader 与 BrandErrorMark 共享，确保全局加载态与错误态具备同一品牌基因。
 */
export interface CruxLogoZone {
  readonly id: 'nw' | 'ne' | 'se' | 'sw'
  readonly delayMs: number
  /** 入场微散开复位方向（单位 px，用于 BrandErrorMark 轻盈微震复位动效） */
  readonly driftX: number
  readonly driftY: number
  readonly pixels: ReadonlyArray<readonly [number, number]>
}

export const CRUX_LOGO_ZONES: ReadonlyArray<CruxLogoZone> = [
  {
    id: 'nw',
    delayMs: 0,
    driftX: -2.2,
    driftY: -2.2,
    pixels: [
      [32.1, 12.1], [42.1, 12.1], [52.1, 12.1],
      [22.1, 22.1], [32.1, 22.1], [42.1, 22.1], [52.1, 22.1],
      [12.1, 32.1], [22.1, 32.1],
      [12.1, 42.1], [22.1, 42.1],
      [12.1, 52.1], [22.1, 52.1],
    ],
  },
  {
    id: 'ne',
    delayMs: 360,
    driftX: 2.2,
    driftY: -2.2,
    pixels: [
      [62.1, 12.1], [62.1, 22.1],
      [92.1, 42.1], [82.1, 52.1], [92.1, 52.1],
    ],
  },
  {
    id: 'se',
    delayMs: 720,
    driftX: 2.2,
    driftY: 2.2,
    pixels: [
      [82.1, 62.1], [92.1, 62.1],
      [82.1, 72.1], [92.1, 72.1],
      [62.1, 82.1], [72.1, 82.1], [82.1, 82.1],
      [62.1, 92.1], [72.1, 92.1],
    ],
  },
  {
    id: 'sw',
    delayMs: 1080,
    driftX: -2.2,
    driftY: 2.2,
    pixels: [
      [12.1, 62.1],
      [42.1, 82.1], [52.1, 82.1],
      [42.1, 92.1], [52.1, 92.1],
    ],
  },
]

export const CRUX_LOGO_CORE_PIXELS: ReadonlyArray<readonly [number, number]> = [
  [44.1, 47.1], [60.1, 47.1],
  [44.1, 57.1], [60.1, 57.1],
]

export interface CruxGridQuadrant {
  readonly id: 'nw' | 'ne' | 'se' | 'sw'
  readonly delayMs: number
  readonly driftX: number
  readonly driftY: number
  readonly x: number
  readonly y: number
}

export const CRUX_GRID_QUADRANTS: ReadonlyArray<CruxGridQuadrant> = [
  { id: 'nw', delayMs: 0, driftX: -1.8, driftY: -1.8, x: 21, y: 21 },
  { id: 'ne', delayMs: 360, driftX: 1.8, driftY: -1.8, x: 61, y: 21 },
  { id: 'se', delayMs: 720, driftX: 1.8, driftY: 1.8, x: 61, y: 61 },
  { id: 'sw', delayMs: 1080, driftX: -1.8, driftY: 1.8, x: 21, y: 61 },
]

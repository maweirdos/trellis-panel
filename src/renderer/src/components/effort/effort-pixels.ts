import { coreIds, geometry } from '@/my/brand/geometry'
import { pixelLens } from './effort-objects'
import { clamp, fraction, mix, scatter, turn, type EffortMoment, type EffortPainter, type GrooveFrame, type KnobFrame } from './effort-painter'

export type PixelStyle = 'logo' | 'crux' | 'moon' | 'tachometer' | 'layers' | 'classic'

interface PixelPattern {
  /** Brightness of one groove pixel; `along` runs 0–1 from the left end to the knob, `across` runs -1–1 from top to bottom. */
  field: (along: number, across: number, column: number, row: number, clock: number, power: number) => number
  /** Brightness of one pixel of the 9 × 9 knob glyph, measured from its centre. */
  glyph: (x: number, y: number, moment: EffortMoment) => number
}

const GLYPH_SIDE = 9
const glyphMiddle = (GLYPH_SIDE - 1) / 2

const ringPoints = Object.entries(geometry.shapes.observer).filter(([id]) => !coreIds.has(id)).map(([, point]) => point)
const ringLeft = Math.min(...ringPoints.map(point => point.x))
const ringTop = Math.min(...ringPoints.map(point => point.y))
const ringPitch = (Math.max(...ringPoints.map(point => point.x)) - ringLeft) / (GLYPH_SIDE - 1)
/** Brand ring pixels keyed by glyph cell, valued by their clockwise share from the top. */
const ring = new Map(ringPoints.map(point => {
  const x = Math.round((point.x - ringLeft) / ringPitch) - glyphMiddle
  const y = Math.round((point.y - ringTop) / ringPitch) - glyphMiddle
  return [`${x},${y}`, fraction(Math.atan2(x, -y) / turn + 1)] as const
}))

function starlight(index: number, row: number, clock: number, density: number): number {
  const seed = scatter(index * 3.7 + row * 17.3)
  return seed > density ? 0 : 0.4 + 0.6 * Math.sin(clock * 2.6 + seed / density * turn) ** 2
}

const patterns: Record<PixelStyle, PixelPattern> = {
  logo: {
    field: (along, across, column, row, clock, power) => {
      const lane = scatter(row * 7 + 1)
      const travel = column / (12 + lane * 9) - clock * (0.55 + lane * 0.4) + scatter(row * 3 + 5) * 7
      const present = scatter(Math.floor(travel) * 1.9 + row * 13) < 0.62 + power * 0.38 ? 1 : 0
      const funnel = clamp((1.12 - along ** 2.4 * 0.86 - Math.abs(across)) * 4)
      return present * fraction(travel) ** (4.6 - power * 2) * funnel
    },
    glyph: (x, y, { clock, life, power }) => {
      const order = ring.get(`${x},${y}`)
      if (order === undefined) return 0
      const lit = clamp((0.2 + power * 0.82 - order) * 32)
      const sweep = fraction(order - clock * 0.55) ** 5
      return mix(0.16, 1 - life * (0.08 + power * 0.2) * (1 - sweep), lit)
    }
  },
  crux: {
    field: (along, _across, column, row, clock, power) => {
      const drift = column + clock * -5
      const index = Math.floor(drift)
      const between = drift - index
      const density = 0.05 + (power * 0.13 + 0.05) * along
      return mix(starlight(index, row, clock, density), starlight(index + 1, row, clock, density), between)
    },
    glyph: (x, y, { clock, life, power }) => {
      const wide = Math.abs(x)
      const tall = Math.abs(y)
      const arm = 1.2 + power * 3.2 - life * 0.55 * (0.5 + 0.5 * Math.sin(clock * 3.2))
      if (wide === 0 || tall === 0) return clamp(arm - wide - tall + 0.6)
      if (wide === tall) return clamp(power * 3.4 - wide + 0.35) * (wide === 1 ? 0.85 : 0.4)
      return wide + tall === 3 ? clamp(power * 3 - 1.7) * 0.5 : 0
    }
  },
  moon: {
    field: (along, across, column, row, clock, power) => {
      const height = 0.16 + power * 0.58 * along ** 0.7
        + (0.07 + power * 0.1) * Math.sin(column * 0.3 - clock * 2.4) + 0.05 * Math.sin(column * 0.13 + clock * 1.5)
      const depth = height - (1 - across) / 2
      if (depth < 0) return clamp(1 + depth * 9) * 0.35
      return 0.26 + 0.7 * Math.exp(-depth * 7) + ((column + row) % 2 === 0 ? 0.12 : 0)
    },
    glyph: (x, y, { clock, life, power }) => {
      const reach = 4.45 ** 2 - y * y
      if (reach < x * x) return 0
      const edge = Math.cos(Math.PI * (0.2 + power * 0.8)) * Math.sqrt(reach) + life * 0.7 * Math.sin(clock * 1.8 + y * 0.6) * (1 - power * 0.6)
      return mix(0.15, 1, clamp(x - edge + 0.5))
    }
  },
  tachometer: {
    field: (along, across, column, _row, clock, power) => {
      if (column % 2 !== 0) return 0
      const beat = Math.abs(Math.sin(column * 1.7 + clock * 2.1) * Math.cos(column * 0.53 - clock * 1.5))
      const height = (0.1 + power * 0.95) * along ** 0.65 * (0.22 + 0.9 * beat)
      return clamp((height - Math.abs(across)) * 4 + 0.75) * (0.5 + 0.5 * beat)
    },
    glyph: (x, y, { clock, life, power }) => {
      if (x % 2 !== 0) return 0
      const profile = [1, 0.72, 0.42][Math.abs(x) / 2]
      const beat = 1 - life * 0.55 * Math.sin(clock * 2.6 + x * 1.3) ** 2
      return clamp((0.4 + power * 3.8) * profile * beat - Math.abs(y) + 0.6)
    }
  },
  layers: {
    field: (along, across, column, row, clock, power) => {
      const order = clamp(along * (0.5 + power * 1.3) - 0.12)
      const tick = clock * 1.8 + scatter(column * 1.31 + row * 9.17)
      const flicker = mix(scatter(column * 5.1 + row * 3.3 + Math.floor(tick)), scatter(column * 5.1 + row * 3.3 + Math.floor(tick) + 1), fraction(tick))
      const chevron = fraction((column + Math.abs(across) * 3 - clock * 5) / 6) ** 1.6
      return mix(clamp(flicker * 2.6 - 1.75) * 0.8, chevron, order)
    },
    glyph: (x, y, { clock, life, power }) => {
      const distance = Math.abs(x) + Math.abs(y)
      if (distance > 4 || distance % 2 !== 0) return 0
      const lit = clamp(power * 3 + 0.9 - distance / 2)
      return mix(0.16, 1 - life * 0.5 * Math.sin(distance * 0.7 - clock * 2.2) ** 2, lit)
    }
  },
  classic: {
    field: (_along, across, column, _row, clock, power) => {
      if (Math.abs(across) > 0.01) return 0
      return 0.22 + 0.78 * fraction(column / 26 - clock * 0.6) ** (8 - power * 4)
    },
    glyph: (x, y, { clock, life, power }) => x === 0
      ? clamp(1.2 + power * 2.6 + life * 0.35 * Math.sin(clock * 2.4) - Math.abs(y) + 0.4)
      : 0
  }
}

/** Crux's two eyes: a closed line at rest, two pixels tall when attended, looking along `gaze` and blinking now and then. */
function drawEyes(context: CanvasRenderingContext2D, moment: EffortMoment, centre: number, pitch: number, pixel: number): void {
  const blink = moment.life > 0.5 && fraction(moment.clock * 0.16 + 0.4) > 0.965
  const open = blink ? 0 : moment.wake
  const height = Math.max(Math.round(pixel * 0.6), Math.round(open * pitch * 2))
  const shift = Math.round(moment.gaze * pitch)
  context.globalAlpha = 0.55 + moment.wake * 0.45
  for (const side of [-1, 1]) {
    context.fillRect(Math.round(centre + side * pitch * 1.05 - pixel / 2) + shift, Math.round(centre - height / 2), pixel, height)
  }
}

function paintField(pattern: PixelPattern, { context, moment, width, height, ratio, head, goal, reach, knobSize, ink }: GrooveFrame): void {
  const { clock, life, wake, power, surge } = moment
  context.fillStyle = ink
  const pitch = Math.max(3, Math.round(4 * ratio))
  const pixel = Math.max(2, Math.round(pitch * 0.58))
  const rows = Math.floor(height / pitch / 2) * 2 - 1
  const middle = (rows - 1) / 2
  const top = Math.round((height - (rows - 1) * pitch - pixel) / 2)
  const end = head - knobSize * 0.45
  const columns = Math.ceil(width / pitch)
  const wavefront = (1 - surge) * height * 3.4
  for (let column = 0; column < columns; column++) {
    const left = column * pitch + Math.round((pitch - pixel) / 2)
    const centre = left + pixel / 2
    const along = centre / Math.max(1, end)
    for (let row = 0; row < rows; row++) {
      const across = (row - middle) / middle
      let value = 0
      if (along <= 1) {
        const still = life < 0.99 ? pattern.field(along, across, column, row, 0, power) : 0
        const live = life > 0.01 ? pattern.field(along, across, column, row, clock, power) : 0
        value = mix(still * (0.5 + wake * 0.3), live, life) ** 0.78 * (0.55 + 0.45 * along)
        if (centre > goal) value *= 1 - reach * 0.72
      } else if (centre < goal && centre > head) {
        value = reach * ((column + row) % 2 === 0 ? 0.3 : 0.1) * (1 - Math.abs(across) * 0.6)
      }
      if (surge > 0.03) {
        const distance = Math.hypot(centre - head, (row - middle) * pitch)
        value += surge * 0.75 * Math.exp(-(((distance - wavefront) / (pitch * 1.6)) ** 2))
      }
      if (value < 0.03) continue
      context.globalAlpha = Math.min(1, value)
      context.fillRect(left, top + row * pitch, pixel, pixel)
    }
  }
}

function paintGlyph(pattern: PixelPattern, frame: KnobFrame, eyes: boolean): void {
  const { context, moment, size, ink } = frame
  pixelLens(frame)
  context.fillStyle = ink
  const pitch = Math.max(2, Math.floor(size / 10.2))
  const pixel = pitch > 2 ? pitch - Math.max(1, Math.round(pitch * 0.2)) : pitch
  const start = Math.round((size - (GLYPH_SIDE - 1) * pitch - pixel) / 2)
  for (let row = 0; row < GLYPH_SIDE; row++) {
    for (let column = 0; column < GLYPH_SIDE; column++) {
      const value = pattern.glyph(column - glyphMiddle, row - glyphMiddle, moment)
      if (value < 0.03) continue
      context.globalAlpha = Math.min(1, value)
      context.fillRect(start + column * pitch, start + row * pitch, pixel, pixel)
    }
  }
  if (eyes) drawEyes(context, moment, start + glyphMiddle * pitch + pixel / 2, pitch, pixel)
}

const pixels = (style: PixelStyle): EffortPainter => ({
  groove: frame => paintField(patterns[style], frame),
  knob: frame => paintGlyph(patterns[style], frame, style === 'logo')
})

export const pixelPainters: Record<PixelStyle, EffortPainter> = {
  logo: pixels('logo'), crux: pixels('crux'), moon: pixels('moon'),
  tachometer: pixels('tachometer'), layers: pixels('layers'), classic: pixels('classic')
}

import type { EffortEmblemStyle } from '@/crux/collaboration-platform-store'
import { auroraObject, fluidObject, gravityObject, movementObject, prismObject, stringsObject } from './effort-objects'
import { clamp, fraction, mix, scatter, turn, type EffortPainter, type GrooveFrame, type KnobFrame } from './effort-painter'
import type { PixelStyle } from './effort-pixels'

/** One pass over the groove: draw from 0 to `end` at `strength`; clipping, rest state and hover preview are handled outside. */
interface Pass {
  context: CanvasRenderingContext2D
  clock: number
  end: number
  height: number
  /** Device pixels per design pixel, with the groove 32 design pixels tall. */
  unit: number
  power: number
  sway: number
  surge: number
  strength: number
  ink: string
  glow: string
  /** Where the fill stops, half a groove past `end`, so it wraps around the knob. */
  extent: number
  /** Brightness of the wave that leaves the knob when a stop is crossed. */
  shock: (x: number) => number
}

const veil = (colour: string, share: number): string => `rgb(from ${colour} r g b / ${share})`

/** Light along the top and shade along the bottom turn the filled groove into a round tube. */
function tube(context: CanvasRenderingContext2D, extent: number, height: number, strength: number, dark: boolean): void {
  const volume = context.createLinearGradient(0, 0, 0, height)
  volume.addColorStop(0, `rgb(255 255 255 / ${dark ? 0.05 : 0.3})`)
  volume.addColorStop(0.16, `rgb(255 255 255 / ${dark ? 0.2 : 0.58})`)
  volume.addColorStop(0.36, 'rgb(255 255 255 / 0)')
  volume.addColorStop(0.62, 'rgb(0 0 0 / 0)')
  volume.addColorStop(1, `rgb(0 0 0 / ${dark ? 0.34 : 0.14})`)
  context.globalAlpha = strength
  context.fillStyle = volume
  context.fillRect(0, 0, extent, height)
}

function paintGroove(frame: GrooveFrame, body: (pass: Pass) => void): void {
  const { context, moment, height, head, goal, reach, ink, glow, dark } = frame
  const { life, wake, power, sway, surge } = moment
  const turning = reach > 0.01 && goal < head
  /** Clips to the fill reaching `end`, minus the part already covered up to `from`; both ends wrap around their stop. */
  const layer = (from: number, to: number, end: number, share: number): void => {
    if (to - from < 1 || share < 0.01) return
    const extent = end + height / 2
    context.save()
    context.beginPath()
    context.roundRect(-height, 0, to + height * 1.5, height, height / 2)
    if (from > 0) {
      context.roundRect(-height, 0, from + height * 1.5, height, height / 2)
      context.clip('evenodd')
    } else context.clip()
    const shock = (x: number): number => surge < 0.03 ? 0
      : surge * Math.exp(-(((Math.abs(x - end) - (1 - surge) * height * 3.4) / (height * 0.4)) ** 2))
    const pass = { context, end, extent, height, unit: height / 32, power, sway, surge, ink, glow, shock }
    if (life < 0.99) body({ ...pass, clock: 0, strength: share * (1 - life) * (0.5 + wake * 0.3) })
    if (life > 0.01) body({ ...pass, clock: moment.clock, strength: share * life })
    tube(context, extent, height, share * (0.45 + wake * 0.55), dark)
    context.restore()
  }
  layer(0, turning ? goal : head, head, 1)
  if (turning) layer(goal, head, head, 1 - reach * 0.72)
  else if (reach > 0.01) layer(head, goal, goal, reach * 0.34)
  if (life < 0.01) return
  const cast = context.createRadialGradient(head, height / 2, 0, head, height / 2, height * (0.9 + power * 0.7))
  cast.addColorStop(0, `rgb(255 255 255 / ${0.2 + surge * 0.22})`)
  cast.addColorStop(1, 'rgb(255 255 255 / 0)')
  context.globalAlpha = life * (0.55 + power * 0.45)
  context.globalCompositeOperation = 'source-atop'
  context.fillStyle = cast
  context.fillRect(0, 0, head + height / 2, height)
  context.globalCompositeOperation = 'source-over'
}

function disc(context: CanvasRenderingContext2D, x: number, y: number, radius: number): void {
  context.beginPath()
  context.arc(x, y, Math.max(0, radius), 0, turn)
}

function fluidGroove({ context, clock, extent: end, height, unit, power, sway, surge, strength, ink, glow }: Pass): void {
  const surface = (x: number, depth: number): number => {
    const along = x / end
    const swell = 0.055 + power * 0.075 + surge * 0.07
    const wave = Math.sin(x / height * (1.5 - depth * 0.24) - clock * (2.1 - depth * 0.4) + depth * 2.1)
      + 0.45 * Math.sin(x / height * 2.9 + clock * (1.3 + depth * 0.3) + depth)
    const level = 0.4 + along * (0.06 + power * 0.22) + depth * 0.13 + sway * (along - 0.5) * 0.55 + wave * swell
    return height * (1 - level)
  }
  for (const depth of [2, 1, 0]) {
    const body = context.createLinearGradient(0, 0, end, 0)
    const colour = depth === 0 ? ink : glow
    body.addColorStop(0, veil(colour, 0.5))
    body.addColorStop(1, veil(colour, 0.85))
    context.beginPath()
    context.moveTo(0, height)
    for (let x = 0; x <= end + unit * 3; x += unit * 3) context.lineTo(x, surface(x, depth))
    context.lineTo(end + unit * 3, height)
    context.closePath()
    context.globalAlpha = strength * [0.62, 0.42, 0.3][depth]
    context.fillStyle = body
    context.fill()
    context.beginPath()
    for (let x = 0; x <= end + unit * 3; x += unit * 3) context.lineTo(x, surface(x, depth) + unit * 0.5)
    context.globalAlpha = strength * [0.5, 0.36, 0.22][depth]
    context.strokeStyle = 'white'
    context.lineWidth = unit * 0.9
    context.stroke()
  }
  context.fillStyle = 'white'
  const bubbles = 3 + power * 11
  for (let index = 0; index < bubbles; index++) {
    const seed = scatter(index * 2.3 + 4)
    const rise = fraction(scatter(index * 5.1) + clock * (0.16 + seed * 0.2))
    const x = end * (0.1 + 0.86 * scatter(index * 1.7 + 9)) + Math.sin(rise * 9 + index) * unit * 1.5
    const y = mix(height * 1.05, surface(x, 2), rise)
    const radius = unit * (0.5 + seed * 1.1) * (0.6 + rise * 0.4)
    context.globalAlpha = strength * clamp(bubbles - index) * Math.sin(Math.PI * rise) * 0.3
    disc(context, x, y, radius)
    context.fill()
    context.globalAlpha *= 2.6
    disc(context, x - radius * 0.3, y - radius * 0.35, radius * 0.42)
    context.fill()
  }
}

const haze = new OffscreenCanvas(1, 1)
const hazeRows = 16

/** Soft light needs no detail: it is painted on a small shared canvas, then stretched over the groove. */
function auroraGroove({ context, clock, extent: end, height, unit, power, strength, glow, shock }: Pass): void {
  const step = unit * 2.5
  const columns = Math.max(1, Math.ceil(end / step))
  haze.width = columns
  haze.height = hazeRows
  const soft = haze.getContext('2d')
  if (!soft) return
  for (const curtain of [0, 1, 2]) {
    const colour = `oklch(from ${glow} calc(l - 0.06) calc(c * 0.95) calc(h + ${[0, 38, -34][curtain]}))`
    const fall = soft.createLinearGradient(0, 0, 0, hazeRows)
    fall.addColorStop(0, veil(colour, 0))
    fall.addColorStop(0.62, veil(colour, 0.8))
    fall.addColorStop(0.74, colour)
    fall.addColorStop(1, veil(colour, 0))
    soft.fillStyle = fall
    const drift = curtain * 2.1
    for (let column = 0; column < columns; column++) {
      const x = (column + 0.5) * step
      const along = Math.min(1, x / end)
      const place = x / height
      const fold = Math.sin(place * 0.9 - clock * 0.9 + drift) + 0.6 * Math.sin(place * 2.1 + clock * 0.65 + drift * 1.7)
      const ray = 0.72 + 0.28 * Math.sin(place * 11 + Math.sin(place * 3.1 - clock) * 2.4 + clock * 1.3 + drift)
      const light = clamp(0.5 + fold * 0.32) ** 1.7 * ray * (0.5 + 0.5 * along) * (0.6 + power * 0.4) + shock(x) * 0.45
      if (light < 0.015) continue
      const crown = 0.16 + 0.16 * Math.sin(place * 1.3 + clock * 0.8 + drift)
      soft.globalAlpha = Math.min(1, light)
      soft.setTransform(1, 0, 0, 1.12 - crown, 0, crown * hazeRows)
      soft.fillRect(column, 0, 1, hazeRows)
    }
  }
  context.globalAlpha = strength
  context.imageSmoothingQuality = 'high'
  context.drawImage(haze, 0, 0, columns * step, height)
}

function stringsGroove({ context, clock, end, height, unit, power, sway, surge, strength, ink }: Pass): void {
  const present = 3 + power * 4
  const reachable = height * (0.045 + power * 0.085 + surge * 0.17 + Math.min(1, Math.abs(sway)) * 0.06)
  context.strokeStyle = ink
  context.lineJoin = 'round'
  for (const [order, lane] of [0, -1, 1, -2, 2, -3, 3].entries()) {
    const shown = clamp(present - order)
    if (shown < 0.02) continue
    const mode = 2 + (order * 3) % 4
    const swing = Math.cos(clock * (4.2 + order * 0.9) + order) * reachable
    context.beginPath()
    for (let x = 0; x <= end; x += unit * 3) {
      const along = x / end
      const rest = lane / 3 * height * 0.36 * (1 - along ** 2.2)
      context.lineTo(x, height / 2 + rest + Math.sin(Math.PI * mode * along) * Math.sin(Math.PI * along) * swing)
    }
    const line = context.createLinearGradient(0, 0, end, 0)
    line.addColorStop(0, veil(ink, 0.5))
    line.addColorStop(1, ink)
    context.strokeStyle = line
    context.lineWidth = unit * (order === 0 ? 1.5 : 1)
    context.globalAlpha = strength * shown * (order === 0 ? 0.95 : 0.68)
    context.stroke()
  }
}

/** Clock of an escapement: rests, then snaps to the next beat. */
function beats(clock: number): number {
  const whole = Math.floor(clock * 2.4)
  return whole + 1 - (1 - clamp((clock * 2.4 - whole) * 2.6)) ** 3
}

function movementGroove({ context, clock, extent: end, height, unit, power, strength, ink, shock }: Pass): void {
  const gap = Math.max(3, Math.round(unit * 4))
  const thick = Math.max(1, Math.round(unit))
  const beat = beats(clock)
  for (let index = 1; index * gap < end; index++) {
    const x = index * gap
    const along = x / end
    const near = Math.exp(-(((end - x) / (height * (0.9 + power * 1.3))) ** 2))
    const crest = fraction((index - beat * 2) / 16) ** 3
    const long = (index % 5 === 0 ? 0.27 : 0.15) + near * (0.06 + power * 0.1) + shock(x) * 0.12
    const length = Math.round(height * long)
    context.globalAlpha = Math.min(1, strength * (0.34 + along * 0.2 + crest * (0.2 + power * 0.4) + near * 0.2 + shock(x) * 0.4))
    context.fillStyle = ink
    context.fillRect(x, 0, thick, length)
    context.fillRect(x, height - length, thick, length)
    context.globalAlpha *= 0.55
    context.fillStyle = 'white'
    context.fillRect(x + thick, 0, thick, length)
    context.fillRect(x + thick, height - length, thick, length)
  }
}

function gravityGroove({ context, clock, end, height, unit, power, strength, ink, glow, shock }: Pass): void {
  const count = 24 + power * 76
  for (let index = 0; index < count; index++) {
    const seed = scatter(index * 1.3 + 2)
    const pace = scatter(index * 4.7 + 8)
    const fall = fraction(scatter(index * 7.9) + clock * (0.1 + pace * 0.13))
    const along = fall ** 1.35
    const x = along * end
    const lane = (seed - 0.5) * 2
    const height01 = lane * 0.42 * (1 - along ** 2.6) + 0.05 * Math.sin(fall * turn * (1 + pace) + index)
    const y = height * (0.5 + height01)
    const trail = unit * along ** 2 * (5 + power * 22)
    const light = Math.min(1, strength * clamp(count - index) * (clamp(fall * 16) * (0.42 + along * 0.6) + shock(x) * 0.6))
    const colour = index % 3 === 0 ? glow : ink
    if (trail > unit) {
      const tail = context.createLinearGradient(x - trail, 0, x, 0)
      tail.addColorStop(0, veil(colour, 0))
      tail.addColorStop(1, colour)
      context.strokeStyle = tail
      context.globalAlpha = light * 0.75
      context.lineWidth = unit * (0.5 + pace * 0.5)
      context.beginPath()
      context.moveTo(x - trail, y + (y - height / 2) * trail / end * 1.6)
      context.lineTo(x, y)
      context.stroke()
    }
    context.fillStyle = colour
    context.globalAlpha = light
    disc(context, x, y, unit * (0.45 + pace ** 3 * 0.95))
    context.fill()
  }
}

function prismGroove({ context, clock, extent: end, height, power, strength, ink, glow, shock }: Pass): void {
  const cell = height * 0.56
  const rows = 2
  const corner = (column: number, row: number): readonly [number, number] => {
    const seed = column * 3.1 + row * 11.7
    const edge = row === 0 || row === rows
    return [(column + (row % 2) * 0.5 + (scatter(seed) - 0.5) * 0.5) * cell, (row / rows + (edge ? 0 : (scatter(seed + 5) - 0.5) * 0.4)) * height]
  }
  for (let column = -1; column * cell < end + cell; column++) {
    for (let row = 0; row < rows; row++) {
      const [a, b, c, d] = [corner(column, row), corner(column + 1, row), corner(column, row + 1), corner(column + 1, row + 1)]
      const halves = row % 2 === 0 ? [[a, b, c], [b, d, c]] : [[a, b, d], [a, d, c]]
      for (const [half, points] of halves.entries()) {
        const x = (points[0][0] + points[1][0] + points[2][0]) / 3
        const along = clamp(x / end)
        const face = scatter(column * 5.3 + row * 2.9 + half * 7.7)
        const light = (0.5 + 0.5 * Math.sin(face * 4.2 + x / height * 0.8 - clock * 1.9)) ** 2
        context.globalAlpha = Math.min(1, strength * ((0.08 + face * 0.2 + light * (0.3 + power * 0.4)) * (0.6 + 0.4 * along) + shock(x) * 0.45))
        context.fillStyle = half === 0 ? ink : glow
        context.beginPath()
        for (const [left, top] of points) context.lineTo(left, top)
        context.closePath()
        context.fill()
        context.globalAlpha = strength * (0.1 + light * 0.42)
        context.strokeStyle = 'white'
        context.lineWidth = height / 44
        context.stroke()
      }
    }
  }
}

/** Rows resting at the same level look identical, so they share one rendered knob. */
function shared(paint: (frame: KnobFrame) => void): (frame: KnobFrame) => void {
  const stills = new Map<string, OffscreenCanvas>()
  return frame => {
    const { context, size, tone, mist, paper, active, moment: { clock, life, wake, power, sway, surge } } = frame
    if (life > 0 || surge > 0) { paint(frame); return }
    const key = [size, tone, mist, paper, active, clock, wake, power, sway].join()
    const still = stills.get(key)
    if (still) { context.globalAlpha = 1; context.drawImage(still, 0, 0); return }
    paint(frame)
    if (stills.size > 40) stills.clear()
    const copy = new OffscreenCanvas(size, size)
    copy.getContext('2d')?.drawImage(context.canvas, 0, 0)
    stills.set(key, copy)
  }
}

const material = (body: (pass: Pass) => void, knob: (frame: KnobFrame) => void): EffortPainter => ({
  groove: frame => paintGroove(frame, body),
  knob: shared(knob)
})

export const materialPainters: Record<Exclude<EffortEmblemStyle, PixelStyle>, EffortPainter> = {
  fluid: material(fluidGroove, fluidObject),
  aurora: material(auroraGroove, auroraObject),
  strings: material(stringsGroove, stringsObject),
  movement: material(movementGroove, movementObject),
  gravity: material(gravityGroove, gravityObject),
  prism: material(prismGroove, prismObject)
}

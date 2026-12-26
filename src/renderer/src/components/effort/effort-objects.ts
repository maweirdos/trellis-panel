import { bell, black, cover, fill, latticeFor, render, reveal, sample, step, white, type Lattice } from './effort-lattice'
import { clamp, fraction, mix, scatter, turn, type KnobFrame, type Rgb } from './effort-painter'

/** Light falls from the upper left on every object. */
const lampX = -0.48
const lampY = -0.62
const lampZ = 0.62

const blend = (from: Rgb, to: Rgb, share: number): Rgb => [mix(from[0], to[0], share), mix(from[1], to[1], share), mix(from[2], to[2], share)]
const fourth = (value: number): number => {
  const square = value * value
  return square * square
}

/** Neighbouring hue of the same lightness, with its saturation scaled. */
function shift(colour: Rgb, degrees: number, saturation: number): Rgb {
  const [r, g, b] = colour
  const angle = degrees / 360 * turn
  const luma = 0.299 * r + 0.587 * g + 0.114 * b
  const i = (0.596 * r - 0.274 * g - 0.322 * b) * saturation
  const q = (0.211 * r - 0.523 * g + 0.312 * b) * saturation
  const x = i * Math.cos(angle) - q * Math.sin(angle)
  const y = i * Math.sin(angle) + q * Math.cos(angle)
  return [clamp(luma + 0.956 * x + 0.621 * y), clamp(luma - 0.272 * x - 0.647 * y), clamp(luma - 1.106 * x + 1.703 * y)]
}

function twinkle(clock: number, beat: number): number {
  const wave = Math.sin(clock * 2.2 + beat)
  return 0.45 + 0.55 * wave * wave
}

/** A glass vial, seen slightly from above, whose liquid sloshes behind the knob. */
export function fluidObject(frame: KnobFrame): void {
  const { size, moment: { clock, life, power, sway, surge }, tone, mist, paper } = frame
  const lattice = latticeFor(size)
  const { column, soft } = lattice
  const line = 0.36 - power * 0.8
  const chord = Math.sqrt(Math.max(0.05, 0.8 - line * line))
  const swell = 0.012 + life * (0.032 + surge * 0.09)
  const deep = blend(tone, black, 0.32)
  const body = blend(tone, mist, 0.35)
  const lit = blend(mist, white, 0.5)
  const surface = blend(mist, white, 0.66)
  const empty = blend(paper, mist, 0.16)
  const fronts = new Float32Array(size * 2)
  const backs = new Float32Array(size * 2)
  for (let index = 0; index < size * 2; index++) {
    const u = ((index >> 1) + 0.25 + (index & 1) * 0.5) / size * 2 - 1
    const wave = swell * (Math.sin(u * 4.4 + clock * 3.1) + 0.5 * Math.sin(u * 8 - clock * 4.3))
    const bow = 0.15 * Math.sqrt(Math.max(0, 1 - (u / chord) ** 2))
    const level = line - sway * u * 0.6 + wave
    fronts[index] = level + bow
    backs[index] = Math.min(level + bow, level - bow - wave * 1.6)
  }
  const bubbles = [0, 1, 2].map(index => {
    const rise = fraction(clock * (0.32 + index * 0.11) + index * 0.37)
    return { x: (index - 1) * 0.3 + 0.05 * Math.sin(rise * 9), y: mix(0.8, line + 0.13, rise), size: 0.055 + index * 0.012, share: life * power * Math.sin(Math.PI * rise) }
  })
  render(frame, lattice, 1, deep, (index, u, v, distance) => {
    fill(empty)
    cover(tone, 0.16 * step(-1, 0.4, -v) + 0.1 * fourth(distance))
    const wall = clamp((0.9 - distance) / soft + 0.5)
    if (wall === 0) return
    const { red, green, blue } = sample
    const front = fronts[column[index]]
    const back = backs[column[index]]
    if (front > back) {
      cover(surface, clamp((v - back) / soft + 0.5))
      if (v > back) cover(body, 0.5 * clamp((v - back) / (front - back)))
    }
    const under = clamp((v - front) / soft + 0.5)
    if (under > 0) {
      const r = sample.red
      const g = sample.green
      const b = sample.blue
      const depth = clamp((v - front) / Math.max(0.1, 0.95 - front))
      const inner = fourth(distance / 0.9)
      fill(body)
      cover(deep, 0.15 + depth * 0.75)
      cover(lit, 0.75 * Math.exp(-((u - 0.3) * (u - 0.3) + (v - 0.55) * (v - 0.55)) / 0.11))
      cover(lit, 0.34 * Math.exp((front - v) / 0.09))
      cover(deep, 0.6 * inner * inner)
      for (const bubble of bubbles) {
        const x = u - bubble.x
        const y = v - bubble.y
        const near = Math.sqrt(x * x + y * y) / bubble.size
        if (near < 2.2) cover(white, bubble.share * (bell((near - 0.9) / 0.4) * 0.8 + (near < 0.9 ? 0.2 : 0)))
      }
      reveal(r, g, b, under)
    }
    cover(white, 0.75 * bell((v - front) / Math.max(0.045, soft * 0.7)))
    reveal(red, green, blue, wall)
  })
}

/** A dark orb with curtains of light folding inside; at rest it is a pale opal. */
export function auroraObject(frame: KnobFrame): void {
  const { size, moment: { clock, power, surge }, tone, mist, paper, active } = frame
  const lattice = latticeFor(size, size > 48 ? 1 : 2)
  const night = blend(blend(tone, mist, 0.35), black, 0.74)
  const base = blend(blend(paper, mist, 0.3), night, 0.25 + active * 0.75)
  const curtains = [shift(mist, 0, 1.4), shift(mist, 42, 1.7), shift(mist, -44, 1.7)].map(colour => blend(colour, white, 0.22))
  const halo = blend(mist, white, 0.35)
  const strength = 0.5 + power * 0.5 + surge * 0.25
  const drop = 2.7 - power * 1.1
  render(frame, lattice, 0.8, night, (index, u, v, distance) => {
    fill(base)
    cover(black, 0.35 * step(-0.2, 1.2, u * 0.5 + v * 0.7) * active)
    const bulge = 1.55 / (0.55 + Math.sqrt(1 - distance * distance))
    const x = u * bulge
    const y = v * bulge
    const warp = Math.sin(x * 1.9 + clock * 0.8) + 0.6 * Math.sin(y * 2.2 - clock * 0.55 + x * 1.3)
    for (let curtain = 0; curtain < 3; curtain++) {
      const above = 0.62 - curtain * 0.42 + 0.26 * Math.sin(x * 1.5 + warp * 0.8 + clock * (0.7 + curtain * 0.2) + curtain * 2.2) + 0.17 * Math.sin(x * 2.9 - clock * 0.6 + curtain * 1.4) - y
      if (above < -0.4) continue
      const ray = (0.7 + 0.3 * Math.sin(x * 11 + warp * 3.4 + curtain * 1.7)) * strength
      cover(curtains[curtain], (above > 0 ? Math.exp(-above * drop) : Math.exp(above * 12)) * ray * 0.86)
      if (above < 0.18 && above > -0.18) cover(white, bell(above / 0.07) * ray * 0.42)
    }
    const star = lattice.star[index]
    if (star > 0.01 && y < 0) cover(white, active * 0.7 * star * twinkle(clock, lattice.beat[index]))
    cover(halo, step(0.72, 1, distance) * 0.55)
  })
}

/** A spun cymbal: fine grooves, a turning anisotropic sheen and ripples running out from the bell. */
export function stringsObject(frame: KnobFrame): void {
  const { size, moment: { clock, life, power, sway, surge }, tone, mist, paper, active } = frame
  const lattice = latticeFor(size)
  const { soft } = lattice
  const metal = blend(blend(blend(paper, mist, 0.42), tone, 0.12 + active * 0.7), black, 0.08 + active * 0.2)
  const shade = blend(metal, black, 0.55)
  const sheen = blend(mist, white, 0.78)
  const cap = blend(blend(mist, white, 0.35), metal, 0.25)
  const lamp = -2.25 + sway * 0.9 + life * 0.5 * Math.sin(clock * 0.8)
  const ripple = 0.25 + power * 0.75 + surge * 0.6
  const threads = size < 40 ? 31 : 47
  render(frame, lattice, 0, black, (_index, u, v, distance, angle) => {
    fill(metal)
    cover(shade, 0.35 + 0.35 * (u * 0.5 + v * 0.7))
    const beat = Math.sin(distance * 15 - clock * 5.5)
    const bent = angle + beat * 0.07 * ripple - lamp
    const main = Math.cos(bent) ** 2
    const side = Math.cos(bent - 1.25) ** 2
    const wide = fourth(main) * main * main * main
    const narrow = fourth(fourth(side)) * 0.55
    const thread = 0.62 + 0.38 * Math.sin(distance * threads)
    cover(sheen, (wide + narrow) * (0.62 + thread * 0.38))
    cover(shade, (1 - thread) * 0.3)
    if (beat > 0) cover(sheen, beat * beat * beat * ripple * 0.36 * step(0.3, 0.45, distance))
    if (distance > 0.84) {
      cover(white, bell((distance - 0.93) / 0.035) * Math.max(0.12, -(u * 0.6 + v * 0.75)) * 0.95)
      cover(shade, step(0.95, 1, distance) * 0.75)
    }
    if (distance > 0.5) return
    const x = u - 0.03
    const y = v - 0.05
    cover(black, 0.42 * (1 - step(0.297, 0.446, Math.sqrt(x * x + y * y))))
    const dome = clamp((0.33 - distance) / soft + 0.5)
    if (dome === 0) return
    const { red, green, blue } = sample
    const facing = Math.max(0, (u * lampX + v * lampY) / 0.33 + Math.sqrt(Math.max(0, 1 - distance * distance / 0.1089)) * lampZ)
    fill(cap)
    cover(shade, 0.85 * (1 - facing))
    cover(white, facing ** 14 * 0.95)
    reveal(red, green, blue, dome)
  })
}

/** A knurled crown that turns with the level, around a recessed dial where a balance wheel swings on its jewel. */
export function movementObject(frame: KnobFrame): void {
  const { size, moment: { clock, life, power, surge }, tone, mist, paper, active } = frame
  const lattice = latticeFor(size)
  const soft = lattice.soft * 0.8
  const steel = blend(blend(paper, mist, 0.34), tone, active * 0.34)
  const dark = blend(steel, black, 0.6)
  const bright = blend(steel, white, 0.76)
  const dial = blend(blend(tone, black, 0.58), paper, (1 - active) * 0.36)
  const wheel = blend(blend(mist, white, 0.7), steel, 0.12)
  const jewel = shift(tone, 0, 1.7)
  const pointer = blend(jewel, white, active)
  const crown = (power - 0.5) * turn * 0.75
  const swing = life * (1.15 + surge * 0.5) * Math.sin(clock * 4.4)
  const ridges = size < 40 ? 16 : 22
  const third = turn / 3

  const balance = (distance: number, angle: number, facing: number): void => {
    const local = angle - swing + Math.PI / 2
    const spoke = local - Math.round(local / third) * third
    const arm = distance < 0.45 ? clamp((0.06 - Math.abs(Math.sin(spoke)) * distance) / soft + 0.5) : 0
    const metal = Math.max(arm, clamp((0.075 - Math.abs(distance - 0.44)) / soft + 0.5))
    if (metal === 0) return
    const { red, green, blue } = sample
    const glint = Math.cos(angle + 2.25 - swing * 0.4)
    fill(wheel)
    cover(dark, 0.3 - facing * 0.3)
    cover(white, fourth(glint * glint) * 0.8)
    reveal(red, green, blue, metal)
  }

  render(frame, lattice, 0, black, (_index, u, v, distance, angle) => {
    const facing = -(u * 0.61 + v * 0.79) / Math.max(0.01, distance)
    fill(steel)
    if (distance > 0.6) {
      const brushed = Math.cos(angle + 2.25) ** 2
      const second = Math.cos(angle + 0.9)
      cover(dark, 0.36)
      cover(bright, (brushed * brushed * brushed + 0.45 * fourth(fourth(second))) * 0.95)
      cover(white, bell((distance - 0.71) / 0.03) * Math.max(0, facing) * 0.75)
      const knurl = clamp((distance - 0.76) / soft + 0.5)
      if (knurl > 0) {
        const { red, green, blue } = sample
        const phase = (angle - crown) * ridges
        const ridge = clamp(Math.cos(phase) * 1.6 + 0.5)
        fill(steel)
        cover(dark, 0.85 * (1 - ridge) + 0.3 - facing * 0.25)
        cover(bright, ridge * clamp(0.35 + facing * 0.6 + Math.sin(phase) * Math.sin(angle + 2.2) * 0.4) * 0.9)
        cover(dark, step(0.93, 1, distance) * 0.7)
        reveal(red, green, blue, knurl)
      }
      const mark = angle - crown + Math.PI / 2
      if (Math.cos(mark) > 0) {
        const across = Math.abs(Math.sin(mark)) * distance
        const length = clamp((distance - 0.66) / soft + 0.5) * clamp((0.97 - distance) / soft + 0.5)
        cover(dark, clamp((0.12 - across) / soft + 0.5) * length * 0.8)
        cover(pointer, clamp((0.072 - across) / soft + 0.5) * length)
      }
    }
    const recess = clamp((0.65 - distance) / soft + 0.5)
    if (recess === 0) return
    const { red, green, blue } = sample
    fill(dial)
    cover(mist, 0.12 + 0.3 * Math.max(0, -facing) * distance)
    cover(black, 0.55 * step(0.4, 0.65, distance) * Math.max(0, facing + 0.2))
    const x = u - 0.045
    const y = v - 0.08
    cover(black, 0.45 * bell((Math.sqrt(x * x + y * y) - 0.44) / 0.08))
    balance(distance, angle, facing)
    const stone = clamp((0.18 - distance) / soft + 0.5)
    if (stone > 0) {
      const r = sample.red
      const g = sample.green
      const b = sample.blue
      const glow = Math.max(0, (u * lampX + v * lampY) / 0.18 + Math.sqrt(Math.max(0, 1 - distance * distance / 0.0324)) * lampZ)
      fill(jewel)
      cover(black, 0.5 * (1 - glow))
      cover(white, glow ** 10)
      reveal(r, g, b, stone)
    }
    reveal(red, green, blue, recess)
  })
}

/** A banded gas giant with a lit side, night side, ring gap and shadows, hanging in dark or pale space. */
export function gravityObject(frame: KnobFrame): void {
  const { size, moment: { clock, power, sway, surge }, tone, mist, paper, active } = frame
  const lattice = latticeFor(size)
  const { soft } = lattice
  const space = blend(blend(paper, mist, 0.26), blend(tone, black, 0.72), 0.16 + active * 0.84)
  const planet = blend(mist, white, 0.18)
  const belt = blend(tone, shift(mist, -30, 1.2), 0.3)
  const night = blend(blend(tone, black, 0.68), space, 0.2)
  const ice = blend(blend(mist, tone, 0.35), blend(mist, white, 0.62), active)
  const frost = blend(ice, blend(black, tone, active), 0.3)
  const body = blend(tone, white, active)
  const tilt = -0.44 + sway * 0.3
  const cos = Math.cos(tilt)
  const sin = Math.sin(tilt)
  const radius = 0.5 + power * 0.05
  const moons = Array.from({ length: Math.ceil(1 + power * 2) }, (_, index) => {
    const angle = fraction(clock * 0.3 + index * 0.37 + 0.1) * turn
    return { x: Math.cos(angle) * 0.9, y: Math.sin(angle) * 0.243, front: Math.sin(angle) > 0, share: clamp(1 + power * 2 - index) }
  })
  const moonSize = 0.075 + surge * 0.02

  const orbiting = (x: number, y: number, front: boolean): void => {
    for (const moon of moons) {
      if (moon.front !== front) continue
      const near = Math.sqrt((moon.x - x) * (moon.x - x) + (moon.y - y) * (moon.y - y))
      if (near < 0.36) cover(body, moon.share * (clamp((moonSize - near) / soft + 0.5) + 0.35 * bell(near / (moonSize * 2.1)) * active))
    }
  }

  render(frame, lattice, 0.42, space, (index, u, v, distance) => {
    fill(space)
    if (active > 0.01) {
      cover(mist, 0.34 * active * Math.exp(-((u + 0.45) * (u + 0.45) + (v + 0.6) * (v + 0.6)) / 0.56))
      const star = lattice.star[index]
      if (star > 0.01) cover(white, active * 0.9 * star * twinkle(clock, lattice.beat[index]))
    }
    cover(black, 0.35 * step(0.6, 1.05, distance) * (0.25 + active * 0.75))
    const x = u * cos + v * sin
    const y = v * cos - u * sin
    const inside = clamp((radius - distance) / soft + 0.5)
    const flat = y / 0.27
    const orbit = Math.sqrt(x * x + flat * flat)
    const ring = orbit > 0.6 && orbit < 0.99 ? step(0.6, 0.64, orbit) * (1 - step(0.95, 0.99, orbit)) : 0
    const band = ring > 0 ? ring * (1 - 0.9 * bell((orbit - 0.835) / 0.022)) * (0.72 + 0.28 * Math.sin(orbit * 64)) * 0.94 : 0
    if (y < 0) {
      cover(orbit < 0.835 ? ice : frost, band)
      if (ring > 0 && u > 0) cover(night, ring * 0.55 * bell((u * 0.79 - v * 0.61 - 0.1) / 0.34))
    }
    orbiting(x, y, false)
    if (inside > 0) {
      const { red, green, blue } = sample
      const ball = Math.min(1, distance / radius)
      const height = Math.sqrt(1 - ball * ball)
      const facing = (u * lampX + v * lampY) / radius + height * lampZ
      const latitude = y / radius + 0.05 * Math.sin(Math.atan2(x, height * radius) * 3 + clock * 1.6)
      fill(planet)
      cover(belt, (0.5 + 0.5 * Math.sin(latitude * 10.5 + 0.6 * Math.sin(latitude * 23))) * 0.68)
      cover(white, 0.4 * bell((latitude + 0.38) / 0.1))
      cover(night, 0.9 * (1 - step(-0.2, 0.6, facing)))
      if (facing > 0.4) cover(white, fourth(facing * facing) * facing * 0.55)
      if (height < 0.55) cover(ice, (0.55 - height) * 0.9 * step(-0.1, 0.5, facing))
      if (y > -0.09) {
        const lower = (y + 0.09) / 0.27
        cover(night, 0.6 * bell((Math.sqrt(x * x + lower * lower) - 0.79) / 0.1))
      }
      reveal(red, green, blue, inside)
    }
    if (y >= 0) cover(orbit < 0.835 ? ice : frost, band)
    orbiting(x, y, true)
  })
}

interface Cut {
  /** Which of the 80 facets a sample belongs to. */
  facet: Uint8Array
  /** White laid over every facet: polished table, seams and lit rim. */
  polish: Float32Array
}

const cuts = new WeakMap<Lattice, Cut>()
const wedge = turn / 8
const table = 0.5

/** A brilliant cut never changes shape, only its light, so the facet under each sample is worked out once. */
function cutFor(lattice: Lattice): Cut {
  const found = cuts.get(lattice)
  if (found) return found
  const { length } = lattice.u
  const cut: Cut = { facet: new Uint8Array(length), polish: new Float32Array(length) }
  const width = Math.max(0.022, lattice.soft * 0.45)
  for (let index = 0; index < length; index++) {
    const distance = lattice.distance[index]
    const angle = lattice.angle[index] + Math.PI / 8 + turn
    const slice = Math.floor(angle / wedge)
    const local = angle - (slice + 0.5) * wedge
    const side = local < 0 ? 0 : 1
    const apothem = distance * Math.cos(local)
    const offset = distance * Math.abs(Math.sin(local))
    let polish = 0
    let seam = 1
    if (apothem < table) {
      const inner = angle - Math.PI / 8
      const petal = Math.floor(inner / wedge)
      const lean = Math.abs(inner - (petal + 0.5) * wedge)
      const star = distance < 0.17 + 0.5 * lean
      cut.facet[index] = (star ? 0 : 16) + petal % 8
      polish = 0.13 + 0.16 * (1 - step(-0.7, 0.5, lattice.u[index] + lattice.v[index]))
      seam = Math.min(table - apothem, Math.abs(distance - 0.17 - 0.5 * lean) + 0.012)
    } else {
      const kite = (apothem - table) * 0.52
      const girdle = (0.98 - apothem) * 0.78
      cut.facet[index] = offset >= girdle ? 64 + slice % 8 * 2 + side : offset > kite ? 32 + slice % 8 * 2 + side : 48 + slice % 8
      seam = Math.min(apothem - table, Math.abs(offset - kite), Math.abs(offset - girdle))
    }
    const lit = bell((distance - 0.95) / 0.03) * Math.max(0.1, -(lattice.u[index] * 0.6 + lattice.v[index] * 0.8)) * 0.8
    cut.polish[index] = 1 - (1 - polish) * (1 - bell(seam / width) * 0.42) * (1 - lit)
  }
  cuts.set(lattice, cut)
  return cut
}

/** Star, table, upper girdle, main and lower facets: spread of their seeds and how strongly each returns light. */
const regions = [
  { spread: 2.7, seed: 9, gain: 0.85 }, { spread: 2.7, seed: 3, gain: 0.6 }, { spread: 3.05, seed: 5, gain: 0.85 },
  { spread: 4.3, seed: 1, gain: 0.95 }, { spread: 5.5, seed: 2, gain: 0.7 }
]

function facingOf(region: number, place: number): number {
  const side = (place & 1) - 0.5
  switch (region) {
    case 0: return (place + 0.5) * wedge + 2.4
    case 1: return (place + 0.5) * wedge + Math.PI
    case 2: return (place >> 1) * wedge + side * 0.4
    case 3: return place * wedge
    default: return (place >> 1) * wedge + side * 0.7 + 0.9
  }
}

/** A brilliant-cut stone seen from above; its facets catch a lamp that circles with the clock. */
export function prismObject(frame: KnobFrame): void {
  const { size, moment: { clock, power, sway, surge }, tone, mist, active } = frame
  const lattice = latticeFor(size)
  const { facet, polish } = cutFor(lattice)
  const deep = blend(tone, black, 0.42)
  const body = blend(tone, mist, 0.5)
  const flare = blend(mist, white, 0.7)
  const warm = blend(shift(mist, 64, 1.9), white, 0.42)
  const cold = blend(shift(mist, -52, 1.9), white, 0.42)
  const lamp = clock * 0.9 + power * 2.4 + sway * 0.8
  const brilliance = 0.74 + power * 0.26 + surge * 0.3
  const colours = Array.from({ length: regions.length * 16 }, (_, index): Rgb => {
    const place = index & 15
    const region = regions[index >> 4]
    const seed = scatter(place * region.spread + region.seed)
    const facing = facingOf(index >> 4, place)
    const glint = 0.5 + 0.5 * Math.cos(facing - lamp)
    const flash = 0.5 + 0.5 * Math.cos(facing * 3 + seed * 5.1 + lamp * 1.7)
    fill(body)
    cover(deep, 0.95 * (1 - glint) * (0.45 + seed * 0.55))
    cover(flare, glint ** 3 * region.gain * brilliance)
    cover(seed > 0.5 ? warm : cold, flash ** 5 * 0.6 * brilliance * (0.4 + active * 0.6))
    cover(white, (glint * flash) ** 6 * 0.9)
    return [sample.red, sample.green, sample.blue]
  })
  render(frame, lattice, 0, black, (index, _u, _v, distance) => {
    fill(colours[facet[index]])
    cover(white, polish[index])
    if (distance > 0.95) cover(deep, step(0.955, 1, distance) * 0.8)
  })
}

/** Lens over the pixel display: keeps the pixels crisp while giving the knob thickness. */
export function pixelLens({ context, size, moment }: KnobFrame): void {
  const radius = size / 2
  const depth = context.createRadialGradient(radius * 0.8, radius * 0.68, radius * 0.2, radius, radius, radius)
  depth.addColorStop(0, 'rgb(255 255 255 / .2)')
  depth.addColorStop(0.55, 'rgb(255 255 255 / 0)')
  depth.addColorStop(0.86, 'rgb(0 0 0 / .05)')
  depth.addColorStop(1, 'rgb(0 0 0 / .3)')
  context.globalAlpha = 1
  context.fillStyle = depth
  context.fillRect(0, 0, size, size)
  const sheen = context.createLinearGradient(0, size * 0.04, 0, size * 0.46)
  sheen.addColorStop(0, 'rgb(255 255 255 / .5)')
  sheen.addColorStop(1, 'rgb(255 255 255 / 0)')
  context.globalAlpha = 0.45 + moment.wake * 0.25
  context.fillStyle = sheen
  context.beginPath()
  context.ellipse(radius - moment.sway * size * 0.06, size * 0.25, radius * 0.7, size * 0.2, 0, 0, turn)
  context.fill()
}

import { clamp, fraction, scatter, turn, type KnobFrame, type Rgb } from './effort-painter'

/** Everything about a sample of the round knob that never changes, worked out once per size. */
export interface Lattice {
  size: number
  /** Samples per pixel. */
  parts: number
  /** Width of an antialiased edge, in knob radii. */
  soft: number
  /** Byte offset of each covered pixel in the image. */
  pixels: Int32Array
  /** Sample position, -1 to 1 with v pointing down, and its polar form. */
  u: Float32Array
  v: Float32Array
  distance: Float32Array
  angle: Float32Array
  /** Sample column, for values that depend on u alone. */
  column: Uint16Array
  inside: Float32Array
  /** Glass: dark refracting rim, and light gathered at the far rim. */
  rim: Float32Array
  shine: Float32Array
  /** Round points of light on a jittered grid, with the beat each twinkles on. */
  star: Float32Array
  beat: Float32Array
  image: ImageData
}

/** Works out one sample's colour with `fill` and `cover`. */
type Sampler = (index: number, u: number, v: number, distance: number, angle: number) => void

export const white: Rgb = [1, 1, 1]
export const black: Rgb = [0, 0, 0]
export const sample = { red: 0, green: 0, blue: 0 }

export function fill(colour: Rgb): void {
  sample.red = colour[0]
  sample.green = colour[1]
  sample.blue = colour[2]
}

export function cover(colour: Rgb, share: number): void {
  if (share <= 0) return
  const amount = share < 1 ? share : 1
  sample.red += (colour[0] - sample.red) * amount
  sample.green += (colour[1] - sample.green) * amount
  sample.blue += (colour[2] - sample.blue) * amount
}

/** Lays what was painted since `red, green, blue` over that colour, giving the shape a soft edge. */
export function reveal(red: number, green: number, blue: number, share: number): void {
  sample.red = red + (sample.red - red) * share
  sample.green = green + (sample.green - green) * share
  sample.blue = blue + (sample.blue - blue) * share
}

export const bell = (value: number): number => Math.exp(-value * value)
export const step = (from: number, to: number, value: number): number => {
  const share = clamp((value - from) / (to - from))
  return share * share * (3 - 2 * share)
}

function build(size: number, parts: number): Lattice {
  const radius = size / 2
  const pixels: number[] = []
  const samples: Array<[number, number, number]> = []
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      if (Math.hypot(column + 0.5 - radius, row + 0.5 - radius) > radius + 0.7) continue
      pixels.push((row * size + column) * 4)
      for (let part = 0; part < parts; part++) {
        const x = parts === 1 ? 0.5 : 0.25 + (part & 1) * 0.5
        const y = parts === 1 ? 0.5 : 0.25 + (parts === 2 ? part : part >> 1) * 0.5
        samples.push([(column + x) / radius - 1, (row + y) / radius - 1, column * 2 + (part & 1)])
      }
    }
  }
  const { length } = samples
  const lattice: Lattice = {
    size, parts, soft: 1.5 / radius, pixels: Int32Array.from(pixels), column: new Uint16Array(length),
    u: new Float32Array(length), v: new Float32Array(length), distance: new Float32Array(length), angle: new Float32Array(length),
    inside: new Float32Array(length), rim: new Float32Array(length), shine: new Float32Array(length),
    star: new Float32Array(length), beat: new Float32Array(length), image: new ImageData(size, size)
  }
  const cells = 5
  samples.forEach(([u, v, column], index) => {
    const distance = Math.min(1, Math.hypot(u, v))
    const far = Math.max(0, (u * 0.6 + v * 0.8) / Math.max(0.01, distance))
    const across = Math.floor(u * cells)
    const down = Math.floor(v * cells)
    const seed = scatter(across * 2.3 + down * 6.1 + 40)
    const near = Math.hypot(u * cells - across - 0.3 - 0.4 * scatter(seed * 91), v * cells - down - 0.3 - 0.4 * scatter(seed * 57))
    lattice.u[index] = u
    lattice.v[index] = v
    lattice.column[index] = column
    lattice.distance[index] = distance
    lattice.angle[index] = Math.atan2(v, u)
    lattice.inside[index] = clamp((1 - Math.hypot(u, v)) * radius * 1.4)
    lattice.rim[index] = step(0.74, 1, distance) * 0.55
    lattice.shine[index] = 1 - (1 - bell((distance - 0.86) / 0.075) * far ** 2 * 0.62) * (1 - bell(Math.hypot(u - 0.36, v - 0.5) / 0.09) * 0.4)
    lattice.star[index] = seed > 0.42 ? 0 : bell(near / (0.13 + 0.12 * scatter(seed * 33)))
    lattice.beat[index] = fraction(seed * 64) * turn
  })
  return lattice
}

const lattices = new Map<string, Lattice>()

export function latticeFor(size: number, parts = size > 48 ? 2 : 4): Lattice {
  const key = `${size}/${parts}`
  const found = lattices.get(key)
  if (found) return found
  if (lattices.size > 12) lattices.clear()
  const lattice = build(size, parts)
  lattices.set(key, lattice)
  return lattice
}

/** Soft window reflection; it lags behind the knob, which is what makes the surface read as a dome. */
function reflection(u: number, v: number, lag: number): number {
  const x = u + 0.34 + lag * 0.16
  const y = v + 0.5
  const across = (x * 0.61 + y * 0.79) / 0.15
  if (across > 1.6 || across < -1.6) return 0
  const along = (x * 0.79 - y * 0.61) / 0.34
  if (along > 1.6 || along < -1.6) return 0
  const wide = along * along
  const tall = across * across
  return Math.exp(-wide * wide - tall * tall) * 0.8
}

/** Runs a sampler over the knob, then lays glass of the given strength on top. Rows nobody attends to sink towards the paper. */
export function render({ context, moment, paper, active }: KnobFrame, lattice: Lattice, glass: number, edge: Rgb, sampler: Sampler): void {
  const { parts, pixels, u, v, distance, angle, inside, rim, shine, image } = lattice
  const { data } = image
  const calm = (1 - moment.wake) * (1 - active) * 0.3
  for (let pixel = 0; pixel < pixels.length; pixel++) {
    let red = 0
    let green = 0
    let blue = 0
    let hits = 0
    for (let index = pixel * parts, end = index + parts; index < end; index++) {
      const share = inside[index]
      if (share === 0) continue
      sampler(index, u[index], v[index], distance[index], angle[index])
      if (glass > 0) {
        cover(edge, rim[index] * glass)
        cover(white, shine[index] * glass)
        cover(white, reflection(u[index], v[index], moment.sway) * glass)
      }
      cover(paper, calm)
      red += sample.red * share
      green += sample.green * share
      blue += sample.blue * share
      hits += share
    }
    const at = pixels[pixel]
    if (hits > 0) {
      data[at] = red / hits * 255
      data[at + 1] = green / hits * 255
      data[at + 2] = blue / hits * 255
    }
    data[at + 3] = hits / parts * 255
  }
  context.putImageData(image, 0, 0)
}

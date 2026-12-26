/** Shared state of one slider: `clock` advances with effort, `life` is 0 at rest and 1 in motion, `wake` is 0 asleep and 1 attended. */
export interface EffortMoment {
  clock: number
  life: number
  wake: number
  power: number
  /** Direction of attention, -1 to 1. */
  gaze: number
  /** Sprung lag behind the knob, about -1 to 1. */
  sway: number
  /** 1 when a stop is crossed, then decays. */
  surge: number
}

/** Red, green and blue, each 0 to 1. */
export type Rgb = readonly [number, number, number]

export interface GrooveFrame {
  context: CanvasRenderingContext2D
  moment: EffortMoment
  width: number
  height: number
  ratio: number
  /** Knob centre, and the stop under the pointer blended in by `reach`. */
  head: number
  goal: number
  reach: number
  knobSize: number
  ink: string
  glow: string
  dark: boolean
}

export interface KnobFrame {
  context: CanvasRenderingContext2D
  moment: EffortMoment
  size: number
  ink: string
  tone: Rgb
  mist: Rgb
  paper: Rgb
  /** 1 for the chosen row, 0 for the others. */
  active: number
}

export interface EffortPainter {
  groove: (frame: GrooveFrame) => void
  knob: (frame: KnobFrame) => void
}

export const turn = Math.PI * 2
export const clamp = (value: number): number => Math.max(0, Math.min(1, value))
export const fraction = (value: number): number => value - Math.floor(value)
export const scatter = (seed: number): number => fraction(Math.sin(seed * 127.1 + 11.7) * 43758.5453)
export const mix = (from: number, to: number, share: number): number => from + (to - from) * share

import { useState } from 'react'

const KEY = 'crux.workspace.launcher.v1'

export const LAUNCHER_ORDER = ['git', 'files', 'terminal', 'sidechat', 'requests', 'linked'] as const
export type LauncherId = typeof LAUNCHER_ORDER[number]
interface Pins { readonly order: readonly LauncherId[]; readonly pinned: readonly LauncherId[] }

const DEFAULTS: Pins = { order: LAUNCHER_ORDER, pinned: ['git', 'files', 'terminal', 'sidechat'] }
const known = (value: unknown): LauncherId[] => (Array.isArray(value) ? LAUNCHER_ORDER.filter(id => value.includes(id)).sort((a, b) => value.indexOf(a) - value.indexOf(b)) : [])

function read(): Pins {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    if (!saved || typeof saved !== 'object' || !('order' in saved) || !('pinned' in saved)) return DEFAULTS
    const order = known(saved.order)
    return { order: [...order, ...LAUNCHER_ORDER.filter(id => !order.includes(id))], pinned: known(saved.pinned) }
  } catch { return DEFAULTS }
}

/** Which panels stay on the launcher, and in what order. */
export function useLauncherPins(): Pins & {
  readonly toggle: (id: LauncherId) => void
  /** Puts one where another is; the others make room. */
  readonly move: (id: LauncherId, to: LauncherId) => void
  readonly reset: () => void
} {
  const [pins, setPins] = useState(read)
  const save = (next: Pins): void => {
    setPins(next)
    localStorage.setItem(KEY, JSON.stringify(next))
  }
  return {
    ...pins,
    toggle: id => save({ ...pins, pinned: pins.pinned.includes(id) ? pins.pinned.filter(item => item !== id) : [...pins.pinned, id] }),
    move: (id, to) => {
      const at = pins.order.indexOf(to)
      const order = pins.order.filter(item => item !== id)
      save({ ...pins, order: [...order.slice(0, at), id, ...order.slice(at)] })
    },
    reset: () => save(DEFAULTS),
  }
}

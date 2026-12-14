const cleanups = new Set<() => void>()

export function registerIdleCleanup(cleanup: () => void): () => void {
  cleanups.add(cleanup)
  return () => { cleanups.delete(cleanup) }
}

export function reclaimIdleResources(): void {
  for (const cleanup of [...cleanups]) {
    try {
      cleanup()
    } catch (error) {
      console.warn('[resource-governor] Idle resource cleanup failed', error)
    }
  }
}

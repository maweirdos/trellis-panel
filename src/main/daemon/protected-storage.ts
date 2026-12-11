export interface ProtectedStoragePort {
  readonly authorityId?: string
  available(): boolean
  encrypt(value: string): Buffer
  decrypt(value: Buffer): string
}

interface SharedProtectedStorageState {
  port?: ProtectedStoragePort
  fallback?: ProtectedStoragePort
}

const PROTECTED_STORAGE_KEY = Symbol.for('crux.daemon.protectedStorage.v1')

function storageState(): SharedProtectedStorageState {
  const store = globalThis as Record<symbol, SharedProtectedStorageState | undefined>
  let current = store[PROTECTED_STORAGE_KEY]
  if (!current) {
    current = {}
    store[PROTECTED_STORAGE_KEY] = current
  }
  return current
}

/**
 * Registers the GUI-only Electron safeStorage fallback when running outside RunAsNode.
 * Never overrides an already-installed NativeProtection authority.
 */
export function installFallbackProtectedStorage(value: ProtectedStoragePort): void {
  storageState().fallback = value
}

export function installProtectedStorage(value: ProtectedStoragePort): void {
  const state = storageState()
  if (state.port && state.port !== value) {
    // Recreating DaemonContext after stop/restart in the same process produces a
    // fresh wrapper over the exact same profile key cache; keep the installed port.
    if (state.port.authorityId && value.authorityId && state.port.authorityId === value.authorityId) return
    throw new Error('Native protection authority is already installed')
  }
  state.port = value
}

function requireActiveOrFallback(): ProtectedStoragePort {
  const state = storageState()
  if (state.port) return state.port
  if (state.fallback) return state.fallback
  throw new Error('OS credential protection authority is not installed.')
}

/** Existing services retain their synchronous native credential interface. New
 * ciphertext is profile-key protected; old Electron ciphertext remains readable. */
export const protectedStorage = {
  isEncryptionAvailable(): boolean {
    const state = storageState()
    if (state.port) return state.port.available()
    return state.fallback ? state.fallback.available() : false
  },
  encryptString(value: string): Buffer {
    return requireActiveOrFallback().encrypt(value)
  },
  decryptString(value: Buffer): string {
    // Native preparation loads the exact historical key before synchronous
    // services are installed. Never silently switch back to a role-local key.
    return requireActiveOrFallback().decrypt(value)
  }
}

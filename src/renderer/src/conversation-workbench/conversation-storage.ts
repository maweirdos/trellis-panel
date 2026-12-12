type StoragePort = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function conversationStorage(resolve: () => StoragePort) {
  function read(key: string): string | null {
    try { return resolve().getItem(`crux.conversation.${key}`) }
    catch { return null }
  }
  function write(key: string, value: string | null): void {
    try {
      const storage = resolve()
      if (value === null) storage.removeItem(`crux.conversation.${key}`)
      else storage.setItem(`crux.conversation.${key}`, value)
    } catch { return }
  }
  return {
    read,
    write,
    load(key: string): unknown {
      const raw = read(key)
      if (raw === null) return
      try { return JSON.parse(raw) }
      catch { return }
    },
    save(key: string, value: object | undefined): void {
      try { write(key, value === undefined ? null : JSON.stringify(value)) }
      catch { return }
    }
  }
}

export const conversationStore = conversationStorage(() => localStorage)
export const savedWorkRoot = (): string | undefined => conversationStore.read('workRoot.v1') || undefined
export const rememberWorkRoot = (root?: string): void => conversationStore.write('workRoot.v1', root ?? null)

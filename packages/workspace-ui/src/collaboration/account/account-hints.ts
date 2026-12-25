/** 仅在当前设备记忆非敏感的本地用户名，方便重新登录与同机测试邀请时自动填充（绝不保存密码）。 */

const STORAGE_KEY = 'crux.desktop-account-usernames.v1'

type UsernameEntry = {
  username: string
  displayName: string
  origin: string
}

function readAll(): Record<string, UsernameEntry> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    return parsed as Record<string, UsernameEntry>
  } catch {
    return {}
  }
}

export function rememberAccountUsername(accountId: string, entry: UsernameEntry): void {
  const username = entry.username.trim().toLowerCase()
  if (!accountId || !username) return
  try {
    const map = readAll()
    map[accountId] = {
      username,
      displayName: entry.displayName.trim() || username,
      origin: entry.origin.trim()
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    // 忽略本地缓存受限
  }
}

export function readRememberedUsername(accountId: string): string | null {
  if (!accountId) return null
  return readAll()[accountId]?.username ?? null
}

export function listRememberedUsernames(origin?: string | null, excludeAccountId?: string | null): Array<{ accountId: string; username: string; displayName: string }> {
  const map = readAll()
  return Object.entries(map)
    .filter(([id, item]) => {
      if (excludeAccountId && id === excludeAccountId) return false
      if (origin && item.origin && item.origin !== origin) return false
      return Boolean(item.username)
    })
    .map(([accountId, item]) => ({
      accountId,
      username: item.username,
      displayName: item.displayName
    }))
}

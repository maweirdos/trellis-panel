import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { IntegrationError } from '@main/services/integrations/types'
import type { DingAssistant, DingPairing } from '@shared/dingtalk-integration'

const PAIRING_TTL_MS = 10 * 60_000
const MAX_ACTIVE_SESSIONS = 16
const MAX_FAILED_ATTEMPTS = 5
const HINT_COOLDOWN_MS = 60_000
const MAX_COOLDOWN_KEYS = 256

const PAIRING_COMMAND_RE = /^(?:绑定|\/bind)\s+([0-9]{6})$/iu
const EXPLICIT_BIND_SLASH_RE = /^\/bind(?:\s+[\s\S]*)?$/iu
const PAIRING_TYPO_RE = /^绑定(?:\s+[0-9A-Za-z_-]{1,12})?$/iu

export interface DingTalkPairingSession {
  readonly id: string
  readonly nativeSubject: string
  readonly appId: string
  readonly appRevision: number
  readonly code: string
  readonly expiresAt: number
  attempts: number
}

export interface DingTalkStreamHealth {
  state: DingAssistant['state']
  detail: string
  connectedAt: number | null
}

/** Extracts a valid 6-digit pairing code from a DingTalk DM command (`绑定 123456` or `/bind 123456`). */
export function parseDingTalkPairingCode(text: string): string | null {
  const match = PAIRING_COMMAND_RE.exec(text.trim())
  return match?.[1] ?? null
}

/** Detects an explicit pairing command (`绑定 <6位数字>` or `/bind ...`), independent of whether a pairing session is open. */
export function isExplicitDingTalkPairingCommand(text: string): boolean {
  const trimmed = text.trim()
  return PAIRING_COMMAND_RE.test(trimmed) || EXPLICIT_BIND_SLASH_RE.test(trimmed)
}

/** Detects short pairing-code typos (e.g. `绑定 12345`) without hijacking normal prose like `绑定 GitHub 账号怎么配`. */
export function looksLikeDingTalkPairingAttempt(text: string): boolean {
  const trimmed = text.trim()
  return isExplicitDingTalkPairingCommand(trimmed) || PAIRING_TYPO_RE.test(trimmed)
}

function constantTimeCodeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export interface DingTalkPairingManager {
  begin(input: { nativeSubject: string; appId: string; appRevision: number }): DingTalkPairingSession
  cancel(appId: string, nativeSubject: string): boolean
  clearApp(appId: string): void
  clearSubject(appId: string, nativeSubject: string): void
  clearAll(): void
  hasActive(appId: string, appRevision: number): boolean
  list(nativeSubject: string): DingPairing[]
  verifyAndConsume(appId: string, appRevision: number, candidate: string): DingTalkPairingSession | null
  recordFailedAttempt(appId: string, appRevision: number): void
  allowHint(key: string): boolean
  setStreamHealth(appId: string, state: DingAssistant['state'], detail: string): void
  getStreamHealth(appId: string): DingTalkStreamHealth | undefined
  clearStreamHealth(appId: string): void
}

/**
 * In-memory, short-lived 6-digit DM pairing code manager.
 * Codes are CSPRNG-generated (`crypto.randomInt`), single-use, bounded in
 * active sessions and failed attempts, and cleared on revocation/shutdown.
 */
export function createDingTalkPairingManager(): DingTalkPairingManager {
  const sessions = new Map<string, DingTalkPairingSession>()
  const streamHealth = new Map<string, DingTalkStreamHealth>()
  const hintCooldowns = new Map<string, number>()

  function sessionKey(appId: string, nativeSubject: string): string {
    return `${appId}:${nativeSubject}`
  }

  function pruneExpired(): void {
    const now = Date.now()
    for (const [key, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(key)
    }
    for (const [key, until] of hintCooldowns) {
      if (until <= now) hintCooldowns.delete(key)
    }
  }

  return {
    begin({ nativeSubject, appId, appRevision }) {
      pruneExpired()
      const key = sessionKey(appId, nativeSubject)
      sessions.delete(key)
      if (sessions.size >= MAX_ACTIVE_SESSIONS) {
        throw new IntegrationError('当前进行中的钉钉配对请求过多，请稍后重试', 'io')
      }
      const session: DingTalkPairingSession = {
        id: randomUUID(),
        nativeSubject,
        appId,
        appRevision,
        code: String(randomInt(100_000, 1_000_000)),
        expiresAt: Date.now() + PAIRING_TTL_MS,
        attempts: 0
      }
      sessions.set(key, session)
      return session
    },

    cancel(appId, nativeSubject) {
      pruneExpired()
      return sessions.delete(sessionKey(appId, nativeSubject))
    },

    clearApp(appId) {
      for (const [key, session] of sessions) {
        if (session.appId === appId) sessions.delete(key)
      }
      streamHealth.delete(appId)
    },

    clearSubject(appId, nativeSubject) {
      sessions.delete(sessionKey(appId, nativeSubject))
    },

    clearAll() {
      sessions.clear()
      streamHealth.clear()
      hintCooldowns.clear()
    },

    hasActive(appId, appRevision) {
      pruneExpired()
      for (const session of sessions.values()) {
        if (session.appId === appId && session.appRevision === appRevision) return true
      }
      return false
    },

    list(nativeSubject) {
      pruneExpired()
      const items: DingPairing[] = []
      for (const session of sessions.values()) {
        if (session.nativeSubject !== nativeSubject) continue
        const health = streamHealth.get(session.appId)
        items.push({
          appId: session.appId,
          appRevision: session.appRevision,
          code: session.code,
          expiresAt: session.expiresAt,
          streamState: health?.state ?? 'connecting',
          streamDetail: health?.detail ?? '正在建立 Stream 连接'
        })
      }
      return items
    },

    verifyAndConsume(appId, appRevision, candidate) {
      pruneExpired()
      if (!/^[0-9]{6}$/.test(candidate)) return null
      for (const [key, session] of sessions) {
        if (session.appId !== appId || session.appRevision !== appRevision) continue
        if (constantTimeCodeEquals(candidate, session.code)) {
          sessions.delete(key)
          return session
        }
      }
      return null
    },

    recordFailedAttempt(appId, appRevision) {
      pruneExpired()
      for (const [key, session] of sessions) {
        if (session.appId !== appId || session.appRevision !== appRevision) continue
        session.attempts += 1
        if (session.attempts >= MAX_FAILED_ATTEMPTS) {
          sessions.delete(key)
        }
      }
    },

    allowHint(key) {
      pruneExpired()
      const now = Date.now()
      const until = hintCooldowns.get(key)
      if (until && until > now) return false
      if (hintCooldowns.size >= MAX_COOLDOWN_KEYS) {
        const oldest = hintCooldowns.keys().next().value
        if (oldest !== undefined) hintCooldowns.delete(oldest)
      }
      hintCooldowns.set(key, now + HINT_COOLDOWN_MS)
      return true
    },

    setStreamHealth(appId, state, detail) {
      const prev = streamHealth.get(appId)
      streamHealth.set(appId, {
        state,
        detail: detail.slice(0, 400),
        connectedAt: state === 'registered' ? Date.now() : (prev?.connectedAt ?? null)
      })
    },

    getStreamHealth(appId) {
      return streamHealth.get(appId)
    },

    clearStreamHealth(appId) {
      streamHealth.delete(appId)
    }
  }
}

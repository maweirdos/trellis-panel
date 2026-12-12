import type { AppSlice, ReaderSlice } from '../types'
import type { ReadingSessionState } from '@workspace/reader/reading-session'
import {
  externalChangeDetected,
  readNewVersion,
  rebaseToCurrent,
  sessionOpened
} from '@workspace/reader/reading-session'
import { parseReaderWidthPref, READER_WIDTH_STORAGE_KEY } from '@workspace/reader/reader-prefs'

/** 每个阅读会话最多持有 3 份文档全文（base/displayed/latest），设 LRU 上界防止长时间阅读后无限累积。 */
export const READER_MAX_SESSIONS = 16

function upsertReadingSession(
  sessions: Record<string, ReadingSessionState>,
  key: string,
  nextSession: ReadingSessionState
): Record<string, ReadingSessionState> {
  const next: Record<string, ReadingSessionState> = {}
  for (const [existingKey, existingValue] of Object.entries(sessions)) {
    if (existingKey !== key) next[existingKey] = existingValue
  }
  next[key] = nextSession
  const keys = Object.keys(next)
  if (keys.length > READER_MAX_SESSIONS) {
    const overflow = keys.length - READER_MAX_SESSIONS
    for (let index = 0; index < overflow; index += 1) {
      delete next[keys[index]]
    }
  }
  return next
}

/**
 * 阅读会话切片（S0 G2）：状态迁移全部委托 reader/reading-session.ts 的纯函数，
 * 本切片不自行推导阶段真值；会话快照只在内存（不写 localStorage——store-conventions §5
 * 的容量边界），仅宽度偏好持久化（crux. 前缀，读取 try/catch 给默认）。
 */

function readStoredWidthPref(): ReturnType<typeof parseReaderWidthPref> {
  try {
    return parseReaderWidthPref(localStorage.getItem(READER_WIDTH_STORAGE_KEY))
  } catch {
    return parseReaderWidthPref(null)
  }
}

export const readerSlice: AppSlice<ReaderSlice> = (set) => ({
  readingSessions: {},
  readerWidthPref: readStoredWidthPref(),

  readerOpenSession: (key, firstLoad) => {
    set((s) => ({
      readingSessions: upsertReadingSession(s.readingSessions, key, sessionOpened(s.readingSessions[key], firstLoad))
    }))
  },

  readerCloseSession: (key) => {
    set((s) => {
      if (!(key in s.readingSessions)) return s
      // 会话语义 = closeSession() 的空态；此处直接移除键，即「快照随文档关闭丢弃」
      const next = { ...s.readingSessions }
      delete next[key]
      return { readingSessions: next }
    })
  },

  readerExternalChange: (key, candidate) => {
    set((s) => {
      const cur = s.readingSessions[key]
      if (cur === undefined) return s
      return { readingSessions: upsertReadingSession(s.readingSessions, key, externalChangeDetected(cur, candidate)) }
    })
  },

  readerReadNewVersion: (key) => {
    set((s) => {
      const cur = s.readingSessions[key]
      if (cur === undefined) return s
      return { readingSessions: upsertReadingSession(s.readingSessions, key, readNewVersion(cur)) }
    })
  },

  readerRebaseToCurrent: (key) => {
    set((s) => {
      const cur = s.readingSessions[key]
      if (cur === undefined) return s
      return { readingSessions: upsertReadingSession(s.readingSessions, key, rebaseToCurrent(cur)) }
    })
  },

  /** 项目切换/关闭：全部会话快照丢弃（design §6.2 会话不跨项目/重启）。 */
  readerClearAllSessions: () => {
    set((s) => (Object.keys(s.readingSessions).length === 0 ? s : { readingSessions: {} }))
  },

  setReaderWidthPref: (pref) => {
    try {
      localStorage.setItem(READER_WIDTH_STORAGE_KEY, String(pref))
    } catch {
      /* 存储不可用时仍生效于当前会话 */
    }
    set({ readerWidthPref: pref })
  }
})

/** Translates raw daemon/IPC errors into calm Chinese user copy with recovery actions. */
import { isDaemonVersionError } from './daemon/health'

export type BotErrorRecovery = 'restart_daemon' | 'retry'

export interface BotUserError {
  readonly message: string
  readonly code?: string
  readonly recovery?: BotErrorRecovery
  readonly detail?: string
}

const RAW_TECHNICAL_PATTERN = /(?:--trellis-[a-z-]+|E_[A-Z_]+|\b[a-z]+_[a-z]+\b|at\s+[A-Za-z0-9_$.]+\s*\()/i
const CJK_PATTERN = /[\u4e00-\u9fff]/

export function formatBotErrorForUser(input: {
  readonly code?: string
  readonly message?: string
}): BotUserError {
  const raw = (input.message ?? '').trim()
  const code = input.code?.trim() || undefined

  if (isDaemonVersionError(raw, code)) {
    return {
      code: 'E_VERSION',
      message: '后台 CruxBot 服务有新版本待切换，当前后台任务已完整保留。',
      recovery: 'restart_daemon',
      ...(raw ? { detail: raw } : {}),
    }
  }

  if (code === 'E_BUSY' || /executing|active session|正在运行|执行中的会话/i.test(raw)) {
    return {
      code: 'E_BUSY',
      message: '后台仍有任务正在执行，可等它收尾后再切换，或立即确认重启。',
      recovery: 'restart_daemon',
      ...(raw ? { detail: raw } : {}),
    }
  }

  if (code === 'E_UNAVAILABLE' || /unavailable|offline|not running|exited before|disconnected/i.test(raw)) {
    return {
      code: 'E_UNAVAILABLE',
      message: '后台 CruxBot 服务暂时离线，点击即可重新连接。',
      recovery: 'retry',
      ...(raw ? { detail: raw } : {}),
    }
  }

  if (code === 'E_CONFLICT' || /ownership changed|owner changed|conflict|已变更/i.test(raw)) {
    return {
      code: 'E_CONFLICT',
      message: '后台状态刚刚更新，请刷新同步最新进展。',
      recovery: 'retry',
      ...(raw ? { detail: raw } : {}),
    }
  }

  if (!raw || RAW_TECHNICAL_PATTERN.test(raw) || !CJK_PATTERN.test(raw)) {
    return {
      ...(code ? { code } : {}),
      message: 'CruxBot 后台连接暂时受阻，请稍后重试。',
      recovery: 'retry',
      ...(raw ? { detail: raw } : {}),
    }
  }

  return {
    ...(code ? { code } : {}),
    message: raw,
    recovery: 'retry',
  }
}

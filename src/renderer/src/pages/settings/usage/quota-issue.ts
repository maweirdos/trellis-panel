import { useTerminalStore } from '@/terminal/store'
import type { UsageQuotaIssue } from '@shared/model-usage'

export const QUOTA_ISSUE_LABEL: Record<UsageQuotaIssue, string> = {
  'signed-out': '需要登录',
  unreachable: '读取失败',
}

const SIGN_IN_COMMAND: Readonly<Record<string, string>> = {
  codex: 'codex login',
  antigravity: 'agy login',
}

export function canSignIn(providerId: string): boolean {
  return providerId in SIGN_IN_COMMAND
}

/** Runs the vendor's own sign-in in the built-in terminal; credentials never pass through Crux. */
export function startSignIn(providerId: string, label: string): void {
  const command = SIGN_IN_COMMAND[providerId]
  if (!command) return
  void useTerminalStore.getState().openTerminal({ forceNewTab: true, label: `${label} 登录`, source: 'quota-sign-in', command })
}

/**
 * 守护进程错误识别规则（零依赖）。
 * Renderer 首屏（反馈提示、错误边界）只需要这两条正则与判定函数，单独成文件避免连带加载 zod schema。
 */

/** 唯一共享的守护进程版本不一致/过期错误识别规则，避免多处复制粘贴正则。 */
export const DAEMON_VERSION_MISMATCH_PATTERN =
  /daemon build is outdated|outdated or unverified|--trellis-role=control|daemon.*outdated|build freshness|different installed version owns this daemon|historical protection format|previous role-specific credential format/i

export const DAEMON_UNAVAILABLE_PATTERN =
  /daemon.*(?:offline|not running|unavailable|exited before|disconnected|stopping|connection was lost|wire protocol is not loaded)|(?:observation|workspace).*connection was lost|connect.*(?:ENOENT|ECONNREFUSED|EPIPE)|the desktop daemon connection has been detached/i

export function isDaemonVersionError(message: string | undefined, code?: string): boolean {
  if (code === 'E_VERSION') return true
  return Boolean(message && DAEMON_VERSION_MISMATCH_PATTERN.test(message))
}

export function isDaemonUnavailableError(message: string | undefined, code?: string): boolean {
  if (code === 'E_UNAVAILABLE') return true
  return Boolean(message && DAEMON_UNAVAILABLE_PATTERN.test(message))
}

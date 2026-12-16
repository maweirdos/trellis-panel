import type { CruxSpace } from '@shared/crux'
import { DesktopAccountReplyError } from '../crux/account/desktop-account-adapter'

/**
 * 判定团队空间是否属于软件研发场景（需要关联代码仓库）。
 * 历史未显式设置 template 的空间沿用默认 'software' 契约；
 * 显式选择产品、设计、运营等非研发模板的空间将自动跳过代码仓库绑定步。
 */
export function isEngineeringSpace(space: Pick<CruxSpace, 'template'> | null | undefined): boolean {
  return (space?.template ?? 'software') === 'software'
}

export function folderBaseName(dirPath: string): string {
  const parts = dirPath.split(/[\\/]/).filter(Boolean)
  if (parts.length >= 2) return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
  return parts[0] ?? dirPath
}

export function formatOriginHost(origin: string): string {
  const trimmed = origin.trim()
  if (!trimmed) return '未设置服务地址'
  try {
    return new URL(trimmed).host
  } catch {
    return trimmed
  }
}

export function isLoopbackOrigin(origin: string): boolean {
  try {
    const host = new URL(origin.trim()).hostname
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
  } catch {
    return false
  }
}

export function looksLikeInvitationUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!/^https?:\/\//i.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return Boolean(parsed.searchParams.get('invitation') && parsed.hash.includes('token='))
  } catch {
    return false
  }
}

export function extractInvitationOrigin(raw: string): string | null {
  if (!looksLikeInvitationUrl(raw)) return null
  try {
    const parsed = new URL(raw.trim())
    const local = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]'
    if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && local)) return parsed.origin
    return null
  } catch {
    return null
  }
}

export function friendlyServiceError(cause: unknown, origin: string): string {
  if (cause instanceof DesktopAccountReplyError) {
    if (cause.code === 'NETWORK_UNAVAILABLE') {
      return isLoopbackOrigin(origin)
        ? '未检测到本机团队服务，请确认服务已启动或切换为团队部署地址。'
        : '无法连接团队服务，请检查服务地址和网络状态。'
    }
    if (cause.code === 'INVALID_ORIGIN') {
      return '请输入完整的服务地址（生产环境需使用 HTTPS，例如 https://team.example.com）。'
    }
    if (cause.code === 'DESKTOP_API_UNAVAILABLE') {
      return '该团队服务版本较旧，缺少桌面端认证接口，请先升级服务端。'
    }
  }
  return cause instanceof Error ? cause.message : String(cause)
}

export function friendlyInvitationError(cause: unknown): string {
  if (cause instanceof DesktopAccountReplyError) {
    if (cause.code === 'FORBIDDEN') {
      return '该邀请链接不适用于当前账号（可能限定了其他用户名，或邀请创建者已无管理权限）。'
    }
    if (cause.code === 'NOT_FOUND') {
      return '找不到这条邀请记录，请核对链接是否复制完整。'
    }
    if (cause.code === 'INVITATION_CONFLICT') {
      return '该邀请已过期、被撤销，或目标团队/空间状态已变更，请联系管理员重新生成链接。'
    }
    if (cause.code === 'CAPACITY_EXCEEDED') {
      return '该通用邀请链接的使用人数已达上限，请联系管理员生成新链接。'
    }
  }
  return cause instanceof Error ? cause.message : String(cause)
}

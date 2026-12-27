import type { DesktopScopeInvitation } from '@workspace/collaboration/account/model'

export const organizationRoleLabels: Record<DesktopScopeInvitation['organizationRoles'][number], string> = {
  owner: '所有者', admin: '团队管理员', member: '普通成员'
}

export const workspaceRoleLabels: Record<DesktopScopeInvitation['workspaceRoles'][number], string> = {
  product: '产品', pm: '项目管理', developer: '开发', tester: '测试', admin: '管理员'
}

export const invitationStates = {
  pending: { label: '可加入', action: '确认加入团队', enabled: true },
  accepted: { label: '已加入', action: '直接进入团队', enabled: true },
  revoked: { label: '已撤销', action: '邀请已撤销', enabled: false },
  expired: { label: '已过期', action: '邀请已过期', enabled: false }
} satisfies Record<DesktopScopeInvitation['status'], { label: string; action: string; enabled: boolean }>

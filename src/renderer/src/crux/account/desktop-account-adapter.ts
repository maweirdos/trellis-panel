import type { DesktopTeamConnection, DesktopTeamConnectionContext } from '@shared/team-desktop'
import type { DesktopTeamAccount, DesktopTeamAuthOptions } from '@shared/team-desktop-account'
import type { TeamInvitation } from '@shared/team-invitations'
import type { TeamPage, TeamProject, TeamTeam } from '@shared/team-platform'
import { api, hasIpc } from '../../api'
import { retainCommandId, releaseCommandId } from '@workspace/collaboration/account/command-identity'
import type {
  AccountAuthMode,
  DesktopAccountGroup,
  DesktopAccountSession,
  DesktopConnectedAccountSnapshot,
  DesktopManagedInvitation,
  DesktopMemberInvitationInput,
  DesktopMemberInvitationResult,
  DesktopScopeInvitation,
  DesktopScopeSnapshot,
  DesktopWorkspaceChoice
} from '@workspace/collaboration/account/model'

export interface DesktopAccountCapabilities {
  localCredentials: boolean
  accountScope: boolean
  organizationManagement: boolean
  invitationAcceptance: boolean
  deviceConnection: boolean
  memberInvitation: boolean
}

export interface DesktopAccountAdapter {
  capabilities: DesktopAccountCapabilities
  authOptions(origin: string): Promise<DesktopTeamAuthOptions>
  loadConnectedAccounts(currentConnectionId: string | null): Promise<DesktopConnectedAccountSnapshot>
  subscribe(onChange: () => void): () => void
  authenticateLocal(input: { mode: AccountAuthMode; origin: string; username: string; displayName?: string; password: string }): Promise<DesktopAccountSession>
  openAccount(accountId: string): Promise<{ session: DesktopAccountSession; scope: DesktopScopeSnapshot }>
  logoutAccount(accountId: string): Promise<void>
  createOrganization(session: DesktopAccountSession, commandId: string, name: string, spaceKey?: string): Promise<{ scope: DesktopScopeSnapshot; organizationId: string; workspaceId: string; spaceId: string }>
  inspectInvitation(session: DesktopAccountSession, url: string): Promise<DesktopScopeInvitation>
  acceptInvitation(session: DesktopAccountSession, commandId: string, invitation: DesktopScopeInvitation): Promise<DesktopScopeSnapshot>
  ensureDeviceConnection(input: { session: DesktopAccountSession; organizationId: string; workspaceId: string; currentConnectionId: string | null }): Promise<{ connectionId: string }>
  createMemberInvitation(input: DesktopMemberInvitationInput & { commandId: string }): Promise<DesktopMemberInvitationResult>
  listMemberInvitations?(accountId: string, organizationId: string): Promise<DesktopManagedInvitation[]>
  revokeMemberInvitation?(input: { accountId: string; commandId: string; invitationId: string }): Promise<void>
  disconnect(connectionId: string): Promise<void>
  retryPending(commandId: string): Promise<void>
  discardPending(commandId: string): Promise<void>
}

export class DesktopAccountCapabilityError extends Error {
  constructor(capability: string) {
    super(`当前桌面版本尚未提供${capability}能力，请更新完整应用后重试。`)
    this.name = 'DesktopAccountCapabilityError'
  }
}

export class DesktopAccountReplyError extends Error {
  readonly code: string
  readonly outcomeUnknown: boolean

  constructor(reply: { code: string; error: string; outcomeUnknown: boolean }) {
    super(reply.error)
    this.name = 'DesktopAccountReplyError'
    this.code = reply.code
    this.outcomeUnknown = reply.outcomeUnknown
  }
}

function requireBridge(): NonNullable<typeof api.teamDesktop> {
  if (!hasIpc || !api?.teamDesktop) throw new DesktopAccountCapabilityError('团队连接')
  return api.teamDesktop
}

function replyValue<T>(reply: { ok: true; value: T } | { ok: false; code: string; error: string; outcomeUnknown: boolean }): T {
  if (!reply.ok) throw new DesktopAccountReplyError(reply)
  return reply.value
}

function providerOf(value: DesktopTeamAccount['person']['provider'] | undefined): DesktopAccountGroup['provider'] {
  return value ?? 'unknown'
}

function sessionOf(account: DesktopTeamAccount): DesktopAccountSession {
  const provider = providerOf(account.person.provider)
  return {
    accountId: account.accountId,
    userId: account.person.userId,
    localUsername: account.localUsername ?? null,
    displayName: account.person.displayName,
    provider: provider === 'unknown' ? 'local' : provider,
    origin: account.origin
  }
}

function defaultDesktopDeviceName(): string {
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent
    if (ua.includes('Windows')) return 'Windows 桌面端'
    if (ua.includes('Macintosh')) return 'macOS 桌面端'
    if (ua.includes('Linux')) return 'Linux 桌面端'
  }
  return 'crux 桌面端'
}

async function collectPages<T>(load: (cursor?: string) => Promise<{ ok: true; value: TeamPage<T> } | { ok: false; code: string; error: string; outcomeUnknown: boolean }>): Promise<T[]> {
  const items: T[] = []
  let cursor: string | undefined
  for (let pageIndex = 0; pageIndex < 50; pageIndex++) {
    const page = replyValue(await load(cursor))
    items.push(...page.items)
    if (!page.hasMore) return items
    if (!page.nextCursor || page.nextCursor === cursor) throw new Error('团队列表游标没有前进，请重新加载。')
    cursor = page.nextCursor
  }
  throw new Error('团队列表超过桌面核对限界。')
}

async function loadScopeForAccount(account: DesktopTeamAccount): Promise<DesktopScopeSnapshot> {
  const bridge = requireBridge()
  const [organizations, workspaces] = await Promise.all([
    collectPages<TeamTeam>((cursor) => bridge.organizations(account.accountId, { cursor, limit: 100 })),
    collectPages<TeamProject>((cursor) => bridge.workspaces(account.accountId, { cursor, limit: 100 }))
  ])
  return {
    organizations: organizations.map((organization) => ({
      organizationId: organization.teamId,
      name: organization.name,
      workspaces: workspaces.filter((workspace) => workspace.teamId === organization.teamId).map((workspace) => ({ workspaceId: workspace.projectId, name: workspace.name }))
    }))
  }
}

function chooseConnection(connections: DesktopTeamConnection[], currentConnectionId: string | null): DesktopTeamConnection | undefined {
  return [...connections].sort((left, right) => Number(right.connectionId === currentConnectionId) - Number(left.connectionId === currentConnectionId)
    || Number(right.state === 'active' && !right.accessLocked) - Number(left.state === 'active' && !left.accessLocked)
    || (right.lastCheckedAt ?? 0) - (left.lastCheckedAt ?? 0))[0]
}

function workspaceChoice(project: { projectId: string; teamId: string; name: string }, organization: { name: string } | undefined, connection: DesktopTeamConnection | undefined, currentConnectionId: string | null): DesktopWorkspaceChoice {
  return {
    connectionId: connection?.connectionId ?? null,
    workspaceId: project.projectId,
    workspaceName: project.name,
    organizationId: project.teamId,
    organizationName: organization?.name ?? null,
    origin: connection?.origin ?? '',
    deviceName: connection?.deviceName ?? '',
    state: connection?.state ?? 'unconnected',
    accessLocked: connection?.accessLocked ?? false,
    network: connection?.network ?? 'unknown',
    current: connection?.connectionId === currentConnectionId,
    userCode: connection?.userCode ?? null
  }
}

function legacyChoice(connection: DesktopTeamConnection, context: DesktopTeamConnectionContext | undefined, currentConnectionId: string | null): DesktopWorkspaceChoice {
  return {
    connectionId: connection.connectionId,
    workspaceId: context?.project.projectId ?? connection.projectId,
    workspaceName: context?.project.name ?? (connection.state === 'pending' ? '等待完成连接' : '已绑定组织'),
    organizationId: context?.project.teamId ?? null,
    organizationName: context?.project.name ?? null,
    origin: connection.origin,
    deviceName: connection.deviceName,
    state: connection.state,
    accessLocked: connection.accessLocked,
    network: connection.network,
    current: connection.connectionId === currentConnectionId,
    userCode: connection.userCode
  }
}

function invitationSummary(invitation: TeamInvitation, url: string): DesktopScopeInvitation {
  return {
    invitationId: invitation.invitationId,
    url,
    organizationId: invitation.teamId,
    organizationName: invitation.teamName,
    workspaceId: invitation.projectId,
    workspaceName: invitation.projectName,
    space: invitation.space ? { id: invitation.space.id, name: invitation.space.name } : null,
    recipientKind: invitation.recipient.kind,
    recipientUsername: invitation.recipient.kind === 'local' ? invitation.recipient.username : null,
    organizationRoles: [...invitation.teamRoles],
    workspaceRoles: [...invitation.projectRoles],
    status: invitation.status,
    expiresAt: invitation.expiresAt
  }
}

function sameRoleSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((role) => right.includes(role))
}

export const desktopAccountAdapter: DesktopAccountAdapter = {
  capabilities: {
    localCredentials: true,
    accountScope: true,
    organizationManagement: true,
    invitationAcceptance: true,
    deviceConnection: true,
    memberInvitation: true
  },

  async authOptions(origin) {
    return replyValue(await requireBridge().authOptions(origin.trim()))
  },

  async loadConnectedAccounts(currentConnectionId) {
    const bridge = requireBridge()
    let [accounts, connections] = await Promise.all([
      bridge.accounts().then(replyValue),
      bridge.connections().then(replyValue)
    ])
    const activeAccounts = accounts.filter((account) => account.state === 'active')
    const scopes = new Map<string, DesktopScopeSnapshot>()
    const scopeErrors = new Map<string, string>()
    let sawExpiredSession = false
    await Promise.all(activeAccounts.map(async (account) => {
      try {
        scopes.set(account.accountId, await loadScopeForAccount(account))
      } catch (cause) {
        if (cause instanceof DesktopAccountReplyError && cause.code === 'UNAUTHORIZED') {
          sawExpiredSession = true
        } else {
          scopeErrors.set(account.accountId, cause instanceof Error ? cause.message : String(cause))
        }
      }
    }))
    // 主进程在 401 时已自动降级账号状态，这里重新拉一次账号清单以呈现真实的过期态。
    if (sawExpiredSession) {
      accounts = await bridge.accounts().then(replyValue)
    }
    const representedConnections = new Set<string>()
    const groups: DesktopAccountGroup[] = accounts.map((account) => {
      const scope = scopes.get(account.accountId) ?? { organizations: [] }
      const workspaces = scope.organizations.flatMap((organization) => organization.workspaces.map((workspace) => {
        const candidates = connections.filter((connection) => connection.accountId === account.accountId && connection.projectId === workspace.workspaceId && connection.state !== 'disconnected')
        const connection = chooseConnection(candidates, currentConnectionId)
        for (const candidate of candidates) representedConnections.add(candidate.connectionId)
        return workspaceChoice({ projectId: workspace.workspaceId, teamId: organization.organizationId, name: organization.name }, { name: organization.name }, connection, currentConnectionId)
      }))
      return {
        accountId: account.accountId,
        userId: account.person.userId,
        localUsername: account.localUsername ?? null,
        displayName: account.person.displayName,
        provider: providerOf(account.person.provider),
        origin: account.origin,
        state: account.state,
        verified: account.state === 'active',
        scopeError: account.state === 'active' ? (scopeErrors.get(account.accountId) ?? null) : null,
        workspaces
      }
    })
    // 忽略已经干净断开的历史旧设备连接，只保留依然活跃的外部/旧配对连接
    const legacyConnections = connections.filter((connection) => !representedConnections.has(connection.connectionId) && connection.state !== 'disconnected')
    const contextEntries = await Promise.all(legacyConnections.filter((connection) => connection.state === 'active' && !connection.accessLocked).map(async (connection): Promise<readonly [string, DesktopTeamConnectionContext] | null> => {
      try {
        const reply = await bridge.connectionContext(connection.connectionId)
        return reply.ok ? [connection.connectionId, reply.value] as const : null
      } catch { return null }
    }))
    const contexts = new Map(contextEntries.filter((entry): entry is readonly [string, DesktopTeamConnectionContext] => entry !== null))
    for (const connection of legacyConnections) {
      const context = contexts.get(connection.connectionId)
      const accountId = connection.accountId ?? context?.person.userId ?? connection.ownerId ?? `connection:${connection.connectionId}`
      const existing = groups.find((group) => group.accountId === accountId)
      if (existing) {
        if (!existing.workspaces.some((item) => item.connectionId === connection.connectionId)) {
          existing.workspaces.push(legacyChoice(connection, context, currentConnectionId))
        }
      } else {
        groups.push({
          accountId,
          userId: context?.person.userId ?? connection.ownerId ?? undefined,
          displayName: context?.person.displayName ?? '历史设备连接',
          provider: providerOf(context?.person.provider),
          origin: connection.origin,
          state: 'connection-only',
          verified: Boolean(context),
          scopeError: null,
          workspaces: [legacyChoice(connection, context, currentConnectionId)]
        })
      }
    }
    let pendingCommands: DesktopConnectedAccountSnapshot['pendingCommands'] = []
    try {
      const pending = await api.crux.workspacePending()
      if (pending.ok) pendingCommands = pending.data
    } catch {
      // 可选待核对队列读取失败不影响组织切换。
    }
    for (const group of groups) {
      group.workspaces.sort((left, right) => Number(right.current) - Number(left.current) || left.workspaceName.localeCompare(right.workspaceName, 'zh-CN'))
    }
    groups.sort((left, right) => Number(right.workspaces.some((item) => item.current)) - Number(left.workspaces.some((item) => item.current))
      || Number(right.state === 'active') - Number(left.state === 'active')
      || left.displayName.localeCompare(right.displayName, 'zh-CN'))
    const currentOrigin = connections.find((connection) => connection.connectionId === currentConnectionId)?.origin
    return { accounts: groups, pendingCommands, suggestedOrigin: currentOrigin ?? accounts[0]?.origin ?? connections[0]?.origin ?? null }
  },

  subscribe(onChange) {
    if (!hasIpc || !api?.teamDesktop?.onChanged) return () => {}
    return api.teamDesktop.onChanged(() => onChange())
  },

  async authenticateLocal(input) {
    const bridge = requireBridge()
    const account = input.mode === 'login'
      ? replyValue(await bridge.login({ origin: input.origin, username: input.username, password: input.password }))
      : replyValue(await bridge.register({ origin: input.origin, username: input.username, displayName: input.displayName ?? '', password: input.password }))
    return sessionOf(account)
  },

  async openAccount(accountId) {
    const account = replyValue(await requireBridge().accounts()).find((item) => item.accountId === accountId)
    if (!account || account.state !== 'active') throw new DesktopAccountReplyError({ code: 'UNAUTHORIZED', error: '该桌面账号登录已过期，请重新登录。', outcomeUnknown: false })
    return { session: sessionOf(account), scope: await loadScopeForAccount(account) }
  },

  async logoutAccount(accountId) {
    replyValue(await requireBridge().logout(accountId))
  },

  async createOrganization(session, commandId, name, spaceKey) {
    const receipt = replyValue(await requireBridge().createOrganization({
      accountId: session.accountId,
      commandId,
      name,
      ...(spaceKey ? { spaceKey } : {})
    }))
    const account = replyValue(await requireBridge().accounts()).find((item) => item.accountId === session.accountId)
    if (!account) throw new Error('组织已创建，但原桌面账号不再可用；请重新登录后核对。')
    const scope = await loadScopeForAccount(account)
    const organization = scope.organizations.find((item) => item.organizationId === receipt.result.teamId)
    const workspace = organization?.workspaces.find((item) => item.workspaceId === receipt.result.projectId)
    if (!organization || !workspace) throw new Error('组织已创建，但当前账号尚未读到该组织，请重试。')
    return { scope, organizationId: receipt.result.teamId, workspaceId: receipt.result.projectId, spaceId: receipt.result.spaceId }
  },

  async inspectInvitation(session, url) {
    return invitationSummary(replyValue(await requireBridge().inspectInvitation({ accountId: session.accountId, url })), url)
  },

  async acceptInvitation(session, commandId, invitation) {
    replyValue(await requireBridge().acceptInvitation({ accountId: session.accountId, commandId, url: invitation.url }))
    const account = replyValue(await requireBridge().accounts()).find((item) => item.accountId === session.accountId)
    if (!account) throw new Error('邀请已接受，但原桌面账号不再可用；请重新登录后核对。')
    return loadScopeForAccount(account)
  },

  async ensureDeviceConnection({ session, workspaceId, currentConnectionId }) {
    const bridge = requireBridge()
    const connections = replyValue(await bridge.connections())
    const active = chooseConnection(
      connections.filter((connection) => connection.accountId === session.accountId && connection.projectId === workspaceId && connection.state === 'active' && !connection.accessLocked),
      currentConnectionId
    )
    if (active) return { connectionId: active.connectionId }
    const deviceName = defaultDesktopDeviceName()
    const commandKey = `auto-connect:${session.accountId}:${workspaceId}:${deviceName}`
    const commandId = retainCommandId(commandKey)
    const connection = replyValue(await bridge.connectWorkspace({
      accountId: session.accountId,
      commandId,
      workspaceId,
      deviceName,
      capabilityClaims: []
    }))
    releaseCommandId(commandKey, commandId)
    return { connectionId: connection.connectionId }
  },

  async createMemberInvitation(input) {
    const recipientUsername = input.username?.trim().toLowerCase() || undefined
    const created = replyValue(await requireBridge().createInvitation({
      accountId: input.accountId,
      commandId: input.commandId,
      workspaceId: input.workspaceId,
      ...(input.spaceId ? { spaceId: input.spaceId } : {}),
      ...(recipientUsername ? { recipientUsername } : {}),
      organizationRoles: input.organizationRoles,
      projectRoles: input.workspaceRoles,
      expiresInMs: input.expiresInMs ?? (recipientUsername ? 24 * 60 * 60_000 : 7 * 24 * 60 * 60_000)
    }))
    const expectedKind = recipientUsername ? 'local' : 'link'
    if (
      created.invitation.recipient.kind !== expectedKind
      || !sameRoleSet(created.invitation.teamRoles, input.organizationRoles)
      || !sameRoleSet(created.invitation.projectRoles, input.workspaceRoles)
    ) {
      throw new DesktopAccountReplyError({ code: 'RECEIPT_MISMATCH', error: '邀请已返回，但接收方式或工作区职责与原提交不一致；不能声明创建成功。', outcomeUnknown: true })
    }
    return {
      invitationId: created.invitation.invitationId,
      url: created.url,
      expiresAt: created.invitation.expiresAt,
      recipientKind: expectedKind
    }
  },

  async listMemberInvitations(accountId, organizationId) {
    const bridge = requireBridge()
    const items = await collectPages<TeamInvitation>((cursor) => bridge.invitations({ accountId, organizationId, cursor, limit: 100 }))
    return items
      .map((item): DesktopManagedInvitation => ({
        invitationId: item.invitationId,
        organizationId: item.teamId,
        organizationName: item.teamName,
        workspaceId: item.projectId,
        space: item.space ? { id: item.space.id, name: item.space.name } : null,
        recipientKind: item.recipient.kind,
        recipientUsername: item.recipient.kind === 'local' ? item.recipient.username : null,
        organizationRoles: [...item.teamRoles],
        workspaceRoles: [...item.projectRoles],
        status: item.status,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt
      }))
      .sort((left, right) => right.createdAt - left.createdAt)
  },

  async revokeMemberInvitation(input) {
    replyValue(await requireBridge().revokeInvitation({
      accountId: input.accountId,
      commandId: input.commandId,
      invitationId: input.invitationId
    }))
  },

  async disconnect(connectionId) {
    replyValue(await requireBridge().disconnect(connectionId))
  },

  async retryPending(commandId) {
    const result = await api.crux.retryWorkspaceCommand({ commandId })
    if (!result.ok) throw new Error(result.error)
  },

  async discardPending(commandId) {
    const result = await api.crux.discardWorkspaceCommand({ commandId })
    if (!result.ok) throw new Error(result.error)
  }
}

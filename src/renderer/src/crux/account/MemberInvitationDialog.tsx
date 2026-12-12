import { useCallback, useEffect, useId, useRef, useState, type JSX } from 'react'
import { Check, ChevronRight, Copy, Link2, LoaderCircle, Plus, ShieldCheck, UserPlus, X } from 'lucide-react'
import type { TeamRole } from '@shared/team-platform'
import { Button, DisclosureGrid, Modal, Segmented, Tooltip } from '../../my/ui'
import { useCopyFeedback } from '../../utils/use-copy-feedback'
import { identityTone, orgMonogram } from '@workspace/collaboration/identity-tone'
import { inputClass, Select } from '../ui'
import { listRememberedUsernames } from '@workspace/collaboration/account/account-hints'
import { releaseCommandId, retainCommandId } from '@workspace/collaboration/account/command-identity'
import { DesktopAccountReplyError, desktopAccountAdapter, type DesktopAccountAdapter } from './desktop-account-adapter'
import type { DesktopManagedInvitation, DesktopMemberInvitationInput, DesktopMemberInvitationResult, OrganizationMembershipRole } from '@workspace/collaboration/account/model'
import './member-invitation.css'

type InviteMode = 'link' | 'local'

const OPEN_LINK_ROLES: readonly TeamRole[] = ['developer', 'product', 'pm', 'tester']
const ALL_WORKSPACE_ROLES: readonly TeamRole[] = ['developer', 'product', 'pm', 'tester', 'admin']

const DAY_MS = 24 * 60 * 60_000
const EXPIRY_OPTIONS = [
  { value: String(DAY_MS), label: '24 小时' },
  { value: String(3 * DAY_MS), label: '3 天' },
  { value: String(7 * DAY_MS), label: '7 天' }
] as const

const workspaceRoleLabels: Record<TeamRole, string> = {
  product: '产品',
  pm: '项目管理',
  developer: '开发',
  tester: '测试',
  admin: '管理员'
}

const organizationRoleLabels: Record<Exclude<OrganizationMembershipRole, 'owner'>, string> = {
  member: '普通成员',
  admin: '团队管理员'
}

const allOrganizationRoleLabels: Record<OrganizationMembershipRole, string> = {
  owner: '所有者',
  admin: '团队管理员',
  member: '普通成员'
}

function friendlyInviteError(cause: unknown): string {
  if (cause instanceof DesktopAccountReplyError) {
    if (cause.code === 'INVITATION_ROLE_RESTRICTED') {
      return '通用邀请链接仅支持授予普通成员权限；如需授予管理员权限，请切换为「指定账号邀请」。'
    }
    if (cause.code === 'CAPACITY_EXCEEDED') {
      return '当前团队待使用的邀请链接数量已达上限，请先撤销旧邀请后再试。'
    }
    if (cause.code === 'FORBIDDEN') {
      return '当前账号没有该团队或空间的邀请管理权限。'
    }
    if (cause.code === 'INVITATION_CONFLICT') {
      return '目标账号或空间状态已变化，暂时无法完成操作，请刷新后重试。'
    }
  }
  return cause instanceof Error ? cause.message : String(cause)
}

export interface InvitationTarget {
  accountId: string
  origin?: string
  organizationId: string
  organizationName: string
  workspaceId: string
  workspaceName: string
}

export interface MemberInvitationDialogProps {
  open: boolean
  currentConnectionId: string | null
  target?: InvitationTarget | null
  currentSpace?: { id: string; name: string }
  onClose: () => void
  adapter?: DesktopAccountAdapter
}

export function MemberInvitationDialog({
  open,
  currentConnectionId,
  target = null,
  currentSpace,
  onClose,
  adapter = desktopAccountAdapter
}: MemberInvitationDialogProps): JSX.Element {
  const fieldId = useId()
  const [owner, setOwner] = useState<InvitationTarget | null>(target)
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [usernameError, setUsernameError] = useState<string | null>(null)
  const [outcomeUnknown, setOutcomeUnknown] = useState(false)
  const [inviteMode, setInviteMode] = useState<InviteMode>('link')
  const [username, setUsername] = useState('')
  const [organizationRole, setOrganizationRole] = useState<Exclude<OrganizationMembershipRole, 'owner'>>('member')
  const [workspaceRoles, setWorkspaceRoles] = useState<TeamRole[]>(['developer'])
  const [expiresInMs, setExpiresInMs] = useState<number>(7 * DAY_MS)
  const [includeSpace, setIncludeSpace] = useState(Boolean(currentSpace))
  const [result, setResult] = useState<DesktopMemberInvitationResult | null>(null)
  const [managedInvitations, setManagedInvitations] = useState<DesktopManagedInvitation[]>([])
  const [loadingInvitations, setLoadingInvitations] = useState(false)
  const [invitationsOpen, setInvitationsOpen] = useState(false)
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [revokeError, setRevokeError] = useState<string | null>(null)
  const requestTicket = useRef(0)
  const listTicket = useRef(0)
  const scope = useRef<string | null>(null)
  const command = useRef<{ key: string; id: string } | null>(null)
  const usernameRef = useRef<HTMLInputElement>(null)
  const copy = useCopyFeedback(result?.url ?? 'member-invitation')

  const loadManagedInvitations = useCallback(async (targetOwner: InvitationTarget): Promise<void> => {
    if (!adapter.listMemberInvitations) return
    const ticket = ++listTicket.current
    setLoadingInvitations(true)
    try {
      const rows = await adapter.listMemberInvitations(targetOwner.accountId, targetOwner.organizationId)
      if (ticket !== listTicket.current) return
      const now = Date.now()
      const activeRows = rows
        .filter((item) => item.status === 'pending' && item.expiresAt > now)
        .sort((left, right) => right.createdAt - left.createdAt)
      setManagedInvitations(activeRows)
    } catch {
      if (ticket === listTicket.current) setManagedInvitations([])
    } finally {
      if (ticket === listTicket.current) setLoadingInvitations(false)
    }
  }, [adapter])

  useEffect(() => {
    if (!open) {
      requestTicket.current++
      listTicket.current++
      setInvitationsOpen(false)
      setConfirmRevokeId(null)
      setRevokingId(null)
      setRevokeError(null)
      setManagedInvitations([])
      return
    }
    const ticket = ++requestTicket.current
    setSubmitting(false)
    setUsernameError(null)
    setConfirmRevokeId(null)
    setRevokingId(null)
    setRevokeError(null)
    const nextScope = JSON.stringify([target?.accountId ?? null, target?.workspaceId ?? null, currentConnectionId, currentSpace?.id ?? null])
    setError(scope.current === nextScope && outcomeUnknown ? '暂时无法确认是否创建成功。请重试同一邀请，以便核对结果。' : null)
    setResult(null)
    if (scope.current !== nextScope) {
      scope.current = nextScope
      setOutcomeUnknown(false)
      setInviteMode('link')
      setOrganizationRole('member')
      setWorkspaceRoles(['developer'])
      setExpiresInMs(7 * DAY_MS)
      setIncludeSpace(Boolean(currentSpace))
      setUsername('')
      setInvitationsOpen(false)
    }
    command.current = null

    if (target) {
      setOwner(target)
      setLoading(false)
      return
    }

    setOwner(null)
    setLoading(true)
    void adapter.loadConnectedAccounts(currentConnectionId).then((snapshot) => {
      if (ticket !== requestTicket.current) return
      for (const account of snapshot.accounts) {
        if (account.state !== 'active') continue
        const workspace = account.workspaces.find((item) => item.connectionId === currentConnectionId && item.current)
          ?? account.workspaces.find((item) => item.current)
        if (workspace?.organizationId && workspace.workspaceId) {
          setOwner({
            accountId: account.accountId,
            origin: account.origin,
            organizationId: workspace.organizationId,
            organizationName: workspace.organizationName ?? workspace.workspaceName,
            workspaceId: workspace.workspaceId,
            workspaceName: workspace.workspaceName
          })
          return
        }
      }
      setError('当前团队暂不可创建邀请，请确认对应团队账号处于已登录状态。')
    }).catch((cause) => {
      if (ticket === requestTicket.current) setError(friendlyInviteError(cause))
    }).finally(() => {
      if (ticket === requestTicket.current) setLoading(false)
    })
    return () => { requestTicket.current++ }
  }, [adapter, currentConnectionId, currentSpace?.id, open, outcomeUnknown, target])

  useEffect(() => {
    if (!open || !owner) return
    void loadManagedInvitations(owner)
    return () => { listTicket.current++ }
  }, [loadManagedInvitations, open, owner])

  const suggestedAccounts = open && owner
    ? listRememberedUsernames(owner.origin, owner.accountId)
    : []

  const switchMode = (nextMode: InviteMode): void => {
    if (submitting || outcomeUnknown || inviteMode === nextMode) return
    setInviteMode(nextMode)
    setError(null)
    setUsernameError(null)
    setResult(null)
    command.current = null
    if (nextMode === 'link') {
      // 通用邀请链接强制普通成员边界，避免切回后残留管理员权限导致误报
      setOrganizationRole('member')
      setWorkspaceRoles((current) => {
        const safe = current.filter((role) => role !== 'admin')
        return safe.length > 0 ? safe : ['developer']
      })
      setExpiresInMs(7 * DAY_MS)
    } else {
      setExpiresInMs(DAY_MS)
      window.requestAnimationFrame(() => usernameRef.current?.focus())
    }
  }

  const toggleRole = (role: TeamRole): void => {
    setResult(null)
    setOutcomeUnknown(false)
    setError(null)
    setWorkspaceRoles((current) => current.includes(role) ? current.filter((item) => item !== role) : [...current, role])
  }

  const resetForNextInvite = (): void => {
    setResult(null)
    setUsername('')
    setUsernameError(null)
    setError(null)
    setOutcomeUnknown(false)
    command.current = null
    if (inviteMode === 'local') {
      window.requestAnimationFrame(() => usernameRef.current?.focus())
    }
  }

  const submit = async (): Promise<void> => {
    if (submitting || !owner || result) return
    const isTargeted = inviteMode === 'local'
    const normalizedUsername = isTargeted ? username.trim().toLowerCase() : undefined
    if (isTargeted) {
      if (!normalizedUsername) {
        setUsernameError('请输入被邀请成员的用户名')
        usernameRef.current?.focus()
        return
      }
      if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(normalizedUsername)) {
        setUsernameError('3～64 位字母数字开头，支持 . _ -')
        usernameRef.current?.focus()
        return
      }
    }
    const effectiveOrgRoles: Array<Exclude<OrganizationMembershipRole, 'owner'>> = isTargeted ? [organizationRole] : ['member']
    const effectiveWorkspaceRoles = isTargeted
      ? workspaceRoles
      : workspaceRoles.filter((role) => role !== 'admin')
    if (effectiveWorkspaceRoles.length === 0) {
      setError('请至少选择一项协作职责。')
      return
    }
    if (!adapter.capabilities.memberInvitation) {
      setError('当前无法创建邀请，请重新打开应用后重试。')
      return
    }
    const input: DesktopMemberInvitationInput = {
      accountId: owner.accountId,
      workspaceId: owner.workspaceId,
      ...(normalizedUsername ? { username: normalizedUsername } : {}),
      organizationRoles: effectiveOrgRoles,
      workspaceRoles: effectiveWorkspaceRoles,
      expiresInMs,
      ...(includeSpace && currentSpace ? { spaceId: currentSpace.id } : {})
    }
    const key = JSON.stringify(input)
    if (command.current?.key !== key) command.current = { key, id: retainCommandId(`member-invitation:${key}`) }
    const commandId = command.current.id
    const ticket = ++requestTicket.current
    setSubmitting(true)
    setError(null)
    setUsernameError(null)
    try {
      const created = await adapter.createMemberInvitation({ ...input, commandId })
      if (ticket !== requestTicket.current) return
      setResult(created)
      setOutcomeUnknown(false)
      releaseCommandId(`member-invitation:${key}`, commandId)
      command.current = null
      void loadManagedInvitations(owner)
    } catch (cause) {
      if (ticket === requestTicket.current) {
        if (cause instanceof DesktopAccountReplyError && cause.outcomeUnknown) {
          setOutcomeUnknown(true)
          setError('暂时无法确认是否创建成功。请重试同一邀请，以便核对结果。')
        } else {
          setError(friendlyInviteError(cause))
        }
      }
    } finally {
      if (ticket === requestTicket.current) setSubmitting(false)
    }
  }

  const handleRevoke = async (item: DesktopManagedInvitation): Promise<void> => {
    if (!owner || !adapter.revokeMemberInvitation || revokingId || submitting) return
    const cmdKey = `revoke-invitation:${owner.accountId}:${item.invitationId}`
    const commandId = retainCommandId(cmdKey)
    setRevokingId(item.invitationId)
    setRevokeError(null)
    try {
      await adapter.revokeMemberInvitation({
        accountId: owner.accountId,
        commandId,
        invitationId: item.invitationId
      })
      releaseCommandId(cmdKey, commandId)
      setConfirmRevokeId(null)
      setManagedInvitations((current) => current.filter((row) => row.invitationId !== item.invitationId))
      if (result?.invitationId === item.invitationId) {
        setResult(null)
      }
      void loadManagedInvitations(owner)
    } catch (cause) {
      if (cause instanceof DesktopAccountReplyError && cause.outcomeUnknown) {
        setRevokeError('暂时无法确认是否撤销成功，请再次点击「确认撤销」核对结果。')
      } else {
        releaseCommandId(cmdKey, commandId)
        setRevokeError(friendlyInviteError(cause))
      }
    } finally {
      setRevokingId(null)
    }
  }

  const visibleRoles = inviteMode === 'link' ? OPEN_LINK_ROLES : ALL_WORKSPACE_ROLES
  const selectedRoleSummary = workspaceRoles
    .filter((role) => visibleRoles.includes(role))
    .map((role) => workspaceRoleLabels[role])
    .join('、')

  const disabledReason = !owner
    ? '团队身份不可用'
    : inviteMode === 'local' && !username.trim()
      ? '请先输入对方用户名'
      : workspaceRoles.filter((role) => visibleRoles.includes(role)).length === 0
        ? '请至少选择一项协作职责'
        : !adapter.capabilities.memberInvitation
          ? '当前版本不支持创建邀请'
          : null

  return (
    <Modal open={open} onClose={() => { if (!submitting && !revokingId) onClose() }} width={560} ariaLabel="邀请成员" placement="center">
      <form className="member-invite" noValidate onSubmit={(event) => { event.preventDefault(); void submit() }}>
        <header className="member-invite-header">
          <div className="member-invite-title-group">
            {owner ? (
              <span
                className="member-invite-org-badge collab-tone-solid"
                data-tone={identityTone(owner.organizationName)}
                aria-hidden="true"
              >
                {orgMonogram(owner.organizationName, 'T')}
              </span>
            ) : (
              <span className="member-invite-org-badge is-icon" aria-hidden="true">
                <UserPlus size={16} />
              </span>
            )}
            <div className="min-w-0 flex-1">
              <h2>邀请成员加入{owner ? `「${owner.organizationName}」` : ''}</h2>
              <p>
                {owner
                  ? inviteMode === 'link'
                    ? '生成通用链接发给同事，对方注册或登录后即可加入'
                    : '限定单个用户名使用的一次性链接，可授予管理员权限'
                  : loading
                    ? '正在读取可邀请的团队…'
                    : '团队身份不可用'}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="my-icon-control"
            disabled={submitting || Boolean(revokingId)}
            onClick={onClose}
            aria-label="关闭邀请窗口"
          >
            <X size={16} />
          </button>
        </header>

        <div className="member-invite-body my-scrollbar">
          {loading && (
            <p className="member-invite-loading" role="status">
              <LoaderCircle className="account-spinner" size={15} />
              正在读取邀请范围…
            </p>
          )}

          {!loading && owner && (
            result ? (
              <div className="member-invite-result" role="status">
                <div className="member-invite-result-head">
                  <span className="member-invite-result-icon" aria-hidden="true">
                    <Check size={16} strokeWidth={2.4} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <strong>{result.recipientKind === 'link' ? '通用邀请链接已生成' : '专属邀请链接已生成'}</strong>
                    <p>
                      {result.recipientKind === 'link' ? (
                        <>直接发给需要加入「{owner.organizationName}」的同事即可，对方未注册也能先注册再粘贴加入。</>
                      ) : (
                        <>请发给 <code>@{username.trim().toLowerCase()}</code>，对方登录或以此用户名注册后粘贴即可加入。</>
                      )}
                    </p>
                  </div>
                </div>

                <div className="member-invite-copy">
                  <input className={`${inputClass} font-mono`} readOnly value={result.url} aria-label="邀请链接" onFocus={(e) => e.currentTarget.select()} />
                  <Button variant="primary" size="sm" disabled={copy.status === 'copying'} onClick={() => void copy.copy(result.url)}>
                    {copy.status === 'copied' ? <Check size={13} /> : <Copy size={13} />}
                    {copy.status === 'copied' ? '已复制' : copy.status === 'error' ? '复制失败' : '复制链接'}
                  </Button>
                </div>

                <div className="member-invite-result-meta">
                  <span>
                    有效期至 {new Date(result.expiresAt).toLocaleString('zh-CN')}
                    {selectedRoleSummary ? ` · ${result.recipientKind === 'link' ? '普通成员' : organizationRoleLabels[organizationRole]}（${selectedRoleSummary}）` : ''}
                  </span>
                  <button type="button" className="member-invite-next" onClick={resetForNextInvite}>
                    <Plus size={12} />
                    <span>{result.recipientKind === 'link' ? '再生成一条' : '继续邀请下一位'}</span>
                  </button>
                </div>
              </div>
            ) : (
              <>
                <Segmented value={inviteMode} ariaLabel="选择邀请方式" className="member-invite-mode-segmented">
                  <button
                    type="button"
                    className="my-segment member-invite-mode-segment"
                    aria-pressed={inviteMode === 'link'}
                    disabled={submitting || outcomeUnknown}
                    onClick={() => switchMode('link')}
                  >
                    <Link2 size={14} />
                    <span>通用邀请链接</span>
                  </button>
                  <button
                    type="button"
                    className="my-segment member-invite-mode-segment"
                    aria-pressed={inviteMode === 'local'}
                    disabled={submitting || outcomeUnknown}
                    onClick={() => switchMode('local')}
                  >
                    <ShieldCheck size={14} />
                    <span>指定账号邀请</span>
                  </button>
                </Segmented>

                <DisclosureGrid open={inviteMode === 'local'} innerClassName="member-invite-targeted-section">
                  <div className="member-invite-field">
                    <div className="member-invite-field-head">
                      <label htmlFor={`${fieldId}-username`}>对方团队用户名</label>
                      <span
                        className="member-invite-field-note"
                        data-tone={usernameError ? 'danger' : 'muted'}
                        role={usernameError ? 'alert' : undefined}
                      >
                        {usernameError ?? '支持先发邀请，对方再按此用户名注册'}
                      </span>
                    </div>
                    <input
                      id={`${fieldId}-username`}
                      ref={usernameRef}
                      className={inputClass}
                      value={username}
                      disabled={submitting || outcomeUnknown}
                      aria-invalid={Boolean(usernameError) || undefined}
                      onChange={(event) => {
                        setUsername(event.target.value)
                        setUsernameError(null)
                        setError(null)
                      }}
                      placeholder="例如：zhangsan（3~64 位小写字母或数字）"
                      autoComplete="off"
                      spellCheck={false}
                    />
                    {suggestedAccounts.length > 0 && (
                      <div className="member-invite-suggestions">
                        <span>本机其他账号：</span>
                        {suggestedAccounts.map((item) => (
                          <button
                            key={item.accountId}
                            type="button"
                            className="member-invite-suggestion-chip"
                            disabled={submitting || outcomeUnknown}
                            onClick={() => {
                              setUsername(item.username)
                              setUsernameError(null)
                              setError(null)
                            }}
                          >
                            <span>{item.displayName}</span>
                            <code>@{item.username}</code>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </DisclosureGrid>

                <div className="member-invite-two-col">
                  {inviteMode === 'local' && (
                    <div className="member-invite-field">
                      <div className="member-invite-field-head">
                        <label htmlFor={`${fieldId}-orgRole`}>团队角色</label>
                      </div>
                      <Select
                        className="w-full"
                        value={organizationRole}
                        disabled={submitting || outcomeUnknown}
                        onChange={(value) => setOrganizationRole(value as Exclude<OrganizationMembershipRole, 'owner'>)}
                        options={(['member', 'admin'] as const).map((role) => ({ value: role, label: organizationRoleLabels[role] }))}
                      />
                    </div>
                  )}

                  <div className={`member-invite-field ${inviteMode === 'link' && !currentSpace ? 'member-invite-span-full' : ''}`}>
                    <div className="member-invite-field-head">
                      <label htmlFor={`${fieldId}-expiry`}>链接有效期</label>
                    </div>
                    <Select
                      className="w-full"
                      value={String(expiresInMs)}
                      disabled={submitting || outcomeUnknown}
                      onChange={(value) => setExpiresInMs(Number(value))}
                      options={EXPIRY_OPTIONS.map((item) => ({ value: item.value, label: item.label }))}
                    />
                  </div>

                  {currentSpace && (
                    <div className={`member-invite-field ${inviteMode === 'local' ? 'member-invite-span-full' : ''}`}>
                      <div className="member-invite-field-head">
                        <label htmlFor={`${fieldId}-space`}>自动加入空间</label>
                      </div>
                      <Select
                        className="w-full"
                        value={includeSpace ? 'current' : 'none'}
                        disabled={submitting || outcomeUnknown}
                        onChange={(value) => setIncludeSpace(value === 'current')}
                        options={[
                          { value: 'current', label: currentSpace.name },
                          { value: 'none', label: '仅加入团队，暂不指定空间' }
                        ]}
                      />
                    </div>
                  )}
                </div>

                <div className="member-invite-field">
                  <div className="member-invite-field-head">
                    <span>协作职责</span>
                    <span className="member-invite-field-note" data-tone="muted">
                      {inviteMode === 'link' ? '默认授予普通成员 · 可多选' : '可多选，至少选 1 项'}
                    </span>
                  </div>
                  <div className="member-invite-role-pills" role="group" aria-label="协作职责">
                    {visibleRoles.map((role) => {
                      const active = workspaceRoles.includes(role)
                      return (
                        <button
                          key={role}
                          type="button"
                          role="checkbox"
                          aria-checked={active}
                          disabled={submitting || outcomeUnknown}
                          className="member-invite-role-pill"
                          data-checked={active || undefined}
                          onClick={() => toggleRole(role)}
                        >
                          <span className="member-invite-role-check" aria-hidden="true">
                            {active && <Check size={10} strokeWidth={2.5} />}
                          </span>
                          <span>{workspaceRoleLabels[role]}</span>
                        </button>
                      )
                    })}
                  </div>
                  {inviteMode === 'link' && (
                    <p className="member-invite-hint">
                      有效期内可供多位同事重复使用，并随时可撤销。如需授予管理员权限，请切换上方「指定账号邀请」。
                    </p>
                  )}
                </div>
              </>
            )
          )}

          <DisclosureGrid open={Boolean(error)}>
            {error && <div className="member-invite-alert" role="alert">{error}</div>}
          </DisclosureGrid>

          {!loading && owner && adapter.listMemberInvitations && (loadingInvitations || managedInvitations.length > 0) && (
            <section className="member-invite-managed" aria-label="有效邀请链接管理">
              <button
                type="button"
                className="member-invite-managed-toggle"
                aria-expanded={invitationsOpen}
                onClick={() => setInvitationsOpen((value) => !value)}
              >
                <ChevronRight
                  size={13}
                  className="my-disclosure-chevron shrink-0"
                  data-open={invitationsOpen || undefined}
                />
                <span className="member-invite-managed-title">有效邀请链接</span>
                <span className="member-invite-managed-count">
                  {loadingInvitations && managedInvitations.length === 0 ? '…' : managedInvitations.length}
                </span>
                <span className="member-invite-managed-action-hint">
                  {invitationsOpen ? '收起' : '查看或撤销'}
                </span>
              </button>

              <DisclosureGrid open={invitationsOpen}>
                <div className="member-invite-managed-panel">
                  <p className="member-invite-managed-note">
                    为保护密钥安全，已生成的链接不再次显示密钥，仅可查看状态或随时撤销。
                  </p>
                  {revokeError && (
                    <div className="member-invite-alert" role="alert">{revokeError}</div>
                  )}
                  <ul className="member-invite-managed-list">
                    {managedInvitations.map((item) => {
                      const isConfirming = confirmRevokeId === item.invitationId
                      const isRevoking = revokingId === item.invitationId
                      const orgRolesText = item.organizationRoles.map((role) => allOrganizationRoleLabels[role]).join('、')
                      const wsRolesText = item.workspaceRoles.map((role) => workspaceRoleLabels[role]).join('、')
                      return (
                        <li key={item.invitationId} className="member-invite-managed-row">
                          <div className="member-invite-managed-main">
                            <div className="member-invite-managed-top">
                              <span
                                className="member-invite-managed-kind"
                                data-kind={item.recipientKind}
                              >
                                {item.recipientKind === 'link' ? '通用链接' : '指定账号'}
                              </span>
                              <strong className="member-invite-managed-target">
                                {item.recipientKind === 'link'
                                  ? '有效期内多人可用'
                                  : item.recipientUsername
                                    ? `@${item.recipientUsername}`
                                    : '指定成员'}
                              </strong>
                            </div>
                            <div className="member-invite-managed-sub">
                              <span>{orgRolesText}{wsRolesText ? ` · ${wsRolesText}` : ''}</span>
                              {item.space && <span> · 空间「{item.space.name}」</span>}
                              <span className="tabular-nums"> · 有效至 {new Date(item.expiresAt).toLocaleString('zh-CN')}</span>
                            </div>
                          </div>

                          {adapter.revokeMemberInvitation && (
                            <div className="member-invite-managed-actions">
                              {isConfirming ? (
                                <>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={isRevoking}
                                    onClick={() => { setConfirmRevokeId(null); setRevokeError(null) }}
                                  >
                                    取消
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="danger"
                                    disabled={isRevoking}
                                    onClick={() => void handleRevoke(item)}
                                  >
                                    {isRevoking && <LoaderCircle size={12} className="account-spinner" aria-hidden="true" />}
                                    确认撤销
                                  </Button>
                                </>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={submitting || Boolean(revokingId)}
                                  onClick={() => { setConfirmRevokeId(item.invitationId); setRevokeError(null) }}
                                >
                                  撤销
                                </Button>
                              )}
                            </div>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                </div>
              </DisclosureGrid>
            </section>
          )}
        </div>

        <footer className="member-invite-footer">
          <Button variant="ghost" size="sm" disabled={submitting || Boolean(revokingId)} onClick={onClose}>
            {result ? '完成' : '取消'}
          </Button>
          {!result && (() => {
            const btn = (
              <Button type="submit" variant="primary" size="sm" disabled={loading || submitting || Boolean(disabledReason)}>
                {submitting ? <LoaderCircle size={13} className="account-spinner" aria-hidden="true" /> : <Link2 size={13} aria-hidden="true" />}
                {submitting ? '正在生成…' : outcomeUnknown ? '核对并重试' : inviteMode === 'link' ? '生成通用邀请链接' : '生成专属邀请链接'}
              </Button>
            )
            return disabledReason ? <Tooltip label={disabledReason}>{btn}</Tooltip> : btn
          })()}
        </footer>
      </form>
    </Modal>
  )
}

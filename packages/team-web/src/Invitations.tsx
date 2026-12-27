import { useRef, useState } from 'react'
import { Button, Checkbox, CopyMorphIcon, DisclosureGrid, LazyStage, ModalPresence, SummaryDisclosure } from '@workspace/controls/ui'
import { useCopyFeedback } from '@workspace/controls/use-copy-feedback'
import { cruxRemoteSnapshotSchema } from '@shared/crux-remote'
import { teamLocalUsernameSchema } from '@shared/team-auth'
import { isOpenInvitationRoleSafe, teamInvitationSchema, teamInvitationTokenSchema, type TeamInvitation } from '@shared/team-invitations'
import { ApiError, isClientSession, request } from './client'
import { teamIdSchema, teamMembershipRoleSchema, teamRoleSchema, teamProjectSchema, type TeamProject, type TeamSession } from './contracts'
import { usePage, useQuery, useWrite } from './hooks'
import { sessionKeys } from './session-keys'
import { ErrorLine, Modal, Notice, Pager, roleName, TeamSelect, time } from './ui'

export type InvitationIntent = { invitationId: string; token: string }
const INVITATION_STORAGE = sessionKeys.invitation
function parseInvitation(url: URL): InvitationIntent | null {
  const invitationId = url.searchParams.get('invitation')
  const token = new URLSearchParams(url.hash.slice(1)).get('token')
  const parsedId = teamIdSchema.safeParse(invitationId), parsedToken = teamInvitationTokenSchema.safeParse(token)
  return parsedId.success && parsedToken.success ? { invitationId: parsedId.data, token: parsedToken.data } : null
}
export function invitationFromLocation(): InvitationIntent | null {
  const url = new URL(location.href)
  if (url.searchParams.has('invitation')) return parseInvitation(url)
  try {
    const raw = sessionStorage.getItem(INVITATION_STORAGE)
    if (!raw) return null
    const stored: unknown = JSON.parse(raw)
    if (!stored || typeof stored !== 'object' || !('invitationId' in stored) || !('token' in stored)) return null
    const id = teamIdSchema.safeParse(stored.invitationId), token = teamInvitationTokenSchema.safeParse(stored.token)
    return id.success && token.success ? { invitationId: id.data, token: token.data } : null
  } catch { return null }
}
export function rememberInvitation(invitation: InvitationIntent | null): boolean {
  try {
    if (invitation) sessionStorage.setItem(INVITATION_STORAGE, JSON.stringify(invitation))
    else sessionStorage.removeItem(INVITATION_STORAGE)
    return true
  } catch { return false }
}
export function invitationReturnTo(): string {
  const url = new URL(location.href)
  url.searchParams.delete('invitation')
  const fragment = new URLSearchParams(url.hash.slice(1))
  if (fragment.has('token')) { fragment.delete('token'); url.hash = fragment.toString() }
  return url.pathname + url.search + url.hash
}
export function InvitationLinkForm({ mode, onOpen }: { mode: 'disclosure' | 'inline'; onOpen: (invitation: InvitationIntent) => void }) {
  const [link, setLink] = useState(''), [error, setError] = useState('')
  const form = <form className="team-invitation-form" onSubmit={(event) => {
    event.preventDefault()
    let invitation: InvitationIntent | null = null
    try { const url = new URL(link.trim(), location.origin); if (url.origin === location.origin) invitation = parseInvitation(url) } catch { /* Invalid links stay in the field for correction. */ }
    if (!invitation) { setError('邀请链接不完整或不属于此站点，请重新复制完整链接。'); return }
    onOpen(invitation); setLink(''); setError('')
  }}>
    <label>邀请链接
      <input className="my-input" aria-label="要接受的邀请链接" aria-invalid={Boolean(error)} value={link}
        autoComplete="off" spellCheck={false} maxLength={4096} required
        onChange={(event) => { setLink(event.target.value); setError('') }} />
    </label>
    <ErrorLine>{error}</ErrorLine>
    <Button type="submit" variant="outline" disabled={!link.trim()}>核对邀请</Button>
  </form>
  return mode === 'disclosure'
    ? <SummaryDisclosure summary="已有邀请链接" className="team-login-invitation">{form}</SummaryDisclosure>
    : form
}
function randomInvitationToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return 'ti_' + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function recipientSummary(recipient: TeamInvitation['recipient']): string {
  if (recipient.kind === 'link') return '通用邀请链接（有效期内多人可用）'
  if (recipient.kind === 'person') return `人员 ID: ${recipient.userId}`
  if (recipient.kind === 'local') return `本地账号: ${recipient.username}`
  return `OIDC subject: ${recipient.subject}`
}
export function Invitations({ teamId, project, session }: { teamId: string; project: TeamProject | null; session: TeamSession }) {
  const invitations = usePage(`${session.person.userId}:${teamId}`, `/api/invitations?teamId=${encodeURIComponent(teamId)}`, teamInvitationSchema)
  const [creating, setCreating] = useState(false), [revoking, setRevoking] = useState<TeamInvitation | null>(null)
  return <section className="settings-section">
    <header>
      <h2>邀请链接</h2>
      <Button variant="outline" size="sm" onClick={() => setCreating(true)}>邀请加入团队和工作区</Button>
    </header>
    {invitations.items.map((invitation) => <div className="member-row" key={invitation.invitationId}><div><strong>{invitation.teamName} / {invitation.projectName}{invitation.space ? ` / ${invitation.space.name}` : ''}</strong><small>{recipientSummary(invitation.recipient)} · {({ pending: '可使用', accepted: '已接受', expired: '已过期', revoked: '已撤销' })[invitation.status]} · {time(invitation.expiresAt)}</small><small>团队：{invitation.teamRoles.map(roleName).join(' · ')}；工作区：{invitation.projectRoles.map(roleName).join(' · ')}；空间：{invitation.space ? '成员' : '未指定'}</small></div>{invitation.status === 'pending' && <Button variant="ghost" size="sm" onClick={() => setRevoking(invitation)}>撤销邀请</Button>}</div>)}
    <Pager page={invitations} />
    <ModalPresence value={creating}>
      {() => <CreateInvitation teamId={teamId} project={project} session={session}
        onClose={() => { setCreating(false); invitations.refresh() }} onCreated={invitations.refresh} />}
    </ModalPresence>
    <ModalPresence value={revoking}>
      {(target) => <RevokeInvitation key={target.invitationId} invitation={target}
        onClose={() => setRevoking(null)} onDone={() => { setRevoking(null); invitations.refresh() }} />}
    </ModalPresence>
  </section>
}
export function CreateInvitation({ teamId, project, space, onClose, onCreated, session }: { teamId: string; project: TeamProject | null; space?: { id: string; name: string } | null; onClose: () => void; onCreated: () => void; session: TeamSession }) {
  const projects = usePage(`invitation-projects:${teamId}`, '/api/projects', teamProjectSchema)
  const [projectId, setProject] = useState(project?.teamId === teamId ? project.projectId : ''), [spaceId, setSpace] = useState(space?.id ?? '')
  const spaces = useQuery(`invitation-spaces:${session.person.userId}:${projectId}`, async (signal) => {
    try { return await request(`/api/projects/${projectId}/crux/snapshot`, cruxRemoteSnapshotSchema, { signal, notifyDenied: false }) }
    catch (error) { if (error instanceof ApiError && error.status === 403) throw new Error('当前账号无法读取此工作区的空间。'); throw error }
  }, Boolean(projectId))
  const manageableSpaces = spaces.value?.snapshot.spaces.filter((space) => !space.archived && (space.visibility !== 'private' || space.memberIds.includes(session.person.userId)) && (spaces.value?.actor.role !== 'member' || space.ownerId === session.person.userId && space.memberIds.includes(session.person.userId))) ?? []
  const [recipientKind, setKind] = useState<'link' | 'local' | 'person' | 'oidc-subject'>('link'), [recipient, setRecipient] = useState('')
  const [teamRoles, setTeamRoles] = useState<string[]>(['member']), [projectRoles, setProjectRoles] = useState<string[]>(['developer'])
  const [days, setDays] = useState(7), [token] = useState(randomInvitationToken), [link, setLink] = useState('')
  const clipboard = useCopyFeedback(link)
  const isOpen = recipientKind === 'link'
  const effectiveTeamRoles = isOpen ? ['member'] : teamRoles
  const effectiveProjectRoles = isOpen ? projectRoles.filter((role) => role !== 'admin') : projectRoles
  const write = useWrite('/api/invitations', teamInvitationSchema, projectId || null, (result) => {
    const url = new URL('/', location.origin); url.searchParams.set('invitation', result.invitationId); url.hash = new URLSearchParams({ token }).toString()
    setLink(url.href); onCreated()
  })
  const locked = write.busy || write.uncertain
  const invalidTarget = !projects.items.some((item) => item.projectId === projectId && item.teamId === teamId)
    || (spaceId !== '' && !write.uncertain && !manageableSpaces.some((item) => item.id === spaceId))
  const invalidRecipient = (!isOpen && !recipient)
    || recipientKind === 'person' && !teamIdSchema.safeParse(recipient).success
    || recipientKind === 'local' && !teamLocalUsernameSchema.safeParse(recipient).success
  const invalidRoles = !effectiveTeamRoles.length || !effectiveProjectRoles.length
    || isOpen && !isOpenInvitationRoleSafe(effectiveTeamRoles, effectiveProjectRoles)
  const disabled = write.busy || invalidTarget || invalidRecipient || invalidRoles
  return <Modal title="创建邀请链接" onClose={onClose}>
    {link ? (
      <div className="team-invitation-result my-decision-enter">
        <Notice>关闭后无法再次查看此链接</Notice>
        <label>{isOpen ? '通用邀请链接' : '专属邀请链接'}
          <input className="my-input" aria-label="邀请链接" value={link} readOnly onFocus={(event) => event.currentTarget.select()} />
        </label>
        <Button variant="outline" disabled={clipboard.status === 'copying'} onClick={() => void clipboard.copy(link)}>
          <CopyMorphIcon size={14} copied={clipboard.status === 'copied'} />复制链接
        </Button>
        {clipboard.status === 'copied' && <span role="status" className="sr-only">已复制邀请链接</span>}
        {clipboard.status === 'error' && <ErrorLine>复制失败，请手动复制链接</ErrorLine>}
      </div>
    ) : <form onSubmit={(event) => {
      event.preventDefault()
      if (disabled || !isClientSession(session)) return
      void write.submit({
        teamId, projectId, ...(spaceId ? { spaceId } : {}),
        teamRoles: effectiveTeamRoles, projectRoles: effectiveProjectRoles,
        token, expiresInMs: days * 24 * 60 * 60_000,
        recipient: recipientKind === 'link' ? { kind: 'link' }
          : recipientKind === 'local' ? { kind: 'local', username: recipient }
            : recipientKind === 'person' ? { kind: 'person', userId: recipient }
              : { kind: 'oidc-subject', subject: recipient }
      })
    }}>
    <fieldset disabled={locked}>
      <label>目标工作区
        <TeamSelect label="邀请工作区" value={projectId} placeholder="选择工作区" disabled={locked}
          options={projects.items.filter((item) => item.teamId === teamId).map((item) => ({ value: item.projectId, label: item.name }))}
          onChange={(next) => { setProject(next); setSpace('') }} />
      </label>
      <Pager page={projects} />
      <label>协作空间（选填）
        <TeamSelect label="邀请空间" value={spaceId} placeholder={spaces.loading ? '正在核对空间…' : '空间不可用'}
          disabled={locked || !projectId || spaces.loading || Boolean(spaces.error)}
          options={[{ value: '', label: '不指定空间' }, ...manageableSpaces.map((item) => ({ value: item.id, label: item.name }))]}
          onChange={setSpace} />
      </label>
      <ErrorLine>{spaces.error}</ErrorLine>
      {spaces.error && <Button variant="outline" onClick={spaces.refresh}>重新读取空间</Button>}
      <div>
        <label>邀请方式
          <TeamSelect<TeamInvitation['recipient']['kind']> label="邀请账号类型" value={recipientKind} disabled={locked}
            options={[
              { value: 'link', label: '通用邀请链接' },
              { value: 'local', label: '指定本地用户名' },
              { value: 'oidc-subject', label: 'GitLab / 身份提供方 subject' },
              { value: 'person', label: '已有人员 ID' }
            ]}
            onChange={(next) => {
              setKind(next)
              setRecipient('')
              if (next === 'link') {
                setTeamRoles(['member'])
                setProjectRoles((prev) => {
                  const safe = prev.filter((role) => role !== 'admin')
                  return safe.length ? safe : ['developer']
                })
              }
            }} />
        </label>
        <DisclosureGrid open={!isOpen} mode="flow">
          <fieldset className="team-form-reveal" disabled={isOpen || locked}>
            <label>{recipientKind === 'local' ? '本地用户名' : recipientKind === 'person' ? '人员 ID' : 'OIDC subject'}
              <input className="my-input" aria-label="邀请接收账号" value={recipient} maxLength={512}
                required={!isOpen} onChange={(event) => setRecipient(event.target.value.trim())} />
            </label>
            <RoleChoices label="团队权限" options={teamMembershipRoleSchema.options} selected={teamRoles} change={setTeamRoles} />
          </fieldset>
        </DisclosureGrid>
      </div>
      <RoleChoices label="工作区职责" options={isOpen ? teamRoleSchema.options.filter((role) => role !== 'admin') : teamRoleSchema.options} selected={effectiveProjectRoles} change={setProjectRoles} />
      {/* craft-ok: risk 发放邀请前须明确可加入人数、角色与空间授权范围。 */}
      <p className="subtle">{isOpen ? '通用链接仅授予普通成员权限，有效期内可供多位同事加入。' : '接受时这些职责会加入已有职责。'}{spaceId ? '将同时加入所选空间；空间失效或授权撤销后需要重新邀请。' : '未指定空间时不授予空间成员权限。'}</p>
      <label>有效期
        <TeamSelect label="有效期" value={days} disabled={locked}
          options={[1, 3, 7].map((value) => ({ value, label: `${value} 天` }))} onChange={setDays} />
      </label>
    </fieldset>
    <ErrorLine>{write.error}</ErrorLine>
    {/* craft-ok: risk 未确认结果时关闭弹窗会失去取回原链接的机会。 */}
    {write.uncertain && <Notice>创建结果尚未确认。保留此窗口，以原内容重试后才能取得原邀请链接。</Notice>}
    <Button type="submit" variant="primary" aria-busy={write.busy} disabled={disabled}>
      {write.uncertain ? '以原操作标识重试' : '创建邀请链接'}
    </Button>
  </form>}</Modal>
}
function RoleChoices({ label, options, selected, change }: { label: string; options: readonly string[]; selected: string[]; change: (roles: string[]) => void }) {
  return <fieldset><legend>{label}</legend><div className="role-choices">{options.map((role) => <label key={role}><Checkbox ariaLabel={roleName(role)} checked={selected.includes(role)} onChange={(checked) => change(checked ? [...selected, role] : selected.filter((value) => value !== role))} />{roleName(role)}</label>)}</div></fieldset>
}
function RevokeInvitation({ invitation, onClose, onDone }: { invitation: TeamInvitation; onClose: () => void; onDone: () => void }) {
  const write = useWrite(`/api/invitations/${invitation.invitationId}/revoke`, teamInvitationSchema, invitation.projectId, onDone)
  return <Modal title="撤销邀请" onClose={onClose}>
    {/* craft-ok: risk 确认撤销前须告知邀请失效的目标工作区。 */}
    <p>撤销后，原链接不能再加入 {invitation.projectName}。</p><ErrorLine>{write.error}</ErrorLine><Button variant="danger" disabled={write.busy} onClick={() => { void write.submit({}) }}>{write.uncertain ? '以原操作标识重试' : '确认撤销邀请'}</Button></Modal>
}
export function AcceptInvitation({ invitationId, token, session, onClose, onAccepted, onSwitchAccount }: { invitationId: string; token: string; session: TeamSession; onClose: () => void; onAccepted: (invitation: TeamInvitation) => void; onSwitchAccount?: () => Promise<void> }) {
  const [switching, setSwitching] = useState(false), [switchError, setSwitchError] = useState('')
  const owner = useRef({ csrf: session.csrfToken, token, generation: 0 })
  if (owner.current.csrf !== session.csrfToken || owner.current.token !== token) owner.current = { csrf: session.csrfToken, token, generation: owner.current.generation + 1 }
  const query = useQuery(`invitation:${session.person.userId}:${invitationId}:${owner.current.generation}`, async (signal) => {
    try { return await request(`/api/invitations/${invitationId}/inspect`, teamInvitationSchema, { body: { token }, signal, notifyDenied: false }) }
    catch (error) { if (error instanceof ApiError && error.status === 403) throw new Error('邀请不可用于当前账号，请核对账号或联系管理员。'); throw error }
  })
  const write = useWrite(`/api/invitations/${invitationId}/accept`, teamInvitationSchema, query.value?.projectId ?? null, (result) => {
    if (!isClientSession(session) || result.acceptedBy !== session.person.userId || result.invitationId !== invitationId) return
    if (result.teamId !== query.value?.teamId || result.projectId !== query.value.projectId) return
    onAccepted(result)
  })
  const invitation = query.error || query.loading ? null : query.value
  return <Modal title="接受团队邀请" onClose={onClose}>
    <div className="team-workspace-actions">
      <span>{session.person.displayName} · {session.person.userId}</span>
      {onSwitchAccount && <Button variant="outline" size="sm" disabled={switching || write.busy || write.uncertain} onClick={() => {
        if (!rememberInvitation({ invitationId, token })) {
          setSwitchError('无法保留邀请，请允许标签页存储后重试。')
          return
        }
        setSwitching(true)
        setSwitchError('')
        void onSwitchAccount().catch((reason) => {
          setSwitchError(reason instanceof Error ? reason.message : '切换账号失败')
          setSwitching(false)
        })
      }}>{switching ? '正在切换账号…' : '使用其他账号'}</Button>}
    </div>
    <ErrorLine>{switchError}</ErrorLine>
    <LazyStage loading={query.loading} label="正在核对邀请" layout="flow" animateOnlyAfterLoad>
      <ErrorLine>{query.error}</ErrorLine>
      {query.error && <Button variant="outline" onClick={query.refresh}>重新核对邀请</Button>}
      {invitation && <div className="team-invitation-summary">
        <h3>{invitation.teamName} / {invitation.projectName}</h3>
        <p>接收方式：{recipientSummary(invitation.recipient)}</p>
        <p>团队新增权限：{invitation.teamRoles.map(roleName).join(' · ')}</p>
        <p>工作区新增职责：{invitation.projectRoles.map(roleName).join(' · ')}</p>
        <p>{invitation.space ? `空间成员：${invitation.space.name}（${invitation.space.id}）` : '此邀请不授予空间成员权限'}</p>
        <p>已有职责保留。{invitation.space && '空间失效或授权撤销后需联系管理员重新邀请。'}</p>
        <p>有效期至 {time(invitation.expiresAt)}</p>
        {invitation.status === 'accepted' ? <>
          <Notice>已接受</Notice>
          <Button variant="primary" disabled={switching} onClick={() => { if (isClientSession(session)) onAccepted(invitation) }}>核对并进入工作区</Button>
        </> : invitation.status !== 'pending' ? (
          // craft-ok: error 已撤销或过期的邀请只能由管理员重新发放。
          <Notice>邀请已{invitation.status === 'revoked' ? '撤销' : '过期'}。请联系管理员重新邀请。</Notice>
        ) : <>
          <ErrorLine>{write.error}</ErrorLine>
          <Button variant="primary" disabled={switching || write.busy || query.loading} aria-busy={write.busy} onClick={() => {
            if (isClientSession(session)) void write.submit({
              token, expectedUserId: session.person.userId, expectedTeamId: invitation.teamId,
              expectedProjectId: invitation.projectId, ...(invitation.space ? { expectedSpaceId: invitation.space.id } : {})
            })
          }}>{write.busy ? '正在加入…' : write.uncertain ? '以原操作标识重试' : '确认以当前账号加入'}</Button>
        </>}
      </div>}
    </LazyStage>
  </Modal>
}

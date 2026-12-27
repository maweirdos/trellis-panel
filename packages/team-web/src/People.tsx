import { Monitor, ShieldCheck, Users } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { Button, Checkbox, EmptyState, LazyStage, LoadingState, ModalPresence, SummaryDisclosure } from '@workspace/controls/ui'
import { useInteractionGuard } from '@workspace/controls/interaction-scope'
import { TeamContentSettings } from '@workspace/team-content'
import { Invitations } from './Invitations'
import { useTeamManagement, WorkspaceSetup } from './WorkspaceSetup'
import { ApiError, authEvents, isClientSession, reconcileCommand, request } from './client'
import { createBrowserTeamContentAdmin } from './content-browser-api'
import { parseTeamDevicePairing, teamDeviceApprovalSchema, teamDeviceSchema, teamMembershipSchema, teamTeamMembershipSchema, teamPersonSchema, teamTeamSchema, teamRoleSchema, teamMembershipRoleSchema, teamIdSchema, type TeamSession, type TeamProject, type TeamDevicePairing } from './contracts'
import { usePage, useQuery, useWrite } from './hooks'
import { ErrorLine, Modal, Notice, Pager, roleName, TeamSelect, time } from './ui'

type ProjectPage = ReturnType<typeof usePage<TeamProject>>

export function Pairing({ id, projects, session, onSwitchAccount, onClose }: { id: string; projects: ProjectPage; session?: TeamSession; onSwitchAccount?: (pairingId: string) => void | Promise<void>; onClose: () => void }) {
  const [switching, setSwitching] = useState(false), [switchError, setSwitchError] = useState(''), [sessionVersion, setSessionVersion] = useState(0), [approving, setApproving] = useState(false)
  const switchLock = useRef(false), approvalLock = useRef(false)
  const sessionOwner = useRef({ token: session?.csrfToken, generation: 0 })
  if (sessionOwner.current.token !== session?.csrfToken) sessionOwner.current = { token: session?.csrfToken, generation: sessionOwner.current.generation + 1 }
  useEffect(() => { const changed = (): void => setSessionVersion((value) => value + 1); authEvents.addEventListener('session-changed', changed); return () => authEvents.removeEventListener('session-changed', changed) }, [])
  void sessionVersion
  const current = Boolean(session && isClientSession(session) && !switching)
  const query = useQuery(`${session?.person.userId ?? 'unbound'}:${sessionOwner.current.generation}:${id}`, async (signal) => {
    try { return parseTeamDevicePairing(await request(`/api/device-pairings/${id}`, z.unknown(), { signal, notifyDenied: false })) }
    catch (error) { if (error instanceof ApiError && error.status === 403) throw new Error('当前账号无法访问此配对请求或其指定工作区。'); throw error }
  }, current)
  const switchAccount = async (): Promise<void> => {
    if (!onSwitchAccount || switchLock.current || approvalLock.current) return
    switchLock.current = true; setSwitching(true); setSwitchError('')
    try {
      const url = new URL(location.href); url.searchParams.set('pairing', id)
      history.replaceState(null, '', url.pathname + url.search + url.hash)
      await onSwitchAccount(id)
    } catch (error) { switchLock.current = false; setSwitching(false); setSwitchError(error instanceof Error ? error.message : '切换账号失败，请重试') }
  }
  return <Modal title="连接你的桌面" onClose={onClose}>
    {session ? <Notice>当前登录账号：<strong>{session.person.displayName}</strong> · {session.person.userId}</Notice>
      : <Notice>当前账号尚未连接，暂不能批准配对。</Notice>}
    {onSwitchAccount && <Button variant="outline" disabled={switching || approving} onClick={() => void switchAccount()}>
      {switching ? '正在切换账号…' : '切换浏览器账号'}
    </Button>}
    <ErrorLine>{switchError}</ErrorLine>
    {!current && session && !switching && <Notice>登录状态已变化，请重新核对当前账号。</Notice>}
    <LazyStage layout="flow" loading={query.loading && !query.value} label="正在核对配对请求" animateOnlyAfterLoad>
      <ErrorLine>{query.error}</ErrorLine>
      {query.error && <div className="team-workspace-actions">
        <Button variant="outline" onClick={query.refresh}>重新核对配对</Button>
        <Button variant="ghost" onClick={onClose}>关闭并获取工作区权限</Button>
      </div>}
      {query.value && !query.error && session && current && (
        <PairingForm key={`${id}:${session.person.userId}:${sessionOwner.current.generation}`} pairing={query.value}
          projects={projects} session={session} refresh={query.refresh} switching={switching}
          switchLock={switchLock} approvalLock={approvalLock} setApproving={setApproving} />
      )}
    </LazyStage>
  </Modal>
}
function PairingForm({
  pairing, projects, session, refresh, switching, switchLock, approvalLock, setApproving
}: {
  pairing: TeamDevicePairing
  projects: ProjectPage
  session: TeamSession
  refresh: () => void
  switching: boolean
  switchLock: { current: boolean }
  approvalLock: { current: boolean }
  setApproving: (busy: boolean) => void
}) {
  const [selection, setSelection] = useState('')
  const [code, setCode] = useState('')
  const [approved, setApproved] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [checking, setChecking] = useState(false)
  const [receiptError, setReceiptError] = useState('')
  const canInteract = useInteractionGuard()
  const validProjects = pairing.projectId
    ? projects.items.filter((project) => project.projectId === pairing.projectId)
    : projects.items
  const projectId = pairing.projectId ?? (selection || validProjects[0]?.projectId || '')
  const selected = validProjects.some((project) => project.projectId === projectId)
  const waitingForProject = !validProjects.length && projects.loading
  const exhausted = !validProjects.length && !projects.loading && !projects.error && !projects.more
  const finishApproval = (): void => {
    if (!canInteract() || !isClientSession(session)) return
    setApproved(true)
    refresh()
  }
  const write = useWrite(`/api/device-pairings/${pairing.pairingId}/approve`, teamDeviceApprovalSchema, projectId || null, (result) => {
    if (result.ownerId === session.person.userId && result.deviceId === pairing.deviceId && result.projectId === projectId) finishApproval()
  })
  const locked = write.busy || write.uncertain || checking || switching
  const ready = selected && confirmed && /^[A-Z2-9]{10}$/.test(code) && isClientSession(session)
  const runApproval = async (action: 'submit' | 'reconcile'): Promise<void> => {
    if (switchLock.current || approvalLock.current || !canInteract() || !isClientSession(session)) return
    const entry = write.uncertainEntry
    const checkReceipt = action === 'reconcile'
    if (checkReceipt ? !entry : !ready) return
    approvalLock.current = true
    setApproving(true)
    setChecking(checkReceipt)
    setReceiptError('')
    try {
      if (checkReceipt && entry) {
        const outcome = await reconcileCommand(entry, {
          validateResult: (value) => {
            const result = teamDeviceApprovalSchema.safeParse(value)
            if (!result.success || result.data.deviceId !== pairing.deviceId || result.data.ownerId !== session.person.userId ||
              result.data.projectId !== entry.projectId) throw new Error('配对回执不匹配，请重新核对')
          }
        })
        if (outcome === 'committed') finishApproval()
        else setReceiptError('暂未查到配对回执，请稍后重试')
      } else {
        await write.submit({ userCode: code, expectedProjectId: projectId })
      }
    } catch (reason) {
      setReceiptError(reason instanceof Error ? reason.message : '配对核对失败，请重试')
    } finally {
      approvalLock.current = false
      setChecking(false)
      setApproving(false)
    }
  }
  return <>
    <div className="pairing-device">
      <Monitor size={25} />
      <div><h3>{pairing.deviceName}</h3><p>有效期至 {time(pairing.expiresAt)}</p></div>
    </div>
    {approved || pairing.status === 'active' ? (
      <Notice>已批准配对 {pairing.status === 'active' && <>归属账号：{pairing.ownerId}；工作区：{pairing.projectId}。</>}</Notice>
    ) : pairing.status !== 'pending' || pairing.expiresAt <= Date.now() ? (
      <Notice>这次配对已{pairing.status === 'revoked' ? '撤销' : '失效'}，请从桌面重新发起。</Notice>
    ) : <form onSubmit={(event) => { event.preventDefault(); void runApproval('submit') }}>
      <fieldset disabled={locked}>
        {waitingForProject ? (
          <LoadingState layout="inline" label="正在读取工作区" delayed />
        ) : validProjects.length > 0 && (
          <label>连接到工作区
            <TeamSelect label="配对工作区" value={projectId} disabled={locked} placeholder="选择已授权工作区"
              options={validProjects.map((project) => ({ value: project.projectId, label: project.name }))}
              onChange={(next) => { setSelection(next); setConfirmed(false) }} />
          </label>
        )}
        {(!pairing.projectId || !selected) && <Pager page={projects} />}
        {/* craft-ok: error 完成分页核对后给出指定工作区缺权或未加入组织的恢复操作。 */}
        {exhausted && <Notice>{pairing.projectId ? '此连接已绑定指定工作区。请先获得该工作区的成员权限，再回到桌面重新打开待配对连接。' : '请先创建或加入工作区，再从桌面重新打开配对链接。'}</Notice>}
        <label>桌面上的配对码
          <input className="my-input" aria-label="桌面配对码" autoComplete="off" spellCheck={false}
            value={code} maxLength={10} pattern="[A-Z2-9]{10}" onChange={(event) => setCode(event.target.value.toUpperCase().replace(/\s/g, ''))} required />
        </label>
      </fieldset>
      <label className="check-label">
        <Checkbox ariaLabel="确认批准账号" checked={confirmed} disabled={locked || !selected} onChange={setConfirmed} />
        确认以 {session.person.displayName}（{session.person.userId}）的账号批准
      </label>
      <ErrorLine>{receiptError || write.error}</ErrorLine>
      {write.uncertainEntry && <Notice>批准结果待核对
        <Button type="button" variant="outline" size="sm" disabled={checking || write.busy || switching}
          aria-busy={checking} onClick={() => void runApproval('reconcile')}>核对原操作</Button>
      </Notice>}
      <Button variant="primary" type="submit" aria-busy={write.busy}
        disabled={write.busy || checking || switching || !ready}>
        <ShieldCheck size={15} />{write.uncertain ? '以原操作标识重试' : '批准连接这个工作区'}
      </Button>
    </form>}
    <SummaryDisclosure summary="设备声明的能力">
      <p>{pairing.capabilityClaims.join('、') || '未声明'}</p>
      {/* craft-ok: risk 区分设备自报能力和批准连接所授予的权限。 */}
      <p>声明不授予机器执行或账号权限。</p>
    </SummaryDisclosure>
  </>
}
export function Devices({ accountId, epoch }: { accountId: string; epoch: number }) {
  const devices = usePage(`${accountId}:${epoch}`, '/api/devices', teamDeviceSchema)
  const [target, setTarget] = useState<string | null>(null)
  const [checkedAt, setCheckedAt] = useState<number | null>(null)
  useEffect(() => { if (!devices.loading && !devices.error) setCheckedAt(Date.now()) }, [devices.loading, devices.error])
  return <section className="content-page">
    <header className="section-heading">
      <div><h1>执行设备</h1>{checkedAt && <small>上次核对 {time(checkedAt)}</small>}</div>
      <Button variant="outline" size="sm" disabled={devices.loading} aria-busy={devices.loading} onClick={devices.refresh}>刷新状态</Button>
    </header>
    <LazyStage layout="flow" loading={devices.loading && !devices.items.length} label="正在读取设备" animateOnlyAfterLoad>
      <div className="device-list">
        {devices.items.map((device) => (
          <article className="device-row" key={device.deviceId}>
            <Monitor size={20} aria-hidden="true" />
            <div>
              <h3 className="my-item-title">{device.deviceName}</h3>
              <p>{device.status === 'active' ? device.online ? '近期在线' : '离线或尚未收到心跳'
                : ({ pending: '等待配对', expired: '配对过期', revoked: '已撤销' })[device.status]} · 最近心跳 {time(device.lastSeenAt)}</p>
              <SummaryDisclosure summary="设备来源">
                <p>设备 {device.deviceId}</p>
                <p>工作区 {device.projectId ?? '尚未绑定'}</p>
                <p>声明能力：{device.capabilityClaims.join('、') || '未声明'}</p>
              </SummaryDisclosure>
            </div>
            {device.status === 'active' && <Button variant="ghost" size="sm" onClick={() => setTarget(device.deviceId)}>撤销连接</Button>}
          </article>
        ))}
      </div>
      {!devices.items.length && !devices.error && <EmptyState title="还没有已连接设备" />}
      <Pager page={devices} />
    </LazyStage>
    <ModalPresence value={target}>
      {(id) => <Revoke key={id} id={id} onClose={() => setTarget(null)} onDone={() => { setTarget(null); devices.refresh() }} />}
    </ModalPresence>
  </section>
}
function Revoke({ id, onClose, onDone }: { id: string; onClose: () => void; onDone: () => void }) {
  const write = useWrite(`/api/devices/${id}/revoke`, z.object({ deviceId: teamIdSchema, status: z.literal('revoked') }).strict(), null, onDone)
  return <Modal title="撤销设备连接" onClose={onClose}>
    {/* craft-ok: risk 撤销连接前告知设备访问权和已发布记录的影响。 */}
    <p>撤销后，这个设备需要重新配对才能访问团队资料。既有发布记录会保留。</p>
    <ErrorLine>{write.error}</ErrorLine>
    <Button variant="danger" disabled={write.busy} onClick={() => { void write.submit({}) }}>
      {write.uncertain ? '以原操作标识重试' : '确认撤销'}
    </Button>
  </Modal>
}
const teamMemberResult = teamTeamMembershipSchema.omit({ displayName: true }).extend({ teamId: teamIdSchema })
const projectMemberResult = teamMembershipSchema.omit({ displayName: true }).extend({ projectId: teamIdSchema })
export function People({ session, project, epoch, onProjectsChanged }: { session: TeamSession; project: TeamProject | null; epoch: number; onProjectsChanged: (projectId?: string, spaceId?: string) => void }) {
  const [manageTeam, setTeam] = useState(''), [modal, setModal] = useState<'organization' | 'project' | 'team-member' | 'project-member' | null>(null)
  const teams = usePage(`${session.person.userId}:${epoch}`, '/api/teams', teamTeamSchema)
  const team = manageTeam || project?.teamId || teams.items[0]?.teamId || ''
  useEffect(() => { if (team && !teams.items.some((item) => item.teamId === team) && !teams.loading && !teams.error && teams.more) teams.next() }, [team, teams.items, teams.loading, teams.error, teams.more, teams.next])
  const management = useTeamManagement(session, team, epoch)
  const teamAdmin = session.person.isPlatformAdmin || management.value === true
  const teamMembers = usePage(`${session.person.userId}:${team}:${epoch}`, `/api/teams/${team}/members`, teamTeamMembershipSchema, Boolean(team && teamAdmin), false)
  const projectAdmin = Boolean(project && (session.person.isPlatformAdmin || project.roles.includes('admin') || teamAdmin && project.teamId === team))
  const members = usePage(`${session.person.userId}:${project?.projectId}:${epoch}`, `/api/projects/${project?.projectId}/members`, teamMembershipSchema, projectAdmin)
  const people = usePage(`${session.person.userId}:${epoch}`, '/api/people', teamPersonSchema, Boolean(session.person.isPlatformAdmin || teamAdmin || projectAdmin))
  const [editing, setEditing] = useState<{ userId: string; roles: string[]; active: boolean; revision: number } | null>(null)
  const [accountTarget, setAccount] = useState<z.infer<typeof teamPersonSchema> | null>(null)
  const setup = modal === 'organization' || modal === 'project' ? modal : null
  const editor = modal === 'team-member' ? { target: 'team' as const, id: team }
    : modal === 'project-member' && project ? { target: 'project' as const, id: project.projectId } : null
  return <section className="content-page">
    <header className="section-heading">
      <h1>成员与设置</h1>
      <div className="team-workspace-actions">
        {team && teamAdmin && <Button variant="soft" size="sm" onClick={() => setModal('project')}>创建工作区</Button>}
        <Button variant="outline" size="sm" onClick={() => setModal('organization')}>创建组织</Button>
      </div>
    </header>
    <LazyStage layout="flow" loading={teams.loading && !teams.items.length} label="正在读取组织" animateOnlyAfterLoad>
      <div className="membership-grid">
        <section className="settings-section">
          <header>
            <h2><Users size={17} />组织</h2>
            {teamAdmin && <Button variant="outline" size="sm" disabled={!team} onClick={() => { setEditing(null); setModal('team-member') }}>添加成员</Button>}
          </header>
          <label>当前组织
            <TeamSelect label="管理组织" value={team} placeholder={team ? '当前工作区所属组织' : '选择组织'}
              options={teams.items.map((item) => ({ value: item.teamId, label: item.name }))} onChange={setTeam} />
          </label>
          <Pager page={teams} />
          <LazyStage layout="flow" className="team-access" revealKey={team} label="正在核对团队成员"
            loading={management.loading || teamMembers.loading && !teamMembers.items.length}>
            {teamMembers.items.map((member) => <div className="member-row" key={member.userId}>
              <div><span className="my-item-title">{member.displayName}</span><small>{member.roles.map(roleName).join(' · ')}{!member.active && ' · 已停用'}</small></div>
              {teamAdmin && <Button variant="ghost" size="sm" onClick={() => { setEditing(member); setModal('team-member') }}>调整</Button>}
            </div>)}
            <Pager page={teamMembers} />
            <ErrorLine>{management.error}</ErrorLine>
            {management.error && <Button variant="outline" onClick={management.refresh}>重新核对团队权限</Button>}
            {management.value === false && !teamAdmin && <p className="subtle">仅所有者或管理员可管理组织成员</p>}
            {!teams.error && !team && <p className="subtle">尚未加入组织</p>}
          </LazyStage>
        </section>
        <section className="settings-section">
          <header>
            <h2>工作区成员</h2>
            {projectAdmin && <Button variant="outline" size="sm" onClick={() => { setEditing(null); setModal('project-member') }}>添加成员</Button>}
          </header>
          <p>{project?.name ?? '尚未选择工作区'}</p>
          <LazyStage layout="flow" className="team-access" revealKey={project?.projectId}
            loading={members.loading && !members.items.length} label="正在读取工作区成员">
            {projectAdmin ? <>
              {members.items.map((member) => <div className="member-row" key={member.userId}>
                <div><span className="my-item-title">{member.displayName}</span><small>{member.roles.map(roleName).join(' · ')}{!member.active && ' · 已停用'}</small></div>
                <Button variant="ghost" size="sm" onClick={() => { setEditing(member); setModal('project-member') }}>调整</Button>
              </div>)}
              <Pager page={members} />
            </> : project && (management.loading
              ? <LoadingState layout="inline" delayed label="正在核对工作区管理权限" />
              : <p className="subtle">成员调整需要工作区或团队管理权限</p>)}
          </LazyStage>
        </section>
      </div>
    </LazyStage>
    {team && teamAdmin && <TeamContentAdministration key={`${session.person.userId}:${team}:${epoch}`} session={session} teamId={team} />}
    {team && teamAdmin && <Invitations key={team} teamId={team} project={project} session={session} />}
    <SummaryDisclosure summary="我的身份" className="identity-note">
      <p>{session.person.displayName} · {session.person.userId}</p>
      <p>登录方式：{session.person.provider === 'local' ? '独立账号' : session.person.provider === 'gitlab' ? 'GitLab' : '身份提供方'}</p>
    </SummaryDisclosure>
    <ModalPresence value={setup}>
      {(mode) => <WorkspaceSetup key={mode + team} session={session} epoch={epoch} initialMode={mode} initialTeamId={team}
        onClose={() => { setModal(null); teams.refresh(); onProjectsChanged() }}
        onCreated={(created, spaceId) => { setModal(null); teams.refresh(); onProjectsChanged(created.projectId, spaceId) }} />}
    </ModalPresence>
    <ModalPresence value={editor}>
      {({ target, id }) => <MemberEditor key={target + id + editing?.userId} target={target} id={id} editing={editing}
        directory={people.items} more={people.more} next={people.next} onClose={() => setModal(null)}
        onDone={() => { setModal(null); teamMembers.refresh(); members.refresh(); onProjectsChanged() }} />}
    </ModalPresence>
    {session.person.isPlatformAdmin && <section className="settings-section account-directory">
      <header><h2>账号状态</h2><Button variant="outline" size="sm" onClick={people.refresh}>刷新人员</Button></header>
      {people.items.map((person) => <div className="member-row" key={person.userId}>
        <div><span className="my-item-title">{person.displayName}</span><small>{person.active ? '已启用' : '已停用'} · {person.userId}</small></div>
        <Button variant="ghost" size="sm" onClick={() => setAccount(person)}>{person.active ? '停用账号' : '重新启用'}</Button>
      </div>)}
      <Pager page={people} />
    </section>}
    <ModalPresence value={accountTarget}>
      {(person) => <AccountStatus key={person.userId + person.revision} person={person} self={session.person.userId === person.userId}
        onClose={() => setAccount(null)} onDone={() => { setAccount(null); people.refresh(); onProjectsChanged() }} />}
    </ModalPresence>
    <ErrorLine>{people.error}</ErrorLine>
  </section>
}
function TeamContentAdministration({ session, teamId }: { session: TeamSession; teamId: string }) {
  const [binding, setBinding] = useState<{ session: TeamSession; teamId: string; lease: ReturnType<typeof createBrowserTeamContentAdmin> } | null>(null)
  useEffect(() => {
    const lease = createBrowserTeamContentAdmin(session, teamId)
    setBinding({ session, teamId, lease })
    return () => lease.dispose()
  }, [session, teamId])
  const current = binding && binding.teamId === teamId && binding.session.person.userId === session.person.userId && binding.session.csrfToken === session.csrfToken
  return <section className="team-content-settings" aria-label="团队 AI 设置">
    <LazyStage layout="flow" loading={!current} label="正在连接团队 AI 设置" animateOnlyAfterLoad>
      {current && <TeamContentSettings workspaceKey={binding.lease.workspaceKey} teamId={teamId} contentApi={binding.lease.api} />}
    </LazyStage>
  </section>
}
function AccountStatus({ person, self, onClose, onDone }: { person: z.infer<typeof teamPersonSchema>; self: boolean; onClose: () => void; onDone: () => void }) {
  const write = useWrite(`/api/people/${person.userId}/status`, teamPersonSchema, null, onDone)
  return <Modal title={person.active ? '停用账号' : '重新启用账号'} onClose={onClose}>
    <p>{person.displayName}</p>
    {/* craft-ok: risk 变更账号前须明确登录失效、重新配对与当前管理身份限制。 */}
    <Notice>{person.active ? '停用将撤销此账号的现有登录和设备连接。既有发布记录保留。' : '重新启用后仍需重新登录和配对；旧设备凭据不会恢复。'}{self && person.active && '当前管理账号暂不能停用，请先完成管理身份交接。'}</Notice>
    <ErrorLine>{write.error}</ErrorLine>
    <Button variant={person.active ? 'danger' : 'primary'} disabled={write.busy || self && person.active}
      onClick={() => { void write.submit({ active: !person.active, expectedRevision: person.revision }) }}>
      {write.uncertain ? '以原操作标识重试' : '确认变更账号状态'}
    </Button>
  </Modal>
}
function MemberEditor({ target, id, editing, directory, more, next, onClose, onDone }: { target: 'team' | 'project'; id: string; editing: { userId: string; roles: string[]; active: boolean; revision: number } | null; directory: z.infer<typeof teamPersonSchema>[]; more: boolean; next: () => void; onClose: () => void; onDone: () => void }) {
  const [userId, setUser] = useState(editing?.userId ?? ''), [roles, setRoles] = useState(editing?.roles ?? [target === 'team' ? 'member' : 'developer']), [active, setActive] = useState(editing?.active ?? true)
  const write = useWrite<unknown>(`/api/${target === 'team' ? 'teams' : 'projects'}/${id}/members`, target === 'team' ? teamMemberResult : projectMemberResult, target === 'project' ? id : null, onDone)
  const options = target === 'team' ? teamMembershipRoleSchema.options : teamRoleSchema.options
  return <Modal title={editing ? '调整成员' : '添加成员'} onClose={onClose}><form onSubmit={(event) => { event.preventDefault(); void write.submit({ userId, roles, active, expectedRevision: editing?.revision ?? null }) }}><fieldset disabled={write.busy || write.uncertain}><label>人员 ID<input className="my-input" aria-label="人员 ID" list="people-directory" value={userId} readOnly={Boolean(editing)} onChange={(event) => setUser(event.target.value)} required /><datalist id="people-directory">{directory.map((person) => <option key={person.userId} value={person.userId}>{person.displayName}</option>)}</datalist></label>{more && <Button variant="outline" onClick={next}>加载更多可管理人员</Button>}<fieldset><legend>职责（可多选）</legend><div className="role-choices">{options.map((role) => <label key={role}><Checkbox ariaLabel={roleName(role)} checked={roles.includes(role)} onChange={(checked) => setRoles((old) => checked ? [...old, role] : old.filter((item) => item !== role))} />{roleName(role)}</label>)}</div></fieldset><label className="check-label"><Checkbox ariaLabel="启用此成员" checked={active} onChange={setActive} />启用此成员</label></fieldset><ErrorLine>{write.error}</ErrorLine><Button variant="primary" type="submit" aria-busy={write.busy} disabled={write.busy || !teamIdSchema.safeParse(userId).success || !roles.length}>{write.uncertain ? '以原操作标识重试' : '确认保存分工'}</Button></form></Modal>
}

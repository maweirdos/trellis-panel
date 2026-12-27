import './shell.css'
import { BookOpen, Users, Monitor, LogOut, Sun, Moon, Sparkles, RefreshCw, LayoutDashboard, Plus, Link as LinkIcon } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { z } from 'zod'
import { isTaskSyncEvent } from '@shared/crux-task-sync'
import { isDarkTheme, nextQuickToggleTheme, themeColorScheme, themeLabel, type ResolvedThemeMode } from '@shared/theme'
import { dispatchEscKey } from '@workspace/esc-layer'
import { Button, EmptyState, LazyStage, ModalPresence, SummaryDisclosure } from '@workspace/controls/ui'
import { CruxWorkspace, TeamWebHost } from './CruxWorkspace'
import { Documents } from './Documents'
import { AcceptInvitation, InvitationLinkForm, invitationFromLocation, invitationReturnTo, rememberInvitation, type InvitationIntent } from './Invitations'
import { Devices, Pairing, People } from './People'
import { SignIn } from './SignIn'
import { SpaceOnboarding } from './SpaceOnboarding'
import { WorkspaceOnboarding, WorkspaceSetup } from './WorkspaceSetup'
import { workspaceProjectFromLocation } from './WorkspaceTaskLocation'
import { ApiError, authEvents, setClientSession, publishSessionChange, listenForSessionChanges, request, pendingCommands, commandEvents, reconcileCommand, retryCommand, canRetry, type PendingCommand } from './client'
import { teamSessionSchema, teamProjectSchema, teamIdSchema, teamEventPageSchema, type TeamSession } from './contracts'
import { usePage, useQuery } from './hooks'
import { sessionKeys } from './session-keys'
import { ErrorLine, Modal, Notice, Pager, TeamSelect, time } from './ui'

export function App() {
  useEffect(() => {
    const onEsc = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return
      if (event.key === 'Escape' && dispatchEscKey()) event.preventDefault()
    }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [])
  const [invitation, setInvitation] = useState(invitationFromLocation)
  useEffect(() => {
    rememberInvitation(invitation)
    // Strip the fragment before either login flow constructs its return URL.
    history.replaceState(null, '', invitationReturnTo())
  }, [invitation])
  const [session, setSession] = useState<TeamSession | null>(null), [loading, setLoading] = useState(true), [error, setError] = useState(''), [epoch, setEpoch] = useState(0), [theme, setTheme] = useState<ResolvedThemeMode>(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  const [loggingOut, setLoggingOut] = useState(false)
  const [deniedKnowledge, setDeniedKnowledge] = useState<string | null>(null)
  const logoutLock = useRef(false)
  const reload = useRef<() => Promise<void>>(async () => {})
  const identityEpoch = useRef(0)
  const hadSession = useRef(false)
  useEffect(() => {
    let live = true, active = false, again = false
    const load = async (): Promise<void> => {
      if (active) { again = true; return }; active = true
      const ticket = identityEpoch.current
      try { const next = await request('/api/session', teamSessionSchema, { notifyDenied: false }); if (next.authentication !== 'browser') throw Error('网页版需要浏览器登录'); if (live && ticket === identityEpoch.current) { hadSession.current = true; setClientSession(next); setSession((old) => old?.person.userId === next.person.userId && old.person.revision === next.person.revision && old.csrfToken === next.csrfToken ? old : next); setError(''); try { const key = sessionKeys.account; if (sessionStorage.getItem(key) !== next.person.userId) { sessionStorage.setItem(key, next.person.userId); publishSessionChange() } } catch { /* Session proof still guards each scoped request. */ } } }
      catch (reason) {
        if (live && ticket === identityEpoch.current) {
          const unauthenticated = reason instanceof ApiError && reason.status === 401
          if (reason instanceof ApiError && [401, 403].includes(reason.status)) { setClientSession(null); setSession(null) }
          setError(unauthenticated ? hadSession.current ? '登录已过期或失效，请重新登录。' : '' : reason instanceof Error ? reason.message : '登录状态读取失败')
        }
      }
      finally { active = false; if (live) { if (again) { again = false; void load() } else setLoading(false) } }
    }
    reload.current = load; void load()
    const denied = (event: Event): void => { identityEpoch.current++; if ((event as CustomEvent<number>).detail === 401) { setClientSession(null); setSession(null) }; setEpoch((old) => old + 1); void load() }
    const changed = (): void => { identityEpoch.current++; setClientSession(null); setSession(null); setLoading(true); setEpoch((old) => old + 1); void load() }
    const visibility = (): void => { if (document.visibilityState === 'visible') void load() }
    authEvents.addEventListener('denied', denied); authEvents.addEventListener('external-session-changed', changed); document.addEventListener('visibilitychange', visibility)
    const stopSessionChanges = listenForSessionChanges(changed)
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load() }, 30_000)
    return () => { live = false; stopSessionChanges(); authEvents.removeEventListener('denied', denied); authEvents.removeEventListener('external-session-changed', changed); document.removeEventListener('visibilitychange', visibility); clearInterval(timer) }
  }, [])
  useLayoutEffect(() => {
    document.documentElement.dataset.myTheme = theme
    document.documentElement.classList.toggle('dark', isDarkTheme(theme))
    document.documentElement.style.colorScheme = themeColorScheme(theme)
  }, [theme])
  const login = (): void => {
    if (invitation && !rememberInvitation(invitation)) { setError('浏览器无法保留邀请。请允许标签页存储后重试，或取消此邀请、登录后重新粘贴链接。'); return }
    location.assign('/auth/login?returnTo=' + encodeURIComponent(invitationReturnTo()))
  }
  const openInvitation = (next: InvitationIntent): void => { rememberInvitation(next); setInvitation(next); setError('') }
  const closeInvitation = (): void => { rememberInvitation(null); setInvitation(null); history.replaceState(null, '', invitationReturnTo()) }
  const logout = async (): Promise<void> => {
    if (logoutLock.current) throw new Error('正在退出，请稍候')
    logoutLock.current = true; setLoggingOut(true)
    try {
      await request('/auth/logout', z.object({ loggedOut: z.literal(true) }).strict(), { body: {} })
      identityEpoch.current++; hadSession.current = false; setClientSession(null); setSession(null); setError(''); setEpoch((old) => old + 1)
      try { sessionStorage.removeItem(sessionKeys.account) } catch { /* No credential is stored here. */ }
      publishSessionChange()
    } finally { logoutLock.current = false; setLoggingOut(false) }
  }
  const signedIn = (next: TeamSession, returnTo: string): void => {
    identityEpoch.current++
    hadSession.current = true
    setClientSession(next)
    setDeniedKnowledge(null)
    setSession(next)
    setError('')
    setEpoch((old) => old + 1)
    history.replaceState(null, '', returnTo)
    try { sessionStorage.setItem(sessionKeys.account, next.person.userId) } catch { /* Session proof remains authoritative. */ }
    publishSessionChange()
  }
  return (
    <TeamWebHost theme={theme}>
      <LazyStage variant="page" layout="flow" className="team-session" loading={loading}
        label="正在核对登录状态" revealKey={session?.person.userId}>
        {session ? (
          <SignedIn
            key={session.person.userId}
            session={session}
            theme={theme}
            epoch={epoch}
            deniedKnowledge={deniedKnowledge}
            setDeniedKnowledge={setDeniedKnowledge}
            invitation={invitation}
            onInvitation={openInvitation}
            onCloseInvitation={closeInvitation}
            refreshIdentity={() => { setEpoch((old) => old + 1); void reload.current() }}
            onLogout={() => void logout().catch((reason) => setError(reason instanceof Error ? reason.message : '退出失败'))}
            onSwitchAccount={logout}
            loggingOut={loggingOut}
            onTheme={() => setTheme(nextQuickToggleTheme(theme))}
            error={error}
          />
        ) : (
          <main className="login">
            <header className="team-login-header">
              <div className="team-login-brand" role="img" aria-label="crux 团队协作">
                <span className="team-brand-mark" aria-hidden="true" />
                <span className="team-brand-wordmark" aria-hidden="true" />
              </div>
              <button type="button" className="my-icon-control" aria-label="切换主题"
                title={`切换到${themeLabel(nextQuickToggleTheme(theme))}主题`} onClick={() => setTheme(nextQuickToggleTheme(theme))}>
                {theme === 'light' ? <Moon size={17} /> : theme === 'dark' ? <Sparkles size={17} /> : <Sun size={17} />}
              </button>
            </header>
            <div className="login-body">
              <h1>团队协作</h1>
              {teamIdSchema.safeParse(new URLSearchParams(location.search).get('pairing')).success &&
                <Notice>待授权的电脑连接</Notice>}
              {invitation ? (
                <Notice>待接受的团队邀请<Button variant="ghost" size="sm" onClick={closeInvitation}>取消邀请</Button></Notice>
              ) : (
                <InvitationLinkForm mode="disclosure" onOpen={openInvitation} />
              )}
              <SignIn onOidcLogin={login} onSignedIn={signedIn} />
              <ErrorLine>{error}</ErrorLine>
            </div>
          </main>
        )}
      </LazyStage>
    </TeamWebHost>
  )
}
type WebTab = 'collaboration' | 'documents' | 'people' | 'devices'
const WEB_MODULES = [{ id: 'collaboration', label: '工作台', Icon: LayoutDashboard }, { id: 'documents', label: '资料', Icon: BookOpen }, { id: 'people', label: '成员与设置', Icon: Users }, { id: 'devices', label: '设备', Icon: Monitor }] as const
const locationTab = (): WebTab => { const hash = location.hash.slice(1); return hash === 'people' || hash === 'documents' || hash === 'devices' ? hash : 'collaboration' }
function SignedIn({
  session, theme, epoch, deniedKnowledge, setDeniedKnowledge, invitation, onInvitation, onCloseInvitation,
  refreshIdentity, onLogout, onSwitchAccount, loggingOut, onTheme, error
}: {
  session: TeamSession
  theme: ResolvedThemeMode
  epoch: number
  deniedKnowledge: string | null
  setDeniedKnowledge: (scope: string | null) => void
  invitation: InvitationIntent | null
  onInvitation: (invitation: InvitationIntent) => void
  onCloseInvitation: () => void
  refreshIdentity: () => void
  onLogout: () => void
  onSwitchAccount: () => Promise<void>
  loggingOut: boolean
  onTheme: () => void
  error: string
}) {
  const [tab, setTab] = useState<WebTab>(locationTab), [projectId, setProject] = useState(workspaceProjectFromLocation)
  const [setup, setSetup] = useState<'organization' | 'project' | null>(null)
  const [joiningWorkspace, setJoiningWorkspace] = useState(false)
  const [invitedSpace, setInvitedSpace] = useState<{ projectId: string; accountId: string; spaceId: string } | null>(null)
  const invitationOwner = useRef({ invitation, revision: 0 })
  if (invitationOwner.current.invitation !== invitation) invitationOwner.current = { invitation, revision: invitationOwner.current.revision + 1 }
  useEffect(() => { const changed = (): void => setTab(locationTab()); addEventListener('hashchange', changed); return () => removeEventListener('hashchange', changed) }, [])
  const navigate = (next: WebTab): void => { setTab(next); const url = new URL(location.href); url.hash = next === 'collaboration' ? '' : next; history.replaceState(null, '', url.pathname + url.search + url.hash) }
  const projects = usePage(`${session.person.userId}:${epoch}`, '/api/projects', teamProjectSchema)
  const project = projects.items.find((item) => item.projectId === projectId) ?? (!projectId ? projects.items[0] ?? null : null)
  useEffect(() => {
    if (project && !projectId) setProject(project.projectId)
    // A newly joined/created project may be beyond the first authorized page.
    if (projectId && !project && !projects.loading && !projects.error && projects.more) projects.next()
  }, [projectId, project, projects.loading, projects.error, projects.more, projects.next])
  const [pairing, setPairing] = useState<string | null>(() => { const id = new URLSearchParams(location.search).get('pairing'); return teamIdSchema.safeParse(id).success ? id : null })
  const eventKey = `${session.person.userId}:${project?.projectId}:${epoch}`, cursor = useRef<{ key: string; value: string | null }>({ key: '', value: null })
  const [gap, setGap] = useState(false), [change, setChange] = useState(false)
  const dismissInvitation = (): void => {
    invitationOwner.current = { invitation: null, revision: invitationOwner.current.revision + 1 }
    onCloseInvitation()
  }
  const projectsChanged = (selectedProjectId?: string, selectedSpaceId?: string): void => {
    if (selectedProjectId) { setProject(selectedProjectId); navigate('collaboration'); setGap(false); setChange(false); if (selectedSpaceId) setInvitedSpace({ projectId: selectedProjectId, accountId: session.person.userId, spaceId: selectedSpaceId }) }
    refreshIdentity()
  }
  const events = useQuery(eventKey, async (signal) => {
    if (cursor.current.key !== eventKey) cursor.current = { key: eventKey, value: null }
    const previous = cursor.current.value
    const page = await request('/api/events?limit=50' + (project ? '&projectId=' + project.projectId : '') + (previous ? '&cursor=' + encodeURIComponent(previous) : ''), teamEventPageSchema, { signal, notifyDenied: false })
    const documentsChanged = page.items.some(item => !isTaskSyncEvent(item))
    if (cursor.current.key === eventKey && !signal.aborted) {
      cursor.current.value = page.cursor
      if (page.resetRequired) { setGap(true); cursor.current.value = null }
      else if (previous && documentsChanged) setChange(true)
    }
    return { ...page, hasMore: page.hasMore && documentsChanged }
  }, Boolean(project), 12_000)
  const closePairing = (): void => { setPairing(null); const url = new URL(location.href); url.searchParams.delete('pairing'); history.replaceState(null, '', url.pathname + url.search + url.hash) }
  const needsProject = tab === 'collaboration' || tab === 'documents'
  const loadingProject = needsProject && !project && (projects.loading || Boolean(projectId && projects.more && !projects.error))
  let content: ReactNode
  if (tab === 'people') {
    content = <People key={epoch} session={session} project={project} epoch={epoch} onProjectsChanged={projectsChanged} />
  } else if (tab === 'devices') {
    content = <Devices key={epoch} accountId={session.person.userId} epoch={epoch} />
  } else if (project) {
    content = tab === 'collaboration' ? (
      <>
        <SpaceOnboarding projectId={project.projectId} accountId={session.person.userId} />
        <CruxWorkspace
          key={`${session.person.userId}:${project.projectId}`}
          project={project}
          session={session}
          authEpoch={epoch}
          invitedSpaceId={invitedSpace?.projectId === project.projectId && invitedSpace.accountId === session.person.userId ? invitedSpace.spaceId : undefined}
          onInvitedSpaceOpened={() => setInvitedSpace(null)}
        />
      </>
    ) : deniedKnowledge === `${session.person.userId}:${project.projectId}` ? (
      <EmptyState title="资料访问被拒绝" action={
        <Button variant="outline" onClick={() => { setDeniedKnowledge(null); refreshIdentity() }}>重新核对资料权限</Button>
      } />
    ) : (
      <Documents key={`${project.projectId}:${epoch}`} project={project} session={session}
        authEpoch={epoch} onDenied={setDeniedKnowledge} />
    )
  } else if (projects.error) {
    content = <section className="team-workspace-state">
      <ErrorLine>{projects.error}</ErrorLine>
      <Button variant="outline" onClick={projects.refresh}>重新读取工作区</Button>
    </section>
  } else if (projectId || projects.items.length) {
    content = <section className="team-workspace-state">
      <h2>原工作区当前不可用</h2>
      <div className="team-workspace-actions">
        {projects.items[0] && <Button variant="primary" onClick={() => setProject(projects.items[0].projectId)}>进入 {projects.items[0].name}</Button>}
        <Button variant="outline" onClick={projects.refresh}>重新核对</Button>
        {!projects.items.length && <Button onClick={() => setProject('')}>创建或加入工作区</Button>}
      </div>
    </section>
  } else {
    content = <WorkspaceOnboarding onCreate={() => setSetup('organization')} onInvitation={onInvitation} />
  }
  return <><div className="team-shell">
    <aside className="team-module-rail" aria-label="模块栏">
      <div className="team-rail-brand" role="img" aria-label="crux 团队协作"><span className="team-brand-mark" aria-hidden="true" /></div>
      <nav className="team-module-navigation" aria-label="团队导航">
        {WEB_MODULES.map(({ id, label, Icon }) => <button type="button" className="team-module-button" aria-label={label} title={label} aria-current={tab === id ? 'page' : undefined} key={id} onClick={() => navigate(id)}><Icon aria-hidden="true" /><span>{label}</span></button>)}
      </nav>
    </aside>
    <div className="team-shell-center">
      <header className="topbar team-topbar">
        <div className="team-project-control">
          <TeamSelect
            label="当前工作区"
            value={project?.projectId ?? ''}
            placeholder={projects.loading ? '正在读取工作区…' : projects.error ? '工作区读取失败' : projects.items.length ? '选择工作区' : '尚未加入工作区'}
            options={projects.items.map((item) => ({ value: item.projectId, label: item.name }))}
            onChange={(id) => { setProject(id); setGap(false); setChange(false) }}
          />
          <Pager page={projects} />
        </div>
        <span className="team-section-name">{WEB_MODULES.find((item) => item.id === tab)?.label}</span>
        <div className="team-workspace-actions">
          <Button variant="ghost" size="sm" onClick={() => setSetup('project')}><Plus size={15} />创建工作区</Button>
          <Button variant="ghost" size="sm" onClick={() => setJoiningWorkspace(true)}><LinkIcon size={15} />接受邀请</Button>
        </div>
        <div className="account">
          <span title={session.person.displayName}>{session.person.displayName}</span>
          <Button variant="ghost" size="sm" disabled={loggingOut} onClick={onLogout}>切换账号</Button>
          <button className="my-icon-control" type="button" aria-label="切换主题"
            title={`切换到${themeLabel(nextQuickToggleTheme(theme))}主题`} onClick={onTheme}>
            {theme === 'light' ? <Moon size={17} /> : theme === 'dark' ? <Sparkles size={17} /> : <Sun size={17} />}
          </button>
          <button className="my-icon-control" type="button" disabled={loggingOut} aria-label="退出登录" title="退出登录" onClick={onLogout}>
            <LogOut size={17} />
          </button>
        </div>
      </header>
      <main className="team-shell-layout">
        <div className="team-updates my-scrollbar">
          <Pending accountId={session.person.userId} refresh={refreshIdentity} />
          <ErrorLine>{error}</ErrorLine>
          {events.error && <Notice>同步暂不可用{events.at ? ` · 上次核对 ${time(events.at)}` : ''}
            <Button size="sm" variant="outline" onClick={events.refresh}>重试</Button>
          </Notice>}
          {events.value?.hasMore && <Notice>协作记录待同步<Button size="sm" variant="outline" onClick={events.refresh}>继续同步</Button></Notice>}
          {(gap || change) && <Notice>{gap ? '资料同步中断' : '团队资料有更新'}
            <Button size="sm" variant="outline" onClick={() => { setGap(false); setChange(false); refreshIdentity() }}>重新核对资料列表</Button>
          </Notice>}
        </div>
        <LazyStage variant="page" className="team-route" contentClassName="workspace" label="正在读取工作区"
          loading={loadingProject} revealKey={needsProject ? `${tab}:${project?.projectId}` : tab}>
          {content}
        </LazyStage>
      </main>
    </div>
  </div>
    <ModalPresence value={pairing}>
      {(id) => <Pairing key={`${id}:${epoch}`} id={id} projects={projects} session={session} onSwitchAccount={onSwitchAccount} onClose={closePairing} />}
    </ModalPresence>
    <ModalPresence value={setup && { mode: setup, epoch, teamId: project?.teamId }}>
      {(target) => <WorkspaceSetup key={target.mode} session={session} epoch={target.epoch} initialMode={target.mode}
        initialTeamId={target.mode === 'project' ? target.teamId : undefined}
        onClose={() => { setSetup(null); refreshIdentity() }}
        onCreated={(created, spaceId) => { setSetup(null); projectsChanged(created.projectId, spaceId) }} />}
    </ModalPresence>
    <ModalPresence value={joiningWorkspace}>
      {() => <Modal title="接受工作区邀请" onClose={() => setJoiningWorkspace(false)}>
        <InvitationLinkForm mode="inline" onOpen={(next) => { setJoiningWorkspace(false); onInvitation(next) }} />
      </Modal>}
    </ModalPresence>
    <ModalPresence value={invitation && { invitation, revision: invitationOwner.current.revision }}>
      {(target) => <AcceptInvitation
        key={`${session.person.userId}:${target.invitation.invitationId}:${target.revision}`}
        {...target.invitation} session={session} onSwitchAccount={onSwitchAccount} onClose={dismissInvitation}
        onAccepted={(accepted) => {
          if (invitationOwner.current.revision !== target.revision || invitationOwner.current.invitation !== target.invitation) return
          if (accepted.space) setInvitedSpace({ projectId: accepted.projectId, accountId: session.person.userId, spaceId: accepted.space.id })
          dismissInvitation()
          projectsChanged(accepted.projectId)
        }}
      />}
    </ModalPresence>
  </>
}
function Pending({ accountId, refresh }: { accountId: string; refresh: () => void }) {
  const [version, setVersion] = useState(0), [message, setMessage] = useState(''), [busy, setBusy] = useState('')
  useEffect(() => { const update = (): void => setVersion((old) => old + 1); commandEvents.addEventListener('change', update); return () => commandEvents.removeEventListener('change', update) }, [])
  let records: PendingCommand[] = [], failure = ''
  try { records = pendingCommands(accountId).filter((entry) => !entry.path.endsWith('/progress/commands') && !entry.path.endsWith('/crux/commands')) } catch (error) { failure = error instanceof Error ? error.message : '操作引用读取失败' }
  void version
  return records.length || failure ? <section className="pending-commands" aria-label="待核对操作"><h2>有 {records.length} 项操作需要核对</h2>{records.map((entry) => <div className="pending-row" key={entry.commandId}><SummaryDisclosure summary={<>{entry.path.split('/')[2] === 'materials' ? '资料发布' : entry.path.split('/')[2] === 'feedback' ? '记录反馈' : '团队设置'} · {entry.state === 'unknown' ? '结果未确认' : '已保留操作引用'}</>}><code>{entry.commandId}</code><p>{time(entry.createdAt)}</p><p>原工作区 {entry.projectId ?? '账号范围'}</p></SummaryDisclosure><Button variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => { setBusy(entry.commandId); void reconcileCommand(entry).then((state) => { setMessage(state === 'committed' ? '原操作已提交；请刷新目标内容核对当前状态。' : '此刻尚无已提交回执，不能据此认定原请求不会继续提交。'); if (state === 'committed') refresh() }).catch((error) => setMessage(error instanceof Error ? error.message : '核对失败')).finally(() => setBusy('')) }}><RefreshCw size={13} />核对原操作</Button>{canRetry(entry) && <Button variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => { setBusy(entry.commandId); void retryCommand(entry).then(() => { setMessage('原操作已取得回执，请核对目标内容。'); refresh() }).catch((error) => setMessage(error instanceof Error ? error.message : '重试失败')).finally(() => setBusy('')) }}>以原内容重试</Button>}</div>)}<ErrorLine>{failure}</ErrorLine>{message && <Notice>{message}</Notice>}</section> : message ? <Notice>{message}</Notice> : null
}

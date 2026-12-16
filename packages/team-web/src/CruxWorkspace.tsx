import { useCallback, useEffect, useLayoutEffect, useState, type JSX } from 'react'
import { attachBrowserWorkspace, BrowserWorkspaceSurface, useWorkspaceFontSize } from '@/hosts/web/workspace'
import { useCrux } from '@/hosts/web/state'
import type { CruxPendingCommand } from '../../../src/shared/crux'
import type { ResolvedThemeMode } from '../../../src/shared/theme'
import type { CruxWorkspaceContext } from '../../../src/shared/crux-remote'
import type { TeamProject, TeamSession } from './contracts'
import { isClientSession } from './client'
import { bindBrowserCrux, BrowserCruxWorkspace } from './crux-browser-api'
import { CreateInvitation } from './Invitations'
import { FeishuMemberEntry } from './FeishuMemberEntry'
import { useTeamManagement } from './WorkspaceSetup'
import { WorkspaceTaskLocation } from './WorkspaceTaskLocation'
import './crux-workspace.css'

export type CruxWorkspaceProps = { project: TeamProject; session: TeamSession; theme: ResolvedThemeMode; authEpoch?: number; invitedSpaceId?: string; onInvitedSpaceOpened?: () => void }

export function CruxWorkspace({ project, session, theme, authEpoch = 0, invitedSpaceId, onInvitedSpaceOpened }: CruxWorkspaceProps): JSX.Element {
  const fontSize = useWorkspaceFontSize()
  const snapshot = useCrux((state) => state.snapshot)
  const currentSpaceId = useCrux((state) => state.currentSpaceId)
  const workspaceContext = useCrux((state) => state.workspaceContext)
  const teamManagement = useTeamManagement(session, project.teamId, authEpoch)
  const canManageTeam = session.person.isPlatformAdmin || teamManagement.value === true
  const selectedSpace = snapshot?.spaces.find((space) => space.id === currentSpaceId) ?? null
  const canInviteSelectedSpace = Boolean(selectedSpace && !selectedSpace.archived && workspaceContext.projectId === project.projectId && workspaceContext.actorId === session.person.userId && (selectedSpace.visibility !== 'private' || selectedSpace.memberIds.includes(session.person.userId)) && (workspaceContext.canManage || selectedSpace.ownerId === session.person.userId && selectedSpace.memberIds.includes(session.person.userId)))
  const [invitationOpen, setInvitationOpen] = useState(false)
  const openInvitation = useCallback(() => { setInvitationOpen(true) }, [])
  useEffect(() => { setInvitationOpen(false) }, [project.projectId, project.teamId, session.person.userId, authEpoch])
  useEffect(() => { if (!canManageTeam) setInvitationOpen(false) }, [canManageTeam])
  const [lease, setLease] = useState<{ workspace: BrowserCruxWorkspace; epoch: number; session: TeamSession } | null>(null)
  useLayoutEffect(() => {
    const workspace = new BrowserCruxWorkspace({ project, session })
    const release = bindBrowserCrux(workspace)
    const detach = attachBrowserWorkspace(workspace)
    setLease({ workspace, epoch: authEpoch, session })
    return () => {
      release()
      detach()
    }
  }, [project.projectId, session.person.userId, session.csrfToken, authEpoch])
  const current = lease && lease.epoch === authEpoch && lease.session.person.userId === session.person.userId && lease.session.csrfToken === session.csrfToken && lease.workspace.context().projectId === project.projectId && isClientSession(session)
  const spaceMember = current && selectedSpace && !selectedSpace.archived &&
    workspaceContext.state === 'connected' && workspaceContext.projectId === project.projectId &&
    workspaceContext.actorId === session.person.userId && selectedSpace.memberIds.includes(session.person.userId)
  const feishuEntry = spaceMember && <FeishuMemberEntry
    key={JSON.stringify([workspaceContext.key, workspaceContext.instanceId, workspaceContext.epoch, workspaceContext.authorizationRevision, authEpoch, selectedSpace.id, selectedSpace.createdAt])}
    projectId={project.projectId} spaceId={selectedSpace.id} spaceName={selectedSpace.name}
    isCurrent={() => {
      const state = useCrux.getState()
      const context = state.workspaceContext
      return lease.workspace.isCurrent() && context.state === 'connected' && context.key === workspaceContext.key &&
        context.projectId === project.projectId && context.actorId === session.person.userId &&
        context.instanceId === workspaceContext.instanceId && context.epoch === workspaceContext.epoch &&
        context.authorizationRevision === workspaceContext.authorizationRevision && state.currentSpaceId === selectedSpace.id &&
        Boolean(state.snapshot?.spaces.some((space) => space.id === selectedSpace.id && space.createdAt === selectedSpace.createdAt &&
          !space.archived && space.memberIds.includes(session.person.userId)))
    }} />
  return <section className="my-root crux-host" data-my-theme={theme} data-my-font-size={fontSize} aria-label="工作区协作">
    {current ? <>
      <WorkspaceTaskLocation workspace={lease.workspace} accountId={session.person.userId} />
      {invitedSpaceId && <InvitationSpaceLocation projectId={project.projectId} accountId={session.person.userId} spaceId={invitedSpaceId} onOpened={onInvitedSpaceOpened} />}
      <WorkspaceCommands workspace={lease.workspace} />
      <BrowserWorkspaceSurface webInvitation={{ canManage: canManageTeam, open: openInvitation }} webSpaceAction={feishuEntry}>
        {invitationOpen && canManageTeam && <CreateInvitation key={`${project.teamId}:${project.projectId}:${session.person.userId}:${authEpoch}`} teamId={project.teamId} project={project} space={canInviteSelectedSpace ? selectedSpace : null} session={session} onClose={() => setInvitationOpen(false)} onCreated={() => undefined} />}
      </BrowserWorkspaceSurface>
    </> : <p role="status">正在连接工作区协作…</p>}
  </section>
}

function InvitationSpaceLocation({ projectId, accountId, spaceId, onOpened }: { projectId: string; accountId: string; spaceId: string; onOpened?: () => void }): JSX.Element | null {
  const snapshot = useCrux((state) => state.snapshot)
  const context = useCrux((state) => state.workspaceContext)
  const validScope = context.state === 'connected' && context.projectId === projectId && context.actorId === accountId
  const joined = Boolean(validScope && snapshot?.spaces.some((space) => space.id === spaceId && !space.archived && space.memberIds.includes(accountId)))
  useEffect(() => {
    if (!joined) return
    const state = useCrux.getState()
    if (state.workspaceContext.state !== 'connected' || state.workspaceContext.projectId !== projectId || state.workspaceContext.actorId !== accountId || !state.snapshot?.spaces.some((space) => space.id === spaceId && !space.archived && space.memberIds.includes(accountId))) return
    state.setCurrentSpace(spaceId); state.setModule('overview'); onOpened?.()
  }, [joined, projectId, accountId, spaceId, onOpened])
  return validScope && snapshot && !joined ? <p role="status" className="crux-host-status">已接受邀请，暂时无法核实目标空间权限，请刷新或联系组织管理员。</p> : null
}

function WorkspaceCommands({ workspace }: { workspace: BrowserCruxWorkspace }): JSX.Element | null {
  const [context, setContext] = useState<CruxWorkspaceContext>(() => workspace.context())
  const [pending, setPending] = useState<CruxPendingCommand[]>([])
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false)
  const [journalError, setJournalError] = useState('')
  useLayoutEffect(() => {
    let live = true, ticket = 0
    const sync = (value: CruxWorkspaceContext): void => {
      if (!live) return
      const request = ++ticket
      setContext(value)
      void workspace.crux.workspacePending().then((reply) => {
        if (!live || request !== ticket) return
        setPending(reply.ok ? reply.data : [])
        setJournalError(reply.ok || value.state === 'access-revoked' ? '' : reply.error)
      })
    }
    const off = workspace.crux.onWorkspaceChanged(sync); sync(workspace.context())
    return () => { live = false; off() }
  }, [workspace])
  const act = async (command: CruxPendingCommand, discard: boolean): Promise<void> => {
    setBusy(true)
    const reply = discard ? await workspace.crux.discardWorkspaceCommand({ commandId: command.commandId }) : await workspace.crux.retryWorkspaceCommand({ commandId: command.commandId })
    setMessage(reply.ok ? discard ? command.state === 'retired' ? '原操作引用已归档，旧代次的执行结果没有被改写。请核对当前工作区后明确提交新操作。' : '原操作已放弃，表单内容保留；重新加载后可提交新的操作。' : '原操作已取得回执，正在核对当前工作区。' : reply.error)
    if (reply.ok) await useCrux.getState().bootstrap()
    setBusy(false)
  }
  if (context.state === 'connected' && !pending.length && !message && !journalError) return null
  return <div className="crux-host-status" aria-label="工作区同步状态" aria-live="polite">
    {context.state !== 'connected' && <p>{context.error ?? '正在连接团队服务…'}{context.lastConfirmedAt && ` · 上次同步 ${new Date(context.lastConfirmedAt).toLocaleString('zh-CN')}`}</p>}
    {journalError && <p>{journalError}</p>}
    {pending.map((command) => <div key={command.commandId}>
      <p>{command.state === 'retired' ? '服务实例或工作区代次已改变，请核对原操作后归档。' : command.errorCode === 'REVISION_CONFLICT' && !command.outcomeUnknown ? '工作区已有更新，请比较后再提交。' : command.outcomeUnknown ? command.operation === 'createTask' ? '创建结果待核对，连接后将自动查询原操作。' : '提交结果待核对，连接后将自动查询原操作。' : command.state === 'sending' ? '正在提交…' : command.operation === 'createTask' ? '任务待创建' : '操作待提交'}</p>
      <details><summary>原操作标识与摘要</summary><code>{command.commandId}</code>{'digest' in command && typeof command.digest === 'string' && <p><code>{command.digest}</code></p>}</details>
      {command.state !== 'retired' && <button type="button" disabled={busy || command.state === 'sending'} onClick={() => void act(command, false)}>{command.state === 'reference-only' ? '核对原操作回执' : '以原内容核对重试'}</button>}
      {(!command.outcomeUnknown || command.state === 'retired') && command.state !== 'sending' && <button type="button" disabled={busy} onClick={() => void act(command, true)}>{command.state === 'retired' ? '归档原操作引用，保留草稿' : '放弃原操作，保留编辑草稿'}</button>}
    </div>)}
    {message && <p>{message}<button type="button" onClick={() => setMessage('')}>收起提示</button></p>}
  </div>
}

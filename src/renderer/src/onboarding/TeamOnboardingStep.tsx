import {
  AlertCircle,
  Building2,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Globe,
  Laptop,
  Link2,
  LogIn,
  Plus,
  Users
} from 'lucide-react'
import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ForwardedRef, type JSX, type KeyboardEvent } from 'react'
import { api, hasIpc } from '@/api'
import { invitationStates, organizationRoleLabels, workspaceRoleLabels } from '@/crux/account/AccountFlowInvitation'
import { renderTemplateIcon } from '@/crux/account/SpaceSetupWizard'
import {
  desktopAccountAdapter,
  DesktopAccountReplyError,
  type DesktopAccountAdapter
} from '@/crux/account/desktop-account-adapter'
import { useCrux } from '@/crux/store'
import { Button, DisclosureGrid, LazyStage, Segmented, useRetainedValue } from '@/my/ui'
import type { CruxSpace, CruxSpaceTemplate } from '@shared/crux'
import {
  DEFAULT_SPACE_MODULES,
  SPACE_TEMPLATE_PRESETS,
  deriveSpaceKeyFromName,
  getSpaceTemplatePreset
} from '@shared/crux-space-presets'
import { teamLocalUsernameSchema } from '@shared/team-auth'
import type { DesktopTeamAuthOptions } from '@shared/team-desktop-account'
import { readRememberedUsername, rememberAccountUsername } from '@workspace/collaboration/account/account-hints'
import { releaseCommandId, retainCommandId } from '@workspace/collaboration/account/command-identity'
import {
  createInitialDraft,
  emptyConnectedSnapshot,
  type AccountAuthMode,
  type DesktopAccountGroup,
  type DesktopAccountSession,
  type DesktopConnectedAccountSnapshot,
  type DesktopScopeInvitation,
  type DesktopWorkspaceChoice
} from '@workspace/collaboration/account/model'
import {
  extractInvitationOrigin,
  formatOriginHost,
  friendlyInvitationError,
  friendlyServiceError,
  isEngineeringSpace
} from './space-utils'

export type WorkModeChoice = 'personal' | 'team'
export type TeamSubView = 'choose' | 'auth' | 'orgs' | 'org-setup' | 'space-init'
export type TeamStageVisual =
  | 'personal'
  | 'team-auth'
  | 'team-register'
  | 'team-orgs'
  | 'team-connected'
  | 'team-offline'
  | 'space-init-software'
  | 'space-init-general'

export interface TeamOnboardingTarget {
  spaceId: string | null
  spaceName: string
  organizationName: string
  isEngineering: boolean
}

export interface TeamFooterSpec {
  backLabel: string
  primaryLabel: string
  primaryDisabled?: boolean
  hidePrimary?: boolean
  secondaryAction?: {
    label: string
    onClick: () => void
  }
}

export interface TeamOnboardingHandle {
  handlePrimary: () => void
  handleBack: () => boolean
}

export interface TeamOnboardingStepProps {
  workMode: WorkModeChoice
  subView: TeamSubView
  selectedSpaceId: string | null
  busy: boolean
  onWorkModeChange: (mode: WorkModeChoice) => void
  onSubViewChange: (view: TeamSubView) => void
  onSelectSpaceId: (spaceId: string) => void
  onTeamReady: (target: TeamOnboardingTarget) => void
  onStageVisualChange: (visual: TeamStageVisual, originHost?: string) => void
  onSpaceTemplatePreview: (template: CruxSpaceTemplate | null) => void
  onFooterChange: (spec: TeamFooterSpec) => void
  onBusyChange: (busy: boolean) => void
  stepRef?: ForwardedRef<TeamOnboardingHandle>
  adapter?: DesktopAccountAdapter
}

const CORE_TEMPLATE_IDS: readonly CruxSpaceTemplate[] = [
  'software',
  'product',
  'design',
  'project',
  'data',
  'other'
]

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229
}

function accountToSession(account: DesktopAccountGroup): DesktopAccountSession {
  return {
    accountId: account.accountId,
    userId: account.userId,
    localUsername: account.localUsername ?? null,
    displayName: account.displayName,
    provider: account.provider === 'unknown' ? 'local' : account.provider,
    origin: account.origin
  }
}

function resolveDefaultSpace(spaces: readonly CruxSpace[] | undefined, preferredId: string | null): CruxSpace | null {
  if (!spaces || spaces.length === 0) return null
  const active = spaces.filter((item) => !item.archived)
  if (preferredId) {
    const matched = active.find((item) => item.id === preferredId)
    if (matched) return matched
  }
  return active[0] ?? null
}

export function TeamOnboardingStep({
  workMode,
  subView,
  selectedSpaceId,
  busy,
  onWorkModeChange,
  onSubViewChange,
  onSelectSpaceId,
  onTeamReady,
  onStageVisualChange,
  onSpaceTemplatePreview,
  onFooterChange,
  onBusyChange,
  stepRef,
  adapter = desktopAccountAdapter
}: TeamOnboardingStepProps): JSX.Element {
  const workspace = useCrux((s) => s.workspaceContext)
  const snapshot = useCrux((s) => s.snapshot)
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const selectWorkspace = useCrux((s) => s.selectWorkspace)
  const setCurrentSpace = useCrux((s) => s.setCurrentSpace)
  const runCrux = useCrux((s) => s.run)

  const [accountsSnapshot, setAccountsSnapshot] = useState<DesktopConnectedAccountSnapshot>(emptyConnectedSnapshot)
  const [accountsLoading, setAccountsLoading] = useState(false)
  const accountRead = useRef(0)
  const connectAttempt = useRef(0)
  const [workingLabel, setWorkingLabel] = useState<string | null>(null)
  type AuthField = 'origin' | 'username' | 'password' | 'confirmPassword'
  const authForm = useRef<HTMLFormElement>(null)
  const errorId = useId()
  const [error, setIssue] = useState<{ message: string; field?: AuthField } | null>(null)
  const setError = useCallback((message: string | null, field?: AuthField) => {
    setIssue(message ? { message, field } : null)
  }, [])
  const visibleError = useRetainedValue(error?.message)
  const authField = (name: AuthField) => ({
    name,
    'aria-invalid': error?.field === name || undefined,
    'aria-errormessage': error?.field === name ? errorId : undefined
  })

  const [session, setSession] = useState<DesktopAccountSession | null>(null)
  const [authMode, setAuthMode] = useState<AccountAuthMode>('login')
  const [draft, setDraft] = useState(() => createInitialDraft())
  const [showPassword, setShowPassword] = useState(false)
  const [originOpen, setOriginOpen] = useState(() => !createInitialDraft().origin.trim())
  const originEdited = useRef(false)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [authOptionsCache, setAuthOptionsCache] = useState<{ origin: string; options: DesktopTeamAuthOptions } | null>(null)

  const [orgSetupTab, setOrgSetupTab] = useState<'create' | 'invite'>('create')
  const [inspection, setInspection] = useState<{ accountId: string; receipt: DesktopScopeInvitation } | null>(null)

  const [setupSpaceId, setSetupSpaceId] = useState<string | null>(null)
  const [setupOrgName, setSetupOrgName] = useState<string | null>(null)
  const [spaceName, setSpaceName] = useState('默认空间')
  const [spaceTemplate, setSpaceTemplate] = useState<CruxSpaceTemplate>('software')
  const [moreTemplatesOpen, setMoreTemplatesOpen] = useState(false)

  const currentConnectionRef = useRef(workspace.connectionId)
  currentConnectionRef.current = workspace.connectionId

  const activeSpaces = useMemo(
    () => (snapshot?.spaces ?? []).filter((space) => !space.archived),
    [snapshot?.spaces]
  )
  const activeSpace = useMemo(
    () => resolveDefaultSpace(snapshot?.spaces, selectedSpaceId ?? currentSpaceId),
    [snapshot?.spaces, selectedSpaceId, currentSpaceId]
  )
  const setupSpace = useMemo(
    () => (setupSpaceId ? snapshot?.spaces.find((item) => item.id === setupSpaceId) ?? null : activeSpace),
    [snapshot?.spaces, setupSpaceId, activeSpace]
  )

  const activeAccounts = useMemo(
    () => accountsSnapshot.accounts.filter((item) => item.state === 'active'),
    [accountsSnapshot.accounts]
  )
  const resolvedSession = useMemo<DesktopAccountSession | null>(() => {
    if (session) return session
    const first = activeAccounts[0]
    return first ? accountToSession(first) : null
  }, [session, activeAccounts])

  // A shareable link can be accepted by one account and pending for another.
  const inspectedInvitation = inspection && inspection.accountId === resolvedSession?.accountId &&
    inspection.receipt.url === draft.invitationToken.trim() ? inspection.receipt : null
  const invitationState = inspectedInvitation && invitationStates[inspectedInvitation.status]
  const visibleInvitation = useRetainedValue(inspectedInvitation)

  const hasSavedWorkspaces = useMemo(
    () => accountsSnapshot.accounts.some((account) => account.workspaces.length > 0),
    [accountsSnapshot.accounts]
  )

  const localBusy = workingLabel !== null
  useLayoutEffect(() => {
    if (!error?.field || localBusy || subView !== 'auth') return
    // 首次展开服务地址时，等折叠层挂载并解除 inert 后再交还焦点。
    const frame = requestAnimationFrame(() => {
      const input = error.field && authForm.current?.elements.namedItem(error.field)
      if (input instanceof HTMLInputElement && !input.closest('[inert]')) input.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [error, localBusy, subView])
  useEffect(() => {
    onBusyChange(localBusy)
  }, [localBusy, onBusyChange])

  const loadAccounts = useCallback(async (silent = false): Promise<DesktopConnectedAccountSnapshot | null> => {
    if (!hasIpc) return emptyConnectedSnapshot
    const ticket = ++accountRead.current
    if (!silent) setAccountsLoading(true)
    try {
      const next = await adapter.loadConnectedAccounts(currentConnectionRef.current)
      if (ticket !== accountRead.current) return null
      setAccountsSnapshot(next)
      const suggestedOrigin = next.suggestedOrigin
      if (suggestedOrigin && !originEdited.current) {
        setDraft(prev => ({ ...prev, origin: suggestedOrigin }))
        setOriginOpen(false)
      }
      return next
    } catch {
      if (ticket === accountRead.current && !silent) setError('账号读取失败，请重试。')
      return null
    } finally {
      if (ticket === accountRead.current) setAccountsLoading(false)
    }
  }, [adapter])

  useEffect(() => {
    void loadAccounts(false)
    const unsubscribe = adapter.subscribe(() => { void loadAccounts(true) })
    return () => {
      accountRead.current++
      unsubscribe()
    }
  }, [adapter, loadAccounts])

  useEffect(() => {
    if (setupSpace && subView === 'space-init') {
      setSpaceName(setupSpace.name || '默认空间')
      setSpaceTemplate(setupSpace.template ?? 'software')
    }
  }, [setupSpace, subView])

  useLayoutEffect(() => {
    onSpaceTemplatePreview(subView === 'space-init' ? spaceTemplate : null)
    return () => onSpaceTemplatePreview(null)
  }, [subView, spaceTemplate, onSpaceTemplatePreview])

  // Commit the preview and footer before the new form is painted.
  useLayoutEffect(() => {
    const originHost = formatOriginHost(draft.origin)
    if (subView === 'auth') {
      onStageVisualChange(authMode === 'register' ? 'team-register' : 'team-auth', originHost)
      return
    }
    if (subView === 'orgs' || subView === 'org-setup') {
      onStageVisualChange('team-orgs', originHost)
      return
    }
    if (subView === 'space-init') {
      onStageVisualChange(spaceTemplate === 'software' ? 'space-init-software' : 'space-init-general', originHost)
      return
    }
    if (workMode === 'personal') {
      onStageVisualChange('personal')
      return
    }
    if (workspace.state === 'connected') {
      onStageVisualChange('team-connected', originHost)
      return
    }
    if (workspace.state === 'offline' || workspace.state === 'access-revoked') {
      onStageVisualChange('team-offline', originHost)
      return
    }
    onStageVisualChange('team-auth', originHost)
  }, [subView, workMode, workspace.state, spaceTemplate, draft.origin, authMode, onStageVisualChange])

  const enterWorkspaceAtomically = useCallback(async (
    targetSession: DesktopAccountSession,
    organizationId: string,
    workspaceId: string,
    organizationName: string,
    preferredSpaceId?: string
  ): Promise<void> => {
    setWorkingLabel(`正在进入「${organizationName}」…`)
    const { connectionId } = await adapter.ensureDeviceConnection({
      session: targetSession,
      organizationId,
      workspaceId,
      currentConnectionId: currentConnectionRef.current
    })
    const switched = await selectWorkspace(connectionId)
    if (!switched) {
      throw new Error('未能切换到该团队，请先处理未完成操作后重试。')
    }
    const latest = useCrux.getState()
    const targetSpace = resolveDefaultSpace(latest.snapshot?.spaces, preferredSpaceId ?? null)
    if (targetSpace && targetSpace.initialized === false && latest.workspaceContext.canManage) {
      setSetupSpaceId(targetSpace.id)
      setSetupOrgName(organizationName)
      setSpaceName(targetSpace.name || '默认空间')
      setSpaceTemplate(targetSpace.template ?? 'software')
      onSubViewChange('space-init')
      return
    }
    if (targetSpace) {
      latest.setCurrentSpace(targetSpace.id)
      onSelectSpaceId(targetSpace.id)
    }
    onTeamReady({
      spaceId: targetSpace?.id ?? null,
      spaceName: targetSpace?.name ?? '默认空间',
      organizationName,
      isEngineering: isEngineeringSpace(targetSpace)
    })
  }, [adapter, onSelectSpaceId, onSubViewChange, onTeamReady, selectWorkspace])

  const runAction = useCallback(async (label: string, task: () => Promise<void>): Promise<void> => {
    setError(null)
    setWorkingLabel(label)
    try {
      await task()
    } catch (cause) {
      const rejected = cause instanceof DesktopAccountReplyError && cause.code === 'UNAUTHORIZED'
      setError(cause instanceof Error ? cause.message : String(cause), rejected && authForm.current ? 'password' : undefined)
    } finally {
      setWorkingLabel(null)
    }
  }, [setError])

  const submitAuth = useCallback(async (): Promise<void> => {
    if (localBusy) return
    if (!hasIpc) {
      setError('当前为浏览器预览，请在桌面端连接团队服务。')
      return
    }
    const trimmedOrigin = draft.origin.trim()
    const username = draft.username.trim()
    if (!trimmedOrigin) {
      setOriginOpen(true)
      setError('请输入团队服务地址。', 'origin')
      return
    }
    if (!username) {
      setError('请输入用户名。', 'username')
      return
    }
    if (!teamLocalUsernameSchema.safeParse(username).success) {
      setError('用户名需以字母或数字开头，长度 3～64 位（支持 . _ -）。', 'username')
      return
    }
    if (!draft.password) {
      setError('请输入密码。', 'password')
      return
    }
    if (authMode === 'register' && draft.confirmPassword !== draft.password) {
      setError('两次输入的密码不一致。', 'confirmPassword')
      return
    }

    await runAction(authMode === 'register' ? '正在创建团队账号…' : '正在登录团队账号…', async () => {
      let options = authOptionsCache?.origin === trimmedOrigin ? authOptionsCache.options : null
      if (!options) {
        setWorkingLabel('正在连接团队服务…')
        try {
          options = await adapter.authOptions(trimmedOrigin)
          setAuthOptionsCache({ origin: trimmedOrigin, options })
        } catch (cause) {
          throw new Error(friendlyServiceError(cause, trimmedOrigin))
        }
      }
      if (authMode === 'register' && !options.selfRegistration) {
        setAuthMode('login')
        throw new Error('当前团队服务未开放自主注册，已有账号可直接登录。')
      }

      setWorkingLabel(authMode === 'register' ? '正在创建账号…' : '正在验证登录…')
      const authed = await adapter.authenticateLocal({
        mode: authMode,
        origin: options.origin,
        username,
        ...(authMode === 'register' ? { displayName: draft.displayName.trim() || username } : {}),
        password: draft.password
      })
      rememberAccountUsername(authed.accountId, {
        username,
        displayName: authed.displayName,
        origin: authed.origin
      })
      setDraft((prev) => ({ ...prev, password: '', confirmPassword: '', displayName: '' }))
      setShowPassword(false)

      setWorkingLabel('正在同步所属团队…')
      const { session: activeSession, scope } = await adapter.openAccount(authed.accountId)
      setSession(activeSession)
      await loadAccounts(true)

      const pendingInvite = draft.invitationToken.trim()
      if (pendingInvite) {
        setOrgSetupTab('invite')
        onSubViewChange('org-setup')
        setWorkingLabel('正在核对邀请链接…')
        try {
          const info = await adapter.inspectInvitation(activeSession, pendingInvite)
          setInspection({ accountId: activeSession.accountId, receipt: info })
        } catch (inviteCause) {
          setInspection(null)
          throw new Error(friendlyInvitationError(inviteCause))
        }
        return
      }

      const orgs = scope.organizations.filter((org) => org.workspaces.length > 0)
      if (orgs.length === 0) {
        setOrgSetupTab('create')
        onSubViewChange('org-setup')
        return
      }
      if (orgs.length === 1) {
        await enterWorkspaceAtomically(activeSession, orgs[0].organizationId, orgs[0].workspaces[0].workspaceId, orgs[0].name)
        return
      }
      onSubViewChange('orgs')
    })
  }, [adapter, authMode, authOptionsCache, draft, enterWorkspaceAtomically, loadAccounts, localBusy, onSubViewChange, runAction])

  const enterExistingWorkspace = useCallback(async (
    account: DesktopAccountGroup,
    choice: DesktopWorkspaceChoice
  ): Promise<void> => {
    if (localBusy) return
    if (account.state !== 'active') {
      const remembered = account.localUsername || readRememberedUsername(account.accountId) || ''
      if (account.origin) originEdited.current = true
      setDraft((prev) => ({
        ...prev,
        origin: account.origin || prev.origin,
        username: remembered,
        password: '',
        confirmPassword: ''
      }))
      setAuthMode('login')
      setError('该账号登录已过期，请重新输入密码恢复连接。')
      onSubViewChange('auth')
      return
    }
    if (!choice.workspaceId || !choice.organizationId) {
      if (choice.connectionId && choice.state === 'active' && !choice.accessLocked) {
        await runAction(`正在进入「${choice.organizationName ?? choice.workspaceName}」…`, async () => {
          const ok = await selectWorkspace(choice.connectionId)
          if (!ok) throw new Error('未能切换到该团队，请重试。')
          const latest = useCrux.getState()
          const targetSpace = resolveDefaultSpace(latest.snapshot?.spaces, latest.currentSpaceId)
          onTeamReady({
            spaceId: targetSpace?.id ?? null,
            spaceName: targetSpace?.name ?? '默认空间',
            organizationName: choice.organizationName ?? choice.workspaceName,
            isEngineering: isEngineeringSpace(targetSpace)
          })
        })
      }
      return
    }
    const targetSession = accountToSession(account)
    setSession(targetSession)
    await runAction(`正在进入「${choice.organizationName ?? choice.workspaceName}」…`, async () => {
      await enterWorkspaceAtomically(
        targetSession,
        choice.organizationId!,
        choice.workspaceId!,
        choice.organizationName ?? choice.workspaceName
      )
    })
  }, [enterWorkspaceAtomically, localBusy, onSubViewChange, onTeamReady, runAction, selectWorkspace])

  const submitCreateOrganization = useCallback(async (): Promise<void> => {
    if (localBusy) return
    if (!resolvedSession) {
      onSubViewChange('auth')
      return
    }
    const name = draft.organizationName.trim()
    const spaceKey = draft.organizationSpaceKey.trim().toUpperCase()
    if (!name) {
      setError('请输入团队名称。')
      return
    }
    if (!/^[A-Z0-9]{2,7}$/.test(spaceKey)) {
      setError('空间任务前缀需为 2～7 位大写字母或数字。')
      return
    }
    const commandKey = `ob-org-create:${resolvedSession.accountId}:${name}:${spaceKey}`
    const commandId = retainCommandId(commandKey)
    await runAction('正在创建团队并准备默认空间…', async () => {
      const created = await adapter.createOrganization(resolvedSession, commandId, name, spaceKey)
      releaseCommandId(commandKey, commandId)
      setDraft((prev) => ({ ...prev, organizationName: '', organizationSpaceKey: 'MAIN', spaceKeyEdited: false }))
      await loadAccounts(true)
      await enterWorkspaceAtomically(resolvedSession, created.organizationId, created.workspaceId, name, created.spaceId)
    })
  }, [adapter, draft.organizationName, draft.organizationSpaceKey, enterWorkspaceAtomically, loadAccounts, localBusy, onSubViewChange, resolvedSession, runAction])

  const submitInspectInvitation = useCallback(async (): Promise<void> => {
    if (localBusy) return
    if (!resolvedSession) {
      onSubViewChange('auth')
      return
    }
    const url = draft.invitationToken.trim()
    if (!url) {
      setError('请粘贴完整邀请链接。')
      return
    }
    await runAction('正在核对邀请链接…', async () => {
      try {
        const info = await adapter.inspectInvitation(resolvedSession, url)
        setInspection({ accountId: resolvedSession.accountId, receipt: info })
      } catch (cause) {
        setInspection(null)
        throw new Error(friendlyInvitationError(cause))
      }
    })
  }, [adapter, draft.invitationToken, localBusy, onSubViewChange, resolvedSession, runAction])

  const submitAcceptInvitation = useCallback(async (): Promise<void> => {
    if (localBusy || !resolvedSession || !inspectedInvitation || !invitationStates[inspectedInvitation.status].enabled) return
    if (inspectedInvitation.status === 'accepted') {
      await runAction(`正在进入「${inspectedInvitation.organizationName}」…`, async () => {
        const { organizationId, workspaceId, organizationName, space } = inspectedInvitation
        setInspection(null)
        setDraft((prev) => ({ ...prev, invitationToken: '' }))
        await loadAccounts(true)
        await enterWorkspaceAtomically(resolvedSession, organizationId, workspaceId, organizationName, space?.id)
      })
      return
    }
    const commandKey = `ob-invite:${resolvedSession.accountId}:${inspectedInvitation.invitationId}`
    const commandId = retainCommandId(commandKey)
    await runAction('正在加入团队…', async () => {
      try {
        await adapter.acceptInvitation(resolvedSession, commandId, inspectedInvitation)
      } catch (cause) {
        throw new Error(friendlyInvitationError(cause))
      }
      releaseCommandId(commandKey, commandId)
      const { organizationId, workspaceId, organizationName, space } = inspectedInvitation
      setInspection(null)
      setDraft((prev) => ({ ...prev, invitationToken: '' }))
      await loadAccounts(true)
      await enterWorkspaceAtomically(resolvedSession, organizationId, workspaceId, organizationName, space?.id)
    })
  }, [adapter, enterWorkspaceAtomically, inspectedInvitation, loadAccounts, localBusy, resolvedSession, runAction])

  const submitSpaceInit = useCallback(async (useDefaultSkip = false): Promise<void> => {
    if (localBusy || !setupSpace) return
    const effectiveTemplate: CruxSpaceTemplate = useDefaultSkip ? 'software' : spaceTemplate
    const preset = getSpaceTemplatePreset(effectiveTemplate)
    const trimmedName = useDefaultSkip ? (setupSpace.name || '默认空间') : (spaceName.trim() || setupSpace.name || '默认空间')

    await runAction(useDefaultSkip ? '正在使用默认配置…' : '正在初始化空间…', async () => {
      const result = await runCrux('初始化空间', () => api.crux.updateSpace({
        id: setupSpace.id,
        name: trimmedName,
        template: effectiveTemplate,
        enabledModules: useDefaultSkip ? DEFAULT_SPACE_MODULES : preset.defaultModules,
        initialTaskTypes: preset.defaultTaskTypes,
        initialized: true,
        seedStarterTask: true
      }))
      if (!result || !result.ok) {
        throw new Error(result && !result.ok ? result.error : '空间初始化未完成，请重试。')
      }
      setCurrentSpace(setupSpace.id)
      onSelectSpaceId(setupSpace.id)
      onTeamReady({
        spaceId: setupSpace.id,
        spaceName: trimmedName,
        organizationName: setupOrgName ?? workspace.projectName ?? '团队空间',
        isEngineering: effectiveTemplate === 'software'
      })
    })
  }, [localBusy, onSelectSpaceId, onTeamReady, runAction, runCrux, setCurrentSpace, setupOrgName, setupSpace, spaceName, spaceTemplate, workspace.projectName])

  // A late account lookup cannot navigate back to a team form after leaving this step.
  useLayoutEffect(() => {
    if (workMode === 'personal') connectAttempt.current++
  }, [workMode])
  useLayoutEffect(() => () => { connectAttempt.current++ }, [subView])

  const beginTeamConnect = useCallback(async (): Promise<void> => {
    const attempt = ++connectAttempt.current
    setError(null)
    if (!hasIpc) {
      onSubViewChange('auth')
      return
    }
    const latest = accountsSnapshot.accounts.length > 0 ? accountsSnapshot : await loadAccounts(false)
    if (!latest || attempt !== connectAttempt.current) return
    const hasActive = latest.accounts.some((a) => a.state === 'active')
    if (latest.accounts.some((a) => a.workspaces.length > 0)) {
      onSubViewChange('orgs')
    } else if (hasActive) {
      setOrgSetupTab('create')
      onSubViewChange('org-setup')
    } else {
      onSubViewChange('auth')
    }
  }, [accountsSnapshot, loadAccounts, onSubViewChange])

  const handlePrimary = useCallback((): void => {
    if (busy || localBusy) return
    setError(null)
    if (subView === 'choose') {
      if (workMode === 'personal') return
      if (workspace.state === 'connected') {
        if (activeSpace && activeSpace.initialized === false && workspace.canManage) {
          setSetupSpaceId(activeSpace.id)
          setSetupOrgName(workspace.projectName ?? null)
          onSubViewChange('space-init')
          return
        }
        if (activeSpace) {
          setCurrentSpace(activeSpace.id)
          onSelectSpaceId(activeSpace.id)
        }
        onTeamReady({
          spaceId: activeSpace?.id ?? null,
          spaceName: activeSpace?.name ?? '默认空间',
          organizationName: workspace.projectName ?? '团队空间',
          isEngineering: isEngineeringSpace(activeSpace)
        })
        return
      }
      void beginTeamConnect()
      return
    }
    if (subView === 'auth') {
      void submitAuth()
      return
    }
    if (subView === 'orgs') {
      setOrgSetupTab('create')
      onSubViewChange('org-setup')
      return
    }
    if (subView === 'org-setup') {
      if (orgSetupTab === 'create') {
        void submitCreateOrganization()
      } else if (inspectedInvitation) {
        void submitAcceptInvitation()
      } else {
        void submitInspectInvitation()
      }
      return
    }
    if (subView === 'space-init') {
      void submitSpaceInit(false)
    }
  }, [
    activeSpace,
    beginTeamConnect,
    busy,
    inspectedInvitation,
    localBusy,
    onSelectSpaceId,
    onSubViewChange,
    onTeamReady,
    orgSetupTab,
    setCurrentSpace,
    subView,
    submitAcceptInvitation,
    submitAuth,
    submitCreateOrganization,
    submitInspectInvitation,
    submitSpaceInit,
    workMode,
    workspace.canManage,
    workspace.projectName,
    workspace.state
  ])

  const handleBack = useCallback((): boolean => {
    if (busy || localBusy) return true
    setError(null)
    if (subView === 'choose') return false
    if (subView === 'org-setup' && hasSavedWorkspaces) {
      onSubViewChange('orgs')
      return true
    }
    onSubViewChange('choose')
    return true
  }, [busy, hasSavedWorkspaces, localBusy, onSubViewChange, subView])

  useImperativeHandle(stepRef, () => ({
    handlePrimary,
    handleBack
  }), [handlePrimary, handleBack])

  // Sync unified footer CTA spec back to OnboardingWizard
  useLayoutEffect(() => {
    if (subView === 'choose') {
      if (workMode === 'personal') {
        onFooterChange({
          backLabel: '返回',
          primaryLabel: '继续'
        })
      } else if (workspace.state === 'connected') {
        const needsInit = Boolean(activeSpace && activeSpace.initialized === false && workspace.canManage)
        const engineering = isEngineeringSpace(activeSpace)
        onFooterChange({
          backLabel: '返回',
          primaryLabel: needsInit
            ? '配置默认空间'
            : engineering
              ? '下一步：关联代码仓库'
              : `进入「${activeSpace?.name ?? '团队空间'}」`
        })
      } else {
        onFooterChange({
          backLabel: '返回',
          primaryLabel: workspace.state === 'local' ? '登录 / 创建团队' : '重新连接团队'
        })
      }
      return
    }
    if (subView === 'auth') {
      onFooterChange({
        backLabel: '返回',
        primaryLabel: workingLabel ?? (authMode === 'login' ? '登录并继续' : '注册并继续'),
        primaryDisabled: localBusy
      })
      return
    }
    if (subView === 'orgs') {
      onFooterChange({
        backLabel: '返回',
        primaryLabel: '创建新团队',
        primaryDisabled: localBusy
      })
      return
    }
    if (subView === 'org-setup') {
      onFooterChange({
        backLabel: '返回',
        primaryLabel: workingLabel ?? (
          orgSetupTab === 'create'
            ? '创建并继续'
            : invitationState?.action ?? '核对邀请链接'
        ),
        primaryDisabled: localBusy || (orgSetupTab === 'invite' && invitationState?.enabled === false)
      })
      return
    }
    onFooterChange({
      backLabel: '返回',
      primaryLabel: workingLabel ?? (
        spaceTemplate === 'software' ? '下一步：关联代码仓库' : '完成并进入空间'
      ),
      primaryDisabled: localBusy || !spaceName.trim(),
      secondaryAction: {
        label: '暂用默认跳过',
        onClick: () => void submitSpaceInit(true)
      }
    })
  }, [
    activeSpace,
    authMode,
    invitationState,
    localBusy,
    onFooterChange,
    orgSetupTab,
    spaceName,
    spaceTemplate,
    subView,
    submitSpaceInit,
    workMode,
    workingLabel,
    workspace.canManage,
    workspace.state
  ])

  const corePresets = useMemo(
    () => CORE_TEMPLATE_IDS
      .map((id) => SPACE_TEMPLATE_PRESETS.find((item) => item.id === id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item)),
    []
  )
  const secondaryPresets = useMemo(
    () => SPACE_TEMPLATE_PRESETS.filter((item) => !CORE_TEMPLATE_IDS.includes(item.id)),
    []
  )

  const teamConnected = workspace.state === 'connected'
  const teamAbnormal = workspace.state === 'offline' || workspace.state === 'access-revoked'
  const teamRowTitle = teamConnected
    ? `${workspace.projectName ?? '团队空间'}`
    : teamAbnormal
      ? `${workspace.projectName ?? '团队空间'}`
      : '接入或创建团队空间'
  const teamRowSub = teamConnected && activeSpace
    ? `${activeSpace.name} · ${getSpaceTemplatePreset(activeSpace.template).label}`
    : null

  return (
    <div className="ob-step-block" key={`team-${subView}`}>
      {subView === 'choose' && (
        <>
          <h1 className="ob-step-title">工作方式</h1>

          <div className="ob-hairline-list has-top-rule" role="radiogroup" aria-label="工作方式">
            <div
              className={`ob-hl-row is-click${workMode === 'personal' ? ' is-selected' : ''}`}
              role="radio"
              tabIndex={0}
              aria-checked={workMode === 'personal'}
              onClick={() => { setError(null); onWorkModeChange('personal') }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  setError(null)
                  onWorkModeChange('personal')
                }
              }}
            >
              <span className="ob-r-icon"><Laptop size={16} /></span>
              <div className="ob-r-copy">
                <div className="ob-r-title">本机个人使用</div>
              </div>
              <span className="ob-r-trail">
                <span className={`ob-chk-box${workMode === 'personal' ? ' is-on' : ''}`} aria-hidden="true">
                  {workMode === 'personal' && <Check className="my-check-draw" size={11} strokeWidth={2.5} />}
                </span>
              </span>
            </div>

            <div
              className={`ob-hl-row is-click${workMode === 'team' ? ' is-selected' : ''}`}
              role="radio"
              tabIndex={0}
              aria-checked={workMode === 'team'}
              onClick={() => { setError(null); onWorkModeChange('team') }}
              onDoubleClick={() => {
                setError(null)
                onWorkModeChange('team')
                if (!teamConnected) void beginTeamConnect()
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  setError(null)
                  onWorkModeChange('team')
                }
              }}
            >
              <span className="ob-r-icon"><Users size={16} /></span>
              <div className="ob-r-copy">
                <div className="ob-r-title-row">
                  <span className="ob-r-title">{teamRowTitle}</span>
                  {teamConnected && (
                    <span className="ob-ok-tag">
                      <Check size={12} strokeWidth={2.4} />
                      已连接
                    </span>
                  )}
                  {teamAbnormal && (
                    <span className="ob-warn-tag">
                      <AlertCircle size={12} strokeWidth={2.2} />
                      {workspace.state === 'offline' ? '离线' : '需重登'}
                    </span>
                  )}
                </div>
                {teamRowSub && <div className="ob-r-sub">{teamRowSub}</div>}
              </div>
              <span className="ob-r-trail">
                {teamConnected && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy || localBusy}
                    onClick={(e) => {
                      e.stopPropagation()
                      onWorkModeChange('team')
                      void beginTeamConnect()
                    }}
                  >
                    切换
                  </Button>
                )}
                <span className={`ob-chk-box${workMode === 'team' ? ' is-on' : ''}`} aria-hidden="true">
                  {workMode === 'team' && <Check className="my-check-draw" size={11} strokeWidth={2.5} />}
                </span>
              </span>
            </div>
          </div>

          <DisclosureGrid open={workMode === 'team' && teamConnected && activeSpaces.length > 1} animated={activeSpaces.length <= 40}>
            <div className="ob-space-picker-block">
              <div className="ob-sec-kicker">
                <span>团队空间</span>
              </div>
              <div className="ob-space-pills" role="radiogroup" aria-label="团队空间">
                {activeSpaces.map((space) => {
                  const selected = activeSpace?.id === space.id
                  const preset = getSpaceTemplatePreset(space.template)
                  return (
                    <button
                      key={space.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-pressed={selected}
                      className="ob-prov-pill"
                      disabled={busy || localBusy}
                      onClick={() => {
                        onSelectSpaceId(space.id)
                        setCurrentSpace(space.id)
                      }}
                    >
                      {renderTemplateIcon(preset.id, 13)}
                      <span>{space.name}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          </DisclosureGrid>
        </>
      )}

      {subView === 'auth' && (
        <>
          <div className="ob-title-row">
            <h1 className="ob-step-title">团队账号</h1>
            <Segmented value={authMode} size="sm" ariaLabel="登录或注册">
              <button
                type="button"
                aria-pressed={authMode === 'login'}
                className="my-segment my-segment-label"
                disabled={localBusy}
                onClick={() => { setError(null); setAuthMode('login') }}
              >
                登录
              </button>
              <button
                type="button"
                aria-pressed={authMode === 'register'}
                className="my-segment my-segment-label"
                disabled={localBusy}
                onClick={() => { setError(null); setAuthMode('register') }}
              >
                注册
              </button>
            </Segmented>
          </div>

          <form
            ref={authForm}
            className="ob-form-stack"
            onKeyDown={event => {
              if (event.key === 'Enter' && event.repeat && !event.nativeEvent.isComposing) event.preventDefault()
            }}
            onSubmit={(e) => {
              e.preventDefault()
              void submitAuth()
            }}
          >
            <label className="ob-field">
              <span className="ob-field-label">用户名</span>
              <input
                {...authField('username')}
                className="my-input"
                type="text"
                autoComplete="username"
                value={draft.username}
                disabled={localBusy}
                onChange={(e) => { setError(null); setDraft((prev) => ({ ...prev, username: e.target.value })) }}
              />
            </label>

            <label className="ob-field">
              <span className="ob-field-label">密码</span>
              <div className="ob-password-wrap">
                <input
                  {...authField('password')}
                  className="my-input ob-password-input"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={authMode === 'login' ? 'current-password' : 'new-password'}
                  value={draft.password}
                  disabled={localBusy}
                  onChange={(e) => { setError(null); setDraft((prev) => ({ ...prev, password: e.target.value })) }}
                />
                <button
                  type="button"
                  className="ob-eye-btn"
                  aria-label={showPassword ? '隐藏密码' : '显示密码'}
                  onClick={() => setShowPassword((prev) => !prev)}
                >
                  {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </label>

            <DisclosureGrid open={authMode === 'register'} innerClassName="ob-registration-fields">
              <label className="ob-field">
                <span className="ob-field-label">确认密码</span>
                <input
                  {...authField('confirmPassword')}
                  className="my-input"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={draft.confirmPassword}
                  disabled={localBusy}
                  onChange={(e) => { setError(null); setDraft((prev) => ({ ...prev, confirmPassword: e.target.value })) }}
                />
              </label>
              <label className="ob-field">
                <span className="ob-field-label">显示名称（可选）</span>
                <input
                  className="my-input"
                  type="text"
                  autoComplete="name"
                  placeholder={draft.username.trim()}
                  value={draft.displayName}
                  disabled={localBusy}
                  onChange={(e) => { setError(null); setDraft((prev) => ({ ...prev, displayName: e.target.value })) }}
                />
              </label>
            </DisclosureGrid>

            <div className="ob-auth-disclosures">
              <button
                type="button"
                className="ob-text-toggle"
                aria-expanded={originOpen}
                onClick={() => setOriginOpen((prev) => !prev)}
              >
                <Globe size={13} aria-hidden="true" />
                <span className="truncate">{draft.origin.trim() ? formatOriginHost(draft.origin) : '服务地址'}</span>
                <ChevronDown size={13} className={`ob-chev${originOpen ? ' is-open' : ''}`} />
              </button>
              <DisclosureGrid open={originOpen}>
                <div className="ob-disclosure-body">
                  <input
                    {...authField('origin')}
                    className="my-input font-mono"
                    type="url"
                    aria-label="服务地址"
                    placeholder="https://team.example.com"
                    value={draft.origin}
                    disabled={localBusy}
                    onChange={(e) => {
                      originEdited.current = true
                      setError(null)
                      setAuthOptionsCache(null)
                      setDraft((prev) => ({ ...prev, origin: e.target.value }))
                    }}
                  />
                </div>
              </DisclosureGrid>

              <button
                type="button"
                className="ob-text-toggle"
                aria-expanded={inviteOpen}
                onClick={() => setInviteOpen((prev) => !prev)}
              >
                <Link2 size={13} aria-hidden="true" />
                <span>团队邀请链接</span>
                <ChevronDown size={13} className={`ob-chev${inviteOpen ? ' is-open' : ''}`} />
              </button>
              <DisclosureGrid open={inviteOpen}>
                <div className="ob-disclosure-body">
                  <input
                    className="my-input font-mono"
                    type="url"
                    aria-label="团队邀请链接"
                    value={draft.invitationToken}
                    disabled={localBusy}
                    onChange={(e) => {
                      const val = e.target.value
                      const inferredOrigin = extractInvitationOrigin(val)
                      if (inferredOrigin) originEdited.current = true
                      setError(null)
                      setInspection(null)
                      setDraft((prev) => ({
                        ...prev,
                        invitationToken: val,
                        ...(inferredOrigin ? { origin: inferredOrigin } : {})
                      }))
                    }}
                  />
                </div>
              </DisclosureGrid>
            </div>
            <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true">提交</button>
          </form>
        </>
      )}

      {subView === 'orgs' && (
        <>
          <h1 className="ob-step-title">选择团队</h1>
          <LazyStage variant="page" layout="flow" loading={accountsLoading} animateOnlyAfterLoad label="正在同步团队">
            <div className="ob-hairline-list has-top-rule">
              {accountsSnapshot.accounts.flatMap((account) =>
                account.workspaces.map((choice) => {
                  const expired = account.state !== 'active'
                  const title = choice.organizationName ?? choice.workspaceName
                  const key = `${account.accountId}:${choice.workspaceId ?? choice.connectionId ?? title}`
                  return (
                    <div
                      key={key}
                      className={`ob-hl-row is-click${choice.current ? ' is-selected' : ''}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => void enterExistingWorkspace(account, choice)}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) return
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          void enterExistingWorkspace(account, choice)
                        }
                      }}
                    >
                      <span className="ob-r-icon"><Building2 size={15} /></span>
                      <div className="ob-r-copy">
                        <div className="ob-r-title-row">
                          <span className="ob-r-title">{title}</span>
                          {choice.current && <span className="ob-def-badge">当前</span>}
                        </div>
                        <div className="ob-r-sub">
                          {account.displayName} · {formatOriginHost(account.origin)}
                        </div>
                      </div>
                      <span className="ob-r-trail">
                        {expired ? (
                          <span className="ob-warn-tag">需重登</span>
                        ) : (
                          <ChevronRight size={14} className="ob-chev" />
                        )}
                      </span>
                    </div>
                  )
                })
              )}
            </div>
          </LazyStage>

          <div className="ob-org-actions">
            <button
              type="button"
              className="ob-more-toggle"
              disabled={localBusy}
              onClick={() => {
                setError(null)
                setOrgSetupTab('invite')
                onSubViewChange('org-setup')
              }}
            >
              <Link2 size={14} aria-hidden="true" />
              <span>通过邀请链接加入团队</span>
            </button>
            <button
              type="button"
              className="ob-more-toggle"
              disabled={localBusy}
              onClick={() => {
                setError(null)
                setAuthMode('login')
                onSubViewChange('auth')
              }}
            >
              <LogIn size={14} aria-hidden="true" />
              <span>登录其他团队账号</span>
            </button>
          </div>
        </>
      )}

      {subView === 'org-setup' && (
        <>
          <div className="ob-title-row">
            <h1 className="ob-step-title">团队</h1>
            <Segmented value={orgSetupTab} size="sm" ariaLabel="创建或加入团队">
              <button
                type="button"
                aria-pressed={orgSetupTab === 'create'}
                className="my-segment my-segment-label"
                disabled={localBusy}
                onClick={() => { setError(null); setOrgSetupTab('create') }}
              >
                <Plus size={12} />
                创建
              </button>
              <button
                type="button"
                aria-pressed={orgSetupTab === 'invite'}
                className="my-segment my-segment-label"
                disabled={localBusy}
                onClick={() => { setError(null); setOrgSetupTab('invite') }}
              >
                <Link2 size={12} />
                加入
              </button>
            </Segmented>
          </div>

          {orgSetupTab === 'create' ? (
            <form
              key="create"
              className="ob-form-stack my-fade"
              onSubmit={(e) => {
                e.preventDefault()
                void submitCreateOrganization()
              }}
            >
              <label className="ob-field">
                <span className="ob-field-label">团队名称</span>
                <input
                  className="my-input"
                  type="text"
                  value={draft.organizationName}
                  disabled={localBusy}
                  onChange={(e) => {
                    const value = e.target.value
                    setError(null)
                    setDraft((prev) => ({
                      ...prev,
                      organizationName: value,
                      ...(prev.spaceKeyEdited ? {} : { organizationSpaceKey: deriveSpaceKeyFromName(value) })
                    }))
                  }}
                />
              </label>
              <label className="ob-field">
                <span className="ob-field-label">任务编号前缀（2～7 位大写字母或数字）</span>
                <input
                  className="my-input font-mono"
                  type="text"
                  maxLength={7}
                  placeholder="ENG"
                  value={draft.organizationSpaceKey}
                  disabled={localBusy}
                  onChange={(e) => {
                    setError(null)
                    setDraft((prev) => ({
                      ...prev,
                      organizationSpaceKey: e.target.value.toUpperCase(),
                      spaceKeyEdited: true
                    }))
                  }}
                />
              </label>
              <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true">提交</button>
            </form>
          ) : (
            <form
              key="invite"
              className="ob-form-stack my-fade"
              onSubmit={(e) => {
                e.preventDefault()
                if (inspectedInvitation) void submitAcceptInvitation()
                else void submitInspectInvitation()
              }}
            >
              <label className="ob-field">
                <span className="ob-field-label">邀请链接</span>
                <input
                  className="my-input font-mono"
                  type="url"
                  placeholder="https://team.example.com/?invitation=..."
                  value={draft.invitationToken}
                  disabled={localBusy}
                  onChange={(e) => {
                    setError(null)
                    setInspection(null)
                    setDraft((prev) => ({ ...prev, invitationToken: e.target.value }))
                  }}
                />
              </label>

              <DisclosureGrid open={Boolean(inspectedInvitation)}>
                {visibleInvitation && (
                  <div className="ob-hairline-list has-top-rule ob-mt-16">
                    <div className="ob-hl-row">
                      <span className="ob-r-icon"><Building2 size={15} /></span>
                      <div className="ob-r-copy">
                        <div className="ob-r-title" title={visibleInvitation.organizationName}>{visibleInvitation.organizationName}</div>
                        <div className="ob-r-sub break-words">
                          {visibleInvitation.workspaceName}
                          {visibleInvitation.space && ` · ${visibleInvitation.space.name}`}
                        </div>
                      </div>
                      <span className={invitationStates[visibleInvitation.status].enabled ? 'ob-ok-tag' : 'ob-warn-tag'} role="status">
                        {invitationStates[visibleInvitation.status].enabled
                          ? <Check className="my-check-draw" size={12} strokeWidth={2.4} />
                          : <AlertCircle size={13} />}
                        {invitationStates[visibleInvitation.status].label}
                      </span>
                    </div>
                    <dl className="ob-r-sub grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 pb-3">
                      <dt>团队角色</dt>
                      <dd>{visibleInvitation.organizationRoles.map(role => organizationRoleLabels[role]).join('、')}</dd>
                      <dt>协作职责</dt>
                      <dd>{visibleInvitation.workspaceRoles.map(role => workspaceRoleLabels[role]).join('、')}</dd>
                      <dt>有效期至</dt>
                      <dd className="tabular-nums">{new Date(visibleInvitation.expiresAt).toLocaleString('zh-CN')}</dd>
                    </dl>
                  </div>
                )}
              </DisclosureGrid>
              <button type="submit" disabled={localBusy || invitationState?.enabled === false} className="sr-only" tabIndex={-1} aria-hidden="true">提交</button>
            </form>
          )}
        </>
      )}

      {subView === 'space-init' && (
        <>
          <div className="ob-sec-kicker">
            <span>{setupOrgName ?? workspace.projectName ?? '团队空间'} · 默认空间</span>
          </div>
          <h1 className="ob-step-title">空间类型</h1>

          <label className="ob-field ob-space-name-field">
            <span className="ob-field-label">空间名称</span>
            <input
              className="my-input"
              type="text"
              placeholder="默认空间"
              value={spaceName}
              disabled={localBusy}
              onChange={(e) => { setError(null); setSpaceName(e.target.value) }}
            />
          </label>

          <div className="ob-template-grid" role="radiogroup" aria-label="空间场景">
            {corePresets.map((preset) => {
              const selected = spaceTemplate === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={localBusy}
                  className={`ob-template-btn${selected ? ' is-selected' : ''}`}
                  onClick={() => { setError(null); setSpaceTemplate(preset.id) }}
                >
                  <span className="ob-template-icon">{renderTemplateIcon(preset.id, 15)}</span>
                  <span className="ob-template-label">{preset.label}</span>
                </button>
              )
            })}
          </div>

          <button
            type="button"
            className="ob-more-toggle"
            aria-expanded={moreTemplatesOpen}
            disabled={localBusy}
            onClick={() => setMoreTemplatesOpen((prev) => !prev)}
          >
            <ChevronDown size={13} className={`ob-chev${moreTemplatesOpen ? ' is-open' : ''}`} />
            <span>更多职能场景</span>
            <span className="ob-r-sub">({secondaryPresets.length})</span>
          </button>

          <DisclosureGrid open={moreTemplatesOpen}>
            <div className="ob-template-grid is-secondary" role="radiogroup" aria-label="更多空间场景">
              {secondaryPresets.map((preset) => {
                const selected = spaceTemplate === preset.id
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={localBusy}
                    className={`ob-template-btn${selected ? ' is-selected' : ''}`}
                    onClick={() => { setError(null); setSpaceTemplate(preset.id) }}
                  >
                    <span className="ob-template-icon">{renderTemplateIcon(preset.id, 14)}</span>
                    <span className="ob-template-label">{preset.label}</span>
                  </button>
                )
              })}
            </div>
          </DisclosureGrid>
        </>
      )}
      <DisclosureGrid open={Boolean(error)}>
        <div id={errorId} role="alert" className="ob-error-banner">
          <p>{visibleError}</p>
        </div>
      </DisclosureGrid>
    </div>
  )
}

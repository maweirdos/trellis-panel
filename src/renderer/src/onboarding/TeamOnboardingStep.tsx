import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ForwardedRef, type JSX, type KeyboardEvent } from 'react'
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
  LoaderCircle,
  LogIn,
  Plus,
  Users
} from 'lucide-react'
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
import { api, hasIpc } from '../api'
import { Button, DisclosureGrid } from '../my/ui'
import { useCrux } from '../crux/store'
import {
  desktopAccountAdapter,
  type DesktopAccountAdapter
} from '../crux/account/desktop-account-adapter'
import { renderTemplateIcon } from '../crux/account/SpaceSetupWizard'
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
  const [workingLabel, setWorkingLabel] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const [session, setSession] = useState<DesktopAccountSession | null>(null)
  const [authMode, setAuthMode] = useState<AccountAuthMode>('login')
  const [draft, setDraft] = useState(() => createInitialDraft())
  const [showPassword, setShowPassword] = useState(false)
  const [originOpen, setOriginOpen] = useState(() => !createInitialDraft().origin.trim())
  const [inviteOpen, setInviteOpen] = useState(false)
  const [authOptionsCache, setAuthOptionsCache] = useState<{ origin: string; options: DesktopTeamAuthOptions } | null>(null)

  const [orgSetupTab, setOrgSetupTab] = useState<'create' | 'invite'>('create')
  const [inspectedInvitation, setInspectedInvitation] = useState<DesktopScopeInvitation | null>(null)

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

  const hasSavedWorkspaces = useMemo(
    () => accountsSnapshot.accounts.some((account) => account.workspaces.length > 0),
    [accountsSnapshot.accounts]
  )

  const localBusy = workingLabel !== null
  useEffect(() => {
    onBusyChange(localBusy)
  }, [localBusy, onBusyChange])

  const loadAccounts = useCallback(async (silent = false): Promise<DesktopConnectedAccountSnapshot> => {
    if (!hasIpc) return emptyConnectedSnapshot
    if (!silent) setAccountsLoading(true)
    try {
      const next = await adapter.loadConnectedAccounts(currentConnectionRef.current)
      setAccountsSnapshot(next)
      if (next.suggestedOrigin) {
        setDraft((prev) => (prev.origin === createInitialDraft().origin ? { ...prev, origin: next.suggestedOrigin! } : prev))
        setOriginOpen(false)
      }
      return next
    } catch {
      return emptyConnectedSnapshot
    } finally {
      if (!silent) setAccountsLoading(false)
    }
  }, [adapter])

  useEffect(() => {
    void loadAccounts(false)
    return adapter.subscribe(() => { void loadAccounts(true) })
  }, [adapter, loadAccounts])

  useEffect(() => {
    if (setupSpace && subView === 'space-init') {
      setSpaceName(setupSpace.name || '默认空间')
      setSpaceTemplate(setupSpace.template ?? 'software')
    }
  }, [setupSpace, subView])

  useEffect(() => {
    onSpaceTemplatePreview(subView === 'space-init' ? spaceTemplate : null)
    return () => onSpaceTemplatePreview(null)
  }, [subView, spaceTemplate, onSpaceTemplatePreview])

  // Keep right-hand 0° abstract stage synchronized with live Step 3 state
  useEffect(() => {
    const originHost = draft.origin.trim() ? formatOriginHost(draft.origin) : 'crux.work'
    if (subView === 'auth') {
      onStageVisualChange('team-auth', originHost)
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
  }, [subView, workMode, workspace.state, spaceTemplate, draft.origin, onStageVisualChange])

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
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setWorkingLabel(null)
    }
  }, [])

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
      setError('请输入团队服务地址。')
      return
    }
    if (!username) {
      setError('请输入用户名。')
      return
    }
    if (!teamLocalUsernameSchema.safeParse(username).success) {
      setError('用户名需以字母或数字开头，长度 3～64 位（支持 . _ -）。')
      return
    }
    if (!draft.password) {
      setError('请输入密码。')
      return
    }
    if (authMode === 'register' && draft.confirmPassword !== draft.password) {
      setError('两次输入的密码不一致。')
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
          setInspectedInvitation(info)
        } catch (inviteCause) {
          setInspectedInvitation(null)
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
        setInspectedInvitation(info)
      } catch (cause) {
        setInspectedInvitation(null)
        throw new Error(friendlyInvitationError(cause))
      }
    })
  }, [adapter, draft.invitationToken, localBusy, onSubViewChange, resolvedSession, runAction])

  const submitAcceptInvitation = useCallback(async (): Promise<void> => {
    if (localBusy || !resolvedSession || !inspectedInvitation) return
    if (inspectedInvitation.status === 'accepted') {
      await runAction(`正在进入「${inspectedInvitation.organizationName}」…`, async () => {
        const { organizationId, workspaceId, organizationName, space } = inspectedInvitation
        setInspectedInvitation(null)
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
      setInspectedInvitation(null)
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

  const beginTeamConnect = useCallback(async (): Promise<void> => {
    setError(null)
    if (!hasIpc) {
      onSubViewChange('auth')
      return
    }
    const latest = accountsSnapshot.accounts.length > 0 ? accountsSnapshot : await loadAccounts(false)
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
  useEffect(() => {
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
            : inspectedInvitation
              ? '确认加入团队'
              : '核对邀请链接'
        ),
        primaryDisabled: localBusy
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
    inspectedInvitation,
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
  const teamRowSub = teamConnected
    ? activeSpace
      ? `默认空间：${activeSpace.name} · ${getSpaceTemplatePreset(activeSpace.template).label}`
      : '已连接，同步团队任务与文档'
    : workspace.state === 'offline'
      ? '当前离线，需检查网络或重新连接'
      : workspace.state === 'access-revoked'
        ? '登录状态已失效，需重新验证账号'
        : '登录团队账号、创建组织或接受邀请链接'

  return (
    <div className="ob-step-block" key={`team-${subView}`}>
      {error && (
        <div role="alert" className="ob-error-banner">
          <p>{error}</p>
        </div>
      )}

      {subView === 'choose' && (
        <>
          <h1 className="ob-step-title">选择你的工作方式</h1>
          <p className="ob-step-desc">个人使用免费免登录，团队协作可随时接入或切换。</p>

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
                <div className="ob-r-sub">免登录 · 对话与文件仅保存在本机</div>
              </div>
              <span className="ob-r-trail">
                <span className={`ob-chk-box${workMode === 'personal' ? ' is-on' : ''}`} aria-hidden="true">
                  {workMode === 'personal' && <Check size={11} strokeWidth={2.5} />}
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
                <div className="ob-r-sub">{teamRowSub}</div>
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
                  {workMode === 'team' && <Check size={11} strokeWidth={2.5} />}
                </span>
              </span>
            </div>
          </div>

          {workMode === 'team' && teamConnected && activeSpaces.length > 1 && (
            <div className="ob-space-picker-block">
              <div className="ob-sec-kicker">
                <span>进入哪个空间</span>
                <span>{isEngineeringSpace(activeSpace) ? '研发空间可关联 Git 仓库' : '非研发空间将直接进入'}</span>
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
          )}
        </>
      )}

      {subView === 'auth' && (
        <>
          <div className="ob-title-row">
            <h1 className="ob-step-title">{authMode === 'login' ? '登录团队账号' : '创建团队账号'}</h1>
            <div className="ob-mini-seg" role="tablist" aria-label="登录或注册">
              <button
                type="button"
                role="tab"
                aria-selected={authMode === 'login'}
                className={`ob-mini-seg-btn${authMode === 'login' ? ' is-active' : ''}`}
                disabled={localBusy}
                onClick={() => { setError(null); setAuthMode('login') }}
              >
                登录
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={authMode === 'register'}
                className={`ob-mini-seg-btn${authMode === 'register' ? ' is-active' : ''}`}
                disabled={localBusy}
                onClick={() => { setError(null); setAuthMode('register') }}
              >
                注册
              </button>
            </div>
          </div>
          <p className="ob-step-desc">
            {authMode === 'login' ? '连接团队空间后即可同步看板、文档与协作评审。' : '注册后可直接创建新团队或粘贴邀请链接加入。'}
          </p>

          <form
            className="ob-form-stack"
            onSubmit={(e) => {
              e.preventDefault()
              void submitAuth()
            }}
          >
            <label className="ob-field">
              <span className="ob-field-label">用户名</span>
              <input
                className="my-input"
                type="text"
                autoComplete="username"
                placeholder="例如：alex"
                value={draft.username}
                disabled={localBusy}
                onChange={(e) => { setError(null); setDraft((prev) => ({ ...prev, username: e.target.value })) }}
              />
            </label>

            {authMode === 'register' && (
              <label className="ob-field">
                <span className="ob-field-label">显示名称（可选）</span>
                <input
                  className="my-input"
                  type="text"
                  autoComplete="name"
                  placeholder="默认与用户名一致"
                  value={draft.displayName}
                  disabled={localBusy}
                  onChange={(e) => { setError(null); setDraft((prev) => ({ ...prev, displayName: e.target.value })) }}
                />
              </label>
            )}

            <label className="ob-field">
              <span className="ob-field-label">密码</span>
              <div className="ob-password-wrap">
                <input
                  className="my-input ob-password-input"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={authMode === 'login' ? 'current-password' : 'new-password'}
                  placeholder="输入密码"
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

            {authMode === 'register' && (
              <label className="ob-field">
                <span className="ob-field-label">确认密码</span>
                <input
                  className="my-input"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  placeholder="再次输入密码"
                  value={draft.confirmPassword}
                  disabled={localBusy}
                  onChange={(e) => { setError(null); setDraft((prev) => ({ ...prev, confirmPassword: e.target.value })) }}
                />
              </label>
            )}

            <div className="ob-auth-disclosures">
              <button
                type="button"
                className="ob-text-toggle"
                aria-expanded={originOpen}
                onClick={() => setOriginOpen((prev) => !prev)}
              >
                <Globe size={13} aria-hidden="true" />
                <span>服务地址 · {formatOriginHost(draft.origin)}</span>
                <ChevronDown size={13} className={`ob-chev${originOpen ? ' is-open' : ''}`} />
              </button>
              <DisclosureGrid open={originOpen}>
                <div className="ob-disclosure-body">
                  <input
                    className="my-input font-mono"
                    type="url"
                    placeholder="https://team.example.com"
                    value={draft.origin}
                    disabled={localBusy}
                    onChange={(e) => {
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
                <span>我有团队邀请链接</span>
                <ChevronDown size={13} className={`ob-chev${inviteOpen ? ' is-open' : ''}`} />
              </button>
              <DisclosureGrid open={inviteOpen}>
                <div className="ob-disclosure-body">
                  <input
                    className="my-input font-mono"
                    type="url"
                    placeholder="粘贴完整邀请链接，登录后自动核对"
                    value={draft.invitationToken}
                    disabled={localBusy}
                    onChange={(e) => {
                      const val = e.target.value
                      const inferredOrigin = extractInvitationOrigin(val)
                      setError(null)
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
          <h1 className="ob-step-title">选择要进入的团队</h1>
          <p className="ob-step-desc">点选已有团队直接连接，或创建新团队、接受邀请。</p>

          {accountsLoading ? (
            <div className="ob-loading-row">
              <LoaderCircle size={15} className="animate-spin" />
              <span>正在同步账号与团队…</span>
            </div>
          ) : (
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
          )}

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
            <h1 className="ob-step-title">{orgSetupTab === 'create' ? '创建你的团队' : '加入已有团队'}</h1>
            <div className="ob-mini-seg" role="tablist" aria-label="创建或加入团队">
              <button
                type="button"
                role="tab"
                aria-selected={orgSetupTab === 'create'}
                className={`ob-mini-seg-btn${orgSetupTab === 'create' ? ' is-active' : ''}`}
                disabled={localBusy}
                onClick={() => { setError(null); setOrgSetupTab('create') }}
              >
                <Plus size={12} />
                创建
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={orgSetupTab === 'invite'}
                className={`ob-mini-seg-btn${orgSetupTab === 'invite' ? ' is-active' : ''}`}
                disabled={localBusy}
                onClick={() => { setError(null); setOrgSetupTab('invite') }}
              >
                <Link2 size={12} />
                邀请
              </button>
            </div>
          </div>
          <p className="ob-step-desc">
            {orgSetupTab === 'create'
              ? '创建团队后会自动生成默认空间，随后选个工作场景即可开工。'
              : '粘贴管理员发来的邀请链接，核对后直接加入对应团队。'}
          </p>

          {orgSetupTab === 'create' ? (
            <form
              className="ob-form-stack"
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
                  placeholder="例如：Honsky 研发团队"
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
              className="ob-form-stack"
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
                    setInspectedInvitation(null)
                    setDraft((prev) => ({ ...prev, invitationToken: e.target.value }))
                  }}
                />
              </label>

              {inspectedInvitation && (
                <div className="ob-hairline-list has-top-rule">
                  <div className="ob-hl-row">
                    <span className="ob-r-icon"><Building2 size={15} /></span>
                    <div className="ob-r-copy">
                      <div className="ob-r-title">{inspectedInvitation.organizationName}</div>
                      <div className="ob-r-sub">
                        {inspectedInvitation.space ? `默认加入空间：${inspectedInvitation.space.name}` : '已核对有效，点击下方确认加入'}
                      </div>
                    </div>
                    <span className="ob-ok-tag">
                      <Check size={12} strokeWidth={2.4} />
                      可加入
                    </span>
                  </div>
                </div>
              )}
              <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true">提交</button>
            </form>
          )}
        </>
      )}

      {subView === 'space-init' && (
        <>
          <div className="ob-sec-kicker">
            <span>{setupOrgName ?? workspace.projectName ?? '团队空间'} · 默认空间</span>
            <span>{spaceTemplate === 'software' ? '含代码仓库步骤' : '非研发将直接进空间'}</span>
          </div>
          <h1 className="ob-step-title">这个空间主要做什么？</h1>
          <p className="ob-step-desc">按场景预选看板模块，后续可在空间设置随时调整。</p>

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
    </div>
  )
}

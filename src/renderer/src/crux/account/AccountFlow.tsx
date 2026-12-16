import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import {
  AlertCircle, ArrowLeft, ArrowRight, Building2, Check, ChevronRight, Eye, EyeOff,
  FolderKanban, KeyRound, Laptop, Link2, LoaderCircle, LogIn, Plus, RefreshCw,
  ShieldCheck, Shuffle, Sparkles, UserPlus, X
} from 'lucide-react'
import type { DesktopTeamAuthOptions } from '@shared/team-desktop-account'
import { teamLocalUsernameSchema } from '@shared/team-auth'
import { teamAuthFailure } from '@shared/team-auth-feedback'
import { deriveSpaceKeyFromName, getSpaceTemplatePreset, SPACE_MODULE_META } from '@shared/crux-space-presets'
import { useApp } from '../../store'
import { BrandMark } from '../../my/BrandMark'
import { BrandWordmark } from '../../my/BrandWordmark'
import { Button, DisclosureGrid, Segmented, Tooltip } from '../../my/ui'
import {
  defaultUserAvatarId,
  pickRandomUserAvatarId,
  resolveUserAvatar,
  USER_AVATARS,
  userAvatarBg,
  userAvatarStorageKey,
  writeUserAvatar,
  type UserAvatarId
} from '../../my/user-profile'
import { inputClass } from '../ui'
import { identityTone, orgMonogram } from '@workspace/collaboration/identity-tone'
import { useCrux } from '../store'
import { readRememberedUsername, rememberAccountUsername } from '@workspace/collaboration/account/account-hints'
import { releaseCommandId, retainCommandId } from '@workspace/collaboration/account/command-identity'
import { DesktopAccountReplyError, desktopAccountAdapter, type DesktopAccountAdapter } from './desktop-account-adapter'
import { MemberInvitationDialog, type InvitationTarget } from './MemberInvitationDialog'
import {
  renderModuleIcon,
  renderTaskTypeIcon,
  renderTemplateIcon,
  SPACE_MODULE_VISUALS,
  SPACE_TEMPLATE_TONES,
  SpaceSetupWizard,
  TASK_TYPE_VISUALS,
  type SpaceWizardPreview
} from './SpaceSetupWizard'
import {
  createInitialDraft,
  emptyConnectedSnapshot,
  type AccountAuthMode,
  type AccountDraft,
  type AccountFlowStep,
  type AccountServiceStatus,
  type DesktopAccountGroup,
  type DesktopAccountSession,
  type DesktopConnectedAccountSnapshot,
  type DesktopScopeInvitation,
  type DesktopWorkspaceChoice
} from '@workspace/collaboration/account/model'
import './organization-create.css'

export interface AccountFlowProps {
  open: boolean
  initialStep?: 'entry' | 'accounts' | 'auth' | 'organizations' | 'create-organization'
  returnToOnboarding?: boolean
  currentConnectionId: string | null
  currentIsLocal: boolean
  hostBusy: boolean
  requestCloseRef?: { current: (() => void) | null }
  onClose: () => void
  onSelectWorkspace: (connectionId: string | null) => Promise<boolean>
  onWorkspaceUpdated: () => Promise<void>
  adapter?: DesktopAccountAdapter
}

type PostAuthIntent = 'default' | 'create-organization'
type AuthFieldKey = 'username' | 'displayName' | 'password' | 'confirmPassword' | 'origin' | 'organizationName' | 'organizationSpaceKey' | 'invitationToken'

const organizationRoleLabels: Record<'owner' | 'admin' | 'member', string> = { owner: '所有者', admin: '团队管理员', member: '普通成员' }
const workspaceRoleLabels: Record<'product' | 'pm' | 'developer' | 'tester' | 'admin', string> = { product: '产品', pm: '项目管理', developer: '开发', tester: '测试', admin: '管理员' }

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229
}

function normalizeInitialStep(step: AccountFlowProps['initialStep']): AccountFlowStep {
  if (step === 'auth') return 'auth'
  if (step === 'create-organization') return 'create-organization'
  return 'organizations'
}

function formatOriginHost(origin: string): string {
  const trimmed = origin.trim()
  if (!trimmed) return '未设置服务地址'
  try {
    return new URL(trimmed).host
  } catch {
    return trimmed
  }
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const host = new URL(origin.trim()).hostname
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
  } catch {
    return false
  }
}

function looksLikeInvitationUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!/^https?:\/\//i.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return Boolean(parsed.searchParams.get('invitation') && parsed.hash.includes('token='))
  } catch {
    return false
  }
}

function extractInvitationOrigin(raw: string): string | null {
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

function friendlyInvitationError(cause: unknown): string {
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
  return errorMessage(cause)
}

function friendlyServiceError(cause: unknown, origin: string): string {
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
  return errorMessage(cause)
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

function resolvedAccountUsername(account: Pick<DesktopAccountGroup, 'accountId' | 'localUsername'>): string | null {
  return account.localUsername || readRememberedUsername(account.accountId)
}

function resolveAccountAvatar(account: Pick<DesktopAccountGroup, 'origin' | 'userId' | 'displayName'>) {
  const key = account.origin && account.userId
    ? userAvatarStorageKey({ origin: account.origin, actorId: account.userId })
    : null
  return resolveUserAvatar(key, account.userId ?? account.displayName)
}

/** 零位偏移字段容器：将校验状态固定在标签行右侧，出现或消失均不增减表单高度。 */
function AccountField({
  label,
  htmlFor,
  error,
  hint,
  ok,
  children
}: {
  label: string
  htmlFor?: string
  error?: string
  hint?: string
  ok?: boolean
  children: ReactNode
}): JSX.Element {
  const note = error ?? hint ?? ''
  const tone = error ? 'danger' : ok ? 'success' : 'muted'
  return (
    <div className="account-field">
      <div className="account-field-head">
        <label htmlFor={htmlFor} className="account-field-label">{label}</label>
        <span
          className="account-field-note"
          data-tone={tone}
          data-visible={Boolean(note) || undefined}
          role={error ? 'alert' : undefined}
        >
          {note || '\u00A0'}
        </span>
      </div>
      {children}
    </div>
  )
}

export function AccountFlow({
  open,
  initialStep = 'organizations',
  returnToOnboarding = false,
  currentConnectionId,
  currentIsLocal,
  hostBusy,
  requestCloseRef,
  onClose,
  onSelectWorkspace,
  onWorkspaceUpdated,
  adapter = desktopAccountAdapter
}: AccountFlowProps): JSX.Element {
  const workspaceContext = useCrux((state) => state.workspaceContext)
  const workspaceSnapshot = useCrux((state) => state.snapshot)
  const fieldIdPrefix = useId()

  const [step, setStep] = useState<AccountFlowStep>(() => normalizeInitialStep(initialStep))
  const [authMode, setAuthMode] = useState<AccountAuthMode>('login')
  const [postAuthIntent, setPostAuthIntent] = useState<PostAuthIntent>('default')
  const [draft, setDraft] = useState<AccountDraft>(createInitialDraft)
  const [registerAvatarId, setRegisterAvatarId] = useState<UserAvatarId | null>(null)
  const [snapshot, setSnapshot] = useState<DesktopConnectedAccountSnapshot>(emptyConnectedSnapshot)
  const [session, setSession] = useState<DesktopAccountSession | null>(null)
  const [inspectedInvitation, setInspectedInvitation] = useState<DesktopScopeInvitation | null>(null)
  const [inviteTarget, setInviteTarget] = useState<InvitationTarget | null>(null)
  const [loadingAccounts, setLoadingAccounts] = useState(false)
  const [accountsLoaded, setAccountsLoaded] = useState(false)
  const [busyLabel, setBusyLabel] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [offerLogin, setOfferLogin] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<AuthFieldKey, string>>>({})
  const [touchedFields, setTouchedFields] = useState<Partial<Record<AuthFieldKey, boolean>>>({})
  const [status, setStatus] = useState<string | null>(null)
  const [authCheck, setAuthCheck] = useState<{ origin: string; options: DesktopTeamAuthOptions } | null>(null)
  const [serviceStatus, setServiceStatus] = useState<AccountServiceStatus>('idle')
  const [authOptionsError, setAuthOptionsError] = useState<string | null>(null)
  const [authCheckAttempt, setAuthCheckAttempt] = useState(0)
  const [originOpen, setOriginOpen] = useState(false)
  const [authInviteOpen, setAuthInviteOpen] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)
  const [reauthAccountId, setReauthAccountId] = useState<string | null>(null)
  const [reauthUsername, setReauthUsername] = useState('')
  const [reauthUsernameEditing, setReauthUsernameEditing] = useState(false)
  const [reauthPassword, setReauthPassword] = useState('')
  const [showReauthPassword, setShowReauthPassword] = useState(false)
  const [reauthError, setReauthError] = useState<string | null>(null)
  const [viewedAccountId, setViewedAccountId] = useState<string | null>(null)
  const [confirmLogoutId, setConfirmLogoutId] = useState<string | null>(null)
  const [setupSpaceId, setSetupSpaceId] = useState<string | null>(null)
  const [setupOrgName, setSetupOrgName] = useState<string | null>(null)
  const [wizardPreview, setWizardPreview] = useState<SpaceWizardPreview | null>(null)
  const [pendingOpen, setPendingOpen] = useState(false)

  const openRef = useRef(open)
  openRef.current = open
  const currentConnectionRef = useRef(currentConnectionId)
  currentConnectionRef.current = currentConnectionId
  const postAuthIntentRef = useRef<PostAuthIntent>(postAuthIntent)
  postAuthIntentRef.current = postAuthIntent
  const originEditedRef = useRef(false)
  const originDebounceRef = useRef(false)
  const loadTicket = useRef(0)
  const authOptionsTicket = useRef(0)
  const operationLock = useRef(false)

  const usernameRef = useRef<HTMLInputElement>(null)
  const displayNameRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const confirmPasswordRef = useRef<HTMLInputElement>(null)
  const originRef = useRef<HTMLInputElement>(null)
  const orgNameRef = useRef<HTMLInputElement>(null)
  const orgPrefixRef = useRef<HTMLInputElement>(null)
  const inviteInputRef = useRef<HTMLInputElement>(null)
  const reauthUsernameRef = useRef<HTMLInputElement>(null)
  const reauthPasswordRef = useRef<HTMLInputElement>(null)

  const trimmedOrigin = draft.origin.trim()
  const authOptions = authCheck?.origin === trimmedOrigin ? authCheck.options : null
  const working = Boolean(busyLabel) || hostBusy

  const activeAccounts = useMemo(
    () => snapshot.accounts.filter((item) => item.state === 'active'),
    [snapshot.accounts]
  )

  const activeAccount = useMemo(
    () => activeAccounts.find((item) => item.accountId === session?.accountId)
      ?? activeAccounts.find((item) => item.workspaces.some((ws) => ws.current))
      ?? activeAccounts[0]
      ?? null,
    [activeAccounts, session]
  )

  const resolvedSession = useMemo<DesktopAccountSession | null>(
    () => session ?? (activeAccount ? accountToSession(activeAccount) : null),
    [session, activeAccount]
  )

  const currentWorkspaceOwner = useMemo(() => {
    if (currentIsLocal) return null
    return snapshot.accounts.find((item) => item.workspaces.some((ws) => ws.current)) ?? null
  }, [currentIsLocal, snapshot.accounts])

  const viewedAccount = useMemo<DesktopAccountGroup | null>(() => {
    if (viewedAccountId) {
      const matched = snapshot.accounts.find((item) => item.accountId === viewedAccountId)
      if (matched) return matched
    }
    return currentWorkspaceOwner ?? activeAccount ?? snapshot.accounts[0] ?? null
  }, [activeAccount, currentWorkspaceOwner, snapshot.accounts, viewedAccountId])

  const resumeAccount = activeAccount ?? snapshot.accounts[0] ?? null
  const registrationDisabled = authOptions?.selfRegistration === false

  const clearFeedback = useCallback((): void => {
    setError(null)
    setOfferLogin(false)
    setFieldErrors({})
  }, [])

  /** 仅同步远端/本地账号与组织快照，绝不擅自改写用户当前所处步骤或表单草稿。 */
  const refreshAccounts = useCallback(async (background = false): Promise<DesktopConnectedAccountSnapshot | null> => {
    const ticket = ++loadTicket.current
    if (!background) setLoadingAccounts(true)
    try {
      const loaded = await adapter.loadConnectedAccounts(currentConnectionRef.current)
      if (ticket !== loadTicket.current || !openRef.current) return null
      setSnapshot(loaded)
      if (loaded.suggestedOrigin && !originEditedRef.current) {
        const defaultOrigin = createInitialDraft().origin
        setDraft((prev) => (prev.origin === defaultOrigin || !prev.origin.trim())
          ? { ...prev, origin: loaded.suggestedOrigin! }
          : prev)
      }
      setSession((prev) => {
        if (prev) {
          const matched = loaded.accounts.find((item) => item.accountId === prev.accountId)
          if (!matched || matched.state === 'active') return prev
        }
        const currentOwner = loaded.accounts.find((item) => item.state === 'active' && item.workspaces.some((ws) => ws.current))
        const primaryActive = currentOwner ?? loaded.accounts.find((item) => item.state === 'active')
        return primaryActive ? accountToSession(primaryActive) : null
      })
      return loaded
    } catch (cause) {
      if (ticket === loadTicket.current && openRef.current && !background) {
        setError(errorMessage(cause))
      }
      return null
    } finally {
      if (ticket === loadTicket.current && openRef.current) {
        setLoadingAccounts(false)
        setAccountsLoaded(true)
      }
    }
  }, [adapter])

  /** 打开/关闭生命周期：仅响应 open 与 initialStep，彻底隔离内部 step 切换。 */
  useEffect(() => {
    if (!open) {
      loadTicket.current++
      authOptionsTicket.current++
      operationLock.current = false
      originEditedRef.current = false
      originDebounceRef.current = false
      setBusyLabel(null)
      setError(null)
      setOfferLogin(false)
      setFieldErrors({})
      setTouchedFields({})
      setStatus(null)
      setConfirmLogoutId(null)
      setReauthAccountId(null)
      setReauthUsernameEditing(false)
      setReauthPassword('')
      setReauthError(null)
      setViewedAccountId(null)
      setShowPassword(false)
      setShowConfirmPassword(false)
      setShowReauthPassword(false)
      setInspectedInvitation(null)
      setInviteTarget(null)
      setSetupSpaceId(null)
      setSetupOrgName(null)
      setWizardPreview(null)
      setOriginOpen(false)
      setAccountsLoaded(false)
      setAuthInviteOpen(false)
      setRegisterAvatarId(null)
      setPostAuthIntent('default')
      return
    }

    openRef.current = true
    originEditedRef.current = false
    originDebounceRef.current = false
    const targetInitial = normalizeInitialStep(initialStep)
    const intent: PostAuthIntent = initialStep === 'create-organization' ? 'create-organization' : 'default'
    setStep(targetInitial)
    setPostAuthIntent(intent)
    setAccountsLoaded(false)
    setOriginOpen(false)
    setError(null)
    setOfferLogin(false)
    setFieldErrors({})
    setTouchedFields({})
    setStatus(null)
    setShowPassword(false)
    setShowConfirmPassword(false)
    setInspectedInvitation(null)
    setInviteTarget(null)
    setWizardPreview(null)
    setAuthInviteOpen(false)
    setDraft((prev) => ({ ...prev, password: '', confirmPassword: '' }))

    let cancelled = false
    void refreshAccounts(false).then((loaded) => {
      if (cancelled || !openRef.current || !loaded) return
      const hasActive = loaded.accounts.some((item) => item.state === 'active')
      if (targetInitial === 'create-organization' && !hasActive) {
        setStep('auth')
        return
      }
      if (targetInitial === 'organizations' && loaded.accounts.length === 0) {
        setStep('auth')
      }
    })

    return () => {
      cancelled = true
      openRef.current = false
      loadTicket.current++
    }
  }, [open, initialStep, refreshAccounts])

  /** 监听主进程数据变更，只做后台静默刷新，绝不重置步骤。 */
  useEffect(() => {
    if (!open) return
    return adapter.subscribe(() => { void refreshAccounts(true) })
  }, [open, adapter, refreshAccounts])

  /** 探测团队服务能力（支持输入防抖与手动即时重试；等待首轮快照读取完毕后再判断空地址，避免默认误展开）。 */
  useEffect(() => {
    if (!open) return
    if (step !== 'auth' && !originOpen) return
    const origin = trimmedOrigin
    if (!origin) {
      if (!accountsLoaded && !originEditedRef.current) return
      setAuthCheck(null)
      setServiceStatus('error')
      setAuthOptionsError('请输入团队服务地址。')
      return
    }
    const ticket = ++authOptionsTicket.current
    setServiceStatus('checking')
    setAuthOptionsError(null)
    const delayMs = originDebounceRef.current ? 280 : 0
    originDebounceRef.current = false
    const timer = window.setTimeout(() => {
      void adapter.authOptions(origin).then((options) => {
        if (ticket !== authOptionsTicket.current || !openRef.current) return
        setAuthCheck({ origin, options })
        setServiceStatus('ready')
        setAuthOptionsError(null)
        if (!originEditedRef.current) setOriginOpen(false)
        if (!options.selfRegistration) {
          setAuthMode((prev) => {
            if (prev === 'register') {
              setStatus('当前团队服务未开放自主注册，已切换为账号登录。')
              return 'login'
            }
            return prev
          })
        }
      }).catch((cause) => {
        if (ticket !== authOptionsTicket.current || !openRef.current) return
        setAuthCheck(null)
        setServiceStatus('error')
        setAuthOptionsError(friendlyServiceError(cause, origin))
      })
    }, delayMs)
    return () => {
      window.clearTimeout(timer)
      authOptionsTicket.current++
    }
  }, [adapter, open, step, trimmedOrigin, originOpen, authCheckAttempt, accountsLoaded])

  const requestClose = useCallback((): void => {
    if (working || operationLock.current || useCrux.getState().busy || inviteTarget) return
    onClose()
  }, [inviteTarget, onClose, working])

  useLayoutEffect(() => {
    if (!requestCloseRef) return
    requestCloseRef.current = requestClose
    return () => {
      if (requestCloseRef.current === requestClose) requestCloseRef.current = null
    }
  }, [requestClose, requestCloseRef])

  const updateDraft = <K extends keyof AccountDraft>(field: K, value: AccountDraft[K]): void => {
    if (field === 'origin') {
      originEditedRef.current = true
      originDebounceRef.current = true
    }
    setDraft((prev) => ({ ...prev, [field]: value }))
    setError(null)
    setOfferLogin(false)
    setFieldErrors((prev) => {
      const next = { ...prev }
      delete next[field as AuthFieldKey]
      if (field === 'password' || field === 'confirmPassword') {
        delete next.confirmPassword
      }
      return next
    })
  }

  const markTouched = (field: AuthFieldKey): void => {
    setTouchedFields((prev) => (prev[field] ? prev : { ...prev, [field]: true }))
  }

  const focusField = (ref?: RefObject<HTMLInputElement>): void => {
    if (ref?.current) window.requestAnimationFrame(() => ref.current?.focus())
  }

  const switchAuthMode = (nextMode: AccountAuthMode): void => {
    if (working || authMode === nextMode) return
    setAuthMode(nextMode)
    clearFeedback()
    setStatus(null)
    setTouchedFields({})
    window.requestAnimationFrame(() => {
      if (nextMode === 'login' && draft.username.trim()) {
        passwordRef.current?.focus()
      } else if (nextMode === 'register' && draft.username.trim() && draft.password) {
        confirmPasswordRef.current?.focus()
      } else if (nextMode === 'register' && draft.username.trim()) {
        passwordRef.current?.focus()
      } else {
        usernameRef.current?.focus()
      }
    })
  }

  const openInlineReauth = (account: DesktopAccountGroup): void => {
    const remembered = resolvedAccountUsername(account) ?? ''
    setReauthAccountId(account.accountId)
    setReauthUsername(remembered)
    setReauthUsernameEditing(!remembered)
    setReauthPassword('')
    setReauthError(null)
    setShowReauthPassword(false)
    window.requestAnimationFrame(() => {
      if (remembered) reauthPasswordRef.current?.focus()
      else reauthUsernameRef.current?.focus()
    })
  }

  const runAction = async <T,>(label: string, work: () => Promise<T>, options?: { onError?: (message: string) => void }): Promise<T | null> => {
    if (operationLock.current || hostBusy) return null
    operationLock.current = true
    setBusyLabel(label)
    setError(null)
    setOfferLogin(false)
    setStatus(null)
    try {
      return await work()
    } catch (cause) {
      if (openRef.current) {
        const mapped = cause instanceof DesktopAccountReplyError
          ? teamAuthFailure(cause.code, authMode === 'register' && step === 'auth', cause.outcomeUnknown)
          : null
        const message = mapped?.message ?? errorMessage(cause)
        if (options?.onError) {
          options.onError(message)
        } else {
          setError(message)
          setOfferLogin(Boolean(mapped?.offerLogin && authMode === 'register' && step === 'auth'))
        }
      }
      return null
    } finally {
      operationLock.current = false
      if (openRef.current) setBusyLabel(null)
    }
  }

  /** 无感进入指定团队；若默认空间未初始化则自动进入空间向导。 */
  const enterWorkspaceAtomically = async (
    targetSession: DesktopAccountSession,
    organizationId: string,
    workspaceId: string,
    organizationName: string,
    preferredSpaceId?: string
  ): Promise<void> => {
    setBusyLabel(`正在进入「${organizationName}」…`)
    const { connectionId } = await adapter.ensureDeviceConnection({
      session: targetSession,
      organizationId,
      workspaceId,
      currentConnectionId: currentConnectionRef.current
    })
    const switched = await onSelectWorkspace(connectionId)
    if (!switched) throw new Error('未能切换到该团队，请先处理当前未完成操作后重试。')
    const latestCrux = useCrux.getState()
    const targetSpace = (preferredSpaceId ? latestCrux.snapshot?.spaces.find((item) => item.id === preferredSpaceId) : undefined)
      ?? latestCrux.snapshot?.spaces.find((item) => !item.archived)
    if (targetSpace && targetSpace.initialized === false && latestCrux.workspaceContext.canManage) {
      setSetupSpaceId(targetSpace.id)
      setSetupOrgName(organizationName)
      setStep('space-setup')
      return
    }
    if (targetSpace) {
      latestCrux.setCurrentSpace(targetSpace.id)
      latestCrux.setModule('board')
    }
    onClose()
    if (!returnToOnboarding) useApp.getState().setPage('crux')
  }

  const handleAuthSubmit = async (): Promise<void> => {
    const nextFieldErrors: Partial<Record<AuthFieldKey, string>> = {}
    let firstInvalidRef: RefObject<HTMLInputElement> | undefined

    const recordInvalid = (field: AuthFieldKey, message: string, ref?: RefObject<HTMLInputElement>): void => {
      if (!nextFieldErrors[field]) nextFieldErrors[field] = message
      if (!firstInvalidRef && ref) firstInvalidRef = ref
    }

    if (!trimmedOrigin) {
      setOriginOpen(true)
      recordInvalid('origin', '请输入服务地址', originRef)
    }

    const username = draft.username.trim()
    if (!username) {
      recordInvalid('username', '请输入用户名', usernameRef)
    } else if (!teamLocalUsernameSchema.safeParse(username).success) {
      recordInvalid('username', '3～64 位字母数字开头，支持 . _ -', usernameRef)
    }

    if (!draft.password) {
      recordInvalid('password', '请输入密码', passwordRef)
    }

    if (authMode === 'register') {
      if (!draft.confirmPassword) {
        recordInvalid('confirmPassword', '请再次输入密码', confirmPasswordRef)
      } else if (draft.confirmPassword !== draft.password) {
        recordInvalid('confirmPassword', '两次密码不一致', confirmPasswordRef)
      }
    }

    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors)
      focusField(firstInvalidRef)
      return
    }

    const effectiveDisplayName = draft.displayName.trim() || username
    const chosenAvatar = authMode === 'register'
      ? (registerAvatarId ?? defaultUserAvatarId(effectiveDisplayName))
      : null

    await runAction(authMode === 'register' ? '正在创建团队账号…' : '正在验证登录…', async () => {
      let resolvedOptions = authOptions
      if (!resolvedOptions) {
        setBusyLabel('正在连接团队服务…')
        try {
          resolvedOptions = await adapter.authOptions(trimmedOrigin)
          setAuthCheck({ origin: trimmedOrigin, options: resolvedOptions })
          setServiceStatus('ready')
          setAuthOptionsError(null)
        } catch (cause) {
          const friendly = friendlyServiceError(cause, trimmedOrigin)
          setServiceStatus('error')
          setAuthOptionsError(friendly)
          throw new Error(friendly)
        }
      }

      if (authMode === 'register' && !resolvedOptions.selfRegistration) {
        setOfferLogin(true)
        throw new Error('当前团队服务未开放自主注册。已有账号可以直接登录，新用户请联系管理员。')
      }

      setBusyLabel(authMode === 'register' ? '正在创建团队账号…' : '正在登录团队账号…')
      const authed = await adapter.authenticateLocal({
        mode: authMode,
        origin: resolvedOptions.origin,
        username,
        ...(authMode === 'register' ? { displayName: effectiveDisplayName } : {}),
        password: draft.password
      })
      rememberAccountUsername(authed.accountId, {
        username,
        displayName: authed.displayName,
        origin: authed.origin
      })
      setDraft((prev) => ({ ...prev, password: '', confirmPassword: '', displayName: '' }))
      setShowPassword(false)
      setShowConfirmPassword(false)

      if (chosenAvatar && authed.userId) {
        try {
          writeUserAvatar(userAvatarStorageKey({ origin: authed.origin, actorId: authed.userId }), chosenAvatar)
        } catch {
          // 忽略本地头像缓存写入失败，不影响主认证链路
        }
      }

      setBusyLabel('正在同步所属团队…')
      const { session: activeSession, scope } = await adapter.openAccount(authed.accountId)
      setSession(activeSession)
      setViewedAccountId(activeSession.accountId)
      await refreshAccounts(true)

      const pendingInviteUrl = draft.invitationToken.trim()
      if (pendingInviteUrl) {
        setPostAuthIntent('default')
        setAuthInviteOpen(false)
        setStep('accept-invitation')
        setBusyLabel('正在核对邀请链接…')
        try {
          const info = await adapter.inspectInvitation(activeSession, pendingInviteUrl)
          setInspectedInvitation(info)
        } catch (inviteCause) {
          setInspectedInvitation(null)
          setError(friendlyInvitationError(inviteCause))
        }
        return
      }

      if (postAuthIntentRef.current === 'create-organization') {
        setPostAuthIntent('default')
        setStep('create-organization')
        return
      }

      const orgs = scope.organizations.filter((org) => org.workspaces.length > 0)
      if (orgs.length === 0) {
        setStep('org-choice')
        return
      }
      if (orgs.length === 1) {
        await enterWorkspaceAtomically(activeSession, orgs[0].organizationId, orgs[0].workspaces[0].workspaceId, orgs[0].name)
        return
      }
      setStep('organizations')
    })
  }

  const handleReauthSubmit = async (account: DesktopAccountGroup): Promise<void> => {
    const username = reauthUsername.trim()
    if (!username || !reauthPassword) {
      setReauthError('请输入用户名和密码以恢复登录。')
      return
    }
    setReauthError(null)
    await runAction('正在重新验证登录…', async () => {
      const authed = await adapter.authenticateLocal({
        mode: 'login',
        origin: account.origin,
        username,
        password: reauthPassword
      })
      rememberAccountUsername(authed.accountId, {
        username,
        displayName: authed.displayName,
        origin: authed.origin
      })
      setReauthAccountId(null)
      setReauthUsernameEditing(false)
      setReauthPassword('')
      setReauthError(null)
      setShowReauthPassword(false)
      const { session: activeSession, scope } = await adapter.openAccount(authed.accountId)
      setSession(activeSession)
      setViewedAccountId(activeSession.accountId)
      await refreshAccounts(true)
      const orgs = scope.organizations.filter((org) => org.workspaces.length > 0)
      if (orgs.length === 1 && currentIsLocal) {
        await enterWorkspaceAtomically(activeSession, orgs[0].organizationId, orgs[0].workspaces[0].workspaceId, orgs[0].name)
        return
      }
      setStatus(`已恢复「${activeSession.displayName}」的登录状态，点击下方团队即可切换。`)
    }, {
      onError: (message) => setReauthError(message)
    })
  }

  const handleEnterWorkspaceRow = async (account: DesktopAccountGroup, workspace: DesktopWorkspaceChoice): Promise<void> => {
    if (workspace.current) {
      onClose()
      if (!returnToOnboarding) useApp.getState().setPage('crux')
      return
    }
    if (!workspace.workspaceId || !workspace.organizationId) {
      if (workspace.connectionId && workspace.state === 'active' && !workspace.accessLocked) {
        await runAction('正在切换团队…', async () => {
          const ok = await onSelectWorkspace(workspace.connectionId)
          if (!ok) throw new Error('未能切换到该团队，请重试。')
          onClose()
          if (!returnToOnboarding) useApp.getState().setPage('crux')
        })
      }
      return
    }
    const targetSession = accountToSession(account)
    setSession(targetSession)
    await runAction(`正在进入「${workspace.organizationName ?? workspace.workspaceName}」…`, async () => {
      await enterWorkspaceAtomically(targetSession, workspace.organizationId!, workspace.workspaceId!, workspace.organizationName ?? workspace.workspaceName)
    })
  }

  const handleCreateOrganization = async (): Promise<void> => {
    if (!resolvedSession) {
      setPostAuthIntent('create-organization')
      setStep('auth')
      return
    }
    const name = draft.organizationName.trim()
    const spaceKey = draft.organizationSpaceKey.trim().toUpperCase()
    const nextErrors: Partial<Record<AuthFieldKey, string>> = {}
    if (!name) nextErrors.organizationName = '请输入团队名称'
    if (!/^[A-Z0-9]{2,7}$/.test(spaceKey)) nextErrors.organizationSpaceKey = '需 2～7 位大写字母或数字'
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors)
      focusField(nextErrors.organizationName ? orgNameRef : orgPrefixRef)
      return
    }

    const commandKey = `org-create:${resolvedSession.accountId}:${name}:${spaceKey}`
    const commandId = retainCommandId(commandKey)
    await runAction('正在创建团队并准备默认空间…', async () => {
      const created = await adapter.createOrganization(resolvedSession, commandId, name, spaceKey)
      releaseCommandId(commandKey, commandId)
      setDraft((prev) => ({ ...prev, organizationName: '', organizationSpaceKey: 'MAIN', spaceKeyEdited: false }))
      await refreshAccounts(true)
      await enterWorkspaceAtomically(resolvedSession, created.organizationId, created.workspaceId, name, created.spaceId)
    })
  }

  const handleInspectInvitation = async (overrideUrl?: string, overrideSession?: DesktopAccountSession): Promise<void> => {
    const targetSession = overrideSession ?? resolvedSession
    if (!targetSession) {
      setStep('auth')
      return
    }
    const url = (overrideUrl ?? draft.invitationToken).trim()
    if (!url) {
      setFieldErrors({ invitationToken: '请粘贴完整邀请链接' })
      focusField(inviteInputRef)
      return
    }
    await runAction('正在核对邀请链接…', async () => {
      try {
        const info = await adapter.inspectInvitation(targetSession, url)
        setInspectedInvitation(info)
      } catch (cause) {
        setInspectedInvitation(null)
        throw new Error(friendlyInvitationError(cause))
      }
    })
  }

  const handleAcceptInvitation = async (): Promise<void> => {
    if (!resolvedSession || !inspectedInvitation) return
    if (inspectedInvitation.status === 'accepted') {
      await runAction(`正在进入「${inspectedInvitation.organizationName}」…`, async () => {
        const orgId = inspectedInvitation.organizationId
        const wsId = inspectedInvitation.workspaceId
        const orgName = inspectedInvitation.organizationName
        const spaceId = inspectedInvitation.space?.id
        setInspectedInvitation(null)
        updateDraft('invitationToken', '')
        await refreshAccounts(true)
        await enterWorkspaceAtomically(resolvedSession, orgId, wsId, orgName, spaceId)
      })
      return
    }
    const commandKey = `accept-invite:${resolvedSession.accountId}:${inspectedInvitation.invitationId}`
    const commandId = retainCommandId(commandKey)
    await runAction('正在加入团队…', async () => {
      try {
        await adapter.acceptInvitation(resolvedSession, commandId, inspectedInvitation)
      } catch (cause) {
        throw new Error(friendlyInvitationError(cause))
      }
      releaseCommandId(commandKey, commandId)
      const orgId = inspectedInvitation.organizationId
      const wsId = inspectedInvitation.workspaceId
      const orgName = inspectedInvitation.organizationName
      const spaceId = inspectedInvitation.space?.id
      setInspectedInvitation(null)
      updateDraft('invitationToken', '')
      await refreshAccounts(true)
      await enterWorkspaceAtomically(resolvedSession, orgId, wsId, orgName, spaceId)
    })
  }

  const handleLogout = async (account: DesktopAccountGroup): Promise<void> => {
    await runAction(`正在退出「${account.displayName}」…`, async () => {
      await adapter.logoutAccount(account.accountId)
      setConfirmLogoutId(null)
      if (reauthAccountId === account.accountId) setReauthAccountId(null)
      await onWorkspaceUpdated()
      const loaded = await refreshAccounts(true)
      const nextActive = loaded?.accounts.find((item) => item.state === 'active')
      if (!nextActive) {
        setStep('auth')
        setStatus(`已退出「${account.displayName}」并安全切回本机工作台，本机个人内容完全保留。`)
      } else {
        setViewedAccountId(nextActive.accountId)
        setStatus(`已退出「${account.displayName}」，当前已切回「${nextActive.displayName}」。`)
      }
    })
  }

  const handleSwitchToLocal = async (): Promise<void> => {
    if (currentIsLocal) { onClose(); return }
    await runAction('正在切回本机工作台…', async () => {
      const ok = await onSelectWorkspace(null)
      if (!ok) throw new Error('未能切回本机工作台，请先处理正在进行的操作。')
      onClose()
    })
  }

  const handlePendingCommand = async (commandId: string, discard: boolean): Promise<void> => {
    await runAction(discard ? '正在清理待核对操作…' : '正在核对原操作…', async () => {
      if (discard) await adapter.discardPending(commandId)
      else await adapter.retryPending(commandId)
      await onWorkspaceUpdated()
      await refreshAccounts(true)
    })
  }

  const usernameValid = draft.username.trim().length > 0 && teamLocalUsernameSchema.safeParse(draft.username.trim()).success
  const liveUsernameError = fieldErrors.username
    ?? (touchedFields.username && draft.username.trim().length > 0 && !usernameValid
      ? '3～64 位字母数字开头，支持 . _ -'
      : undefined)
  const passwordsMatch = draft.password.length > 0 && draft.confirmPassword.length > 0 && draft.confirmPassword === draft.password
  const liveConfirmError = fieldErrors.confirmPassword
    ?? (touchedFields.confirmPassword && draft.confirmPassword.length > 0 && !passwordsMatch
      ? '两次密码不一致'
      : undefined)

  const normalizedSpaceKey = draft.organizationSpaceKey.trim().toUpperCase() || 'MAIN'

  // 登录 Tab 严禁串用注册 Tab 填过的 displayName，只按输入用户名匹配已保存账号或直接展示用户名
  const matchedLoginAccount = useMemo(() => {
    const needle = draft.username.trim().toLowerCase()
    if (!needle) return null
    return snapshot.accounts.find((item) => {
      const remembered = resolvedAccountUsername(item)
      return remembered === needle || item.displayName.trim().toLowerCase() === needle
    }) ?? null
  }, [draft.username, snapshot.accounts])

  const previewIdentityName = authMode === 'register'
    ? (draft.displayName.trim() || draft.username.trim() || '新团队成员')
    : (matchedLoginAccount?.displayName || draft.username.trim() || '登录团队账号')

  const previewAuthAvatarId = useMemo<UserAvatarId>(() => {
    if (authMode === 'register') {
      if (registerAvatarId) return registerAvatarId
      return defaultUserAvatarId(draft.displayName.trim() || draft.username.trim() || 'crux-new-member')
    }
    if (matchedLoginAccount) return resolveAccountAvatar(matchedLoginAccount).avatarId
    if (draft.username.trim()) return defaultUserAvatarId(draft.username.trim())
    if (resumeAccount) return resolveAccountAvatar(resumeAccount).avatarId
    return defaultUserAvatarId('crux-member')
  }, [authMode, draft.displayName, draft.username, matchedLoginAccount, registerAvatarId, resumeAccount])

  const previewAuthAvatar = USER_AVATARS[previewAuthAvatarId]
  const activeSessionAvatar = useMemo(() => {
    if (resolvedSession) {
      return resolveAccountAvatar({
        origin: resolvedSession.origin,
        userId: resolvedSession.userId,
        displayName: resolvedSession.displayName
      })
    }
    return resolveUserAvatar(null, 'crux-user')
  }, [resolvedSession])

  const previewOrgName = step === 'accept-invitation' && inspectedInvitation
    ? inspectedInvitation.organizationName
    : draft.organizationName.trim() || '我的新团队'
  const setupSpace = workspaceSnapshot?.spaces.find((item) => item.id === setupSpaceId) ?? workspaceSnapshot?.spaces[0]

  const activeSpacePreview = useMemo<SpaceWizardPreview>(() => {
    if (wizardPreview) return wizardPreview
    const preset = getSpaceTemplatePreset(setupSpace?.template ?? 'software')
    return {
      step: 'template',
      template: preset.id,
      templateLabel: preset.label,
      templateTone: SPACE_TEMPLATE_TONES[preset.id],
      spaceName: setupSpace?.name ?? '默认空间',
      spaceKey: setupSpace?.key ?? 'MAIN',
      taskTypes: preset.defaultTaskTypes,
      enabledModules: setupSpace?.enabledModules ?? preset.defaultModules,
      seedStarterTask: true
    }
  }, [setupSpace, wizardPreview])

  const isOrgSetupStep = step === 'create-organization' || step === 'accept-invitation'
  const isTeamStageStep = step === 'org-choice' || isOrgSetupStep
  const showJourneyPills = step !== 'organizations'
  const journeySteps = useMemo(() => {
    const step1Done = step !== 'auth' && Boolean(resolvedSession)
    const step2Done = step === 'space-setup'
    return [
      { id: 'auth', label: '账号', state: step === 'auth' ? 'current' : step1Done ? 'complete' : 'upcoming' },
      { id: 'org', label: '团队', state: isTeamStageStep ? 'current' : step2Done ? 'complete' : 'upcoming' },
      { id: 'space', label: '空间', state: step === 'space-setup' ? 'current' : 'upcoming' }
    ] as const
  }, [isTeamStageStep, resolvedSession, step])

  const backAction = useMemo<{ label: string; onClick: () => void } | null>(() => {
    if (isOrgSetupStep) {
      const hasAnyTeam = (viewedAccount?.workspaces.length ?? 0) > 0
      if (!hasAnyTeam) {
        return {
          label: '返回选择方式',
          onClick: () => { clearFeedback(); setInspectedInvitation(null); setStep('org-choice') }
        }
      }
      if (snapshot.accounts.length > 0) {
        return {
          label: '返回我的团队',
          onClick: () => { clearFeedback(); setInspectedInvitation(null); setStep('organizations') }
        }
      }
    }
    if (step === 'org-choice' && snapshot.accounts.length > 0) {
      return {
        label: '返回账号管理',
        onClick: () => { clearFeedback(); setStep('organizations') }
      }
    }
    return null
  }, [clearFeedback, isOrgSetupStep, snapshot.accounts.length, step, viewedAccount?.workspaces.length])

  const serviceStatusLabel = serviceStatus === 'checking'
    ? '正在连接服务…'
    : serviceStatus === 'ready'
      ? (registrationDisabled ? '已连接 · 仅限登录' : '服务已连接')
      : serviceStatus === 'error'
        ? '未连接服务'
        : '团队服务'

  const authBannerMessage = error ?? (serviceStatus === 'error' ? authOptionsError : null)

  const resumeQuickWorkspace = resumeAccount?.state === 'active' && resumeAccount.workspaces.length === 1
    ? resumeAccount.workspaces[0]
    : null
  const resumeAvatar = resumeAccount ? resolveAccountAvatar(resumeAccount) : null
  const shellIsWide = step === 'space-setup' || step === 'organizations'

  const servicePanel = (
    <div className="account-service-box">
      <button
        type="button"
        aria-expanded={originOpen}
        onClick={() => setOriginOpen((v) => !v)}
        className="account-service-trigger"
      >
        <span className={`account-status-dot is-${serviceStatus}`} aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="account-service-title">{serviceStatusLabel}</span>
          <code className="account-service-host">{formatOriginHost(draft.origin)}</code>
        </span>
        <ChevronRight size={13} className="my-disclosure-chevron shrink-0 text-my-icon-tertiary" data-open={originOpen || undefined} />
      </button>
      <DisclosureGrid open={originOpen}>
        <div className="account-service-drawer flex flex-col gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-my-2xs text-my-tertiary">团队服务地址</span>
            <input
              ref={originRef}
              className={inputClass}
              value={draft.origin}
              disabled={working}
              aria-invalid={Boolean(fieldErrors.origin || serviceStatus === 'error') || undefined}
              onChange={(event) => updateDraft('origin', event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !isImeComposing(event)) {
                  event.preventDefault()
                  originDebounceRef.current = false
                  setAuthCheckAttempt((n) => n + 1)
                }
              }}
              placeholder="https://team.example.com"
              inputMode="url"
              spellCheck={false}
            />
          </label>
          {authOptionsError && step !== 'auth' && (
            <p className="m-0 text-my-2xs leading-relaxed text-my-danger-text" role="alert">
              {authOptionsError}
            </p>
          )}
          <div className="flex items-center justify-between gap-2">
            <span className="text-my-2xs text-my-tertiary">
              {serviceStatus === 'ready'
                ? '连接正常'
                : serviceStatus === 'checking'
                  ? '检测中…'
                  : serviceStatus === 'error'
                    ? '无法连接，请核对地址'
                    : '支持自托管或本机服务'}
            </span>
            <Button
              size="sm"
              variant="ghost"
              disabled={working || !trimmedOrigin}
              onClick={() => {
                originDebounceRef.current = false
                setAuthCheckAttempt((n) => n + 1)
              }}
            >
              <RefreshCw size={12} className={serviceStatus === 'checking' ? 'account-spinner' : undefined} />
              重新检测
            </Button>
          </div>
        </div>
      </DisclosureGrid>
    </div>
  )

  return (
    <section className="account-flow" aria-label="团队账号与管理">
      <div className={`account-shell ${shellIsWide ? 'is-wide' : ''}`}>
        <aside className="account-rail-top" aria-label="流程预览与导览">
          <div className="account-rail-header">
            <div className="account-rail-brand" role="img" aria-label="crux">
              <BrandMark size={22} compact={false} />
              <BrandWordmark width={56} />
            </div>
            {showJourneyPills && (
              <ol className="account-step-pills" aria-label="入驻进度">
                {journeySteps.map((item, index) => (
                  <li
                    key={item.id}
                    className="account-step-pill"
                    data-state={item.state}
                    aria-current={item.state === 'current' ? 'step' : undefined}
                  >
                    <span className="account-step-pill-dot" aria-hidden="true">
                      {item.state === 'complete' ? <Check size={10} strokeWidth={2.5} /> : index + 1}
                    </span>
                    <span>{item.label}</span>
                  </li>
                ))}
              </ol>
            )}
          </div>

          <div className="account-live-stage my-subview-stage" key={isTeamStageStep ? 'org-stage' : step}>
            {step === 'auth' && (
              <div className="account-preview-stack">
                <div className="account-preview-window" aria-live="polite">
                  <div className="account-preview-chrome">
                    <span className="account-preview-dots" aria-hidden="true"><i /><i /><i /></span>
                    <span className="account-preview-tag">{authMode === 'register' ? '新身份预览' : '团队通行证'}</span>
                  </div>
                  <div className="account-preview-identity-hero">
                    <span className="account-avatar-disc is-lg" style={{ background: userAvatarBg(previewAuthAvatarId) }}>
                      <img key={previewAuthAvatarId} src={previewAuthAvatar.src} alt="" width={54} height={54} draggable={false} />
                    </span>
                    <strong className="account-preview-hero-name">{previewIdentityName}</strong>
                    <span className="account-preview-hero-sub">
                      {draft.username.trim() ? `@${draft.username.trim().toLowerCase()}` : formatOriginHost(draft.origin)}
                    </span>
                    {authMode === 'register' && (
                      <button
                        type="button"
                        className="account-shuffle-chip"
                        disabled={working}
                        onClick={() => setRegisterAvatarId(pickRandomUserAvatarId(previewAuthAvatarId))}
                      >
                        <Shuffle size={12} />
                        <span>换个头像 · {previewAuthAvatar.label}</span>
                      </button>
                    )}
                  </div>
                </div>

                <ul className="account-feature-list" aria-label="安全与隔离说明">
                  <li className="account-feature-item">
                    <span className="space-tone-badge is-xs" data-tone="emerald" aria-hidden="true">
                      <ShieldCheck size={13} />
                    </span>
                    <span>登录凭据仅加密存于本机安全库</span>
                  </li>
                  <li className="account-feature-item">
                    <span className="space-tone-badge is-xs" data-tone="indigo" aria-hidden="true">
                      <Laptop size={13} />
                    </span>
                    <span>个人本机内容与团队空间完全隔离</span>
                  </li>
                </ul>
              </div>
            )}

            {isTeamStageStep && (
              <div className="account-preview-stack">
                <div className="account-preview-window" aria-live="polite">
                  <div className="account-preview-chrome">
                    <span className="account-preview-dots" aria-hidden="true"><i /><i /><i /></span>
                    <span className="account-preview-tag">
                      {step === 'org-choice' ? '团队入驻' : step === 'accept-invitation' ? '邀请加入预览' : '团队实时预览'}
                    </span>
                  </div>
                  <div className="account-mini-topbar">
                    <span
                      className="account-org-emblem is-sm collab-tone-solid"
                      data-tone={identityTone(step === 'org-choice' ? (resolvedSession?.displayName ?? 'team') : previewOrgName)}
                      aria-hidden="true"
                    >
                      {orgMonogram(step === 'org-choice' ? (resolvedSession?.displayName ?? 'T') : previewOrgName, 'T')}
                    </span>
                    <strong className="account-mini-org-name">
                      {step === 'org-choice' ? '选择你的团队入口' : previewOrgName}
                    </strong>
                    <span className="account-avatar-disc is-xs" style={{ background: activeSessionAvatar.bg }} aria-hidden="true">
                      <img src={activeSessionAvatar.src} alt="" width={20} height={20} draggable={false} />
                    </span>
                  </div>
                  <div className="account-mini-task-card">
                    <div className="account-mini-task-top">
                      <code className="account-mini-key">
                        {step === 'org-choice'
                          ? (resolvedSession?.displayName ?? '团队账号')
                          : step === 'accept-invitation' && inspectedInvitation?.space
                            ? inspectedInvitation.space.name
                            : `${normalizedSpaceKey}-1`}
                      </code>
                      <span className="account-mini-role">
                        {step === 'org-choice'
                          ? '已登录'
                          : step === 'accept-invitation' && inspectedInvitation
                            ? inspectedInvitation.organizationRoles.map((role) => organizationRoleLabels[role]).join(' / ')
                            : '所有者'}
                      </span>
                    </div>
                    <p className="account-mini-task-title">
                      {step === 'org-choice'
                        ? '粘贴同事发来的邀请链接即可直接加入团队，或自己建立一个新团队'
                        : step === 'accept-invitation'
                          ? (inspectedInvitation ? `加入「${inspectedInvitation.organizationName}」开始协作` : '粘贴邀请链接后自动核对团队与权限')
                          : '创建团队后，下一步可挑选工作模板与协作模块'}
                    </p>
                  </div>
                </div>
              </div>
            )}

            {step === 'space-setup' && (
              <div className="account-preview-stack">
                <div className="account-preview-window is-workspace" aria-live="polite">
                  <div className="account-preview-chrome">
                    <span className="account-preview-dots" aria-hidden="true"><i /><i /><i /></span>
                    <span className="account-preview-tag">空间结构实时预览</span>
                  </div>
                  <div className="account-mini-topbar">
                    <span
                      className="account-org-emblem is-sm collab-tone-solid"
                      data-tone={identityTone(setupOrgName ?? workspaceContext.projectName ?? 'team')}
                      aria-hidden="true"
                    >
                      {orgMonogram(setupOrgName ?? workspaceContext.projectName ?? 'O', 'O')}
                    </span>
                    <span className="account-mini-breadcrumb">
                      <strong>{activeSpacePreview.spaceName}</strong>
                      <small>{activeSpacePreview.templateLabel}</small>
                    </span>
                    <span className="space-tone-badge is-xs" data-tone={activeSpacePreview.templateTone} aria-hidden="true">
                      {renderTemplateIcon(activeSpacePreview.template, 12)}
                    </span>
                  </div>

                  <div className="account-mini-workspace">
                    <div className="account-mini-sidebar" aria-label="将显示的导航模块">
                      <div className="account-mini-nav-item is-active">
                        <span className="space-tone-badge is-micro" data-tone="indigo" aria-hidden="true">
                          <FolderKanban size={10} />
                        </span>
                        <span>任务</span>
                      </div>
                      {SPACE_MODULE_META.map((item) => {
                        const on = activeSpacePreview.enabledModules[item.key]
                        const visual = SPACE_MODULE_VISUALS[item.key]
                        return (
                          <div key={item.key} className="account-mini-nav-item" data-off={!on || undefined}>
                            <span className="space-tone-badge is-micro" data-tone={visual.tone} aria-hidden="true">
                              {renderModuleIcon(item.key, 10)}
                            </span>
                            <span>{visual.shortLabel}</span>
                          </div>
                        )
                      })}
                    </div>

                    <div className="account-mini-canvas">
                      <div className="account-mini-type-row">
                        {activeSpacePreview.taskTypes.map((type) => (
                          <span
                            key={type}
                            className="account-mini-type-chip"
                            data-tone={TASK_TYPE_VISUALS[type].tone}
                          >
                            {renderTaskTypeIcon(type, 10)}
                            <span>{type}</span>
                          </span>
                        ))}
                      </div>
                      <div className="account-mini-board-card" data-dim={!activeSpacePreview.seedStarterTask || undefined}>
                        <div className="account-mini-board-head">
                          <code>{activeSpacePreview.spaceKey}-1</code>
                          <span className="account-mini-board-dot" aria-hidden="true" />
                        </div>
                        <span className="account-mini-board-title">
                          {activeSpacePreview.seedStarterTask ? '示例任务：熟悉空间协作与派发' : '进入后保持空白看板'}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {step === 'organizations' && (() => {
              const currentWorkspace = currentWorkspaceOwner?.workspaces.find((ws) => ws.current) ?? null
              const currentTeamLabel = workspaceContext.projectName
                ?? currentWorkspace?.organizationName
                ?? currentWorkspace?.workspaceName
                ?? '团队'
              return (
              <div className="account-rail-hub">
                <div className="account-rail-current-card">
                  <div className="account-rail-current-head">
                    {currentIsLocal ? (
                      <span className="account-org-emblem is-local" aria-hidden="true">
                        <Laptop size={15} />
                      </span>
                    ) : (
                      <span
                        className="account-org-emblem collab-tone-solid"
                        data-tone={identityTone(currentTeamLabel)}
                        aria-hidden="true"
                      >
                        {orgMonogram(currentTeamLabel, 'T')}
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <span className="account-rail-status-label">当前工作环境</span>
                      <strong className="account-rail-status-value">
                        {currentIsLocal ? '本机工作台' : currentTeamLabel}
                      </strong>
                    </div>
                  </div>
                  {currentIsLocal ? (
                    <div className="account-rail-current-user">
                      <span className="text-my-2xs text-my-tertiary">离线单机模式 · 点击右侧团队卡片即可切入</span>
                    </div>
                  ) : currentWorkspaceOwner && (
                    <div className="account-rail-current-user">
                      <span className="account-avatar-disc is-xs" style={{ background: resolveAccountAvatar(currentWorkspaceOwner).bg }} aria-hidden="true">
                        <img src={resolveAccountAvatar(currentWorkspaceOwner).src} alt="" width={20} height={20} draggable={false} />
                      </span>
                      <span className="truncate">当前身份：{currentWorkspaceOwner.displayName}</span>
                      <span className="account-status-dot is-ready ml-auto" aria-hidden="true" />
                    </div>
                  )}
                </div>

                {snapshot.accounts.length > 1 && (
                  <div className="account-rail-accounts">
                    <span className="account-rail-section-label">
                      本机账号（{snapshot.accounts.length}）
                    </span>
                    <div className="account-rail-account-list">
                      {snapshot.accounts.map((acc) => {
                        const isSelected = viewedAccount?.accountId === acc.accountId
                        const av = resolveAccountAvatar(acc)
                        const accStateLabel = acc.state === 'active'
                          ? `${acc.workspaces.length} 个团队`
                          : acc.state === 'reauthentication-required'
                            ? '已过期'
                            : '已退出'
                        return (
                          <button
                            key={acc.accountId}
                            type="button"
                            className="account-rail-account-item"
                            data-selected={isSelected || undefined}
                            disabled={working}
                            onClick={() => {
                              clearFeedback()
                              setConfirmLogoutId(null)
                              setViewedAccountId(acc.accountId)
                              if (acc.state === 'active') {
                                setSession(accountToSession(acc))
                                setReauthAccountId(null)
                              } else {
                                openInlineReauth(acc)
                              }
                            }}
                          >
                            <span className="account-avatar-disc is-xs" style={{ background: av.bg }} aria-hidden="true">
                              <img src={av.src} alt="" width={20} height={20} draggable={false} />
                            </span>
                            <span className="min-w-0 flex-1 truncate">{acc.displayName}</span>
                            <span className="account-rail-account-count">{accStateLabel}</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                <div className="account-rail-quick-actions">
                  {viewedAccount?.state === 'active' && (
                    <>
                      <button
                        type="button"
                        className="account-rail-link"
                        disabled={working}
                        onClick={() => {
                          clearFeedback()
                          setSession(accountToSession(viewedAccount))
                          setStep('create-organization')
                        }}
                      >
                        <span className="space-tone-badge is-xs" data-tone="indigo" aria-hidden="true">
                          <Plus size={13} />
                        </span>
                        <span className="truncate">创建新团队</span>
                      </button>
                      <button
                        type="button"
                        className="account-rail-link"
                        disabled={working}
                        onClick={() => {
                          clearFeedback()
                          setSession(accountToSession(viewedAccount))
                          setStep('accept-invitation')
                        }}
                      >
                        <span className="space-tone-badge is-xs" data-tone="emerald" aria-hidden="true">
                          <Link2 size={13} />
                        </span>
                        <span className="truncate">使用邀请链接加入</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="account-rail-link"
                    disabled={working}
                    onClick={() => {
                      clearFeedback()
                      setPostAuthIntent('default')
                      setStep('auth')
                    }}
                  >
                    <span className="space-tone-badge is-xs" data-tone="purple" aria-hidden="true">
                      <UserPlus size={13} />
                    </span>
                    <span className="truncate">登录或注册其他账号</span>
                  </button>
                </div>
              </div>
              )
            })()}
          </div>
        </aside>

        <div className="account-rail-footer">
          {(step === 'auth' || originOpen) && servicePanel}
          <button
            type="button"
            className="account-local-exit"
            disabled={working}
            onClick={() => void handleSwitchToLocal()}
          >
            <Laptop size={14} />
            <span>{currentIsLocal ? '暂不登录，仅在本机使用' : '切回本机工作台'}</span>
          </button>
        </div>

        <div className="account-main">
          <header className="account-main-topbar">
            <div className="account-topbar-left">
              {backAction && (
                <Button variant="ghost" size="sm" disabled={working} onClick={backAction.onClick}>
                  <ArrowLeft size={14} />
                  {backAction.label}
                </Button>
              )}
            </div>
            <div className="account-topbar-right">
              <Tooltip label="关闭" side="bottom">
                <button
                  type="button"
                  className="my-icon-control"
                  aria-label="关闭"
                  disabled={working}
                  onClick={requestClose}
                >
                  <X size={16} />
                </button>
              </Tooltip>
            </div>
          </header>

          <div className="account-stage my-scrollbar">
            <div
              key={step}
              className={`account-stage-inner my-subview-stage ${step === 'space-setup' ? 'is-wizard' : step === 'organizations' ? 'is-hub' : step === 'org-choice' ? 'is-choice' : ''}`}
            >
              {status && (
                <div role="status" className="account-status-banner">
                  <Check size={14} className="shrink-0 text-my-success-text" />
                  <span>{status}</span>
                </div>
              )}

              {step === 'auth' && (
                <div className="account-auth-column">
                  {resumeAccount && resumeAvatar && (
                    <div className="account-saved-shortcut">
                      <button
                        type="button"
                        className="account-saved-shortcut-main"
                        disabled={working}
                        onClick={() => {
                          if (resumeQuickWorkspace) {
                            void handleEnterWorkspaceRow(resumeAccount, resumeQuickWorkspace)
                          } else {
                            clearFeedback()
                            setPostAuthIntent('default')
                            setViewedAccountId(resumeAccount.accountId)
                            setStep('organizations')
                            if (resumeAccount.state !== 'active') openInlineReauth(resumeAccount)
                          }
                        }}
                      >
                        <span className="account-avatar-disc is-md" style={{ background: resumeAvatar.bg }} aria-hidden="true">
                          <img src={resumeAvatar.src} alt="" width={36} height={36} draggable={false} />
                        </span>
                        <span className="min-w-0 flex-1 text-left">
                          <span className="account-saved-shortcut-title">
                            {resumeQuickWorkspace
                              ? `一键进入「${resumeQuickWorkspace.organizationName ?? resumeQuickWorkspace.workspaceName}」`
                              : resumeAccount.state === 'active'
                                ? `管理「${resumeAccount.displayName}」${snapshot.accounts.length > 1 ? ` 等 ${snapshot.accounts.length} 个账号` : ''}`
                                : resumeAccount.state === 'signed-out'
                                  ? `重新登录「${resumeAccount.displayName}」`
                                  : `恢复登录「${resumeAccount.displayName}」`}
                          </span>
                          <span className="account-saved-shortcut-sub">
                            {resumeQuickWorkspace
                              ? `${resumeAccount.displayName} · 已登录`
                              : resumeAccount.state === 'active'
                                ? `已登录 · ${formatOriginHost(resumeAccount.origin)}`
                                : resumeAccount.state === 'signed-out'
                                  ? `已退出登录 · ${formatOriginHost(resumeAccount.origin)}`
                                  : `登录已过期 · ${formatOriginHost(resumeAccount.origin)}`}
                          </span>
                        </span>
                        <span className="account-saved-shortcut-cta">
                          <span>{resumeQuickWorkspace ? '进入' : resumeAccount.state === 'active' ? '管理' : '登录'}</span>
                          <ArrowRight size={13} />
                        </span>
                      </button>
                      {resumeQuickWorkspace && (
                        <button
                          type="button"
                          className="account-saved-shortcut-more"
                          disabled={working}
                          onClick={() => {
                            clearFeedback()
                            setPostAuthIntent('default')
                            setStep('organizations')
                          }}
                        >
                          管理
                        </button>
                      )}
                    </div>
                  )}

                  <header className="account-heading">
                    <h1>{authMode === 'login' ? '登录团队账号' : '创建团队账号'}</h1>
                    <p>
                      {postAuthIntent === 'create-organization'
                        ? '完成登录后，将继续为你创建新团队并配置默认空间。'
                        : authMode === 'login'
                          ? '登录即可进入所属团队，可在本机同时管理多个账号。'
                          : '填写用户名与密码即可开通，左侧可预览并挑选头像。'}
                    </p>
                  </header>

                  <form
                    className="account-form-surface"
                    noValidate
                    onSubmit={(event) => {
                      event.preventDefault()
                      void handleAuthSubmit()
                    }}
                  >
                    <Segmented value={authMode} ariaLabel="登录或注册" className="account-mode-segmented">
                      <button
                        type="button"
                        className="my-segment account-mode-segment"
                        aria-pressed={authMode === 'login'}
                        disabled={working}
                        onClick={() => switchAuthMode('login')}
                      >
                        <LogIn size={14} />
                        <span>登录</span>
                      </button>
                      {registrationDisabled ? (
                        <Tooltip label="当前团队服务未开放自主注册" side="top">
                          <button
                            type="button"
                            className="my-segment account-mode-segment"
                            aria-pressed={authMode === 'register'}
                            disabled
                          >
                            <UserPlus size={14} />
                            <span>注册</span>
                          </button>
                        </Tooltip>
                      ) : (
                        <button
                          type="button"
                          className="my-segment account-mode-segment"
                          aria-pressed={authMode === 'register'}
                          disabled={working}
                          onClick={() => switchAuthMode('register')}
                        >
                          <UserPlus size={14} />
                          <span>注册</span>
                        </button>
                      )}
                    </Segmented>

                    <div className="account-fields">
                      <AccountField
                        label="用户名"
                        htmlFor={`${fieldIdPrefix}-username`}
                        error={liveUsernameError}
                        ok={authMode === 'register' && usernameValid}
                        hint={authMode === 'register' && usernameValid ? '格式可用' : undefined}
                      >
                        <div className="account-input-wrap">
                          <input
                            id={`${fieldIdPrefix}-username`}
                            ref={usernameRef}
                            className={`${inputClass} account-input-has-trailing`}
                            autoFocus
                            autoComplete="username"
                            value={draft.username}
                            disabled={working}
                            aria-invalid={Boolean(liveUsernameError) || undefined}
                            onChange={(event) => updateDraft('username', event.target.value)}
                            onBlur={() => markTouched('username')}
                            onKeyDown={(event) => { if (isImeComposing(event)) event.stopPropagation() }}
                            placeholder="例如：alex 或 zhang.san（3~64 位）"
                          />
                          {authMode === 'register' && usernameValid && (
                            <span className="account-input-status is-ok" aria-hidden="true">
                              <Check size={14} />
                            </span>
                          )}
                        </div>
                      </AccountField>

                      <div className="account-field-gap">
                        <AccountField
                          label="密码"
                          htmlFor={`${fieldIdPrefix}-password`}
                          error={fieldErrors.password}
                        >
                          <div className="account-input-wrap">
                            <input
                              id={`${fieldIdPrefix}-password`}
                              ref={passwordRef}
                              className={`${inputClass} account-input-has-trailing`}
                              type={showPassword ? 'text' : 'password'}
                              maxLength={256}
                              autoComplete={authMode === 'register' ? 'new-password' : 'current-password'}
                              value={draft.password}
                              disabled={working}
                              aria-invalid={Boolean(fieldErrors.password) || undefined}
                              onChange={(event) => updateDraft('password', event.target.value)}
                              onBlur={() => markTouched('password')}
                              onKeyDown={(event) => { if (isImeComposing(event)) event.stopPropagation() }}
                              placeholder={authMode === 'register' ? '设置登录密码' : '输入账号密码'}
                            />
                            <button
                              type="button"
                              className="account-input-toggle"
                              aria-label={showPassword ? '隐藏密码' : '显示密码'}
                              aria-pressed={showPassword}
                              disabled={working}
                              onClick={() => setShowPassword((v) => !v)}
                            >
                              {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                            </button>
                          </div>
                        </AccountField>
                      </div>

                      <DisclosureGrid open={authMode === 'register'} innerClassName="account-disclosure-field">
                        <AccountField
                          label="确认密码"
                          htmlFor={`${fieldIdPrefix}-confirmPassword`}
                          error={liveConfirmError}
                          ok={passwordsMatch}
                          hint={passwordsMatch ? '两次密码一致' : undefined}
                        >
                          <div className="account-input-wrap">
                            <input
                              id={`${fieldIdPrefix}-confirmPassword`}
                              ref={confirmPasswordRef}
                              className={`${inputClass} account-input-has-trailing`}
                              type={showConfirmPassword ? 'text' : 'password'}
                              autoComplete="new-password"
                              value={draft.confirmPassword}
                              disabled={working}
                              aria-invalid={Boolean(liveConfirmError) || undefined}
                              onChange={(event) => updateDraft('confirmPassword', event.target.value)}
                              onBlur={() => markTouched('confirmPassword')}
                              onKeyDown={(event) => { if (isImeComposing(event)) event.stopPropagation() }}
                              placeholder="再次输入以确认密码"
                            />
                            {passwordsMatch ? (
                              <span className="account-input-status is-ok" aria-label="两次密码一致">
                                <Check size={14} />
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="account-input-toggle"
                                aria-label={showConfirmPassword ? '隐藏确认密码' : '显示确认密码'}
                                aria-pressed={showConfirmPassword}
                                disabled={working}
                                onClick={() => setShowConfirmPassword((v) => !v)}
                              >
                                {showConfirmPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                              </button>
                            )}
                          </div>
                        </AccountField>

                        <AccountField
                          label="显示名称（选填）"
                          htmlFor={`${fieldIdPrefix}-displayName`}
                          error={fieldErrors.displayName}
                          hint="留空则默认使用用户名"
                        >
                          <input
                            id={`${fieldIdPrefix}-displayName`}
                            ref={displayNameRef}
                            className={inputClass}
                            autoComplete="name"
                            maxLength={200}
                            value={draft.displayName}
                            disabled={working}
                            aria-invalid={Boolean(fieldErrors.displayName) || undefined}
                            onChange={(event) => updateDraft('displayName', event.target.value)}
                            onBlur={() => markTouched('displayName')}
                            onKeyDown={(event) => { if (isImeComposing(event)) event.stopPropagation() }}
                            placeholder="同事看到的姓名，例如：张三"
                          />
                        </AccountField>
                      </DisclosureGrid>
                    </div>

                    {registrationDisabled && authMode === 'login' && (
                      <p className="account-quiet-hint">
                        当前服务未开放自主注册，新成员请联系管理员开通或使用已有账号登录。
                      </p>
                    )}

                    <Button
                      type="submit"
                      variant="primary"
                      size="lg"
                      className="w-full justify-center"
                      disabled={working}
                    >
                      {working && <LoaderCircle size={14} className="account-spinner" aria-hidden="true" />}
                      {busyLabel ?? (looksLikeInvitationUrl(draft.invitationToken)
                        ? (authMode === 'login' ? '登录并核对邀请' : '注册并核对邀请')
                        : (authMode === 'login' ? '登录并继续' : '注册并继续'))}
                    </Button>

                    <div className="account-auth-invite-box" data-ready={looksLikeInvitationUrl(draft.invitationToken) || undefined}>
                      <button
                        type="button"
                        className="account-auth-invite-toggle"
                        aria-expanded={authInviteOpen}
                        disabled={working}
                        onClick={() => setAuthInviteOpen((value) => !value)}
                      >
                        <Link2 size={13} className="shrink-0" />
                        <span className="min-w-0 flex-1 truncate">
                          {looksLikeInvitationUrl(draft.invitationToken)
                            ? `已识别团队邀请链接，${authMode === 'register' ? '注册' : '登录'}后自动核对加入`
                            : '收到团队邀请链接？先粘贴，登录或注册后自动加入'}
                        </span>
                        <ChevronRight size={13} className="my-disclosure-chevron shrink-0" data-open={authInviteOpen || undefined} />
                      </button>
                      <DisclosureGrid open={authInviteOpen}>
                        <div className="account-auth-invite-panel">
                          <div className="flex items-center gap-2">
                            <input
                              className={inputClass}
                              spellCheck={false}
                              disabled={working}
                              aria-label="团队邀请链接"
                              value={draft.invitationToken}
                              onChange={(event) => {
                                const nextVal = event.target.value
                                updateDraft('invitationToken', nextVal)
                                const detectedOrigin = extractInvitationOrigin(nextVal)
                                if (detectedOrigin && detectedOrigin !== trimmedOrigin) {
                                  originEditedRef.current = true
                                  originDebounceRef.current = false
                                  setDraft((prev) => ({ ...prev, origin: detectedOrigin, invitationToken: nextVal }))
                                }
                              }}
                              placeholder="粘贴同事发来的邀请链接，系统会自动识别服务地址…"
                            />
                            {draft.invitationToken && (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={working}
                                onClick={() => updateDraft('invitationToken', '')}
                              >
                                清空
                              </Button>
                            )}
                          </div>
                          {draft.invitationToken.trim() && !looksLikeInvitationUrl(draft.invitationToken) && (
                            <p className="account-auth-invite-note">请粘贴包含完整地址与密钥的邀请链接。</p>
                          )}
                        </div>
                      </DisclosureGrid>
                    </div>

                    <DisclosureGrid open={Boolean(authBannerMessage)}>
                      {authBannerMessage && (
                        <div className="account-alert" role="alert">
                          <AlertCircle size={15} className="mt-0.5 shrink-0" />
                          <div className="min-w-0 flex-1">
                            <p className="m-0">{authBannerMessage}</p>
                            {(offerLogin || serviceStatus === 'error') && (
                              <div className="mt-2 flex flex-wrap items-center gap-2">
                                {offerLogin && (
                                  <Button
                                    size="sm"
                                    variant="surface"
                                    disabled={working}
                                    onClick={() => switchAuthMode('login')}
                                  >
                                    改用「{draft.username.trim() || '此账号'}」直接登录
                                  </Button>
                                )}
                                {serviceStatus === 'error' && (
                                  <>
                                    <Button
                                      size="sm"
                                      variant="surface"
                                      disabled={working}
                                      onClick={() => {
                                        originDebounceRef.current = false
                                        setAuthCheckAttempt((n) => n + 1)
                                      }}
                                    >
                                      <RefreshCw size={12} />
                                      重试连接
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      disabled={working}
                                      onClick={() => {
                                        setOriginOpen(true)
                                        focusField(originRef)
                                      }}
                                    >
                                      修改服务地址
                                    </Button>
                                  </>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </DisclosureGrid>

                    {authOptions?.externalLogin && (
                      <div className="account-sso-note">
                        <ShieldCheck size={14} className="shrink-0 text-my-icon-secondary" />
                        <span>此服务还支持通过浏览器配对完成「{authOptions.externalLogin.label}」。</span>
                      </div>
                    )}
                  </form>
                </div>
              )}

              {step === 'org-choice' && (
                <div className="account-auth-column">
                  <header className="account-heading">
                    <h1>开始团队协作</h1>
                    <p>
                      {resolvedSession
                        ? `已登录「${resolvedSession.displayName}」。选择加入同事的团队，或新建一个属于你的团队。`
                        : '选择加入已有团队，或新建一个属于你的团队。'}
                    </p>
                  </header>

                  <div className="account-choice-grid">
                    <button
                      type="button"
                      className="account-choice-card is-recommended"
                      disabled={working}
                      onClick={() => {
                        clearFeedback()
                        setStep('accept-invitation')
                      }}
                    >
                      <div className="account-choice-card-top">
                        <span className="space-tone-badge" data-tone="emerald" aria-hidden="true">
                          <Link2 size={16} />
                        </span>
                        <span className="account-choice-recommend">推荐</span>
                      </div>
                      <strong className="account-choice-title">加入已有团队</strong>
                      <p className="account-choice-desc">
                        粘贴同事发来的邀请链接，系统会自动核对团队与权限并带你直达对应空间。
                      </p>
                      <span className="account-choice-cta">
                        <span>粘贴邀请链接</span>
                        <ArrowRight size={14} aria-hidden="true" />
                      </span>
                    </button>

                    <button
                      type="button"
                      className="account-choice-card"
                      disabled={working}
                      onClick={() => {
                        clearFeedback()
                        setStep('create-organization')
                      }}
                    >
                      <div className="account-choice-card-top">
                        <span className="space-tone-badge" data-tone="indigo" aria-hidden="true">
                          <Building2 size={16} />
                        </span>
                      </div>
                      <strong className="account-choice-title">创建我的新团队</strong>
                      <p className="account-choice-desc">
                        建立独立团队并挑选初始空间模板，创建完成后即可生成链接邀请同事加入。
                      </p>
                      <span className="account-choice-cta">
                        <span>创建新团队</span>
                        <ArrowRight size={14} aria-hidden="true" />
                      </span>
                    </button>
                  </div>
                </div>
              )}

              {step === 'organizations' && (
                <div className="account-orgs-column">
                  <header className="account-heading">
                    <h1>我的团队</h1>
                    <p>
                      {viewedAccount?.state === 'active'
                        ? '点击任意团队卡片即可直接切换，也可以在卡片底部生成邀请链接。'
                        : viewedAccount
                          ? '重新输入密码即可恢复该账号下的所有团队访问。'
                          : '登录后可在这里统一管理所属团队。'}
                    </p>
                  </header>

                  <DisclosureGrid open={Boolean(error)}>
                    {error && (
                      <div className="account-alert" role="alert">
                        <AlertCircle size={15} className="mt-0.5 shrink-0" />
                        <span className="min-w-0 flex-1">{error}</span>
                      </div>
                    )}
                  </DisclosureGrid>

                  {loadingAccounts && snapshot.accounts.length === 0 && (
                    <p role="status" className="account-quiet-status">
                      <LoaderCircle size={15} className="account-spinner" />
                      正在读取已保存账号与团队…
                    </p>
                  )}

                  {viewedAccount && (() => {
                    const account = viewedAccount
                    const isActive = account.state === 'active'
                    const isSignedOut = account.state === 'signed-out'
                    const isExpired = account.state === 'reauthentication-required'
                    const isReauthing = reauthAccountId === account.accountId
                    const isCurrentHost = !currentIsLocal && account.workspaces.some((ws) => ws.current)
                    const accountAvatar = resolveAccountAvatar(account)
                    const rememberedUser = resolvedAccountUsername(account)

                    return (
                      <section className="account-hub-section" data-selected={isActive || undefined}>
                        <header className="account-hub-account-bar">
                          <span className="account-avatar-disc is-md" style={{ background: accountAvatar.bg }} aria-hidden="true">
                            <img src={accountAvatar.src} alt="" width={36} height={36} draggable={false} />
                          </span>
                          <div className="account-hub-account-copy">
                            <div className="account-hub-account-title">
                              <strong>{account.displayName}</strong>
                              <span className={`account-badge ${isActive ? 'is-active' : isExpired ? 'is-warn' : ''}`}>
                                {isCurrentHost
                                  ? '当前使用'
                                  : isActive
                                    ? '已登录'
                                    : isExpired
                                      ? '登录已过期'
                                      : '已退出'}
                              </span>
                            </div>
                            <small>
                              {rememberedUser ? `@${rememberedUser} · ` : ''}
                              {formatOriginHost(account.origin)}
                            </small>
                          </div>

                          <div className="account-hub-account-actions">
                            {isActive && account.workspaces.length > 0 && (
                              <>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={working}
                                  onClick={() => {
                                    clearFeedback()
                                    setSession(accountToSession(account))
                                    setStep('create-organization')
                                  }}
                                >
                                  <Plus size={13} />
                                  建团队
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={working}
                                  onClick={() => {
                                    clearFeedback()
                                    setSession(accountToSession(account))
                                    setStep('accept-invitation')
                                  }}
                                >
                                  <Link2 size={13} />
                                  接邀请
                                </Button>
                              </>
                            )}

                            {isActive && (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={working}
                                onClick={() => setConfirmLogoutId(confirmLogoutId === account.accountId ? null : account.accountId)}
                              >
                                退出登录
                              </Button>
                            )}

                            {(isSignedOut || isExpired) && !isReauthing && (
                              <Button
                                size="sm"
                                variant={isExpired ? 'soft' : 'surface'}
                                disabled={working}
                                onClick={() => openInlineReauth(account)}
                              >
                                <KeyRound size={13} />
                                {isSignedOut ? '重新登录' : '重新验证'}
                              </Button>
                            )}
                          </div>
                        </header>

                        <DisclosureGrid open={confirmLogoutId === account.accountId} innerClassName="pt-2">
                          <div className="account-subpanel" role="group" aria-label="确认退出登录">
                            <p className="m-0 text-my-xs leading-relaxed text-my-secondary">
                              退出后会清除「{account.displayName}」在本机的登录凭据并切回本机工作台；本机个人内容与服务端团队数据均会完整保留。
                            </p>
                            <div className="flex justify-end gap-2">
                              <Button size="sm" variant="ghost" disabled={working} onClick={() => setConfirmLogoutId(null)}>取消</Button>
                              <Button size="sm" variant="danger" disabled={working} onClick={() => void handleLogout(account)}>确认退出</Button>
                            </div>
                          </div>
                        </DisclosureGrid>

                        <DisclosureGrid open={(isSignedOut || isExpired) && isReauthing} innerClassName="pt-2">
                          <div className="account-subpanel">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-my-xs text-my-secondary">
                                {isSignedOut
                                  ? `输入密码即可恢复「${account.displayName}」在本机的登录状态。`
                                  : '登录凭证已失效，输入密码即可恢复该账号下所有团队的访问权限。'}
                              </span>
                            </div>
                            <form
                              className="flex flex-col gap-2.5"
                              onSubmit={(event) => {
                                event.preventDefault()
                                void handleReauthSubmit(account)
                              }}
                            >
                              {!reauthUsernameEditing && reauthUsername ? (
                                <div className="account-reauth-locked">
                                  <span className="text-my-xs text-my-tertiary">账号</span>
                                  <code className="font-mono text-my-xs text-my-primary">@{reauthUsername}</code>
                                  <button
                                    type="button"
                                    className="account-reauth-edit-btn"
                                    disabled={working}
                                    onClick={() => {
                                      setReauthUsernameEditing(true)
                                      focusField(reauthUsernameRef)
                                    }}
                                  >
                                    更换用户名
                                  </button>
                                </div>
                              ) : (
                                <input
                                  ref={reauthUsernameRef}
                                  className={inputClass}
                                  autoComplete="username"
                                  placeholder="输入用户名"
                                  value={reauthUsername}
                                  disabled={working}
                                  onChange={(event) => { setReauthUsername(event.target.value); setReauthError(null) }}
                                />
                              )}
                              <div className="account-input-wrap">
                                <input
                                  ref={reauthPasswordRef}
                                  className={`${inputClass} account-input-has-trailing`}
                                  type={showReauthPassword ? 'text' : 'password'}
                                  autoComplete="current-password"
                                  placeholder="输入密码"
                                  value={reauthPassword}
                                  disabled={working}
                                  onChange={(event) => { setReauthPassword(event.target.value); setReauthError(null) }}
                                />
                                <button
                                  type="button"
                                  className="account-input-toggle"
                                  aria-label={showReauthPassword ? '隐藏密码' : '显示密码'}
                                  onClick={() => setShowReauthPassword((v) => !v)}
                                >
                                  {showReauthPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                                </button>
                              </div>
                              <DisclosureGrid open={Boolean(reauthError)}>
                                {reauthError && <div className="account-alert" role="alert">{reauthError}</div>}
                              </DisclosureGrid>
                              <div className="flex justify-end gap-2">
                                <Button size="sm" variant="ghost" disabled={working} onClick={() => { setReauthAccountId(null); setReauthError(null) }}>取消</Button>
                                <Button type="submit" size="sm" variant="primary" disabled={working}>
                                  {working && <LoaderCircle size={13} className="account-spinner" aria-hidden="true" />}
                                  {isSignedOut ? '登录并恢复' : '验证并恢复'}
                                </Button>
                              </div>
                            </form>
                          </div>
                        </DisclosureGrid>

                        {account.scopeError && (
                          <div className="account-alert" role="status">
                            <AlertCircle size={14} className="mt-0.5 shrink-0" />
                            <span>{account.scopeError}</span>
                          </div>
                        )}

                        {isActive && account.workspaces.length === 0 && !account.scopeError && (
                          <div className="account-choice-grid">
                            <button
                              type="button"
                              className="account-choice-card is-recommended"
                              disabled={working}
                              onClick={() => {
                                clearFeedback()
                                setSession(accountToSession(account))
                                setStep('accept-invitation')
                              }}
                            >
                              <div className="account-choice-card-top">
                                <span className="space-tone-badge" data-tone="emerald" aria-hidden="true">
                                  <Link2 size={16} />
                                </span>
                                <span className="account-choice-recommend">推荐</span>
                              </div>
                              <strong className="account-choice-title">加入已有团队</strong>
                              <p className="account-choice-desc">粘贴同事发来的邀请链接，自动核对权限并进入团队。</p>
                              <span className="account-choice-cta">
                                <span>粘贴邀请链接</span>
                                <ArrowRight size={14} aria-hidden="true" />
                              </span>
                            </button>

                            <button
                              type="button"
                              className="account-choice-card"
                              disabled={working}
                              onClick={() => {
                                clearFeedback()
                                setSession(accountToSession(account))
                                setStep('create-organization')
                              }}
                            >
                              <div className="account-choice-card-top">
                                <span className="space-tone-badge" data-tone="indigo" aria-hidden="true">
                                  <Building2 size={16} />
                                </span>
                              </div>
                              <strong className="account-choice-title">创建我的新团队</strong>
                              <p className="account-choice-desc">新建团队并配置默认空间，完成后可邀请同事加入。</p>
                              <span className="account-choice-cta">
                                <span>创建新团队</span>
                                <ArrowRight size={14} aria-hidden="true" />
                              </span>
                            </button>
                          </div>
                        )}

                        {account.workspaces.length > 0 && (
                          <div className="account-workspace-grid">
                            {account.workspaces.map((workspace) => {
                              const label = workspace.organizationName ?? workspace.workspaceName
                              const canInvite = isActive && Boolean(workspace.organizationId && workspace.workspaceId)
                              return (
                                <div
                                  key={workspace.connectionId ?? workspace.workspaceId ?? label}
                                  className="account-workspace-tile"
                                  data-current={workspace.current || undefined}
                                >
                                  <button
                                    type="button"
                                    className="account-workspace-tile-main"
                                    disabled={working || (!isActive && !workspace.current)}
                                    onClick={() => void handleEnterWorkspaceRow(account, workspace)}
                                  >
                                    <div className="account-workspace-tile-top">
                                      <span
                                        className="account-org-emblem collab-tone-solid"
                                        data-tone={identityTone(label)}
                                        aria-hidden="true"
                                      >
                                        {orgMonogram(label, 'T')}
                                      </span>
                                      {workspace.current ? (
                                        <span className="account-badge is-active"><Check size={11} strokeWidth={2.4} />当前使用</span>
                                      ) : (
                                        <ArrowRight size={15} className="account-workspace-arrow" aria-hidden="true" />
                                      )}
                                    </div>
                                    <strong className="account-workspace-name">{label}</strong>
                                    <small className="account-workspace-sub">
                                      {workspace.current
                                        ? '当前所在团队 · 点击返回'
                                        : isActive
                                          ? '点击直接切换进入'
                                          : '重新登录后即可进入'}
                                    </small>
                                  </button>
                                  {canInvite && (
                                    <div className="account-workspace-tile-foot">
                                      <button
                                        type="button"
                                        className="account-workspace-invite-btn"
                                        disabled={working}
                                        onClick={() => setInviteTarget({
                                          accountId: account.accountId,
                                          origin: account.origin,
                                          organizationId: workspace.organizationId!,
                                          organizationName: label,
                                          workspaceId: workspace.workspaceId!,
                                          workspaceName: workspace.workspaceName
                                        })}
                                      >
                                        <UserPlus size={12} />
                                        <span>邀请成员</span>
                                      </button>
                                    </div>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </section>
                    )
                  })()}

                  {snapshot.pendingCommands.length > 0 && (
                    <div className="account-pending-card">
                      <button
                        type="button"
                        aria-expanded={pendingOpen}
                        onClick={() => setPendingOpen((v) => !v)}
                        className="account-pending-toggle"
                      >
                        <ChevronRight size={12} className="my-disclosure-chevron shrink-0" data-open={pendingOpen || undefined} />
                        <span>{snapshot.pendingCommands.length} 条历史待核对操作</span>
                      </button>
                      <DisclosureGrid open={pendingOpen} innerClassName="pb-1 pt-1">
                        <p className="mb-2 text-my-2xs text-my-tertiary">先核对原操作的结果。工作区恢复后，旧操作可归档到本机。</p>
                        {snapshot.pendingCommands.map((command) => (
                          <div key={command.commandId} className="flex flex-wrap items-center gap-1.5 border-t border-my-line py-1.5">
                            <span className="min-w-0 flex-1 text-my-xs text-my-secondary">
                              {command.operation === 'createTask' ? '创建任务' : command.operation}
                              <small className="block text-my-tertiary">{command.state === 'retired' ? '工作区已恢复，旧操作结果单独保留' : command.outcomeUnknown ? '结果待确认' : command.state === 'conflict' ? '版本冲突，请先核对当前内容' : '尚未同步'}</small>
                            </span>
                            {command.state !== 'retired' && <Button size="sm" variant="ghost" disabled={working} onClick={() => void handlePendingCommand(command.commandId, false)}>重试核对</Button>}
                            {(!command.outcomeUnknown || command.state === 'retired') && (
                              <Button size="sm" variant="ghost" disabled={working} onClick={() => void handlePendingCommand(command.commandId, true)}>{command.state === 'retired' ? '归档旧操作' : '放弃'}</Button>
                            )}
                          </div>
                        ))}
                      </DisclosureGrid>
                    </div>
                  )}

                  {/* 仅在窄窗隐藏左侧快捷轨时显现的紧凑操作区 */}
                  <div className="account-compact-footer">
                    {snapshot.accounts.length > 1 && (
                      <div className="account-compact-accounts" role="group" aria-label="切换本机账号">
                        {snapshot.accounts.map((acc) => {
                          const selected = viewedAccount?.accountId === acc.accountId
                          const av = resolveAccountAvatar(acc)
                          return (
                            <button
                              key={acc.accountId}
                              type="button"
                              className="account-actor-pill"
                              data-selected={selected || undefined}
                              disabled={working}
                              onClick={() => {
                                clearFeedback()
                                setConfirmLogoutId(null)
                                setViewedAccountId(acc.accountId)
                                if (acc.state === 'active') {
                                  setSession(accountToSession(acc))
                                  setReauthAccountId(null)
                                } else {
                                  openInlineReauth(acc)
                                }
                              }}
                            >
                              <span className="account-avatar-disc is-xs" style={{ background: av.bg }} aria-hidden="true">
                                <img src={av.src} alt="" width={18} height={18} draggable={false} />
                              </span>
                              <span>{acc.displayName}</span>
                            </button>
                          )
                        })}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      {viewedAccount?.state === 'active' && (
                        <>
                          <Button
                            variant="surface"
                            size="sm"
                            disabled={working}
                            onClick={() => {
                              clearFeedback()
                              setSession(accountToSession(viewedAccount))
                              setStep('create-organization')
                            }}
                          >
                            <Plus size={14} />创建新团队
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={working}
                            onClick={() => {
                              clearFeedback()
                              setSession(accountToSession(viewedAccount))
                              setStep('accept-invitation')
                            }}
                          >
                            <Link2 size={14} />使用邀请链接
                          </Button>
                        </>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={working}
                        onClick={() => {
                          clearFeedback()
                          setPostAuthIntent('default')
                          setStep('auth')
                        }}
                      >
                        <UserPlus size={14} />添加账号
                      </Button>
                    </div>
                  </div>
                </div>
              )}

              {isOrgSetupStep && (
                <div className="account-auth-column">
                  <header className="account-heading">
                    <h1>{step === 'create-organization' ? '建立你的新团队' : '使用邀请链接加入团队'}</h1>
                    <p>
                      {resolvedSession
                        ? `当前身份：${resolvedSession.displayName}。可新建团队，或粘贴同事发来的邀请链接加入。`
                        : '新建一个团队，或使用邀请链接加入已有团队。'}
                    </p>
                  </header>

                  <div className="account-form-surface">
                    <Segmented value={step} ariaLabel="创建团队或接受邀请" className="account-mode-segmented">
                      <button
                        type="button"
                        className="my-segment account-mode-segment"
                        aria-pressed={step === 'create-organization'}
                        disabled={working}
                        onClick={() => { clearFeedback(); setStep('create-organization') }}
                      >
                        <Building2 size={14} />
                        <span>创建新团队</span>
                      </button>
                      <button
                        type="button"
                        className="my-segment account-mode-segment"
                        aria-pressed={step === 'accept-invitation'}
                        disabled={working}
                        onClick={() => { clearFeedback(); setStep('accept-invitation') }}
                      >
                        <Link2 size={14} />
                        <span>我有邀请链接</span>
                      </button>
                    </Segmented>

                    {step === 'create-organization' ? (
                      <form
                        className="flex flex-col gap-3.5"
                        noValidate
                        onSubmit={(event) => {
                          event.preventDefault()
                          void handleCreateOrganization()
                        }}
                      >
                        <AccountField
                          label="团队名称"
                          htmlFor={`${fieldIdPrefix}-orgName`}
                          error={fieldErrors.organizationName}
                        >
                          <input
                            id={`${fieldIdPrefix}-orgName`}
                            ref={orgNameRef}
                            className={inputClass}
                            autoFocus
                            disabled={working}
                            aria-invalid={Boolean(fieldErrors.organizationName) || undefined}
                            placeholder="例如：Honsky 研发团队"
                            value={draft.organizationName}
                            onChange={(event) => {
                              const nextName = event.target.value
                              setDraft((prev) => ({
                                ...prev,
                                organizationName: nextName,
                                organizationSpaceKey: prev.spaceKeyEdited ? prev.organizationSpaceKey : deriveSpaceKeyFromName(nextName)
                              }))
                              setError(null)
                              setFieldErrors((prev) => ({ ...prev, organizationName: undefined }))
                            }}
                            onKeyDown={(event) => { if (isImeComposing(event)) event.stopPropagation() }}
                          />
                        </AccountField>

                        <AccountField
                          label="默认空间任务前缀"
                          htmlFor={`${fieldIdPrefix}-orgPrefix`}
                          error={fieldErrors.organizationSpaceKey}
                          hint="2～7 位大写字母或数字"
                        >
                          <div className="account-prefix-input" data-invalid={Boolean(fieldErrors.organizationSpaceKey) || undefined}>
                            <span>编号前缀</span>
                            <input
                              id={`${fieldIdPrefix}-orgPrefix`}
                              ref={orgPrefixRef}
                              className="font-mono"
                              maxLength={7}
                              disabled={working}
                              aria-invalid={Boolean(fieldErrors.organizationSpaceKey) || undefined}
                              value={draft.organizationSpaceKey}
                              onChange={(event) => {
                                setDraft((prev) => ({ ...prev, organizationSpaceKey: event.target.value.toUpperCase(), spaceKeyEdited: true }))
                                setError(null)
                                setFieldErrors((prev) => ({ ...prev, organizationSpaceKey: undefined }))
                              }}
                              placeholder="MAIN"
                            />
                            <code className="account-prefix-sample">{normalizedSpaceKey}-1</code>
                          </div>
                        </AccountField>

                        <Button
                          type="submit"
                          variant="primary"
                          size="lg"
                          className="w-full justify-center"
                          disabled={working}
                        >
                          {working && <LoaderCircle size={14} className="account-spinner" aria-hidden="true" />}
                          {busyLabel ?? '创建团队并配置空间'}
                        </Button>

                        <DisclosureGrid open={Boolean(error)}>
                          {error && (
                            <div className="account-alert" role="alert">
                              <AlertCircle size={15} className="mt-0.5 shrink-0" />
                              <span className="min-w-0 flex-1">{error}</span>
                            </div>
                          )}
                        </DisclosureGrid>
                      </form>
                    ) : (
                      <div className="flex flex-col gap-3.5">
                        <form
                          className="flex flex-col gap-2.5"
                          onSubmit={(event) => {
                            event.preventDefault()
                            void handleInspectInvitation()
                          }}
                        >
                          <AccountField
                            label="邀请链接"
                            htmlFor={`${fieldIdPrefix}-invite`}
                            error={fieldErrors.invitationToken}
                            hint="粘贴完整链接后会自动核对"
                          >
                            <div className="flex items-center gap-2">
                              <input
                                id={`${fieldIdPrefix}-invite`}
                                ref={inviteInputRef}
                                className={inputClass}
                                autoFocus
                                spellCheck={false}
                                disabled={working}
                                aria-invalid={Boolean(fieldErrors.invitationToken) || undefined}
                                value={draft.invitationToken}
                                onChange={(event) => {
                                  const nextVal = event.target.value
                                  updateDraft('invitationToken', nextVal)
                                  setInspectedInvitation(null)
                                }}
                                onPaste={(event) => {
                                  const pasted = event.clipboardData.getData('text').trim()
                                  if (looksLikeInvitationUrl(pasted) && !working) {
                                    window.requestAnimationFrame(() => {
                                      void handleInspectInvitation(pasted)
                                    })
                                  }
                                }}
                                placeholder="粘贴同事发来的邀请链接…"
                              />
                              <Button
                                type="submit"
                                size="md"
                                variant="surface"
                                className="shrink-0"
                                disabled={working || !draft.invitationToken.trim()}
                              >
                                核对
                              </Button>
                            </div>
                          </AccountField>
                        </form>

                        <DisclosureGrid open={Boolean(error)}>
                          {error && (
                            <div className="account-alert" role="alert">
                              <AlertCircle size={15} className="mt-0.5 shrink-0" />
                              <span className="min-w-0 flex-1">{error}</span>
                            </div>
                          )}
                        </DisclosureGrid>

                        <DisclosureGrid open={Boolean(inspectedInvitation)}>
                          {inspectedInvitation && (
                            <div className="account-invitation-card">
                              <div className="account-invitation-head">
                                <span
                                  className="account-org-emblem collab-tone-solid"
                                  data-tone={identityTone(inspectedInvitation.organizationName)}
                                  aria-hidden="true"
                                >
                                  {orgMonogram(inspectedInvitation.organizationName, 'T')}
                                </span>
                                <span className="min-w-0 flex-1">
                                  <strong>{inspectedInvitation.organizationName}</strong>
                                  <small>
                                    {inspectedInvitation.space ? `直达空间：${inspectedInvitation.space.name}` : '加入后可访问团队内公开空间'}
                                  </small>
                                </span>
                                <span className={`account-badge ${inspectedInvitation.status === 'pending' || inspectedInvitation.status === 'accepted' ? 'is-active' : 'is-warn'}`}>
                                  {inspectedInvitation.status === 'pending'
                                    ? '可加入'
                                    : inspectedInvitation.status === 'accepted'
                                      ? '已加入'
                                      : inspectedInvitation.status === 'revoked'
                                        ? '已撤销'
                                        : '已过期'}
                                </span>
                              </div>
                              <dl className="account-invitation-meta">
                                <div>
                                  <dt>邀请方式</dt>
                                  <dd>
                                    {inspectedInvitation.recipientKind === 'link'
                                      ? '通用邀请链接'
                                      : inspectedInvitation.recipientKind === 'local' && inspectedInvitation.recipientUsername
                                        ? `指定账号 @${inspectedInvitation.recipientUsername}`
                                        : '指定账号邀请'}
                                  </dd>
                                </div>
                                <div>
                                  <dt>团队角色</dt>
                                  <dd>{inspectedInvitation.organizationRoles.map((role) => organizationRoleLabels[role]).join('、')}</dd>
                                </div>
                                <div>
                                  <dt>协作职责</dt>
                                  <dd>{inspectedInvitation.workspaceRoles.map((role) => workspaceRoleLabels[role]).join('、')}</dd>
                                </div>
                                <div>
                                  <dt>有效期至</dt>
                                  <dd className="tabular-nums">{new Date(inspectedInvitation.expiresAt).toLocaleString('zh-CN')}</dd>
                                </div>
                              </dl>
                              <Button
                                variant="primary"
                                size="lg"
                                className="w-full justify-center"
                                disabled={working || (inspectedInvitation.status !== 'pending' && inspectedInvitation.status !== 'accepted')}
                                onClick={() => void handleAcceptInvitation()}
                              >
                                {working && <LoaderCircle size={14} className="account-spinner" aria-hidden="true" />}
                                {inspectedInvitation.status === 'pending'
                                  ? (busyLabel ?? '确认加入并进入团队')
                                  : inspectedInvitation.status === 'accepted'
                                    ? (busyLabel ?? `直接进入「${inspectedInvitation.organizationName}」`)
                                    : inspectedInvitation.status === 'revoked'
                                      ? '该邀请已被管理员撤销'
                                      : '该邀请链接已过期'}
                              </Button>
                            </div>
                          )}
                        </DisclosureGrid>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {step === 'space-setup' && (
                setupSpace ? (
                  <div className="account-wizard-host">
                    <SpaceSetupWizard
                      mode="initialize"
                      embedded
                      space={setupSpace}
                      organizationName={setupOrgName ?? workspaceContext.projectName}
                      onPreviewChange={setWizardPreview}
                      onComplete={(spaceId) => {
                        const crux = useCrux.getState()
                        crux.setCurrentSpace(spaceId)
                        crux.setModule('board')
                        onClose()
                        if (!returnToOnboarding) useApp.getState().setPage('crux')
                      }}
                    />
                  </div>
                ) : (
                  <div className="account-auth-column">
                    <div className="account-form-surface items-center py-8 text-center">
                      <Sparkles size={20} className="text-my-icon-secondary" />
                      <p className="m-0 text-my-sm text-my-secondary">正在准备默认空间配置…</p>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          onClose()
                          if (!returnToOnboarding) useApp.getState().setPage('crux')
                        }}
                      >
                        直接进入工作区
                      </Button>
                    </div>
                  </div>
                )
              )}
            </div>
          </div>
        </div>
      </div>

      <MemberInvitationDialog
        open={Boolean(inviteTarget)}
        currentConnectionId={currentConnectionId}
        target={inviteTarget}
        onClose={() => setInviteTarget(null)}
        adapter={adapter}
      />
    </section>
  )
}

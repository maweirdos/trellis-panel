import { Check, ExternalLink } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { api as desktopApi } from '@/api'
import { Select } from '@/components/Select'
import { useIntegrationAction } from '@/my/pages/integrations/hooks'
import { Button, Checkbox, DisclosureGrid, KnockIndicator, Segmented, ShimmerText, SummaryDisclosure, Switch } from '@/my/ui'
import { useApp } from '@/store'
import type { DingAccount, DingApp, DingAssistant, DingPolicy, DingRegistrationAttempt, DingTalkApi } from '@shared/dingtalk-integration'
import type { AcpAgentProfile, AcpAgentStatus } from '@shared/types'
import { DingSnapshotNotice, DingTalkDialog, DingTalkSecretField, type DingSnapshotIssue } from './presentation'

const DINGTALK_ROBOT_CONSOLE_URL = 'https://open-dev.dingtalk.com/fe/app#/corp/robot'
const ALLOWED_QR_HOSTS = new Set(['open-dev.dingtalk.com', 'login.dingtalk.com'])
const QR_POLL_INTERVAL_MS = 1000

const qrPhaseLabels: Record<DingRegistrationAttempt['status'], string> = {
  starting: '正在生成授权二维码…',
  pending: '等待钉钉扫码授权',
  scanned: '已扫码 · 等待钉钉确认创建',
  verifying: '正在验证应用凭据…',
  connected: '已连接并验证',
  failed: '扫码创建未完成',
  expired: '二维码已过期',
  cancelled: '已取消扫码'
}

function isQrWaiting(status: DingRegistrationAttempt['status']): boolean {
  return status === 'starting' || status === 'pending' || status === 'scanned' || status === 'verifying'
}

function trustedDingTalkAuthUrl(raw: string | null): string | null {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' && !parsed.port && !parsed.username && !parsed.password && ALLOWED_QR_HOSTS.has(parsed.hostname)
      ? parsed.href
      : null
  } catch {
    return null
  }
}

function normalizePathKey(value: string): string {
  const trimmed = value.trim().replace(/[\\/]+$/, '')
  return /^[a-zA-Z]:/.test(trimmed) ? trimmed.replace(/\//g, '\\').toLowerCase() : trimmed
}

function Field({
  label,
  value,
  onChange,
  required = true,
  maxLength = 256,
  placeholder,
  disabled
}: {
  label: string
  value: string
  onChange(value: string): void
  required?: boolean
  maxLength?: number
  placeholder?: string
  disabled?: boolean
}): JSX.Element {
  return (
    <label className="block space-y-1.5">
      <span className="my-item-title">{label}</span>
      <input
        className="my-input w-full"
        type="text"
        value={value}
        maxLength={maxLength}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        required={required}
      />
    </label>
  )
}

function QrPhaseLine({
  phaseKey,
  label,
  waitingActive,
  connected
}: {
  phaseKey: string
  label: string
  waitingActive: boolean
  connected: boolean
}): JSX.Element {
  return (
    <div role="status" className="flex items-center justify-center gap-2 text-my-sm text-my-secondary">
      {waitingActive && <KnockIndicator tone="warning" mode="reconnecting" />}
      {connected && <Check size={15} aria-hidden="true" className="my-check-draw text-my-success-text" />}
      {connected ? (
        <span key={phaseKey} className="my-phase-swap">
          <span className="my-work-done-flash text-my-primary">{label}</span>
        </span>
      ) : (
        <span key={phaseKey} className="my-phase-swap">
          <ShimmerText active={waitingActive && (phaseKey === 'starting' || phaseKey === 'verifying' || phaseKey === 'cancelling')}>{label}</ShimmerText>
        </span>
      )}
    </div>
  )
}

export function DingTalkAppForm({
  api,
  root,
  initial,
  onClose,
  onSaved
}: {
  api: DingTalkApi
  root: string | null
  initial: DingApp | null
  onClose(): void
  onSaved(saved: DingApp, options?: { keepOpen?: boolean }): void
}): JSX.Element {
  const action = useIntegrationAction(`ding-app:${initial?.id ?? 'new'}:${initial?.revision ?? 0}`)
  const form = useRef<HTMLFormElement>(null)
  const clientIdInputId = useId()
  const isCreate = initial === null
  const [mode, setMode] = useState<'qr' | 'manual'>(isCreate ? 'qr' : 'manual')

  // Manual credential fields
  const [name, setName] = useState(initial?.name ?? '')
  const [key, setKey] = useState(initial?.appKey ?? '')
  const [corp, setCorp] = useState(initial?.corpId ?? '')
  const [robot, setRobot] = useState(initial && initial.robotCode !== initial.appKey ? initial.robotCode : '')
  const [secret, setSecret] = useState('')
  const [secretMode, setSecretMode] = useState<'keep' | 'replace' | 'clear'>(initial?.hasSecret ? 'keep' : 'replace')
  const [openError, setOpenError] = useState('')

  // QR scan-to-create state
  const [qrAttempt, setQrAttempt] = useState<DingRegistrationAttempt | null>(null)
  const [qrStarting, setQrStarting] = useState(false)
  const [qrCancelling, setQrCancelling] = useState(false)
  const [qrError, setQrError] = useState('')
  const [qrEpoch, setQrEpoch] = useState(0)
  const [qrPollTick, setQrPollTick] = useState(0)
  const [now, setNow] = useState(Date.now)
  const activeAttemptRef = useRef<DingRegistrationAttempt | null>(null)
  const qrRequestSeqRef = useRef(0)
  const qrPollErrorsRef = useRef(0)
  const notifiedConnectedRef = useRef<string | null>(null)

  const cancelActiveQr = useCallback(async (): Promise<void> => {
    const active = activeAttemptRef.current
    if (!active || !isQrWaiting(active.status) || active.status === 'verifying') return
    activeAttemptRef.current = null
    setQrCancelling(true)
    try {
      await api.cancelRegistration({ attemptId: active.id })
    } catch {
      // Best-effort cancellation on close/switch.
    } finally {
      setQrCancelling(false)
    }
  }, [api])

  // Start QR registration automatically when in create + qr mode.
  useEffect(() => {
    if (!isCreate || mode !== 'qr') return
    const seq = ++qrRequestSeqRef.current
    let cancelled = false
    setQrStarting(true)
    setQrError('')
    setOpenError('')
    setQrAttempt(null)
    qrPollErrorsRef.current = 0
    notifiedConnectedRef.current = null

    void api.beginRegistration({ expectedRoot: null }).then((result) => {
      if (cancelled || qrRequestSeqRef.current !== seq) {
        if (result.ok && isQrWaiting(result.data.status)) {
          void api.cancelRegistration({ attemptId: result.data.id })
        }
        return
      }
      setQrStarting(false)
      if (result.ok) {
        activeAttemptRef.current = result.data
        setQrAttempt(result.data)
        setNow(Date.now())
      } else {
        setQrError(result.error)
      }
    }).catch(() => {
      if (cancelled || qrRequestSeqRef.current !== seq) return
      setQrStarting(false)
      setQrError('无法启动钉钉扫码创建，请重试或改用手动填写。')
    })

    return () => {
      cancelled = true
      qrRequestSeqRef.current++
      const current = activeAttemptRef.current
      if (current && isQrWaiting(current.status) && current.status !== 'verifying') {
        activeAttemptRef.current = null
        void api.cancelRegistration({ attemptId: current.id })
      }
    }
  }, [api, isCreate, mode, qrEpoch])

  // Poll registration status while waiting or verifying.
  useEffect(() => {
    if (!isCreate || mode !== 'qr' || !qrAttempt || !isQrWaiting(qrAttempt.status)) return
    const attemptId = qrAttempt.id
    let live = true
    const failPoll = (message: string, fatal: boolean): void => {
      qrPollErrorsRef.current += 1
      if (fatal || qrPollErrorsRef.current >= 2) {
        activeAttemptRef.current = null
        setQrError(message)
        setQrAttempt((current) => (
          current && current.id === attemptId
            ? { ...current, status: 'failed', url: null, qrDataUrl: null, detail: message }
            : current
        ))
      } else {
        setQrPollTick((tick) => tick + 1)
      }
    }
    const timer = window.setTimeout(() => {
      void api.registrationStatus({ attemptId }).then((result) => {
        if (!live) return
        if (result.ok) {
          qrPollErrorsRef.current = 0
          setQrError('')
          activeAttemptRef.current = result.data
          setQrAttempt(result.data)
          setNow(Date.now())
          if (result.data.status === 'connected' && result.data.app && notifiedConnectedRef.current !== result.data.id) {
            notifiedConnectedRef.current = result.data.id
            onSaved(result.data.app, { keepOpen: true })
          }
        } else {
          const fatal = result.code === 'E_CONFLICT' || result.code === 'E_DENIED' || result.code === 'E_INVALID_ARG'
          failPoll(result.error, fatal)
        }
      }).catch(() => {
        if (live) failPoll('暂时无法读取扫码状态，请重试。', false)
      })
    }, QR_POLL_INTERVAL_MS)
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [api, isCreate, mode, qrAttempt, qrPollTick, onSaved])

  // Keep expiry readout fresh.
  useEffect(() => {
    if (mode !== 'qr' || !qrAttempt?.expiresAt || !isQrWaiting(qrAttempt.status) || qrAttempt.expiresAt <= now) return
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(QR_POLL_INTERVAL_MS, qrAttempt.expiresAt - now))
    return () => window.clearTimeout(timer)
  }, [mode, qrAttempt, now])

  const openExternalUrl = (url: string): void => {
    setOpenError('')
    void desktopApi.openExternal(url).catch(() => {
      setOpenError('无法打开系统浏览器，请检查默认浏览器设置。')
    })
  }

  const qrVerifying = mode === 'qr' && qrAttempt?.status === 'verifying'
  const qrConnected = mode === 'qr' && qrAttempt?.status === 'connected'
  const qrExpiredLocally = Boolean(qrAttempt?.expiresAt && now >= qrAttempt.expiresAt && qrAttempt.status !== 'verifying' && qrAttempt.status !== 'connected')
  const qrActive = mode === 'qr' && !qrExpiredLocally && (qrStarting || Boolean(qrAttempt && isQrWaiting(qrAttempt.status)))
  const qrUrl = qrActive && !qrCancelling ? trustedDingTalkAuthUrl(qrAttempt?.url ?? null) : null
  const busy = action.busy || qrVerifying || qrCancelling

  const switchMode = (next: 'qr' | 'manual'): void => {
    if (next === mode || busy) return
    setOpenError('')
    if (mode === 'qr') {
      void cancelActiveQr()
    }
    setMode(next)
  }

  const close = (): void => {
    if (action.busy || qrVerifying) return
    if (mode === 'qr' && qrActive) {
      void cancelActiveQr().finally(onClose)
      return
    }
    onClose()
  }

  const isClear = secretMode === 'clear'
  const canSubmitManual = Boolean(key.trim()) && (secretMode !== 'replace' || Boolean(secret.trim()))
  const submitLabel = action.busy
    ? (isClear ? '保存中…' : '验证中…')
    : (isClear ? '清除密钥并保存' : '验证并连接')

  const qrPhaseKey = qrCancelling
    ? 'cancelling'
    : qrStarting
      ? 'starting'
      : qrExpiredLocally
        ? 'expired'
        : qrAttempt?.status ?? (qrError ? 'failed' : 'idle')

  const qrPhaseLabel = qrCancelling
    ? '正在取消扫码…'
    : qrStarting
      ? qrPhaseLabels.starting
      : qrExpiredLocally
        ? qrPhaseLabels.expired
        : qrConnected && qrAttempt?.app?.name
          ? `${qrAttempt.app.name} · 已连接`
          : qrAttempt
            ? qrPhaseLabels[qrAttempt.status]
            : qrError
              ? qrPhaseLabels.failed
              : ''

  const footer = mode === 'qr' && isCreate ? (
    qrConnected ? (
      <Button variant="primary" onClick={close}>完成</Button>
    ) : qrVerifying ? (
      <Button disabled>验证中…</Button>
    ) : qrActive ? (
      <>
        <Button disabled={qrCancelling} onClick={close}>取消</Button>
        {qrUrl && (
          <Button variant="outline" onClick={() => openExternalUrl(qrUrl)}>
            <ExternalLink size={14} aria-hidden="true" />
            打开授权链接
          </Button>
        )}
      </>
    ) : (
      <>
        <Button onClick={close}>关闭</Button>
        <Button variant="primary" onClick={() => setQrEpoch((n) => n + 1)}>重试</Button>
      </>
    )
  ) : (
    <>
      <Button disabled={action.busy} onClick={close}>取消</Button>
      <Button variant="primary" disabled={action.busy || !canSubmitManual} onClick={() => form.current?.requestSubmit()}>
        {submitLabel}
      </Button>
    </>
  )

  return (
    <DingTalkDialog
      busy={busy}
      title={initial ? '编辑钉钉应用' : '连接钉钉'}
      onClose={close}
      footer={footer}
    >
      {isCreate && (
        <div className="flex items-center justify-center">
          <Segmented size="sm" value={mode} ariaLabel="连接钉钉方式">
            {([
              { id: 'qr', label: '扫码创建应用' },
              { id: 'manual', label: '手动填写凭据' }
            ] as const).map((option) => (
              <button
                key={option.id}
                type="button"
                className="my-segment my-segment-label whitespace-nowrap"
                aria-pressed={mode === option.id}
                disabled={action.busy || qrVerifying}
                onClick={() => switchMode(option.id)}
              >
                {option.label}
              </button>
            ))}
          </Segmented>
        </div>
      )}

      {mode === 'qr' && isCreate ? (
        <div key="qr" className="my-subview-stage space-y-3 py-1">
          <DisclosureGrid open={Boolean(qrAttempt?.qrDataUrl && qrActive && !qrCancelling)}>
            <div className="space-y-2 text-center">
              <div className="mx-auto aspect-square w-[208px] max-w-full">
                {qrAttempt?.qrDataUrl && qrActive && !qrCancelling && (
                  <img
                    src={qrAttempt.qrDataUrl}
                    alt="钉钉扫码创建应用二维码"
                    width={208}
                    height={208}
                    className="my-stream-reveal mx-auto block h-auto max-w-full rounded-my-base border border-my-line"
                    draggable={false}
                  />
                )}
              </div>
              {qrAttempt?.userCode && qrActive && !qrCancelling && (
                <p className="font-mono text-my-xs text-my-tertiary tabular-nums">{qrAttempt.userCode}</p>
              )}
            </div>
          </DisclosureGrid>
          {qrPhaseLabel && (
            <QrPhaseLine
              phaseKey={qrPhaseKey}
              label={qrPhaseLabel}
              waitingActive={qrActive && !qrExpiredLocally && !qrError}
              connected={qrConnected}
            />
          )}
          {qrActive && !qrExpiredLocally && qrAttempt?.expiresAt && (
            <p className="my-item-description text-center tabular-nums">
              有效期至 {new Date(qrAttempt.expiresAt).toLocaleTimeString()}
            </p>
          )}
          {(openError || qrError || (qrAttempt && !qrActive && !qrConnected && qrAttempt.detail)) && (
            <p role="alert" className="text-center text-my-sm text-my-danger-text">
              {openError || qrError || qrAttempt?.detail}
            </p>
          )}
        </div>
      ) : (
        <form
          ref={form}
          onSubmit={(event) => {
            event.preventDefault()
            const appKey = key.trim()
            const trimmedRobot = robot.trim()
            const trimmedName = name.trim()
            void action.run(() => api.saveApp({
              expectedRoot: root,
              id: initial?.id ?? null,
              revision: initial?.revision ?? 0,
              ...(trimmedName ? { name: trimmedName } : {}),
              appKey,
              corpId: corp.trim(),
              robotCode: trimmedRobot || appKey,
              secret: secretMode === 'replace' ? { op: 'replace', value: secret.trim() } : { op: secretMode },
              verify: !isClear
            })).then((result) => {
              if (result) {
                setSecret('')
                onSaved(result)
              }
            })
          }}
        >
          <fieldset disabled={action.busy} className="space-y-4">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={clientIdInputId} className="my-item-title">Client ID (AppKey)</label>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-auto px-1.5 py-0.5 text-my-xs text-my-secondary hover:text-my-primary"
                  onClick={() => openExternalUrl(DINGTALK_ROBOT_CONSOLE_URL)}
                >
                  打开钉钉开放平台
                  <ExternalLink size={12} aria-hidden="true" />
                </Button>
              </div>
              <input
                id={clientIdInputId}
                className="my-input w-full"
                type="text"
                value={key}
                maxLength={256}
                placeholder="ding..."
                autoComplete="off"
                spellCheck={false}
                disabled={action.busy}
                required
                onChange={(event) => setKey(event.target.value)}
              />
            </div>
            {openError && <p role="alert" className="text-my-xs text-my-danger-text">{openError}</p>}
            {initial?.hasSecret && (
              <div className="space-y-1.5">
                <p className="my-item-title">Client Secret</p>
                <Select
                  ariaLabel="Client Secret 操作"
                  value={secretMode}
                  options={[
                    { value: 'keep', label: '保留已保存密钥' },
                    { value: 'replace', label: '替换密钥' },
                    { value: 'clear', label: '清除密钥' }
                  ]}
                  onChange={(value) => { setSecretMode(value as typeof secretMode); setSecret('') }}
                />
              </div>
            )}
            {secretMode === 'replace' && (
              <DingTalkSecretField
                label={initial?.hasSecret ? '新 Client Secret' : 'Client Secret'}
                value={secret}
                onChange={setSecret}
                disabled={action.busy}
              />
            )}
            {isClear && (
              <p className="text-my-sm text-my-warning-text">清除密钥后，关联助手将停用，需重新验证凭据。</p>
            )}
            <SummaryDisclosure summary="高级选项">
              <div className="space-y-3 pt-1">
                <Field label="应用名称" value={name} onChange={setName} required={false} maxLength={120} placeholder="钉钉应用" />
                <Field label="企业 CorpId（可选）" value={corp} onChange={setCorp} required={false} placeholder="可选" />
                <Field label="机器人 RobotCode（可选）" value={robot} onChange={setRobot} required={false} placeholder="同 Client ID" />
              </div>
            </SummaryDisclosure>
            {action.busy && (
              <p role="status" className="text-my-xs text-my-secondary">
                <span key="verifying" className="my-phase-swap">
                  <ShimmerText active>{isClear ? '正在保存配置…' : '正在验证钉钉应用凭据…'}</ShimmerText>
                </span>
              </p>
            )}
            {action.error && <p role="alert" className="text-my-sm text-my-danger-text">{action.error}</p>}
          </fieldset>
          <button type="submit" hidden disabled={action.busy} />
        </form>
      )}
    </DingTalkDialog>
  )
}

const lines = (value: string): string[] => [...new Set(value.split(/\r?\n/).map(item => item.trim()).filter(Boolean))]

export function DingTalkAssistantForm({
  api,
  root,
  apps,
  linkedAccounts = [],
  initial,
  executionAvailable,
  snapshotIssue,
  onClose,
  onSaved
}: {
  api: DingTalkApi
  root: string
  apps: readonly DingApp[]
  linkedAccounts?: readonly DingAccount[]
  initial: DingAssistant | null
  executionAvailable: boolean
  snapshotIssue: DingSnapshotIssue
  onClose(): void
  onSaved(): void
}): JSX.Element {
  const action = useIntegrationAction(`ding-assistant:${initial?.id ?? 'new'}:${initial?.revision ?? 0}`)
  const form = useRef<HTMLFormElement>(null)
  const sendersInputId = useId()
  const appErrorId = useId()
  const initialAppId = initial?.appId ?? apps[0]?.id ?? ''
  const initialApp = apps.find(item => item.id === initialAppId)
  const initialLinked = !initial && initialApp
    ? linkedAccounts.find(item => item.appId === initialApp.id && item.appRevision === initialApp.revision && item.state === 'linked')
    : undefined
  const [name, setName] = useState(initial?.name ?? '项目任务助手')
  const [appId, setAppId] = useState(initialAppId)
  const [senders, setSenders] = useState(initial?.policy.allowedSenders.join('\n') ?? initialLinked?.staffId ?? '')
  const autoFilledStaffRef = useRef<string | null>(initialLinked?.staffId ?? null)
  const [groups, setGroups] = useState(initial?.policy.allowedGroups.join('\n') ?? '')
  const [enabled, setEnabled] = useState(initial ? initial.enabled : true)
  const [policy, setPolicy] = useState<DingPolicy>(initial?.policy ?? {
    allowedSenders: initialLinked ? [initialLinked.staffId] : [],
    allowedGroups: [],
    allowDirect: true,
    execution: 'tasks-only',
    runtimeId: 'none',
    profileId: 'none',
    maxTurnMinutes: 30,
    allowTaskUpdates: true,
    replyEnabled: true
  })
  const [agents, setAgents] = useState<AcpAgentStatus[]>([])
  const [profiles, setProfiles] = useState<AcpAgentProfile[]>([])
  const [runtimesLoaded, setRuntimesLoaded] = useState(false)

  useEffect(() => {
    let live = true
    if (typeof desktopApi?.acpAgents !== 'function' || typeof desktopApi?.acpProfiles !== 'function') {
      setRuntimesLoaded(true)
      return
    }
    void Promise.allSettled([desktopApi.acpAgents(), desktopApi.acpProfiles()]).then(([agentsRes, profilesRes]) => {
      if (!live) return
      if (agentsRes.status === 'fulfilled' && agentsRes.value?.ok && Array.isArray(agentsRes.value.agents)) {
        setAgents(agentsRes.value.agents)
      }
      if (profilesRes.status === 'fulfilled' && profilesRes.value?.ok && Array.isArray(profilesRes.value.profiles)) {
        setProfiles(profilesRes.value.profiles)
      }
      setRuntimesLoaded(true)
    })
    return () => { live = false }
  }, [])

  const normalizedRoot = useMemo(() => normalizePathKey(root), [root])
  const availableRuntimes = useMemo(
    () => agents.filter((agent) => agent.enabled && agent.available),
    [agents]
  )
  const matchingProfiles = useMemo(
    () => profiles.filter((profile) => {
      const hasRuntime = availableRuntimes.some((agent) => agent.id === profile.runtimeId)
      if (!hasRuntime) return false
      const profileRoot = profile.cwd?.trim() ? normalizePathKey(profile.cwd) : normalizedRoot
      return profileRoot === normalizedRoot
    }),
    [profiles, availableRuntimes, normalizedRoot]
  )
  const selectableRuntimes = useMemo(
    () => availableRuntimes.filter((agent) => matchingProfiles.some((profile) => profile.runtimeId === agent.id)),
    [availableRuntimes, matchingProfiles]
  )
  const profilesForRuntime = useMemo(
    () => matchingProfiles.filter((profile) => profile.runtimeId === policy.runtimeId),
    [matchingProfiles, policy.runtimeId]
  )

  useEffect(() => {
    if (policy.execution === 'tasks-only' || !runtimesLoaded || !selectableRuntimes.length) return
    const validRuntime = selectableRuntimes.some((item) => item.id === policy.runtimeId)
    const nextRuntimeId = validRuntime ? policy.runtimeId : selectableRuntimes[0].id
    const runtimeProfiles = matchingProfiles.filter((item) => item.runtimeId === nextRuntimeId)
    const validProfile = runtimeProfiles.some((item) => item.id === policy.profileId)
    const nextProfileId = validProfile ? policy.profileId : (runtimeProfiles[0]?.id ?? 'none')
    if (nextRuntimeId !== policy.runtimeId || nextProfileId !== policy.profileId) {
      setPolicy((prev) => ({ ...prev, runtimeId: nextRuntimeId, profileId: nextProfileId }))
    }
  }, [policy.execution, policy.runtimeId, policy.profileId, runtimesLoaded, selectableRuntimes, matchingProfiles])

  const app = apps.find((item) => item.id === appId)
  const linkedAccount = app
    ? linkedAccounts.find(item => item.appId === app.id && item.appRevision === app.revision && item.state === 'linked')
    : undefined
  const senderList = useMemo(() => lines(senders), [senders])
  const linkedAccountIncluded = Boolean(linkedAccount && senderList.includes(linkedAccount.staffId))

  const linkedStaffId = linkedAccount?.staffId
  useEffect(() => {
    if (initial || !linkedStaffId) return
    setSenders((prev) => {
      const trimmed = prev.trim()
      if (!trimmed || (autoFilledStaffRef.current && trimmed === autoFilledStaffRef.current)) {
        autoFilledStaffRef.current = linkedStaffId
        return linkedStaffId
      }
      return prev
    })
  }, [initial, linkedStaffId])

  const close = (): void => { if (!action.busy) onClose() }
  const needsExecutionConfig = policy.execution !== 'tasks-only'
  const executionConfigValid = !needsExecutionConfig || (
    executionAvailable &&
    selectableRuntimes.some((item) => item.id === policy.runtimeId) &&
    profilesForRuntime.some((item) => item.id === policy.profileId)
  )
  const saveDisabled = action.busy || Boolean(snapshotIssue) || !app || !senders.trim() || !executionConfigValid
  const openMachines = (): void => {
    onClose()
    useApp.getState().setPage('machines')
  }
  const check = (label: string, field: 'allowDirect' | 'allowTaskUpdates' | 'replyEnabled'): JSX.Element => (
    <label className="flex items-start gap-2">
      <Checkbox checked={policy[field]} onChange={(value) => setPolicy({ ...policy, [field]: value })} />
      <span className="my-item-title">{label}</span>
    </label>
  )

  return (
    <DingTalkDialog
      busy={action.busy}
      title={initial ? '编辑任务助手' : '新建任务助手'}
      onClose={close}
      footer={
        <>
          <Button disabled={action.busy} onClick={close}>取消</Button>
          <Button
            variant="primary"
            disabled={saveDisabled}
            onClick={() => form.current?.requestSubmit()}
          >
            {action.busy ? '保存中…' : '保存助手'}
          </Button>
        </>
      }
    >
      <DingSnapshotNotice issue={snapshotIssue} />
      <form
        ref={form}
        onSubmit={(event) => {
          event.preventDefault()
          if (saveDisabled || !app) return
          void action.run(() => api.saveAssistant({
            expectedRoot: root,
            id: initial?.id ?? null,
            revision: initial?.revision ?? 0,
            appId: app.id,
            appRevision: app.revision,
            name: name.trim(),
            policy: { ...policy, allowedSenders: lines(senders), allowedGroups: lines(groups) },
            enabled
          })).then((result) => { if (result) onSaved() })
        }}
      >
        <fieldset disabled={action.busy} className="space-y-4">
          <Field label="助手名称" value={name} onChange={setName} maxLength={120} />
          <div className="space-y-1.5">
            <p className="my-item-title">所属应用</p>
            <Select
              ariaLabel="助手应用"
              aria-describedby={!app ? appErrorId : undefined}
              value={appId}
              placeholder={apps.length ? '选择已验证的应用' : '无已验证的应用'}
              disabled={action.busy || !apps.length}
              options={apps.map((item) => ({ value: item.id, label: item.name }))}
              onChange={setAppId}
            />
            <DisclosureGrid open={!app}>
              <p id={appErrorId} role="status" className="text-my-xs text-my-warning-text">
                {apps.length ? '原应用不可用，请重新选择。' : '所属应用未验证，请检查组织应用。'}
              </p>
            </DisclosureGrid>
          </div>
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor={sendersInputId} className="my-item-title">允许成员 StaffId</label>
              {linkedAccount && (
                linkedAccountIncluded ? (
                  <span className="text-my-xs text-my-secondary">
                    {linkedAccount.displayName || linkedAccount.staffId}
                  </span>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-auto px-1.5 py-0.5 text-my-xs text-my-secondary hover:text-my-primary"
                    onClick={() => {
                      const next = [...new Set([...senderList, linkedAccount.staffId])]
                      setSenders(next.join('\n'))
                    }}
                  >
                    填入 {linkedAccount.displayName || linkedAccount.staffId}
                  </Button>
                )
              )}
            </div>
            <textarea id={sendersInputId} className="my-input min-h-20 w-full" required rows={3} spellCheck={false} placeholder="每行一个 StaffId" value={senders} onChange={(event) => setSenders(event.target.value)} />
          </div>
          <label className="block space-y-1.5">
            <span className="my-item-title">允许群 ConversationId（可选）</span>
            <textarea className="my-input w-full" rows={2} spellCheck={false} placeholder="每行一个 ConversationId" value={groups} onChange={(event) => setGroups(event.target.value)} />
          </label>
          {check('允许单聊接收', 'allowDirect')}
          <div className="space-y-2">
            <p className="my-item-title">执行方式</p>
            <Select
              ariaLabel="Agent 执行策略"
              value={policy.execution}
              options={[
                { value: 'tasks-only', label: '仅创建任务' },
                { value: 'manual', label: '本机确认后执行', disabled: !executionAvailable },
                { value: 'native-approvals', label: '接入 Agent（保留原生审批）', disabled: !executionAvailable }
              ]}
              onChange={(execution) => setPolicy({ ...policy, execution: execution as DingPolicy['execution'] })}
            />
          </div>
          {needsExecutionConfig && (
            <div className="space-y-3 rounded-my-base border border-my-line bg-my-layer-3 p-3">
              {!executionAvailable ? (
                <p role="status" className="text-my-xs text-my-warning-text">当前环境暂不可执行 Agent。</p>
              ) : !runtimesLoaded ? (
                <p role="status" className="text-my-xs text-my-secondary">正在读取运行环境…</p>
              ) : selectableRuntimes.length === 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p role="status" className="text-my-xs text-my-warning-text">当前项目暂无可用运行环境与执行配置</p>
                  <Button size="sm" variant="outline" onClick={openMachines}>配置执行引擎</Button>
                </div>
              ) : (
                <>
                  <div className="space-y-1.5">
                    <p className="my-item-title">运行环境</p>
                    <Select
                      ariaLabel="运行环境"
                      className="w-full"
                      value={policy.runtimeId}
                      options={selectableRuntimes.map((item) => ({ value: item.id, label: item.name || item.id }))}
                      onChange={(runtimeId) => {
                        const firstProfile = matchingProfiles.find((item) => item.runtimeId === runtimeId)
                        setPolicy({ ...policy, runtimeId, profileId: firstProfile?.id ?? 'none' })
                      }}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <p className="my-item-title">执行配置</p>
                    <Select
                      ariaLabel="执行配置"
                      className="w-full"
                      value={policy.profileId}
                      options={profilesForRuntime.map((item) => ({ value: item.id, label: item.name || item.id }))}
                      onChange={(profileId) => setPolicy({ ...policy, profileId })}
                    />
                  </div>
                </>
              )}
            </div>
          )}
          <div className="space-y-3 border-t border-my-line pt-4">
            {check('允许更新关联任务标题与优先级', 'allowTaskUpdates')}
            {check('处理后回复原钉钉会话', 'replyEnabled')}
            <div className="flex items-center justify-between gap-3">
              <span className="my-item-title">启用 Stream 接收</span>
              <Switch checked={enabled} onChange={setEnabled} label="启用 Stream 接收" disabled={action.busy} />
            </div>
          </div>
          <SummaryDisclosure summary="高级选项">
            <div className="space-y-3 pt-1">
              <label className="block space-y-1.5">
                <span className="my-item-title">处理期限（分钟）</span>
                <input
                  className="my-input w-full"
                  type="number"
                  required
                  min={1}
                  max={120}
                  value={policy.maxTurnMinutes}
                  onChange={(event) => setPolicy({ ...policy, maxTurnMinutes: Number(event.target.value) })}
                />
              </label>
              <p className="break-all text-my-xs text-my-tertiary">项目目录：{root}</p>
            </div>
          </SummaryDisclosure>
          {action.error && <p role="alert" className="text-my-sm text-my-danger-text">{action.error}</p>}
        </fieldset>
        <button type="submit" hidden disabled={saveDisabled} />
      </form>
    </DingTalkDialog>
  )
}

import { Check, ExternalLink, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { confirmDialog } from '@/components/Dialogs'
import { IntegrationError, IntegrationJobStatus, IntegrationResourceState, type IntegrationResource } from '@/my/pages/integrations/IntegrationSections'
import { useIntegrationAction, useIntegrationOwner, useIntegrationRead } from '@/my/pages/integrations/hooks'
import { Button, CopyMorphIcon, KnockIndicator, Segmented, ShimmerText, SummaryDisclosure } from '@/my/ui'
import { useInteractionSignal } from '@/utils/interaction-scope'
import { DINGTALK_OAUTH_REDIRECT_URI, type DingAccount, type DingApp, type DingAssistant, type DingDelivery, type DingInbox, type DingOutput, type DingPreview, type DingTalkApi } from '@shared/dingtalk-integration'
import { IpcErrorCode } from '@shared/ipc-errors'
import { DingDeliveryResult, DingSnapshotNotice, DingTalkDialog, DingTalkRow, type DingSnapshotIssue } from './presentation'
import { useNotificationSend } from './use-notification-send'

type Snapshot = DingOutput<'snapshot'>
type BindMode = 'pairing' | 'oauth'
const PAIRING_POLL_MS = 2000

const inboxStates: Record<DingInbox['state'], string> = { received: '已接收', denied: '已拒绝', processing: '处理中', 'task-created': '已创建任务', completed: '已完成', pending: '等待确认', unknown: '结果待核实', failed: '处理失败' }
const executionStates = { pending: '等待接入', denied: '已拒绝执行', admitted: '已接入 Agent', unknown: '执行结果待核实', completed: '执行完成', cancelled: '执行已取消', failed: '执行失败' }
const replyStates: Record<DingInbox['reply'], string> = { disabled: '未启用回复', pending: '等待回复', dispatching: '回复中', delivered: '已回复', failed: '回复失败', unknown: '回复结果待核实' }

export function AccountDialog({
  open = true,
  api,
  root: _root,
  app,
  data,
  snapshotIssue,
  onClose,
  onConfigure,
  onLinked,
  refresh
}: {
  open?: boolean
  api: DingTalkApi
  root: string | null
  app: DingApp | undefined
  data: Snapshot
  snapshotIssue?: Exclude<IntegrationResource<Snapshot>, { state: 'ready' }>
  onClose(): void
  onConfigure(): void
  onLinked?(account: DingAccount): void
  refresh(): void
}): JSX.Element {
  const action = useIntegrationAction(`ding-account:${app?.id}:${app?.revision}`)
  const signal = useInteractionSignal()
  const [bindMode, setBindMode] = useState<BindMode>('pairing')
  const [oauthPhase, setOauthPhase] = useState<'idle' | 'waiting' | 'claiming' | 'linked'>('idle')
  const [pairingSession, setPairingSession] = useState<{ code: string; expiresAt: number; prevAccountId: string | null; prevRevision: number; prevLinkedAt: number; streamState?: DingAssistant['state'] } | null>(null)
  const [pairingPhase, setPairingPhase] = useState<'idle' | 'starting' | 'waiting' | 'linked'>('idle')
  const [linkedName, setLinkedName] = useState('')
  const [copiedKey, setCopiedKey] = useState<'pairing' | 'callback' | null>(null)
  const [copyErrorKey, setCopyErrorKey] = useState<'pairing' | 'callback' | null>(null)
  const [now, setNow] = useState(Date.now)
  const activeRequestId = useRef<string | null>(null)
  const pairingActiveRef = useRef(false)
  const pairingAutoStartedRef = useRef(false)
  const notifiedLinkedIdRef = useRef<string | null>(null)
  const copyTimer = useRef<number | null>(null)
  const snapshotAvailable = useRef(!snapshotIssue)
  snapshotAvailable.current = !snapshotIssue

  const accounts = data.accounts.filter(item => item.appId === app?.id)
  const linkedAccounts = accounts.filter(item => item.state === 'linked' && item.appRevision === app?.revision)
  const activeSnapshotPairing = app
    ? data.pairings?.find(item => item.appId === app.id && item.appRevision === app.revision)
    : undefined
  // Personal account binding is profile-level; passing expectedRoot: null works
  // both when a local project is open and in pure Team Spaces without a local root.
  const profileAppInput = app ? { expectedRoot: null, appId: app.id, revision: app.revision } : null
  const appRef = useRef(profileAppInput)
  appRef.current = profileAppInput

  const cancelPendingAuth = useCallback((): void => {
    const requestId = activeRequestId.current
    if (!requestId) return
    activeRequestId.current = null
    void api.cancelRead({ requestId })
  }, [api])

  const cancelActivePairing = useCallback((): void => {
    if (!pairingActiveRef.current) return
    pairingActiveRef.current = false
    const current = appRef.current
    if (!current) return
    void api.authorizeAccount({ ...current, requestId: crypto.randomUUID(), mode: 'cancel-pairing' })
  }, [api])

  useEffect(() => {
    setOauthPhase('idle')
    setPairingPhase('idle')
    setPairingSession(null)
    setLinkedName('')
    pairingAutoStartedRef.current = false
    notifiedLinkedIdRef.current = null
    cancelPendingAuth()
    cancelActivePairing()
  }, [action.current, cancelPendingAuth, cancelActivePairing])

  useEffect(() => {
    if (!open) {
      cancelPendingAuth()
      cancelActivePairing()
    }
  }, [open, cancelPendingAuth, cancelActivePairing])

  useEffect(() => () => {
    cancelPendingAuth()
    cancelActivePairing()
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
  }, [cancelPendingAuth, cancelActivePairing])

  const copyText = (target: 'pairing' | 'callback', text: string): void => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    setCopyErrorKey(null)
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedKey(target)
      copyTimer.current = window.setTimeout(() => {
        copyTimer.current = null
        setCopiedKey(null)
      }, 1800)
    }).catch(() => {
      setCopyErrorKey(target)
      copyTimer.current = window.setTimeout(() => {
        copyTimer.current = null
        setCopyErrorKey(null)
      }, 2200)
    })
  }

  const linkedAccountsRef = useRef(linkedAccounts)
  linkedAccountsRef.current = linkedAccounts

  const startPairing = useCallback((): void => {
    const current = appRef.current
    if (!current || !snapshotAvailable.current || !action.current() || action.busy) return
    setPairingPhase('starting')
    setLinkedName('')
    const prevAccountId = linkedAccountsRef.current[0]?.id ?? null
    const prevRevision = linkedAccountsRef.current.reduce((max, item) => Math.max(max, item.revision), 0)
    const prevLinkedAt = linkedAccountsRef.current.reduce((max, item) => Math.max(max, item.linkedAt), 0)
    void action.run(() => api.authorizeAccount({ ...current, requestId: crypto.randomUUID(), mode: 'pairing' })).then((result) => {
      if (!action.current()) return
      if (result?.pairingCode) {
        pairingActiveRef.current = true
        setPairingSession({
          code: result.pairingCode,
          expiresAt: result.expiresAt,
          prevAccountId,
          prevRevision,
          prevLinkedAt,
          streamState: result.streamState
        })
        setPairingPhase('waiting')
        setNow(Date.now())
        refresh()
      } else {
        pairingActiveRef.current = false
        setPairingPhase('idle')
      }
    })
  }, [action, api, refresh])

  // Auto-generate pairing code when opening in pairing mode with no linked account yet.
  useEffect(() => {
    if (
      !open ||
      bindMode !== 'pairing' ||
      !app ||
      app.state !== 'credentials-verified' ||
      !data.streamAvailable ||
      snapshotIssue ||
      linkedAccounts.length > 0 ||
      pairingPhase !== 'idle' ||
      pairingAutoStartedRef.current
    ) {
      return
    }
    pairingAutoStartedRef.current = true
    startPairing()
  }, [open, bindMode, app, data.streamAvailable, snapshotIssue, linkedAccounts.length, pairingPhase, startPairing])

  // Detect live DM pairing completion from snapshot updates (immune to clock skew and rapid re-binds).
  useEffect(() => {
    if (pairingPhase !== 'waiting' || !pairingSession) return
    const newlyLinked = linkedAccounts.find(
      acc =>
        acc.id !== pairingSession.prevAccountId ||
        acc.revision > pairingSession.prevRevision ||
        acc.linkedAt > pairingSession.prevLinkedAt
    )
    if (!newlyLinked) return
    pairingActiveRef.current = false
    setPairingPhase('linked')
    setPairingSession(null)
    setLinkedName(newlyLinked.displayName || newlyLinked.staffId)
    if (notifiedLinkedIdRef.current !== newlyLinked.id) {
      notifiedLinkedIdRef.current = newlyLinked.id
      onLinked?.(newlyLinked)
    }
  }, [pairingPhase, pairingSession, linkedAccounts, onLinked])

  // Poll snapshot while waiting for the user to send `绑定 <6位码>` in DingTalk.
  useEffect(() => {
    if (!open || bindMode !== 'pairing' || pairingPhase !== 'waiting') return
    const timer = window.setInterval(() => {
      setNow(Date.now())
      refresh()
    }, PAIRING_POLL_MS)
    return () => window.clearInterval(timer)
  }, [open, bindMode, pairingPhase, refresh])

  const startOAuth = (): void => {
    if (!profileAppInput || !snapshotAvailable.current || !action.current() || action.busy) return
    const requestId = crypto.randomUUID()
    activeRequestId.current = requestId
    setOauthPhase('waiting')
    setLinkedName('')
    void action.run<DingAccount>(async () => {
      const authResult = await api.authorizeAccount({ ...profileAppInput, requestId, mode: 'oauth' })
      if (activeRequestId.current === requestId) activeRequestId.current = null
      if (!authResult.ok) return authResult
      if (!action.current()) return { ok: false, code: IpcErrorCode.Denied, error: '钉钉个人账号授权已取消' }
      setOauthPhase('claiming')
      return api.claimAccount({ ...profileAppInput, authorizationId: authResult.data.authorizationId })
    }).then((account) => {
      if (!action.current()) return
      if (account) {
        setLinkedName(account.displayName || account.staffId)
        setOauthPhase('linked')
        if (notifiedLinkedIdRef.current !== account.id) {
          notifiedLinkedIdRef.current = account.id
          onLinked?.(account)
        }
        refresh()
      } else {
        setOauthPhase('idle')
      }
    })
  }

  const switchBindMode = (next: BindMode): void => {
    if (next === bindMode || oauthPhase === 'claiming' || pairingPhase === 'starting') return
    if (bindMode === 'oauth' && oauthPhase === 'waiting') {
      cancelPendingAuth()
      setOauthPhase('idle')
    }
    if (bindMode === 'pairing' && pairingPhase === 'waiting') {
      cancelActivePairing()
      setPairingPhase('idle')
      setPairingSession(null)
    }
    setBindMode(next)
  }

  const handleClose = (): void => {
    if (oauthPhase === 'claiming') return
    if (oauthPhase === 'waiting') cancelPendingAuth()
    if (pairingPhase === 'waiting') cancelActivePairing()
    onClose()
  }

  const effectivePairingCode = activeSnapshotPairing?.code ?? pairingSession?.code ?? null
  const effectivePairingExpiresAt = activeSnapshotPairing?.expiresAt ?? pairingSession?.expiresAt ?? null
  const pairingExpired = Boolean(pairingPhase === 'waiting' && effectivePairingExpiresAt && now >= effectivePairingExpiresAt)
  const effectiveStreamState = activeSnapshotPairing?.streamState ?? pairingSession?.streamState ?? 'connecting'
  const streamReady = effectiveStreamState === 'registered'
  const streamBlocked = effectiveStreamState === 'blocked' || effectiveStreamState === 'degraded'
  const pairingCommand = effectivePairingCode ? `绑定 ${effectivePairingCode}` : ''
  const isLinkedDone = oauthPhase === 'linked' || pairingPhase === 'linked'
  const pairingStatusKey = pairingPhase === 'starting'
    ? 'starting'
    : pairingExpired
      ? 'expired'
      : streamReady
        ? 'ready'
        : streamBlocked
          ? 'blocked'
          : 'connecting'
  const pairingStatusLabel = pairingPhase === 'starting'
    ? '正在生成配对码…'
    : pairingExpired
      ? '配对码已过期'
      : streamReady
        ? '等待在钉钉私聊发送配对码…'
        : streamBlocked
          ? (activeSnapshotPairing?.streamDetail || '机器人连接异常，请检查网络与代理')
          : '正在建立机器人连接…'

  return (
    <DingTalkDialog
      open={open}
      busy={oauthPhase === 'claiming'}
      title="个人账号"
      subtitle={app?.name}
      onClose={handleClose}
      footer={
        oauthPhase === 'waiting' ? (
          <Button onClick={cancelPendingAuth}>取消授权</Button>
        ) : (
          <Button variant={isLinkedDone ? 'primary' : undefined} disabled={oauthPhase === 'claiming'} onClick={handleClose}>
            完成
          </Button>
        )
      }
    >
      {snapshotIssue && (
        <IntegrationResourceState
          resource={snapshotIssue.state === 'loading' ? snapshotIssue : { ...snapshotIssue, action: { label: '重试读取', onClick: refresh } }}
        />
      )}
      <fieldset disabled={Boolean(snapshotIssue) || oauthPhase === 'claiming'} className="min-w-0 space-y-4">
        <legend className="sr-only">个人账号绑定</legend>

        {linkedAccounts.map(account => (
          <DingTalkRow
            key={account.id}
            title={account.displayName || account.staffId}
            detail={
              <span className="inline-flex items-center gap-1.5">
                <KnockIndicator tone="success" mode="online" />
                <span>已绑定</span>
              </span>
            }
          >
            <Button
              size="sm"
              variant="ghost"
              disabled={action.busy}
              onClick={() => void (async () => {
                if (!snapshotAvailable.current || !action.current()) return
                const confirmed = await confirmDialog({
                  title: '解除个人账号绑定？',
                  message: '此账号的个人通知与私聊对话将停用。',
                  confirmText: '解除绑定',
                  danger: true
                }, signal)
                if (!confirmed || !snapshotAvailable.current || !action.current()) return
                const result = await action.run(() => api.unlinkAccount({ expectedRoot: null, accountId: account.id, revision: account.revision }))
                if (result !== undefined) {
                  setOauthPhase('idle')
                  setPairingPhase('idle')
                  setPairingSession(null)
                  pairingAutoStartedRef.current = false
                  refresh()
                }
              })()}
            >
              解除绑定
            </Button>
          </DingTalkRow>
        ))}

        {!app ? (
          <div className="space-y-3">
            <p className="text-my-sm text-my-secondary">未连接组织应用</p>
            <Button size="sm" variant="soft" onClick={onConfigure}>连接应用</Button>
          </div>
        ) : app.state !== 'credentials-verified' ? (
          <div className="space-y-3">
            <p className="text-my-sm text-my-secondary">组织应用尚未验证</p>
            <Button size="sm" variant="outline" onClick={onConfigure}>查看应用</Button>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex items-center justify-center">
              <Segmented size="sm" value={bindMode} ariaLabel="个人账号绑定方式">
                {([
                  { id: 'pairing', label: '私聊发码绑定' },
                  { id: 'oauth', label: '浏览器 OAuth 登录' }
                ] as const).map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    className="my-segment my-segment-label whitespace-nowrap"
                    aria-pressed={bindMode === option.id}
                    disabled={oauthPhase === 'claiming' || pairingPhase === 'starting'}
                    onClick={() => switchBindMode(option.id)}
                  >
                    {option.label}
                  </button>
                ))}
              </Segmented>
            </div>

            {bindMode === 'pairing' ? (
              !data.streamAvailable ? (
                <p role="status" className="text-my-sm text-my-secondary">Stream 接收暂不可用</p>
              ) : pairingPhase === 'linked' ? (
                <div role="status" className="flex items-center gap-2 py-1 text-my-sm">
                  <Check size={15} aria-hidden="true" className="my-check-draw text-my-success-text" />
                  <span key="pairing-linked" className="my-phase-swap">
                    <span className="my-work-done-flash text-my-primary">{linkedName || '钉钉账号'} · 已绑定</span>
                  </span>
                </div>
              ) : pairingPhase === 'waiting' && pairingCommand && !pairingExpired ? (
                <div className="my-subview-stage space-y-3">
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 flex-1 select-all rounded-my-base border border-my-line bg-my-layer-3 px-3 py-2 text-center font-mono text-my-md tracking-wider text-my-primary tabular-nums">
                      {pairingCommand}
                    </code>
                    <Button
                      size="sm"
                      variant="soft"
                      aria-label={copiedKey === 'pairing' ? '已复制绑定指令' : '复制绑定指令'}
                      onClick={() => copyText('pairing', pairingCommand)}
                    >
                      <CopyMorphIcon copied={copiedKey === 'pairing'} error={copyErrorKey === 'pairing'} size={13} />
                      <span className="min-w-[3em]">{copiedKey === 'pairing' ? '已复制' : '复制'}</span>
                    </Button>
                  </div>
                  <div role="status" className="flex flex-wrap items-center justify-between gap-2 text-my-xs text-my-secondary">
                    <span className="inline-flex items-center gap-1.5">
                      <KnockIndicator
                        tone={streamReady ? 'success' : streamBlocked ? 'danger' : 'warning'}
                        mode={streamReady ? 'online' : streamBlocked ? 'offline' : 'reconnecting'}
                        active={!streamBlocked}
                      />
                      <span key={pairingStatusKey} className="my-phase-swap">
                        <ShimmerText active={!streamBlocked && !streamReady}>{pairingStatusLabel}</ShimmerText>
                      </span>
                    </span>
                    {effectivePairingExpiresAt && (
                      <span className="text-my-tertiary tabular-nums">
                        有效期至 {new Date(effectivePairingExpiresAt).toLocaleTimeString()}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-end">
                    <Button size="sm" variant="ghost" disabled={action.busy} onClick={startPairing}>
                      <RefreshCw size={13} aria-hidden="true" />
                      刷新配对码
                    </Button>
                  </div>
                </div>
              ) : pairingPhase === 'starting' ? (
                <div role="status" className="flex items-center gap-2 py-2 text-my-sm text-my-secondary">
                  <KnockIndicator tone="warning" mode="reconnecting" />
                  <span key="pairing-starting" className="my-phase-swap">
                    <ShimmerText active>正在生成配对码…</ShimmerText>
                  </span>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="primary" disabled={action.busy} onClick={startPairing}>
                    {pairingExpired ? '重新获取配对码' : linkedAccounts.length > 0 ? '重新生成配对码' : '获取配对码'}
                  </Button>
                </div>
              )
            ) : !data.personal.available ? (
              <div className="space-y-3">
                <p role="status" className="text-my-sm text-my-secondary">个人 OAuth 暂不可用</p>
                <SummaryDisclosure summary="服务状态">
                  <p className="break-words">{data.personal.detail}</p>
                </SummaryDisclosure>
              </div>
            ) : oauthPhase === 'waiting' || oauthPhase === 'claiming' ? (
              <div role="status" className="flex items-center gap-2 py-2 text-my-sm text-my-secondary">
                <KnockIndicator tone="warning" mode="reconnecting" />
                <span key={oauthPhase} className="my-phase-swap">
                  <ShimmerText active={oauthPhase === 'claiming'}>
                    {oauthPhase === 'waiting' ? '等待在浏览器完成钉钉扫码登录…' : '正在验证钉钉账号身份…'}
                  </ShimmerText>
                </span>
              </div>
            ) : oauthPhase === 'linked' ? (
              <div role="status" className="flex items-center gap-2 py-1 text-my-sm">
                <Check size={15} aria-hidden="true" className="my-check-draw text-my-success-text" />
                <span key="oauth-linked" className="my-phase-swap">
                  <span className="my-work-done-flash text-my-primary">{linkedName || '钉钉账号'} · 已绑定</span>
                </span>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="primary" disabled={action.busy} onClick={startOAuth}>
                    <ExternalLink size={14} aria-hidden="true" />
                    {linkedAccounts.length > 0 ? '重新扫码授权' : '前往钉钉扫码登录'}
                  </Button>
                </div>
                <div className="border-t border-my-line pt-3">
                  <SummaryDisclosure summary="回调地址">
                    <div className="flex items-center gap-2 pt-1.5">
                      <code className="min-w-0 flex-1 break-all rounded-my-base border border-my-line bg-my-layer-3 px-2.5 py-1.5 font-mono text-my-xs text-my-primary">
                        {DINGTALK_OAUTH_REDIRECT_URI}
                      </code>
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label={copiedKey === 'callback' ? '已复制回调地址' : '复制回调地址'}
                        onClick={() => copyText('callback', DINGTALK_OAUTH_REDIRECT_URI)}
                      >
                        <CopyMorphIcon copied={copiedKey === 'callback'} error={copyErrorKey === 'callback'} size={13} />
                        <span className="min-w-[3em]">{copiedKey === 'callback' ? '已复制' : '复制'}</span>
                      </Button>
                    </div>
                  </SummaryDisclosure>
                </div>
              </div>
            )}
          </div>
        )}
      </fieldset>
      <IntegrationError message={action.error} />
    </DingTalkDialog>
  )
}

export function InboxDialog({ api, root, assistant, executionAvailable, refresh, onClose }: { api: DingTalkApi; root: string | null; assistant: DingAssistant; executionAvailable: boolean; refresh(): void; onClose(): void }): JSX.Element {
  const [after, setAfter] = useState<string | null>(null), [stack, setStack] = useState<Array<string | null>>([])
  const action = useIntegrationAction(`ding-inbox-actions:${assistant.id}:${assistant.revision}`)
  const load = useCallback(async (): Promise<IntegrationResource<DingOutput<'inbox'>>> => {
    const result = await api.inbox({ expectedRoot: root, assistantId: assistant.id, after, limit: 30 })
    return result.ok ? { state: 'ready', data: result.data } : { state: result.code === 'E_DENIED' ? 'denied' : result.code === 'E_UNAVAILABLE' ? 'unavailable' : 'error', detail: result.error }
  }, [api, root, assistant.id, assistant.revision, after])
  const read = useIntegrationRead(`ding-inbox:${root}:${assistant.id}:${assistant.revision}:${after}`, load)
  const owner = useIntegrationOwner(`ding-inbox:${assistant.id}:${assistant.revision}:${after}`)
  const retained = useRef<{ current: () => boolean; data: DingOutput<'inbox'> } | null>(null)
  if (read.resource.state === 'ready' && owner.current()) retained.current = { current: owner.current, data: read.resource.data }
  const resource = read.resource.state === 'loading' && retained.current?.current === owner.current && owner.current() ? { state: 'ready' as const, data: retained.current.data } : read.resource
  useEffect(() => { const timer = setInterval(read.refresh, 5000); return () => clearInterval(timer) }, [read.refresh])
  const update = (): void => { read.refresh(); refresh() }
  return <DingTalkDialog busy={action.busy} title="消息与执行回执" subtitle={assistant.name} onClose={() => { if (!action.busy) onClose() }} footer={<><Button disabled={action.busy} onClick={update}>刷新</Button><Button disabled={action.busy} onClick={onClose}>完成</Button></>}>
    {resource.state !== 'ready' ? <IntegrationResourceState resource={resource.state === 'loading' ? resource : { ...resource, action: { label: '重试', onClick: read.refresh } }} /> : <>
      {resource.data.items.length === 0 && <p className="py-4 text-my-sm text-my-tertiary">暂无消息</p>}
      {resource.data.items.map(item => <article key={item.id} className="space-y-3 border-b border-my-line pb-4 last:border-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-my-sm">
            <span key={item.state} className="my-phase-swap">
              <ShimmerText active={item.state === 'processing'}>{inboxStates[item.state]}</ShimmerText>
            </span>
          </p>
          <time className="text-my-xs text-my-tertiary tabular-nums">{new Date(item.receivedAt).toLocaleString()}</time>
        </div>
        {item.execution && <p className="text-my-sm text-my-secondary"><span key={item.execution.state} className="my-phase-swap">{executionStates[item.execution.state]}</span></p>}
        <p className="text-my-xs text-my-secondary"><span key={item.reply} className="my-phase-swap">{replyStates[item.reply]}</span></p>
        {(item.state === 'unknown' || item.execution?.state === 'unknown' || item.reply === 'unknown') && (
          <p className="text-my-xs text-my-warning-text">
            {/* craft-ok: risk 消息、执行或回复结果未知时需告知原操作不会自动重放 */}
            结果待核实，不会自动重放。
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {!item.execution && item.taskRef && item.state === 'pending' && assistant.policy.execution !== 'tasks-only' && <Button size="sm" variant="outline" disabled={action.busy || !executionAvailable || assistant.revision !== item.assistantRevision} onClick={() => void action.run(() => api.execute({ expectedRoot: root, receiptId: item.id, assistantRevision: item.assistantRevision })).then(result => { if (result) update() })}>确认接入 Agent</Button>}
          {item.execution && <><Button size="sm" variant="outline" disabled={action.busy} onClick={() => void action.run(() => api.queryExecution({ expectedRoot: root, receiptId: item.id })).then(result => { if (result) update() })}>查询原执行</Button><Button size="sm" variant="ghost" disabled={action.busy || ['completed', 'cancelled', 'denied', 'failed'].includes(item.execution.state)} onClick={() => void action.run(() => api.cancelExecution({ expectedRoot: root, receiptId: item.id })).then(result => { if (result) update() })}>取消原执行</Button></>}
        </div>
        <SummaryDisclosure summary="回执详情">
          <div className="space-y-2 break-words">
            <p>{item.detail}</p>
            {item.execution && <p>{item.execution.detail}</p>}
            <dl className="space-y-1 break-all">
              <div><dt>原回执</dt><dd>{item.id}</dd></div>
              <div><dt>发送成员</dt><dd>{item.senderStaffId}</dd></div>
              {item.taskRef && <div><dt>关联任务</dt><dd>{item.taskRef}</dd></div>}
              {item.execution && <><div><dt>原命令</dt><dd>{item.execution.commandId}</dd></div><div><dt>会话 / 轮次</dt><dd>{item.execution.sessionId ?? '无'} / {item.execution.turnId ?? '无'}</dd></div></>}
            </dl>
          </div>
        </SummaryDisclosure>
      </article>)}
      <div className="flex flex-wrap gap-2">{stack.length > 0 && <Button size="sm" onClick={() => { setAfter(stack.at(-1) ?? null); setStack(stack.slice(0, -1)) }}>上一页</Button>}{resource.data.next && <Button size="sm" onClick={() => { if (resource.state !== 'ready') return; setStack([...stack, after]); setAfter(resource.data.next) }}>下一页</Button>}</div>
    </>}
    <IntegrationError message={action.error} />
  </DingTalkDialog>
}

/** Kept mounted when closed, so closing a dialog cannot invent a new send UUID. */
export function PrivateNotifications({ open, api, root, app, data, snapshotIssue, onClose, refresh }: {
  open: boolean
  api: DingTalkApi
  root: string | null
  app: DingApp
  data: Snapshot
  snapshotIssue: DingSnapshotIssue
  onClose(): void
  refresh(): void
}): JSX.Element {
  const action = useIntegrationAction(`ding-private:${app.id}:${app.revision}`)
  const notification = data.notifications.find(item => item.appId === app.id)
  const account = data.accounts.find(item => item.appId === app.id && item.appRevision === app.revision && item.state === 'linked')
  const [title, setTitle] = useState(''), [body, setBody] = useState(''), [preview, setPreview] = useState<DingPreview | null>(null)
  const [previewOwner, setPreviewOwner] = useState<(() => boolean) | null>(null)
  const [receipt, setReceipt] = useState<DingDelivery | null>(null), [receipts, setReceipts] = useState<DingOutput<'deliveries'> | null>(null)
  const delivery = useNotificationSend('private', action)
  const [expiredId, setExpiredId] = useState<string | null>(null)
  const expired = Boolean(preview && delivery.ready && (expiredId === preview.id || Date.now() >= preview.expiresAt))
  useEffect(() => {
    if (!open || !preview || !delivery.ready || expired) return
    const timer = window.setTimeout(() => setExpiredId(preview.id), preview.expiresAt - Date.now())
    return () => window.clearTimeout(timer)
  }, [open, preview, delivery.ready, expired])
  const previewAccount = preview ? data.accounts.find(item => item.id === preview.accountId && item.revision === preview.accountRevision) : undefined
  const previewIdentityCurrent = previewOwner === action.current && action.current() && Boolean(previewAccount && account?.id === previewAccount.id && account.revision === previewAccount.revision)
  const unresolved = receipt ? ['prepared', 'dispatching', 'unknown'].includes(receipt.state) : Boolean(delivery.pending)
  const blocked = action.busy || Boolean(snapshotIssue)
  const appInput = { expectedRoot: root, appId: app.id, revision: app.revision }
  const loadHistory = (after: string | null): void => {
    void action.run(() => api.deliveries({ expectedRoot: root, appId: app.id, after, limit: 30 })).then(result => {
      if (!result) return
      setReceipts(previous => after && previous ? { items: [...previous.items, ...result.items], next: result.next } : result)
      const original = result.items.find(item => item.commandId === delivery.id)
      if (original) setReceipt(original)
    })
  }
  const reconcile = (original: DingDelivery): void => {
    void action.run(() => api.reconcileDelivery({ expectedRoot: root, deliveryId: original.id })).then(result => {
      if (!result || result.id !== original.id || result.commandId !== original.commandId) return
      if (result.commandId === delivery.id) setReceipt(result)
      setReceipts(previous => previous ? { ...previous, items: previous.items.map(item => item.id === result.id ? result : item) } : previous)
    })
  }
  return <DingTalkDialog open={open} busy={action.busy} title="个人私信通知" subtitle={app.name} onClose={() => { if (!action.busy) onClose() }} footer={<Button disabled={action.busy} onClick={onClose}>完成</Button>}>
    <DingSnapshotNotice issue={snapshotIssue} />
    {!account && <p role="status" className="text-my-sm text-my-secondary">未绑定个人账号</p>}
    <DingTalkRow title="个人通知" detail={notification?.state === 'degraded' ? '配置异常' : notification?.state === 'needs-account' ? '未绑定个人账号' : notification?.enabled ? '已启用' : '未启用'}><Button size="sm" disabled={blocked || !account || app.state !== 'credentials-verified'} onClick={() => void action.run(() => api.setNotifications({ ...appInput, expectedRevision: notification?.revision ?? 0, enabled: !notification?.enabled })).then(result => { if (result) refresh() })}>{notification?.enabled ? '停用' : '启用'}</Button></DingTalkRow>
    {notification && <SummaryDisclosure summary="配置详情"><p className="break-words">{notification.detail}</p></SummaryDisclosure>}
    <label className="block space-y-1.5"><span className="my-item-title">标题</span><input className="my-input w-full" maxLength={120} disabled={action.busy || unresolved} value={title} onChange={event => { setTitle(event.target.value); setPreview(null) }} /></label>
    <label className="block space-y-1.5"><span className="my-item-title">通知内容</span><textarea className="my-input min-h-20 w-full" rows={4} maxLength={4000} disabled={action.busy || unresolved} value={body} onChange={event => { setBody(event.target.value); setPreview(null) }} /></label>
    <Button
      size="sm"
      disabled={blocked || unresolved || !notification?.enabled || !account || !title.trim() || !body.trim()}
      onClick={() => {
        if (!account || blocked || unresolved) return
        void action.run(() => api.previewNotification({ ...appInput, accountId: account.id, title, body })).then(result => {
          if (!result) return
          setPreview(result)
          setPreviewOwner(() => action.current)
          setReceipt(null)
          delivery.prepare()
        })
      }}
    >
      预览私信
    </Button>
    {preview && !delivery.rejected && (
      <div className="my-subview-stage space-y-3 rounded-my-base border border-my-line p-3">
        <p className="text-my-xs text-my-secondary">收件人：{previewAccount?.displayName || previewAccount?.staffId || '原身份已变更'}</p>
        <p className="text-my-sm font-medium">{preview.title}</p>
        <p className="whitespace-pre-wrap break-words text-my-sm">{preview.body}</p>
        {expired ? (
          <p role="status" className="my-phase-swap text-my-xs text-my-warning-text">预览已过期，请重新预览。</p>
        ) : (
          <p className="text-my-xs text-my-tertiary tabular-nums">有效期至 {new Date(preview.expiresAt).toLocaleTimeString()}</p>
        )}
        <Button
          variant="primary"
          size="sm"
          disabled={blocked || !delivery.ready || Boolean(receipt) || !notification?.enabled || !previewIdentityCurrent || expired}
          onClick={() => {
            if (blocked || receipt || !notification?.enabled || !previewIdentityCurrent) return
            if (Date.now() >= preview.expiresAt) {
              setExpiredId(preview.id)
              return
            }
            void delivery.send(commandId => api.sendNotification({ expectedRoot: root, commandId, preview })).then(result => {
              if (result) setReceipt(result)
            })
          }}
        >
          确认发送
        </Button>
      </div>
    )}
    <DingDeliveryResult state={receipt?.state ?? delivery.pending}>
      {receipt && <>
        <Button size="sm" disabled={action.busy} onClick={() => reconcile(receipt)}>核实原回执</Button>
        <SummaryDisclosure summary="投递详情">
          <div className="space-y-1 break-words">
            <p>{receipt.detail}</p>
            <p className="break-all">{receipt.commandId}</p>
          </div>
        </SummaryDisclosure>
      </>}
    </DingDeliveryResult>
    <div className="space-y-3 border-t border-my-line pt-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-my-sm font-medium">发送历史</h3>
        <Button size="sm" disabled={action.busy} onClick={() => loadHistory(null)}>读取记录</Button>
      </div>
      {receipts && <>
        {receipts.items.length === 0 && <p className="text-my-xs text-my-tertiary">暂无发送记录</p>}
        {receipts.items.map(item => (
          <div key={item.id} className="space-y-2 border-t border-my-line pt-3">
            <DingTalkRow title={<IntegrationJobStatus state={item.state} />} detail={new Date(item.createdAt).toLocaleString()}>
              <Button size="sm" disabled={action.busy} onClick={() => reconcile(item)}>核实原回执</Button>
            </DingTalkRow>
            <SummaryDisclosure summary="结果详情">
              <div className="space-y-1 break-words">
                <p>{item.detail}</p>
                <p className="break-all">{item.commandId}</p>
              </div>
            </SummaryDisclosure>
          </div>
        ))}
        {receipts.next && <Button size="sm" disabled={action.busy} onClick={() => loadHistory(receipts.next)}>更多记录</Button>}
      </>}
    </div>
    <IntegrationError message={action.error} />
  </DingTalkDialog>
}

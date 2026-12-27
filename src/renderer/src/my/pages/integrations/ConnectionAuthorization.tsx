import { AlertCircle, Check, ExternalLink, LoaderCircle, Minus } from 'lucide-react'
import { useId, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { Button, CopyMorphIcon, Segmented, ShimmerText, SummaryDisclosure } from '@/my/ui'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import {
  JIRA_CLOUD_OAUTH_SCOPES,
  JIRA_OAUTH_REDIRECT_URI,
  connectionAuthentication,
  type AuthenticationMethod,
  type IntegrationConnection,
  type ProviderManifest
} from '@shared/integrations'
import { IntegrationError } from './IntegrationSections'
import { useDelayedLoading } from './connect/helpers'
import { useConnectionBinding } from './useConnectionBinding'

function supportsAuthorization(): boolean {
  return hasIpc && typeof api.integrations?.authorize === 'function' && typeof api.integrations?.cancelAuthorization === 'function'
}

export function OAuthSetup({
  provider,
  method,
  baseUrl,
  isJiraCloud = false,
  redirectUri,
  teamRelayRedirectUri,
  onSelectRedirectUri,
  compact = false,
  disabled = false
}: {
  provider: ProviderManifest
  method: AuthenticationMethod
  baseUrl: string
  isJiraCloud?: boolean
  redirectUri?: string
  teamRelayRedirectUri?: string
  onSelectRedirectUri?: (uri: string) => void
  compact?: boolean
  disabled?: boolean
}): JSX.Element | null {
  const id = useId()
  const [switchedCallback, setSwitchedCallback] = useState(false)
  const oauth = method.oauth
  const jira = provider.id === 'jira'
  const callback = oauth ? (jira ? redirectUri?.trim() || JIRA_OAUTH_REDIRECT_URI : oauth.redirectUri) : ''
  const copy = useCopyFeedback(callback)
  if (!oauth) return null

  let httpBase = false
  try {
    const base = new URL(baseUrl.trim())
    if (['http:', 'https:'].includes(base.protocol) && !base.username && !base.password && !base.search && !base.hash) {
      httpBase = base.protocol === 'http:'
    }
  } catch { /* Instance address is validated by native save. */ }

  const httpCallback = callback.startsWith('http:')
  const isRelay = jira && callback !== JIRA_OAUTH_REDIRECT_URI
  const hasRelayChoice = Boolean(!compact && jira && teamRelayRedirectUri && onSelectRedirectUri)
  const isCustomRelay = Boolean(isRelay && (!teamRelayRedirectUri || callback !== teamRelayRedirectUri))
  const scopes = jira && isJiraCloud ? JIRA_CLOUD_OAUTH_SCOPES : oauth.scopes

  if (compact) return null

  const chooseCallback = (nextUri: string): void => {
    if (!onSelectRedirectUri || nextUri === callback) return
    onSelectRedirectUri(nextUri)
    setSwitchedCallback(true)
  }

  return (
    <div className="space-y-2.5">
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={`${id}-callback`} className="my-item-title block">回调地址</label>
          {hasRelayChoice ? (
            <Segmented size="sm" value={isRelay ? 'relay' : 'local'} ariaLabel="回调方式">
              <button
                type="button"
                className="my-segment my-segment-label whitespace-nowrap"
                aria-pressed={isRelay}
                disabled={disabled}
                onClick={() => chooseCallback(teamRelayRedirectUri!)}
              >
                团队 HTTPS
              </button>
              <button
                type="button"
                className="my-segment my-segment-label whitespace-nowrap"
                aria-pressed={!isRelay}
                disabled={disabled}
                onClick={() => chooseCallback(JIRA_OAUTH_REDIRECT_URI)}
              >
                本机回调
              </button>
            </Segmented>
          ) : isCustomRelay && onSelectRedirectUri ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => chooseCallback(JIRA_OAUTH_REDIRECT_URI)}
            >
              改用本机回调
            </Button>
          ) : null}
        </div>
        {!compact && (
          <div className="flex items-center gap-1.5">
            <input
              id={`${id}-callback`}
              className="my-input min-w-0 flex-1 font-mono text-my-xs"
              readOnly
              value={callback}
              spellCheck={false}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="复制回调地址"
              disabled={!hasIpc || copy.status === 'copying'}
              onClick={() => void copy.copy(callback)}
            >
              <CopyMorphIcon copied={copy.status === 'copied'} error={copy.status === 'error'} size={14} />
            </Button>
          </div>
        )}
        {copy.status === 'error' && <p role="alert" className="text-my-xs text-my-danger-text">复制失败，请手动选中复制。</p>}
        {switchedCallback && !hasRelayChoice && !isRelay && (
          <p role="status" className="text-my-xs text-my-warning-text">切换后需同步更新回调地址并重新授权。</p>
        )}
      </div>

      {!compact && (
        <div className="flex flex-wrap items-center gap-1.5 text-my-xs text-my-tertiary">
          <span>权限</span>
          {scopes.map((scope) => (
            <span key={scope} className="integration-meta-chip is-mono">{scope}</span>
          ))}
          {!jira && <span className="integration-meta-chip">Public / 非保密</span>}
        </div>
      )}

      {!compact && jira && !isJiraCloud && (httpBase || httpCallback) && (
        <SummaryDisclosure summary="HTTP 系统属性" className="text-my-xs text-my-tertiary">
          <div className="space-y-1.5 font-mono text-my-2xs text-my-secondary">
            {httpBase && <code className="block select-text break-all">atlassian.oauth2.provider.skip.base.url.https.requirement=true</code>}
            {httpCallback && <code className="block select-text break-all">atlassian.oauth2.provider.skip.redirect.url.https.requirement=true</code>}
          </div>
        </SummaryDisclosure>
      )}
    </div>
  )
}

export function ConnectionAuthorization({ provider, connection, connections, available, onSaved }: {
  provider: ProviderManifest
  connection: IntegrationConnection
  connections?: readonly IntegrationConnection[]
  available: boolean
  onSaved: () => Promise<void>
}): JSX.Element | null {
  const supported = available && supportsAuthorization()
  const binding = useConnectionBinding({ provider, connection, connections, authorizationAvailable: supported, followChanges: true })
  const method = connectionAuthentication(provider, connection.config)
  const { state, busy } = binding
  const showSpinner = useDelayedLoading(busy)
  if (connection.legacy || !method?.oauth) return null

  const value = binding.saved ?? connection
  const granted = value.check === 'authenticated' && value.hasSecrets.includes('oauthTokens')
  const uncertain = state.phase === 'uncertain' || state.phase === 'stale'
  const status = {
    authorizing: '等待浏览器完成授权…',
    cancelling: '正在取消授权…',
    refreshing: '正在刷新连接…',
    uncertain: '授权结果待核实',
    stale: '连接已变化',
    saving: '正在保存配置…',
    verifying: '正在验证连接…',
    idle: granted ? value.detail || '已授权' : '尚未授权',
    complete: granted ? value.detail || '已授权' : '尚未授权'
  }[state.phase]
  const refreshFailed = state.phase === 'complete' && Boolean(state.error)

  return (
    <section className="space-y-3 border-t border-my-line pt-3">
      {!supported && <p role="status" className="my-item-description">浏览器授权不可用，请重启应用。</p>}
      <p role="status" aria-live="polite" aria-atomic="true" className="flex items-center gap-2 break-words text-my-xs text-my-secondary">
        <span className="inline-grid h-3.5 w-3.5 shrink-0 place-items-center" aria-hidden="true">
          {busy ? (
            showSpinner && <LoaderCircle size={13} className="animate-spin motion-reduce:animate-none" />
          ) : uncertain ? (
            <AlertCircle size={13} className="text-my-warning-text" />
          ) : granted ? (
            <Check size={13} className="my-check-draw text-my-success-text" />
          ) : <Minus size={13} />}
        </span>
        <span key={state.phase} className="my-phase-swap min-w-0">
          <ShimmerText active={showSpinner && state.phase !== 'authorizing'}>{status}</ShimmerText>
        </span>
      </p>
      <div className="flex flex-wrap gap-2">
        {refreshFailed ? (
          <Button size="sm" variant="outline" onClick={() => void binding.refresh(onSaved)}>刷新连接</Button>
        ) : state.phase === 'uncertain' ? (
          <Button size="sm" variant="outline" onClick={() => void binding.reconcile(onSaved)}>读取并核实</Button>
        ) : (
          <Button
            size="sm"
            variant={granted ? 'outline' : 'soft'}
            disabled={!supported || !connection.enabled || busy || state.phase === 'stale'}
            onClick={() => void binding.run('authorize', undefined, onSaved)}
          >
            <span className="min-w-[4em]">{state.error && !busy ? '重试授权' : granted ? '重新授权' : '浏览器授权'}</span>
            <ExternalLink size={12} aria-hidden="true" />
          </Button>
        )}
        {(state.phase === 'authorizing' || state.phase === 'cancelling') && (
          <Button size="sm" variant="ghost" disabled={state.phase === 'cancelling'} onClick={() => void binding.cancel()}>
            {state.phase === 'cancelling' ? '取消中…' : '取消'}
          </Button>
        )}
      </div>
      {state.phase === 'uncertain' && state.candidates?.map((item) => (
        <Button key={item.id} size="sm" variant="outline" onClick={() => binding.resume(item)}>
          继续使用 {item.name}
        </Button>
      ))}
      <IntegrationError message={state.error || null} />
    </section>
  )
}

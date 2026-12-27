import { ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { teamAuthOptionsSchema, teamLocalAuthReplySchema } from '@shared/team-auth'
import { teamAuthFailure } from '@shared/team-auth-feedback'
import { ApiError, request } from './client'
import { type TeamSession } from './contracts'
import { useQuery } from './hooks'
import { Button, DisclosureGrid, LazyStage, Segmented } from '@workspace/controls/ui'
import { ErrorLine, Notice } from './ui'

export function SignIn({ onSignedIn, onOidcLogin }: { onSignedIn: (session: TeamSession, returnTo: string) => void; onOidcLogin: () => void }) {
  const [register, setRegister] = useState(false)
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const options = useQuery('auth-options', (signal) => request('/api/auth/options', teamAuthOptionsSchema, { signal, notifyDenied: false }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const unavailable = busy || options.loading || !options.value || Boolean(options.error)
  const changeMode = (next: boolean): void => {
    if (next === register || busy) return
    setRegister(next)
    setError('')
    setPassword('')
    options.refresh()
  }
  const localFailure = (reason: unknown): string => {
    if (reason instanceof ApiError) {
      const shared = teamAuthFailure(reason.code, register, reason.uncertain)
      if (shared?.message) return shared.message
      const localMessages: Record<string, string> = {
        CSRF_REJECTED: '登录状态已过期，请重新读取登录方式后再试。',
        STORE_UNAVAILABLE: '团队数据暂时不可用，请稍后重试。',
        INVALID_RESPONSE: '团队响应无法核对，请重新读取登录方式后再试。'
      }
      if (localMessages[reason.code]) return localMessages[reason.code]
      if (reason.message) return reason.message
    }
    return register ? '注册结果尚未确认，请用同一用户名登录核对。' : '登录失败，请重试。'
  }
  const submit = async (): Promise<void> => {
    if (unavailable || !options.value || register && !options.value.selfRegistration) return
    setBusy(true); setError('')
    try {
      const result = await request(`/auth/local/${register ? 'register' : 'login'}`, teamLocalAuthReplySchema, { body: { username, password, returnTo: location.pathname + location.search + location.hash, ...(register ? { displayName } : {}) }, csrfToken: options.value.csrfToken, notifyDenied: false })
      setPassword(''); onSignedIn(result.session, result.returnTo)
    } catch (reason) {
      setError(localFailure(reason))
      if (reason instanceof ApiError && reason.status === 403) options.refresh()
    } finally { setBusy(false) }
  }
  return (
    <LazyStage loading={options.loading && !options.value} label="正在读取登录方式" variant="page" layout="flow" animateOnlyAfterLoad>
      <div className="team-sign-in">
        {(options.value?.selfRegistration || register) && (
          <Segmented value={register ? 'register' : 'login'} ariaLabel="账号操作">
            <button type="button" className="my-segment my-segment-label" aria-pressed={!register}
              disabled={busy} onClick={() => changeMode(false)}>登录</button>
            <button type="button" className="my-segment my-segment-label" aria-pressed={register}
              disabled={busy || !options.value?.selfRegistration} onClick={() => changeMode(true)}>创建独立账号</button>
          </Segmented>
        )}
        <form aria-label={register ? '注册独立账号' : '登录独立账号'}
          onSubmit={(event) => { event.preventDefault(); void submit() }}>
          <fieldset disabled={unavailable}>
            <div>
              <label>用户名
                <input className="my-input" aria-label="账号用户名" value={username} autoComplete="username" required
                  minLength={3} maxLength={64} pattern={'[A-Za-z0-9][A-Za-z0-9._\\-]*'} onChange={(event) => setUsername(event.target.value)} />
              </label>
              <DisclosureGrid open={register} mode="flow">
                <label className="team-form-reveal">显示名称
                  <input className="my-input" aria-label="账号显示名称" value={displayName} autoComplete="nickname"
                    disabled={!register} required={register} maxLength={200} onChange={(event) => setDisplayName(event.target.value)} />
                </label>
              </DisclosureGrid>
            </div>
            <label>密码
              <input className="my-input" aria-label="账号密码" type="password" value={password}
                autoComplete={register ? 'new-password' : 'current-password'} required minLength={1} maxLength={256}
                onChange={(event) => setPassword(event.target.value)} />
            </label>
          </fieldset>
          <ErrorLine>{error || options.error}</ErrorLine>
          <Button type="submit" variant="primary" aria-busy={busy || options.loading}
            disabled={unavailable || register && !options.value?.selfRegistration}>
            {busy ? '正在核对…' : register ? '注册并登录' : '登录'}
          </Button>
        </form>
        {options.value?.oidcLogin && <Button variant="outline" disabled={unavailable} onClick={onOidcLogin}>
          <ShieldCheck size={17} />{options.value.oidcLabel}
        </Button>}
        {options.value && !options.value.selfRegistration && <Notice>自助注册未开放</Notice>}
        {options.error && <Button variant="outline" disabled={options.loading} onClick={options.refresh}>重新读取登录方式</Button>}
      </div>
    </LazyStage>
  )
}

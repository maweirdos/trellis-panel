import { ExternalLink } from 'lucide-react'
import { useEffect, useRef, type JSX, type ReactNode } from 'react'
import { api } from '@/api'
import { Select } from '@/components/Select'
import { Button, Checkbox } from '@/my/ui'
import { isSharedBranch, type GitWorkspaceSnapshot } from '@shared/git-workspace'
import { Spinner } from './GitParts'
import type { RouteForm, WorkspaceRouteActions, WorkspaceRouteEntry } from './workspaceRouteStore'

type FormOf<K extends RouteForm['kind']> = Extract<RouteForm, { kind: K }>

/** 就地填写，完成或取消后收回原处。 */
function RouteFormShell({ entry, submitLabel, ready, extra, onSubmit, onCancel, children }: {
  readonly entry: WorkspaceRouteEntry
  readonly submitLabel: string
  readonly ready: boolean
  readonly extra?: ReactNode
  readonly onSubmit: () => void
  readonly onCancel?: () => void
  readonly children: ReactNode
}): JSX.Element {
  const working = entry.busy === 'create-pr' || entry.busy === 'push'
  const formRef = useRef<HTMLFormElement | null>(null)
  useEffect(() => {
    const form = formRef.current
    form?.querySelector<HTMLElement>('input, textarea')?.focus({ preventScroll: true })
    form?.scrollIntoView({ block: 'nearest' })
  }, [])
  return (
    <form
      ref={formRef}
      className="cwr-form"
      onSubmit={event => { event.preventDefault(); if (ready && entry.busy === null) onSubmit() }}
      onKeyDown={event => {
        if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.currentTarget.requestSubmit()
      }}
    >
      {children}
      {entry.error && <p role="alert" className="m-0 text-my-xs text-my-danger-text">{entry.error}</p>}
      <div className="cwr-form-foot">
        {extra}
        <span className="cwr-spacer" />
        {onCancel && <Button size="sm" variant="ghost" type="button" disabled={working} onClick={onCancel}>取消</Button>}
        <Button size="sm" variant="primary" type="submit" disabled={!ready || entry.busy !== null}>
          {working && <Spinner />}
          <span>{submitLabel}</span>
        </Button>
      </div>
    </form>
  )
}

export function RoutePullForm({ form, entry, actions, snapshot, submitLabel, comparePage }: {
  readonly form: FormOf<'create-pr'>
  readonly entry: WorkspaceRouteEntry
  readonly actions: WorkspaceRouteActions
  readonly snapshot: GitWorkspaceSnapshot
  readonly submitLabel: string
  /** The host's own page, for when this computer has no account there. */
  readonly comparePage: string | null
}): JSX.Element {
  const disabled = entry.busy !== null
  const targets = [...new Set([form.target, ...snapshot.branches.filter(branch => !branch.current).map(branch => branch.name)])].filter(Boolean)
  return (
    <RouteFormShell
      entry={entry}
      submitLabel={submitLabel}
      extra={comparePage && entry.route?.published && (
        <Button size="sm" variant="ghost" type="button" onClick={() => void api.openExternal?.(comparePage)}><ExternalLink size={12} aria-hidden="true" /><span>在浏览器中创建</span></Button>
      )}
      ready={Boolean(form.title.trim() && form.target)}
      onSubmit={() => void actions.createPull({ title: form.title.trim(), target: form.target, description: form.description.trim() }).then(ok => { if (ok) actions.closeForm() })}
    >
      <div className="cwr-form-route">
        <span aria-hidden="true">合入</span>
        <Select ariaLabel="目标分支" size="sm" className="min-w-0 flex-1" value={form.target} options={targets} disabled={disabled} onChange={target => actions.editForm({ ...form, target })} />
      </div>
      <input className="my-input" aria-label="标题" placeholder="标题" maxLength={250} value={form.title} disabled={disabled} onChange={event => actions.editForm({ ...form, title: event.target.value })} />
      <textarea
        className="my-input my-scrollbar resize-none"
        aria-label="说明"
        placeholder="说明"
        rows={Math.min(8, Math.max(3, form.description.split('\n').length))}
        maxLength={16_000}
        value={form.description}
        disabled={disabled}
        onChange={event => actions.editForm({ ...form, description: event.target.value })}
      />
    </RouteFormShell>
  )
}

export function RoutePushForm({ form, entry, actions, snapshot }: {
  readonly form: FormOf<'push'>
  readonly entry: WorkspaceRouteEntry
  readonly actions: WorkspaceRouteActions
  readonly snapshot: GitWorkspaceSnapshot
}): JSX.Element {
  const disabled = entry.busy !== null
  const shared = isSharedBranch(form.remoteBranch.trim())
  const tracked = Boolean(snapshot.branches.find(branch => branch.current)?.upstream)
  return (
    <RouteFormShell
      entry={entry}
      submitLabel={shared ? '推送到共用分支' : '推送'}
      ready={Boolean(form.remote && form.remoteBranch.trim())}
      onCancel={actions.closeForm}
      onSubmit={() => void actions.push({ remote: form.remote, remoteBranch: form.remoteBranch.trim(), setUpstream: form.setUpstream, shared }).then(ok => { if (ok) actions.closeForm() })}
    >
      <div className="cwr-form-route">
        {snapshot.remotes.length > 1
          ? <Select ariaLabel="远端" size="sm" value={form.remote} options={snapshot.remotes.map(remote => remote.name)} disabled={disabled} onChange={remote => actions.editForm({ ...form, remote })} />
          : <span className="font-mono">{form.remote}</span>}
        <span aria-hidden="true">/</span>
        <input className="my-input min-w-0 flex-1" aria-label="远端分支" value={form.remoteBranch} disabled={disabled} onChange={event => actions.editForm({ ...form, remoteBranch: event.target.value })} />
      </div>
      {!tracked && (
        <label className="flex items-center gap-2 text-my-xs text-my-secondary">
          <Checkbox checked={form.setUpstream} disabled={disabled} onChange={setUpstream => actions.editForm({ ...form, setUpstream })} />
          <span>以后都推到这里</span>
        </label>
      )}
    </RouteFormShell>
  )
}

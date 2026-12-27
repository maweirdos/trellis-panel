import { useState, type JSX } from 'react'
import { Button, Checkbox, Modal } from '@/my/ui'
import { Spinner } from './GitParts'
import type { WorkspaceRouteActions, WorkspaceRouteEntry } from './workspaceRouteStore'

/** Names a new branch from where the current one stands. */
export function GitNewBranch({ open, entry, actions, onClose }: {
  readonly open: boolean
  readonly entry: WorkspaceRouteEntry
  readonly actions: WorkspaceRouteActions
  readonly onClose: () => void
}): JSX.Element {
  const [name, setName] = useState('')
  const [switchAfter, setSwitchAfter] = useState(true)
  const idle = entry.busy === null
  const close = (): void => { onClose(); setName(''); setSwitchAfter(true); actions.dismissError() }
  return (
    <Modal open={open} onClose={close} placement="center" width={440} ariaLabel="新建分支">
      <form className="cwr-branch-form" onSubmit={event => { event.preventDefault(); if (name.trim() && idle) void actions.createBranch(name.trim(), switchAfter).then(ok => { if (ok) close() }) }}>
        <h2 className="my-item-title text-my-md">新建分支</h2>
        <input className="my-input" aria-label="分支名称" autoFocus value={name} disabled={!idle} placeholder="feature/..." onChange={event => setName(event.target.value)} />
        <label className="flex items-center gap-2 text-my-xs text-my-secondary"><Checkbox checked={switchAfter} disabled={!idle} onChange={setSwitchAfter} /><span>创建后切换</span></label>
        {entry.error && <p role="alert" className="m-0 text-my-xs text-my-danger-text">{entry.error}</p>}
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" type="button" onClick={close}>取消</Button>
          <Button size="sm" variant="primary" type="submit" disabled={!name.trim() || !idle}>{entry.busy === 'branch-create' && <Spinner />}<span>创建</span></Button>
        </div>
      </form>
    </Modal>
  )
}

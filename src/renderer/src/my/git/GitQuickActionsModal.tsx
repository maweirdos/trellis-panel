import { Loader2, X } from 'lucide-react'
import { useEffect, useMemo, useState, type JSX } from 'react'
import { api } from '@/api'
import { Select } from '@/components/Select'
import { Button, Checkbox, LazyStage, Modal, useRetainedValue } from '@/my/ui'
import type { GitWorkspaceMutationResult, GitWorkspaceSnapshot } from '@shared/git-workspace'
import { fetchWorkspaceStatusDedup, getCachedWorkspaceStatus, invalidateRepoCache, setCachedWorkspaceStatus } from './git-cache'

export type GitQuickDialogKind =
  | { kind: 'create-branch' }
  | { kind: 'switch-branch'; branchName: string }
  | { kind: 'push' }
  | { kind: 'update-project' }

function pushDefaults(snapshot: GitWorkspaceSnapshot | null): { remote: string; branch: string; hasUpstream: boolean } {
  const upstream = snapshot?.branches.find((b) => b.current)?.upstream
  const tracked = upstream
    ? snapshot?.remotes.filter((r) => upstream.startsWith(`${r.name}/`)).sort((a, b) => b.name.length - a.name.length)[0]
    : undefined
  return {
    remote: tracked?.name ?? snapshot?.remotes[0]?.name ?? '',
    branch: tracked && upstream ? upstream.slice(tracked.name.length + 1) : snapshot?.branch ?? '',
    hasUpstream: Boolean(upstream)
  }
}

export interface GitQuickActionsModalProps {
  root: string | null
  dialog: GitQuickDialogKind | null
  onClose: () => void
  onCompleted: (snapshot: GitWorkspaceSnapshot, message: string) => void
}

/**
 * Shared confirmation & form modal for quick Git branch/sync actions (Update / Push / Create Branch / Switch Branch).
 * Works seamlessly from both History and Workspace tabs by loading the active repo snapshot on demand.
 */
export function GitQuickActionsModal({
  root,
  dialog,
  onClose,
  onCompleted
}: GitQuickActionsModalProps): JSX.Element | null {
  const [snapshot, setSnapshot] = useState<GitWorkspaceSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [retry, setRetry] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [branchName, setBranchName] = useState('')
  const [switchAfter, setSwitchAfter] = useState(false)
  const [remote, setRemote] = useState('')
  const [remoteBranch, setRemoteBranch] = useState('')
  const [setUpstream, setSetUpstream] = useState(false)

  useEffect(() => {
    if (!dialog || !root) {
      setSnapshot(null)
      setError(null)
      setLoading(false)
      return
    }
    let active = true
    const cached = getCachedWorkspaceStatus(root)
    setSnapshot(cached)
    if (cached) {
      const defaults = pushDefaults(cached)
      setBranchName('')
      setSwitchAfter(Boolean(cached.clean && cached.head))
      setRemote(defaults.remote)
      setRemoteBranch(defaults.branch)
      setSetUpstream(!defaults.hasUpstream)
    }
    setLoading(true)
    setError(null)
    void fetchWorkspaceStatusDedup(root)
      .then((res) => {
        if (!active) return
        if (res.ok === false) {
          setError(res.error)
          setSnapshot(null)
        } else {
          setSnapshot(res.snapshot)
          const defaults = pushDefaults(res.snapshot)
          setSwitchAfter(Boolean(res.snapshot.clean && res.snapshot.head))
          setRemote(defaults.remote)
          setRemoteBranch(defaults.branch)
          setSetUpstream(!defaults.hasUpstream)
        }
      })
      .catch((cause) => {
        if (!active) return
        setSnapshot(null)
        setError(cause instanceof Error ? cause.message : '读取仓库状态失败')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [dialog, root, retry])

  const branchLabel = useMemo(() => {
    if (!snapshot) return ''
    if (snapshot.detached) return `分离 HEAD · ${snapshot.head?.slice(0, 7) ?? ''}`
    return snapshot.branch ?? '尚无分支'
  }, [snapshot])

  const submit = async (): Promise<void> => {
    if (!root || !snapshot || !dialog || busy) return
    setBusy(true)
    setError(null)
    try {
      let res: GitWorkspaceMutationResult
      if (dialog.kind === 'create-branch') {
        res = await api.gitWorkspace.createBranch({
          expectedRoot: root,
          revision: snapshot.revision,
          confirm: true,
          name: branchName.trim(),
          switchAfter
        })
      } else if (dialog.kind === 'switch-branch') {
        res = await api.gitWorkspace.switchBranch({
          expectedRoot: root,
          revision: snapshot.revision,
          confirm: true,
          name: dialog.branchName
        })
      } else if (dialog.kind === 'push') {
        res = await api.gitWorkspace.push({
          expectedRoot: root,
          revision: snapshot.revision,
          confirm: true,
          remote,
          branch: snapshot.branch ?? '',
          remoteBranch: remoteBranch.trim(),
          setUpstream
        })
      } else {
        res = await api.gitWorkspace.pull({
          expectedRoot: root,
          revision: snapshot.revision,
          confirm: true,
          ...(remote ? { remote } : {}),
          ...(remoteBranch.trim() ? { branch: remoteBranch.trim() } : {})
        })
      }

      if (res.ok === true) {
        invalidateRepoCache(root)
        setCachedWorkspaceStatus(root, res.snapshot)
        onCompleted(res.snapshot, res.message)
        onClose()
      } else {
        setError(res.error)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作执行失败')
    } finally {
      setBusy(false)
    }
  }

  const shown = useRetainedValue(dialog)
  const title =
    shown?.kind === 'create-branch'
      ? '新建分支'
      : shown?.kind === 'switch-branch'
        ? '切换本地分支'
        : shown?.kind === 'push'
          ? '推送分支'
          : '更新项目（快进拉取）'

  const canSubmit = Boolean(
    snapshot &&
      !busy &&
      !loading &&
      !snapshot.conflicts &&
      !snapshot.operation &&
      (dialog?.kind === 'create-branch'
        ? Boolean(branchName.trim() && snapshot.head)
        : dialog?.kind === 'switch-branch'
          ? snapshot.clean
          : dialog?.kind === 'push'
            ? Boolean(remote && remoteBranch.trim() && snapshot.branch && snapshot.head)
            : Boolean(snapshot.clean && snapshot.branch && snapshot.head && snapshot.remotes.length > 0))
  )

  const form = useRetainedValue(
    dialog && (
      <div className="my-git-workspace-form my-scrollbar">
        <header className="flex items-center gap-3">
          <h2 className="min-w-0 flex-1 text-my-md font-medium text-my-primary">{title}</h2>
          <button type="button" className="my-icon-control" aria-label="关闭弹窗" disabled={busy} onClick={onClose}>
            <X size={15} />
          </button>
        </header>

        {error && (
          <div className="my-git-notice flex items-center gap-2 text-my-danger-text" role="alert">
            <span className="min-w-0 flex-1">{error}</span>
            {!snapshot && (
              <Button variant="ghost" size="sm" onClick={() => setRetry((value) => value + 1)}>重试</Button>
            )}
          </div>
        )}

        <LazyStage
          layout="flow"
          variant="page"
          animateOnlyAfterLoad
          label="核对仓库状态"
          loading={!snapshot && !error}
          contentClassName="gap-4"
        >
          {snapshot && (
            <>
              {snapshot.conflicts && (
                <p role="alert" className="text-my-xs text-my-warning-text">当前存在合并冲突，请先处理冲突后再执行此操作。</p>
              )}
              {snapshot.operation && (
                <p role="alert" className="text-my-xs text-my-warning-text">仓库正处于 {snapshot.operation} 流程中，已暂停分支与同步写操作。</p>
              )}

              {dialog.kind === 'create-branch' && (
                <>
                  <label className="my-git-workspace-field">
                    <span>新分支名称</span>
                    <input
                      className="my-input"
                      autoFocus
                      value={branchName}
                      onChange={(e) => setBranchName(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && canSubmit) void submit() }}
                      disabled={busy}
                    />
                  </label>
                  <p className="text-my-xs text-my-tertiary">
                    {branchLabel} · <span className="font-mono text-my-secondary">{snapshot.head?.slice(0, 8) ?? '无提交'}</span>
                  </p>
                  <label className="flex items-center gap-2 text-my-xs text-my-secondary">
                    <Checkbox checked={switchAfter} onChange={setSwitchAfter} disabled={!snapshot.clean || busy} />
                    创建后立即切换到新分支
                  </label>
                  {!snapshot.clean && (
                    <p className="text-my-xs text-my-tertiary">工作区存在未提交更改，暂不支持创建后立即切换。</p>
                  )}
                </>
              )}

              {dialog.kind === 'switch-branch' && (
                <>
                  <p className="text-my-sm text-my-primary">
                    切换本地工作分支到 <strong className="font-mono">{dialog.branchName}</strong>？
                  </p>
                  <p className="text-my-xs text-my-secondary">当前分支：{branchLabel}</p>
                  {!snapshot.clean && (
                    <p role="alert" className="text-my-xs text-my-warning-text">工作区存在未提交更改，请先暂存提交后再切换分支。</p>
                  )}
                </>
              )}

              {dialog.kind === 'push' && (
                <>
                  <p className="text-my-xs text-my-secondary">
                    本地分支：<span className="font-mono text-my-primary">{snapshot.branch ?? '分离 HEAD'}</span>
                  </p>
                  {snapshot.remotes.length === 0 ? (
                    <p role="alert" className="text-my-xs text-my-warning-text">当前仓库尚未配置远端地址。</p>
                  ) : (
                    <>
                      <label className="my-git-workspace-field">
                        <span>远端仓库</span>
                        <Select
                          ariaLabel="推送远端"
                          value={remote}
                          onChange={setRemote}
                          options={snapshot.remotes.map((r) => ({ value: r.name, label: r.name }))}
                          className="w-full"
                          disabled={busy}
                        />
                      </label>
                      <label className="my-git-workspace-field">
                        <span>目标分支</span>
                        <input
                          className="my-input"
                          value={remoteBranch}
                          onChange={(e) => setRemoteBranch(e.target.value)}
                          disabled={busy}
                        />
                      </label>
                      <label className="flex items-center gap-2 text-my-xs text-my-secondary">
                        <Checkbox checked={setUpstream} onChange={setSetUpstream} disabled={busy} />
                        设为当前分支的追踪上游
                      </label>
                    </>
                  )}
                </>
              )}

              {dialog.kind === 'update-project' && (
                <>
                  <p className="text-my-xs text-my-secondary">
                    本地分支：<span className="font-mono text-my-primary">{branchLabel}</span>
                  </p>
                  {snapshot.remotes.length === 0 ? (
                    <p role="alert" className="text-my-xs text-my-warning-text">当前仓库尚未配置远端地址。</p>
                  ) : (
                    <>
                      <label className="my-git-workspace-field">
                        <span>拉取远端</span>
                        <Select
                          ariaLabel="拉取远端"
                          value={remote}
                          onChange={setRemote}
                          options={snapshot.remotes.map((r) => ({ value: r.name, label: r.name }))}
                          className="w-full"
                          disabled={busy}
                        />
                      </label>
                      <label className="my-git-workspace-field">
                        <span>远端分支</span>
                        <input
                          className="my-input"
                          value={remoteBranch}
                          onChange={(e) => setRemoteBranch(e.target.value)}
                          disabled={busy}
                        />
                      </label>
                      {!snapshot.clean && (
                        <p role="alert" className="text-my-xs text-my-warning-text">工作区存在未提交更改，请先提交或清理后再更新项目。</p>
                      )}
                    </>
                  )}
                </>
              )}
            </>
          )}
        </LazyStage>

        <footer className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>取消</Button>
          <Button variant="primary" size="sm" disabled={!canSubmit} onClick={() => void submit()}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : null}
            {dialog.kind === 'update-project' ? '开始更新' : dialog.kind === 'push' ? '确认推送' : '确认'}
          </Button>
        </footer>
      </div>
    )
  )

  return (
    <Modal open={Boolean(dialog)} placement="center" onClose={() => { if (!busy) onClose() }} ariaLabel={title}>
      {form}
    </Modal>
  )
}

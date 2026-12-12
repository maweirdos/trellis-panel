import { useRef, useState, type JSX } from 'react'
import { FolderGit2, GitBranch, LoaderCircle, Terminal } from 'lucide-react'
import { api } from '../api'
import { ApplicationPanel } from '../applications/ApplicationPanel'
import { GitBranchControl } from '../git-workspace/GitBranchControl'
import { projectNameFromPath, projectRootKey } from '../my/navigation'
import { Dropdown, Tooltip } from '../my/ui'
import { useApp } from '../store'
import { useInteractionGuard } from '../utils/interaction-scope'
import { conversationError } from './conversation-error'

function TerminalAction({ root, threadId }: { root: string; threadId: string }): JSX.Element {
  const canInteract = useInteractionGuard()
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  function reportFailure(body: string): void {
    if (canInteract()) useApp.getState().pushToast({ kind: 'warn', title: '未能打开终端', body })
  }
  async function openTerminal(): Promise<void> {
    if (pending.current || !canInteract()) return
    pending.current = true
    setBusy(true)
    try {
      const result = await api.conversationProjectWorkbench({ cwd: root, threadId, action: { kind: 'terminal.open' } })
      if (!result.ok) reportFailure(result.error)
    } catch (error) {
      reportFailure(conversationError(error))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  return (
    <Tooltip label="在会话目录打开终端" side="bottom">
      <button type="button" aria-label="打开终端" className="my-icon-control" disabled={busy} aria-busy={busy}
        onClick={() => void openTerminal()}>
        {busy ? <LoaderCircle size={15} className="animate-spin motion-reduce:animate-none" /> : <Terminal size={15} />}
      </button>
    </Tooltip>
  )
}

export function ConversationEngineeringActions({ root, worktreePath, terminalThreadId }: {
  root: string
  worktreePath?: string | null
  terminalThreadId?: string
}): JSX.Element {
  const appRoot = useApp(state => state.snapshot?.meta.root)
  const directory = worktreePath || root
  const isolated = projectRootKey(directory) !== projectRootKey(root)
  const current = !isolated && projectRootKey(appRoot) === projectRootKey(root)
  return <div className="conversation-engineering-actions">
    {current ? <><GitBranchControl root={root} /><ApplicationPanel root={root} /></> :
      <Dropdown align="right" width={320} trigger={({ open, toggle }) =>
        <button type="button" className="my-control my-control-ghost min-w-0 gap-1 text-my-xs"
          aria-expanded={open} aria-label="查看会话工程目录" onClick={toggle}>
          {isolated ? <GitBranch size={14} /> : <FolderGit2 size={14} />}
          <span className="truncate">{isolated ? '隔离目录' : '其他项目'}</span>
        </button>}>
        {() => <div className="grid gap-2 p-3 [overflow-wrap:anywhere]">
          <strong className="my-item-title">{projectNameFromPath(root)}</strong>
          <p className="my-item-description">会话执行目录</p>
          <code className="text-my-xs">{directory}</code>
          {appRoot && <p className="my-item-description">运行配置属于 {appRoot}</p>}
        </div>}
      </Dropdown>}
    {terminalThreadId && <TerminalAction key={JSON.stringify([root, terminalThreadId])} root={root} threadId={terminalThreadId} />}
  </div>
}

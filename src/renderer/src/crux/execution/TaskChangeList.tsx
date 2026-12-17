import { useEffect, useState, type JSX } from 'react'
import { ChevronRight, RefreshCw, RotateCcw } from 'lucide-react'
import type { TaskChanges, TaskChangesRequest } from '@shared/task-changes'
import type { TaskExecutionDiffFile, TaskExecutionResult, TaskExecutionSession } from '@shared/task-execution-session'
import { DisclosureGrid, Segmented, Tooltip } from '../../my/ui'
import { useInteractionActive } from '../../utils/interaction-scope'
import { taskExecutionApi } from './api'

const scopes = [
  { value: 'turn', label: '本轮' },
  { value: 'cumulative', label: '累计' },
  { value: 'uncommitted', label: '未提交' },
] as const
const status = { added: '新增', modified: '修改', deleted: '删除', renamed: '重命名' }

function FileDiff({ file, animated }: { file: TaskExecutionDiffFile; animated: boolean }): JSX.Element {
  const [open, setOpen] = useState(false)
  const path = file.previousPath ? `${file.previousPath} → ${file.path}` : file.path
  return <div className="te-diff-row">
    <button type="button" className="te-diff-trigger" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span className="flex min-w-0 items-center gap-2">
        <ChevronRight size={12} className="my-disclosure-chevron shrink-0" data-open={open || undefined} aria-hidden="true" />
        <span className="shrink-0 text-my-secondary">{status[file.status]}{file.stagedOnly && ' · 暂存'}</span>
        <span className="truncate font-mono" title={path}>{path}</span>
      </span>
      {file.binary ? <span className="shrink-0 text-my-secondary">二进制</span> :
        <span className="te-diff-stats">
          <span className="te-stat-add">+{file.additions}</span>
          <span className="te-stat-del">-{file.deletions}</span>
        </span>}
    </button>
    <DisclosureGrid open={open} animated={animated} innerClassName="px-2.5 pb-2.5">
      <pre className="te-pre-block my-scrollbar" tabIndex={0} aria-label={path}>
        {file.patch || (file.binary ? '二进制文件' : '无法预览，请在 IDE 中查看。')}
      </pre>
    </DisclosureGrid>
  </div>
}

export function TaskChangeList({ session, busy, onRevert }: {
  session: TaskExecutionSession
  busy: boolean
  onRevert: () => void
}): JSX.Element {
  const active = useInteractionActive()
  const members = session.workspace.childWorktrees ?? session.workspace.directMembers ?? []
  const hasBaseline = Boolean(session.delivery?.baseSha && session.delivery.baseSha !== 'HEAD') ||
    members.some(member => member.baseSha && member.baseSha !== 'HEAD')
  const hasTurn = Boolean(session.delivery?.turnChanges?.after?.length)
  const [scope, setScope] = useState<TaskChangesRequest['scope']>(
    !hasBaseline || (!hasTurn && session.workspace.isolation === 'direct') ? 'uncommitted' : hasTurn ? 'turn' : 'cumulative',
  )
  const [refresh, setRefresh] = useState(0)
  const [loaded, setLoaded] = useState<{ key: string; result: TaskExecutionResult<TaskChanges> }>()
  const key = JSON.stringify([session.id, session.updatedAt, scope, refresh])
  const result = loaded?.key === key ? loaded.result : undefined
  const changes = result?.ok ? result.data : undefined
  const count = changes?.members.reduce((total, member) => total + member.files.length, 0) ?? 0
  const recorded = session.delivery?.files ?? []

  useEffect(() => {
    if (!active) return
    let current = true
    const client = taskExecutionApi()
    if (!client?.readChanges) {
      setLoaded({ key, result: { ok: false, error: '请重启 Crux 桌面端后查看改动。' } })
      return
    }
    void client.readChanges({ sessionId: session.id, scope }).then(value => {
      if (current) setLoaded({ key, result: value })
    }).catch(() => {
      if (current) setLoaded({ key, result: { ok: false, error: '读取失败，请刷新。' } })
    })
    return () => { current = false }
  }, [active, key, session.id, scope])

  return <div className="te-delivery-section">
    <div className="flex flex-wrap items-center justify-between gap-1">
      <Segmented size="sm" value={scope} ariaLabel="改动范围">
        {scopes.map(item => (
          <button key={item.value} type="button" className="my-segment my-segment-label"
            aria-pressed={scope === item.value} onClick={() => setScope(item.value)}>
            {item.label}
          </button>
        ))}
      </Segmented>
      <div className="flex items-center gap-1">
        {changes?.canRevert && <Tooltip label="撤销本轮修改">
          <button type="button" className="my-icon-control" aria-label="撤销本轮修改" disabled={busy} onClick={onRevert}>
            <RotateCcw size={14} />
          </button>
        </Tooltip>}
        <Tooltip label="刷新改动">
          <button type="button" className="my-icon-control" aria-label="刷新改动" disabled={busy || !result}
            onClick={() => setRefresh(value => value + 1)}>
            <RefreshCw size={14} />
          </button>
        </Tooltip>
      </div>
    </div>
    {!result && <p role="status" className="my-item-description">正在核对…</p>}
    {result && !result.ok && <p role="alert" className="my-item-description">{result.error}</p>}
    {changes?.members.map(member => (
      <div key={member.key} className="flex min-w-0 flex-col gap-1">
        {changes.members.length > 1 && <div className="my-item-description truncate" title={member.name}>
          {member.name}{member.files.length > 0 && ` · ${member.files.length}`}
        </div>}
        {member.problem && <p role="status" className="my-item-description">{member.problem}</p>}
        {!member.problem && !member.files.length && <p className="my-item-description">无改动</p>}
        {member.files.map(file => <FileDiff key={`${scope}:${file.path}`} file={file} animated={count <= 40} />)}
      </div>
    ))}
    {changes?.revertProblem && <p role="status" className="my-item-description">{changes.revertProblem}</p>}
    {scope === 'cumulative' && result && !count && recorded.length > 0 &&
      (!result.ok || changes?.members.some(member => member.problem)) && <>
      <span className="my-item-description">上次记录</span>
      {recorded.map(file => <FileDiff key={file.path} file={file} animated={recorded.length <= 40} />)}
    </>}
  </div>
}

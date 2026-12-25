import { ArrowDown, ArrowUp, ChevronRight, FileDiff, GitCommitHorizontal, History } from 'lucide-react'
import { memo, useId, useState, type JSX, type ReactNode } from 'react'
import { splitDisplayFilePath } from '@/conversation-workbench/turnChangedFiles'
import { UnifiedDiff } from '@/my/git/UnifiedDiff'
import { Button, Checkbox, DisclosureGrid, SummaryDisclosure } from '@/my/ui'
import type { CodeDeliveryMember, CodeDeliveryRecord } from '@shared/task-code-delivery'
import type { TaskExecutionDiffFile } from '@shared/task-execution-session'

const fileStatus = { added: '新增', deleted: '删除', renamed: '重命名', modified: '修改' }
const operation = {
  commit: '提交', sync: '同步', integrate: '合入', verify: '人工验证',
  push: '推送', review: '登记审核', reconcile: '核对结果',
  prepare: '准备隔离目录', release: '回收隔离目录',
}
const outcome = { pending: '处理中', succeeded: '完成', failed: '失败', unknown: '待核对' }
const routes = { unknown: '请求去向待核对', confirmed: '已命中本次服务', unneeded: '无需核对请求' }

function receiptLabel(record: CodeDeliveryRecord): string {
  if (record.external) return '远端已包含'
  if (record.verification && record.status === 'succeeded') {
    return record.verification.result === 'passed' ? '验证通过' : '验证未通过'
  }
  return `${operation[record.action]}${outcome[record.status]}`
}

function Receipt({ record }: { record: CodeDeliveryRecord }): JSX.Element {
  const { verification } = record
  return <li className="grid gap-1 py-1.5">
    <div className="flex flex-wrap items-center gap-x-2">
      <span className={record.status === 'failed' ? 'text-my-danger-text' : 'my-item-title'}>{receiptLabel(record)}</span>
      <time className="ml-auto text-my-tertiary">{new Date(record.at).toLocaleString()}</time>
    </div>
    <span>{{ original: '原项目', task: '任务副本', integration: '隔离目录' }[record.location]} · {record.branch}
      {record.mode !== 'local' && <> → {record.remote && `${record.remote}/`}{record.target}</>}
    </span>
    {(record.head || record.remoteHead) && <SummaryDisclosure summary={<>
      <GitCommitHorizontal size={14} aria-hidden="true" />
      {record.head && <code>{record.head.slice(0, 8)}</code>}
      {record.remoteHead && <code>远端 {record.remoteHead.slice(0, 8)}</code>}
    </>}>
      {record.head && <code className="block">{record.head}</code>}
      {record.remoteHead && <code className="block">远端 {record.remoteHead}</code>}
    </SummaryDisclosure>}
    {verification && <p>{routes[verification.route]} {verification.note}</p>}
    {record.reviewUrl && <span>{record.reviewUrl}</span>}
    {record.problem && <p className="text-my-warning-text">{record.problem}</p>}
  </li>
}

function Change({ path, file, checked, disabled, animated, toggle }: {
  path: string
  file?: TaskExecutionDiffFile
  checked?: boolean
  disabled: boolean
  animated: boolean
  toggle: (checked: boolean) => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const diffId = useId()
  const label = file?.previousPath ? `${file.previousPath} → ${path}` : path
  const { fileName, compactDirectory } = splitDisplayFilePath(path)
  return <li className="min-w-0">
    <div className="te-code-file">
      {checked !== undefined && <Checkbox checked={checked} disabled={disabled} ariaLabel={`提交 ${path}`} onChange={toggle} />}
      <button type="button" className="te-dev-trigger min-w-0 flex-1" aria-expanded={open}
        aria-controls={open ? diffId : undefined} title={label} onClick={() => setOpen(!open)}>
        <ChevronRight size={12} className="my-disclosure-chevron shrink-0" data-open={open} />
        <span className="te-code-file-path">
          <span className="te-code-file-name">{fileName}</span>
          {compactDirectory && <span className="te-code-file-dir">{compactDirectory}</span>}
        </span>
        {file && <span className={file.status === 'modified' && !file.stagedOnly ? 'sr-only' : 'shrink-0 text-my-secondary'}>
          {fileStatus[file.status]}{file.stagedOnly && ' · 暂存'}
        </span>}
        {file && (file.binary ? <span className="shrink-0">二进制</span> : <span className="te-diff-stats">
          <span className="te-stat-add">+{file.additions}</span>
          <span className="te-stat-del">−{file.deletions}</span>
        </span>)}
      </button>
    </div>
    <DisclosureGrid mode="flow" open={open} animated={animated}>
      <div id={diffId} className="grid min-w-0 gap-1.5 px-2 pb-2">
        {file?.patch || file?.binary ? <UnifiedDiff hideStatsBar value={{
          diff: file.patch ?? '', added: file.additions, removed: file.deletions, binary: !!file.binary, truncated: false,
        }} /> : <p>无预览，请在 IDE 核对</p>}
      </div>
    </DisclosureGrid>
  </li>
}

export const TaskCodeDeliveryReview = memo(function TaskCodeDeliveryReview({ member, disabled, selectable = true, headerExtra, select }: {
  member: CodeDeliveryMember
  disabled: boolean
  selectable?: boolean
  headerExtra?: ReactNode
  select: (paths: string[]) => void
}): JSX.Element {
  const { commits, files, availablePaths, selectedPaths, records } = member
  const changes = new Map(files.map(file => [file.path, file]))
  const available = new Set(availablePaths)
  const selected = new Set(selectedPaths)
  const paths = [...new Set([...availablePaths, ...changes.keys()])]
  const all = available.size === selected.size
  const latest = records.at(-1)
  return <div className="grid min-w-0 gap-2">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
      <span className="my-item-title inline-flex items-center gap-1.5"><FileDiff size={14} />差异 {files.length}</span>
      {member.remoteHead && <>
        <span className="inline-flex items-center gap-1"><ArrowDown size={13} />待合入 {member.incoming}</span>
        <span className="inline-flex items-center gap-1"><ArrowUp size={13} />领先 {member.outgoing}</span>
      </>}
      {(headerExtra || (selectable && available.size > 0)) && (
        <div className="ml-auto flex items-center gap-1.5">
          {selectable && available.size > 0 && <Button size="sm" variant="ghost" disabled={disabled}
            onClick={() => select(all ? [] : availablePaths)}>
            <span className="sr-only">已选</span>{selected.size}/{available.size} {all ? '取消全选' : '全选'}
          </Button>}
          {headerExtra}
        </div>
      )}
    </div>
    {paths.length > 0 && <ul className="te-code-files my-scrollbar" data-long={paths.length > 40} aria-label="文件差异">
      {paths.map(path => <Change key={path} path={path} file={changes.get(path)} animated={paths.length <= 40}
        checked={selectable && available.has(path) ? selected.has(path) : undefined} disabled={disabled}
        toggle={checked => select(checked ? [...selectedPaths, path] : selectedPaths.filter(item => item !== path))} />)}
    </ul>}
    {commits.length > 0 && <SummaryDisclosure summary={<><GitCommitHorizontal size={14} />提交 {commits.length}</>}>
      <ul className="te-code-history my-scrollbar">
        {commits.map(commit => <li className="flex items-baseline gap-2 py-1" key={commit.head}>
          <code title={commit.head}>{commit.head.slice(0, 8)}</code>
          <span className="text-my-secondary">{commit.subject}</span>
        </li>)}
      </ul>
    </SummaryDisclosure>}
    {latest && <SummaryDisclosure summary={<>
      <History size={13} />操作 {records.length}
      {!latest.external && <span key={latest.at} className="my-phase-swap" role="status">· {receiptLabel(latest)}</span>}
    </>}>
      <ol className="te-code-history my-scrollbar">
        {records.slice().reverse().map(record => <Receipt key={record.id} record={record} />)}
      </ol>
    </SummaryDisclosure>}
  </div>
})

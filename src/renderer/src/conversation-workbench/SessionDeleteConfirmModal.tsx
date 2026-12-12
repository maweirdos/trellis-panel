import type { JSX } from 'react'
import { AlertTriangle, FileDiff, Loader2, PlayCircle } from 'lucide-react'
import type { TaskExecutionDeletePreflight } from '@shared/task-execution-session'
import { Button, Modal } from '../my/ui'

export interface SessionDeleteConfirmTarget {
  readonly threadId?: string
  readonly sessionId?: string
  readonly cwd?: string
  readonly title: string
  readonly preflight: TaskExecutionDeletePreflight
  readonly localRunning?: boolean
}

export interface SessionDeleteConfirmModalProps {
  readonly target: SessionDeleteConfirmTarget | null
  readonly busy?: boolean
  readonly error?: string
  readonly onClose: () => void
  readonly onConfirm: () => void
}

export function SessionDeleteConfirmModal({
  target,
  busy = false,
  error,
  onClose,
  onConfirm,
}: SessionDeleteConfirmModalProps): JSX.Element {
  const isRunning = Boolean(target && (target.preflight.isRunning || target.localRunning))
  const isDirty = Boolean(target?.preflight.worktreeDirty)
  const dirtyCount = target?.preflight.dirtyFileCount ?? 0
  const sampleFiles = target?.preflight.sampleFiles ?? []
  const dirtyRepos = target?.preflight.dirtyRepos ?? []

  const heading = isRunning && isDirty
    ? '停止并清理工作树'
    : isRunning
      ? '停止并删除会话'
      : isDirty
        ? '删除会话并清理工作树'
        : '删除会话'

  const confirmLabel = isRunning
    ? (isDirty ? '停止并清理' : '停止并删除')
    : isDirty
      ? '删除并清理'
      : '确认删除'

  return (
    <Modal
      open={Boolean(target)}
      placement="center"
      width={420}
      ariaLabel={heading}
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      {target && (
        <form
          className="flex flex-col gap-4 p-5"
          onSubmit={(event) => {
            event.preventDefault()
            if (!busy) onConfirm()
          }}
        >
          <div className="flex items-start gap-2.5">
            <span
              className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-my-base bg-[var(--my-bg-danger-subtle)] text-[var(--my-txt-danger-primary)]"
              aria-hidden="true"
            >
              <AlertTriangle size={15} />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="m-0 text-my-lg font-medium text-my-primary">{heading}</h2>
              <p className="mt-1 truncate text-my-xs text-my-secondary" title={target.title}>
                {target.title}
              </p>
            </div>
          </div>

          <p className="my-item-description">
            {target.preflight.hasWorktree ? '删除会话及消息记录，同时清理关联工作树。' : '删除会话及消息记录。'}
            {isDirty ? '未提交的改动将丢失。' : '此操作无法撤销。'}
          </p>
          {(isRunning || isDirty) && (
            <div className="flex flex-wrap items-center gap-2">
              {isRunning && (
                <span className="inline-flex items-center gap-1.5 rounded-my-base border border-[var(--my-border-warning-subtle)] bg-[var(--my-bg-warning-subtle)] px-2 py-1 text-my-xs text-[var(--my-txt-warning-primary)]">
                  <PlayCircle size={12} aria-hidden="true" />
                  <span>运行中，将先中断执行</span>
                </span>
              )}
              {isDirty && (
                <span className="inline-flex items-center gap-1.5 rounded-my-base border border-[var(--my-border-danger-subtle)] bg-[var(--my-bg-danger-subtle)] px-2 py-1 text-my-xs text-[var(--my-txt-danger-primary)] tabular-nums">
                  <FileDiff size={12} aria-hidden="true" />
                  <span>
                    {dirtyCount} 处未提交改动
                    {dirtyRepos.length > 1 ? `（${dirtyRepos.length} 个仓库）` : ''}
                  </span>
                </span>
              )}
            </div>
          )}

          {isDirty && sampleFiles.length > 0 && (
            <div className="rounded-my-base border border-my-line bg-my-panel px-3 py-2.5">
              <ul className="m-0 flex list-none flex-col gap-1 p-0 font-mono text-my-2xs text-my-secondary">
                {sampleFiles.slice(0, 3).map((filePath) => (
                  <li key={filePath} className="truncate" title={filePath}>
                    {filePath}
                  </li>
                ))}
              </ul>
              {dirtyCount > 3 && (
                <p className="mt-1.5 mb-0 text-my-2xs text-my-tertiary tabular-nums">
                  以及其余 {dirtyCount - 3} 个改动文件，清理后不可恢复。
                </p>
              )}
            </div>
          )}

          {error && (
            <p role="alert" className="m-0 rounded-my-base border border-[var(--my-border-danger-subtle)] bg-[var(--my-bg-danger-subtle)] px-3 py-2 text-my-xs text-[var(--my-txt-danger-primary)]">
              {error}
            </p>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="danger" disabled={busy}>
              {busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
              <span>{busy ? '正在清理…' : confirmLabel}</span>
            </Button>
          </div>
        </form>
      )}
    </Modal>
  )
}

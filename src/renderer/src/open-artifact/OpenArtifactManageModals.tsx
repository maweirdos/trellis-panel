import { useEffect, useRef, useState, type JSX } from 'react'
import { api } from '../api'
import { Button, Modal } from '../my/ui'

export function OpenArtifactRenameModal({
  artifactId,
  currentTitle,
  onClose,
  onRenamed
}: {
  readonly artifactId: string
  readonly currentTitle: string
  readonly onClose: () => void
  readonly onRenamed: (nextTitle: string) => void
}): JSX.Element {
  const [title, setTitle] = useState(currentTitle)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setTitle(currentTitle)
    setError(null)
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [artifactId, currentTitle])

  const trimmed = title.trim()
  const unchanged = trimmed === currentTitle.trim()
  const canSubmit = Boolean(trimmed) && !unchanged && !submitting

  const submit = async (): Promise<void> => {
    if (!canSubmit || !api.openArtifact) return
    setSubmitting(true)
    setError(null)
    try {
      const result = await api.openArtifact.rename({
        urlOrId: artifactId,
        title: trimmed
      })
      if (!result.ok) {
        setError(result.error || '重命名产物失败，请重试。')
        return
      }
      onRenamed(result.artifact.title)
    } catch (err) {
      setError(err instanceof Error ? err.message : '重命名产物失败，请重试。')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal open placement="center" onClose={onClose} ariaLabel="重命名交互产物" width="min(460px, calc(100vw - 32px))">
      <div className="flex flex-col gap-4 p-6">
        <div className="flex flex-col gap-1">
          <h2 className="m-0 text-my-md font-medium text-my-primary">重命名产物标题</h2>
          <p className="m-0 my-item-description">修改后将同步更新资料空间与当前画布标题，不会改动产物内容。</p>
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="oa-rename-title" className="pl-0.5 text-my-xs font-medium text-my-secondary">
            产物标题
          </label>
          <input
            ref={inputRef}
            id="oa-rename-title"
            type="text"
            className="my-input"
            maxLength={200}
            value={title}
            placeholder="输入新的产物标题"
            disabled={submitting}
            onChange={(event) => {
              setTitle(event.target.value)
              if (error) setError(null)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void submit()
              }
            }}
          />
        </div>

        {error && (
          <div className="rounded-my-base border border-my-danger-strong bg-my-danger-subtle px-3 py-2 text-my-xs text-my-danger-primary" role="alert">
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button type="button" size="sm" variant="ghost" disabled={submitting} onClick={onClose}>
            取消
          </Button>
          <Button type="button" size="sm" variant="primary" disabled={!canSubmit} onClick={() => void submit()}>
            {submitting ? '正在保存…' : '保存标题'}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

export function OpenArtifactDeleteModal({
  artifactId,
  title,
  rootPath,
  onClose,
  onDeleted
}: {
  readonly artifactId: string
  readonly title: string
  readonly rootPath?: string
  readonly onClose: () => void
  readonly onDeleted: () => void
}): JSX.Element {
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const confirmDelete = async (): Promise<void> => {
    if (submitting || !api.openArtifact) return
    setSubmitting(true)
    setError(null)
    try {
      const result = await api.openArtifact.remove({ urlOrId: artifactId })
      if (!result.ok) {
        setError(result.error || '删除产物失败，请重试。')
        return
      }
      onDeleted()
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除产物失败，请重试。')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal open placement="center" onClose={onClose} ariaLabel="删除交互产物" width="min(460px, calc(100vw - 32px))">
      <div className="flex flex-col gap-4 p-6">
        <div className="flex flex-col gap-1.5">
          <h2 className="m-0 text-my-md font-medium text-my-primary">删除交互产物</h2>
          <p className="m-0 text-my-sm text-my-secondary">
            确定要从资料空间移除「{title}」吗？移除后该产物将不再显示在列表中。
          </p>
          <p className="m-0 my-item-description">
            为防止数据意外丢失，Open Artifact 仅移除记录，本机磁盘上的源文件目录仍会保留。
          </p>
          {rootPath && (
            <div className="rounded-my-base border border-my-subtle bg-my-layer-1 px-3 py-2 text-my-xs text-my-tertiary break-all font-mono">
              {rootPath}
            </div>
          )}
        </div>

        {error && (
          <div className="rounded-my-base border border-my-danger-strong bg-my-danger-subtle px-3 py-2 text-my-xs text-my-danger-primary" role="alert">
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button type="button" size="sm" variant="ghost" disabled={submitting} onClick={onClose}>
            取消
          </Button>
          <Button type="button" size="sm" variant="danger" disabled={submitting} onClick={() => void confirmDelete()}>
            {submitting ? '正在删除…' : '确认删除'}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

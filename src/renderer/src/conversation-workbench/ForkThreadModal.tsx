import { Check, ChevronDown, GitBranch, GitFork, LoaderCircle } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { Button, Dropdown, DropdownItem, Modal, Segmented, useRetainedValue } from '@/my/ui'
import type { ConversationTaskLocator } from '@shared/conversation/task-scope'
import type { ComposerModel } from './useComposerSend'

export type ForkWorkspaceMode = 'shared' | 'worktree'

export interface ForkThreadRequest {
  readonly threadId: string
  readonly parentTitle: string
  readonly runId: string
  readonly ordinal: number
  readonly hasCheckpoint: boolean
  readonly initialGitCapable: boolean
}

export interface ForkThreadSubmitPayload {
  readonly title: string
  readonly workspaceMode: ForkWorkspaceMode
  readonly model: ComposerModel | null
}

export interface ForkThreadModalProps {
  readonly request: ForkThreadRequest | null
  readonly cwd: string
  readonly task?: ConversationTaskLocator
  readonly projectAvailable: boolean
  readonly supportsWorktree: boolean
  readonly models: readonly ComposerModel[]
  readonly defaultModel: ComposerModel | null
  readonly pending: boolean
  readonly error?: string
  readonly onClose: () => void
  readonly onSubmit: (payload: ForkThreadSubmitPayload) => void
}

interface GitProbeInfo {
  readonly key: string
  readonly singleGitRepo: boolean
  readonly branchName: string | null
}

function folderBasename(pathValue: string): string {
  const parts = pathValue.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.at(-1) ?? pathValue
}

function truncateMiddle(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  const keep = Math.max(4, Math.floor((maxLen - 1) / 2))
  return `${text.slice(0, keep)}…${text.slice(-(maxLen - keep - 1))}`
}

function ForkWorkspaceDiagram({
  mode,
  repoLabel,
  branchLabel,
  ordinal,
  hasCheckpoint,
  previewHovered,
}: {
  readonly mode: ForkWorkspaceMode
  readonly repoLabel: string
  readonly branchLabel: string | null
  readonly ordinal: number
  readonly hasCheckpoint: boolean
  readonly previewHovered: boolean
}): JSX.Element {
  const rootLabel = truncateMiddle(branchLabel || repoLabel || 'workspace', 18)
  const forkBranchLabel = 'crux/fork-…'
  const isWorktree = mode === 'worktree'

  return (
    <div
      className="conversation-fork-diagram"
      data-mode={mode}
      data-preview-active={previewHovered ? 'true' : undefined}
      aria-hidden="true"
    >
      <svg
        key={mode}
        viewBox="0 0 392 108"
        fill="none"
        className="conversation-fork-diagram-svg"
        role="presentation"
      >
        {/* Top source turn pill */}
        <rect
          x="14"
          y="10"
          width="112"
          height="26"
          rx="8"
          className="conversation-fork-svg-node"
        />
        <circle cx="27" cy="23" r="3.5" className="conversation-fork-svg-dot-muted" />
        <text x="37" y="26.5" className="conversation-fork-svg-label">
          {`原会话 · 第 ${ordinal} 轮`}
        </text>

        {/* Forked thread node */}
        <rect
          x="236"
          y="10"
          width="142"
          height="26"
          rx="8"
          className="conversation-fork-svg-node-accent"
        />
        <circle cx="249" cy="23" r="3.5" className="conversation-fork-svg-dot-accent" />
        <text x="259" y="26.5" className="conversation-fork-svg-label-primary">
          新分支会话
        </text>

        {/* Horizontal fork split path */}
        <path
          d="M 126 23 C 166 23, 192 23, 236 23"
          className="conversation-fork-svg-path-branch"
          pathLength={100}
        />

        {isWorktree ? (
          <>
            {/* Left vertical drop -> original workspace */}
            <path
              d="M 70 36 L 70 64"
              className="conversation-fork-svg-path-muted"
            />
            {/* Right vertical drop -> isolated worktree */}
            <path
              d="M 307 36 L 307 64"
              className="conversation-fork-svg-path-accent"
              pathLength={100}
            />
            {/* Original workspace box (untouched) */}
            <rect
              x="14"
              y="64"
              width="162"
              height="34"
              rx="8"
              className="conversation-fork-svg-surface"
            />
            <text x="26" y="79" className="conversation-fork-svg-mono">
              {rootLabel}
            </text>
            <text x="26" y="92" className="conversation-fork-svg-sub">
              原工作区
            </text>

            {/* Isolated worktree box */}
            <rect
              x="200"
              y="64"
              width="178"
              height="34"
              rx="8"
              className="conversation-fork-svg-surface-isolated"
            />
            <text x="212" y="79" className="conversation-fork-svg-mono-accent">
              {forkBranchLabel}
            </text>
            <text x="212" y="92" className="conversation-fork-svg-sub-accent">
              {hasCheckpoint ? '独立工作树 · 对齐此轮快照' : '独立 Git 工作树'}
            </text>
          </>
        ) : (
          <>
            {/* Converging lines onto shared workspace */}
            <path
              d="M 70 36 C 70 52, 146 48, 174 64"
              className="conversation-fork-svg-path-muted"
            />
            <path
              d="M 307 36 C 307 52, 246 48, 218 64"
              className="conversation-fork-svg-path-accent"
              pathLength={100}
            />
            {/* Single shared workspace box */}
            <rect
              x="68"
              y="64"
              width="256"
              height="34"
              rx="8"
              className="conversation-fork-svg-surface-shared"
            />
            <text x="82" y="79" className="conversation-fork-svg-mono">
              {rootLabel}
            </text>
            <text x="82" y="92" className="conversation-fork-svg-sub">
              共享同一工作目录
            </text>
          </>
        )}
      </svg>
    </div>
  )
}

export function ForkThreadModal({
  request,
  cwd,
  task,
  projectAvailable,
  supportsWorktree,
  models,
  defaultModel,
  pending,
  error,
  onClose,
  onSubmit,
}: ForkThreadModalProps): JSX.Element {
  const retained = useRetainedValue(request)
  const titleId = useId()
  const titleInputRef = useRef<HTMLInputElement>(null)
  const [title, setTitle] = useState('')
  const [workspaceMode, setWorkspaceMode] = useState<ForkWorkspaceMode>('shared')
  const [selectedModelKey, setSelectedModelKey] = useState('')
  const [previewHovered, setPreviewHovered] = useState(false)
  const [probe, setProbe] = useState<GitProbeInfo | null>(null)

  const probeKey = request ? `${cwd}|${request.threadId}` : ''

  useEffect(() => {
    if (!request) return
    const suggested = request.parentTitle.trim()
      ? `${request.parentTitle.trim().slice(0, 120)} · 分支`
      : `第 ${request.ordinal} 轮 · 分支`
    setTitle(suggested)
    setWorkspaceMode('shared')
    setSelectedModelKey(defaultModel ? `${defaultModel.instanceId}:${defaultModel.id}` : '')
    setPreviewHovered(false)
  }, [defaultModel, request])

  useEffect(() => {
    if (!request || !supportsWorktree || !projectAvailable) return
    if (probe?.key === probeKey) return
    let cancelled = false
    void api.conversationProjectWorkbench({
      cwd,
      threadId: request.threadId,
      ...(task ? { task } : {}),
      action: { kind: 'inspect' },
    }).then(result => {
      if (cancelled) return
      if (!result.ok || result.kind !== 'inspect') {
        setProbe({ key: probeKey, singleGitRepo: request.initialGitCapable, branchName: null })
        return
      }
      const multiRepo = Boolean(result.project.gitRepos && result.project.gitRepos.length > 1)
      const singleGitRepo = Boolean(result.project.git.available && !multiRepo)
      const branchName = result.project.git.available ? result.project.git.snapshot.branch : null
      setProbe({ key: probeKey, singleGitRepo, branchName })
    }).catch(() => {
      if (!cancelled) {
        setProbe({ key: probeKey, singleGitRepo: request.initialGitCapable, branchName: null })
      }
    })
    return () => { cancelled = true }
  }, [cwd, probe?.key, probeKey, projectAvailable, request, supportsWorktree, task])

  const canWorktree = Boolean(
    supportsWorktree
    && retained
    && (probe?.key === `${cwd}|${retained.threadId}` ? probe.singleGitRepo : retained.initialGitCapable),
  )

  useEffect(() => {
    if (!canWorktree && workspaceMode === 'worktree') {
      setWorkspaceMode('shared')
    }
  }, [canWorktree, workspaceMode])

  const activeModel = useMemo<ComposerModel | null>(() => {
    if (selectedModelKey) {
      const matched = models.find(item => `${item.instanceId}:${item.id}` === selectedModelKey)
      if (matched) return matched
    }
    return defaultModel
  }, [defaultModel, models, selectedModelKey])

  const repoLabel = useMemo(() => folderBasename(cwd), [cwd])
  const branchLabel = retained && probe?.key === `${cwd}|${retained.threadId}` ? probe.branchName : null

  return (
    <Modal
      open={Boolean(request)}
      placement="center"
      width={440}
      ariaLabel="创建分支"
      onClose={() => { if (!pending) onClose() }}
    >
      {retained && (
        <form
          className="conversation-fork-modal"
          onSubmit={event => {
            event.preventDefault()
            if (pending) return
            onSubmit({
              title: title.trim() || `${retained.parentTitle.trim().slice(0, 120)} · 分支`,
              workspaceMode: canWorktree ? workspaceMode : 'shared',
              model: activeModel,
            })
          }}
        >
          <div className="conversation-fork-modal-head">
            <div className="conversation-fork-modal-title-row">
              <GitFork size={15} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
              <h2 className="conversation-fork-modal-title">创建分支</h2>
            </div>
            <span className="conversation-fork-modal-ordinal tabular-nums">
              {`第 ${retained.ordinal} 轮`}
            </span>
          </div>

          <div className="conversation-fork-modal-field">
            <label htmlFor={titleId} className="conversation-fork-modal-label">
              分支名称
            </label>
            <input
              ref={titleInputRef}
              id={titleId}
              type="text"
              className="my-input w-full"
              maxLength={160}
              disabled={pending}
              value={title}
              onChange={event => setTitle(event.target.value)}
            />
          </div>

          {models.length > 0 && (
            <div className="conversation-fork-modal-field">
              <span className="conversation-fork-modal-label">模型</span>
              <Dropdown
                trigger={({ open, toggle }) => (
                  <button
                    type="button"
                    className="conversation-fork-model-trigger"
                    aria-expanded={open}
                    disabled={pending}
                    onClick={toggle}
                  >
                    <span className="truncate">
                      {activeModel?.displayName ?? activeModel?.id ?? '继承原模型'}
                    </span>
                    <ChevronDown size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  </button>
                )}
              >
                {close => (
                  <div className="conversation-fork-model-menu my-scrollbar">
                    {models.map(item => {
                      const key = `${item.instanceId}:${item.id}`
                      const isSelected = Boolean(activeModel && activeModel.instanceId === item.instanceId && activeModel.id === item.id)
                      return (
                        <DropdownItem
                          key={key}
                          selected={isSelected}
                          icon={isSelected ? <Check size={13} aria-hidden="true" /> : undefined}
                          onClick={() => {
                            setSelectedModelKey(key)
                            close()
                          }}
                        >
                          <span className="truncate">{item.displayName || item.id}</span>
                        </DropdownItem>
                      )
                    })}
                  </div>
                )}
              </Dropdown>
            </div>
          )}

          {canWorktree && (
            <div
              className="conversation-fork-modal-workspace"
              onMouseEnter={() => setPreviewHovered(true)}
              onMouseLeave={() => setPreviewHovered(false)}
              onFocus={() => setPreviewHovered(true)}
              onBlur={() => setPreviewHovered(false)}
            >
              <span className="conversation-fork-modal-label">工作区</span>
              <Segmented value={workspaceMode} size="sm" ariaLabel="选择分支工作区模式" className="w-full">
                <button
                  type="button"
                  className="my-segment my-segment-label flex-1"
                  aria-pressed={workspaceMode === 'shared'}
                  disabled={pending}
                  onClick={() => setWorkspaceMode('shared')}
                >
                  共享目录
                </button>
                <button
                  type="button"
                  className="my-segment my-segment-label flex-1"
                  aria-pressed={workspaceMode === 'worktree'}
                  disabled={pending}
                  onClick={() => setWorkspaceMode('worktree')}
                >
                  <GitBranch size={12} aria-hidden="true" />
                  <span>隔离工作树</span>
                </button>
              </Segmented>

              <ForkWorkspaceDiagram
                mode={workspaceMode}
                repoLabel={repoLabel}
                branchLabel={branchLabel}
                ordinal={retained.ordinal}
                hasCheckpoint={retained.hasCheckpoint}
                previewHovered={previewHovered}
              />
            </div>
          )}

          {error && (
            <FeedbackNotice variant="bar-compact" tone="error" title="无法创建分支" description={error} />
          )}

          <div className="conversation-fork-modal-actions">
            <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={pending}
              onMouseEnter={() => setPreviewHovered(true)}
              onMouseLeave={() => setPreviewHovered(false)}
              onFocus={() => setPreviewHovered(true)}
              onBlur={() => setPreviewHovered(false)}
            >
              {pending && <LoaderCircle size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
              <span>{pending ? '创建中…' : '创建分支'}</span>
            </Button>
          </div>
        </form>
      )}
    </Modal>
  )
}

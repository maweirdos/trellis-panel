import { GitBranch } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { usePresence } from '@/my/motion'
import { CopyMorphIcon } from '@/my/ui'
import type { GitCommitStats, GitHistoryCommit, GitHistoryRef, GitHistoryUncommitted } from '@shared/git-readonly'
import { CommitAvatar, primaryAiCoAuthor } from './CommitAvatar'
import { formatReadableRelativeTime } from './graph'

export type HoverCardTarget =
  | {
      kind: 'commit'
      commit: GitHistoryCommit
      refs: GitHistoryRef[]
      branchLabel: string | null
      activeBranch: string | null
      anchorRect: DOMRect
      anchorX?: number
      resolvedStats?: GitCommitStats | null
    }
  | {
      kind: 'uncommitted'
      uncommitted: GitHistoryUncommitted
      branch: string | null
      anchorRect: DOMRect
      anchorX?: number
    }

const GAP = 10
const VIEWPORT_MARGIN = 12

const TRAILER = /^[A-Z][\w-]*: \S/

/** The message without its blank lines and the lines tools add at its end: the card shows a fixed number of lines. */
function messageOf(body: string | undefined): string {
  const parts = (body ?? '').trim().split(/\n\s*\n/)
  while (parts.length > 0 && parts[parts.length - 1].split('\n').every((line) => TRAILER.test(line))) parts.pop()
  return parts.join('\n').split('\n').map((line) => line.trimEnd()).filter(Boolean).join('\n')
}

export function CommitHoverCard({
  target,
  portalRoot,
  onPointerEnter,
  onPointerLeave
}: {
  target: HoverCardTarget | null
  portalRoot: HTMLElement | null
  onPointerEnter: () => void
  onPointerLeave: () => void
}): JSX.Element | null {
  const active = Boolean(target && portalRoot)
  const presence = usePresence(active)
  const retainedRef = useRef<HoverCardTarget | null>(null)
  const rootRef = useRef<HTMLElement | null>(null)
  if (target) retainedRef.current = target
  if (portalRoot) rootRef.current = portalRoot

  const current = target ?? retainedRef.current
  const mountRoot = portalRoot ?? rootRef.current
  const cardRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number; side: 'top' | 'bottom' } | null>(null)
  const [copiedHash, setCopiedHash] = useState<string | null>(null)

  useEffect(() => {
    if (!copiedHash) return
    const timer = window.setTimeout(() => setCopiedHash(null), 1500)
    return () => window.clearTimeout(timer)
  }, [copiedHash])

  useLayoutEffect(() => {
    if (!presence.mounted) {
      setPos(null)
      return
    }
    if (!active || !target) return
    const card = cardRef.current
    if (!card) return
    const cardRect = card.getBoundingClientRect()
    const anchor = target.anchorRect
    const vw = window.innerWidth
    const vh = window.innerHeight

    // Prefer opening above the hovered row aligned toward the author/right cluster (matching reference).
    const spaceTop = anchor.top - VIEWPORT_MARGIN
    const spaceBottom = vh - anchor.bottom - VIEWPORT_MARGIN
    const side: 'top' | 'bottom' =
      spaceTop >= cardRect.height + GAP || spaceTop >= spaceBottom ? 'top' : 'bottom'

    let top = side === 'top' ? anchor.top - cardRect.height - GAP : anchor.bottom + GAP
    top = Math.min(Math.max(top, VIEWPORT_MARGIN), Math.max(VIEWPORT_MARGIN, vh - cardRect.height - VIEWPORT_MARGIN))

    let left =
      typeof target.anchorX === 'number'
        ? target.anchorX - 32
        : anchor.left + Math.min(240, anchor.width * 0.32)
    const maxRowLeft = Math.max(anchor.left + 16, anchor.right - cardRect.width - 12)
    left = Math.min(Math.max(left, anchor.left + 16), maxRowLeft)
    left = Math.min(Math.max(left, VIEWPORT_MARGIN), Math.max(VIEWPORT_MARGIN, vw - cardRect.width - VIEWPORT_MARGIN))
    setPos({ top: Math.round(top), left: Math.round(left), side })
  }, [active, presence.mounted, target])

  if (!presence.mounted || !current || !mountRoot) return null

  const copyHash = (hash: string): void => {
    void navigator.clipboard?.writeText(hash).then(() => setCopiedHash(hash)).catch(() => undefined)
  }

  return createPortal(
    <div
      ref={cardRef}
      role="tooltip"
      className="my-git-hover-card no-drag"
      data-state={pos ? presence.state : undefined}
      data-side={pos?.side ?? 'top'}
      style={pos ? { top: pos.top, left: pos.left } : { visibility: 'hidden' }}
      onMouseEnter={onPointerEnter}
      onMouseLeave={onPointerLeave}
    >
      {current.kind === 'uncommitted' ? (
        <div className="my-git-hover-body">
          <div className="my-git-hover-head">
            <span className="my-git-hover-uncommitted-icon" aria-hidden="true">
              <svg width="26" height="26" viewBox="0 0 26 26" fill="none">
                <circle cx="13" cy="13" r="9" stroke="var(--my-git-lane-0)" strokeWidth="1.8" strokeDasharray="3.2 2.8" />
              </svg>
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-my-sm font-medium text-my-primary">未提交的更改</div>
              {current.uncommitted.conflicts && (
                <div className="truncate text-my-xs text-my-danger-text">存在合并冲突</div>
              )}
            </div>
          </div>
          <div className="my-git-hover-divider" />
          <dl className="my-git-hover-meta">
            <div className="my-git-hover-row">
              <dt>更改范围</dt>
              <dd className="tabular-nums">
                {current.uncommitted.files} 个文件
                {current.uncommitted.additions !== null && current.uncommitted.deletions !== null && (
                  <>
                    {' '}
                    <span className="text-my-success-text">+{current.uncommitted.additions}</span>{' '}
                    <span className="text-my-danger-text">−{current.uncommitted.deletions}</span>
                  </>
                )}
              </dd>
            </div>
            <div className="my-git-hover-row">
              <dt>暂存状态</dt>
              <dd className="tabular-nums">
                已暂存 {current.uncommitted.staged} · 未暂存 {current.uncommitted.unstaged}
                {current.uncommitted.untracked > 0 ? ` · 未跟踪 ${current.uncommitted.untracked}` : ''}
              </dd>
            </div>
            {current.branch && (
              <div className="my-git-hover-row">
                <dt>当前分支</dt>
                <dd className="truncate font-mono">{current.branch}</dd>
              </div>
            )}
          </dl>
        </div>
      ) : (
        (() => {
          const { commit, refs, branchLabel, activeBranch, resolvedStats } = current
          const stats = commit.stats ?? resolvedStats ?? null
          const aiCoAuthor = primaryAiCoAuthor(commit.coAuthors)
          const humanCoAuthors = commit.coAuthors?.filter((c) => !c.aiToolId) ?? []
          const subtitle = aiCoAuthor
            ? `与 ${aiCoAuthor.aiLabel ?? aiCoAuthor.name} 协作提交`
            : humanCoAuthors.length > 0
              ? `与 ${humanCoAuthors.map((c) => c.name).join('、')} 协作`
              : commit.authorEmail || null
          const message = messageOf(commit.body)
          const branch = branchLabel ?? refs.find((ref) => ref.kind !== 'tag')?.name ?? activeBranch
          const isCopied = copiedHash === commit.hash

          return (
            <div className="my-git-hover-body">
              <div className="my-git-hover-head">
                <CommitAvatar name={commit.author} email={commit.authorEmail} coAuthors={commit.coAuthors} size={30} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-my-sm font-medium text-my-primary">{commit.author}</div>
                  {subtitle && <div className="truncate text-my-xs text-my-tertiary">{subtitle}</div>}
                </div>
              </div>
              <div className="my-git-hover-divider" />
              <p className="my-git-hover-subject">{commit.subject || '（无提交说明）'}</p>
              {message && <p className="my-git-hover-message">{message}</p>}
              <div className="my-git-hover-divider" />
              <dl className="my-git-hover-meta">
                <div className="my-git-hover-row">
                  <dt>提交</dt>
                  <dd className="flex items-center justify-end gap-1.5 font-mono">
                    <span>{commit.hash.slice(0, 7)}</span>
                    <button
                      type="button"
                      className="my-git-hover-copy"
                      aria-label={isCopied ? '已复制提交哈希' : `复制完整哈希 ${commit.hash.slice(0, 7)}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        copyHash(commit.hash)
                      }}
                    >
                      <CopyMorphIcon copied={isCopied} size={11} />
                    </button>
                  </dd>
                </div>
                {(stats || commit.parents.length > 1) && (
                  <div className="my-git-hover-row">
                    <dt>改动</dt>
                    <dd className="tabular-nums">
                      {stats ? (
                        <>
                          <span>{stats.files} 个文件</span>
                          {stats.additions > 0 && <span className="ml-1.5 text-my-success-text">+{stats.additions}</span>}
                          {stats.deletions > 0 && <span className="ml-1 text-my-danger-text">−{stats.deletions}</span>}
                        </>
                      ) : '合并提交'}
                    </dd>
                  </div>
                )}
                <div className="my-git-hover-row">
                  <dt>提交于</dt>
                  <dd title={new Date(commit.timestamp).toLocaleString()}>{formatReadableRelativeTime(commit.timestamp)}</dd>
                </div>
                {branch && (
                  <div className="my-git-hover-row">
                    <dt>分支</dt>
                    <dd className="flex items-center justify-end gap-1 truncate">
                      <GitBranch size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                      <span className="truncate" title={branch}>{branch}</span>
                    </dd>
                  </div>
                )}
              </dl>
            </div>
          )
        })()
      )}
    </div>,
    mountRoot
  )
}

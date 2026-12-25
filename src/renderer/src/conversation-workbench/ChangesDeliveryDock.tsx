import {
  ArrowUpFromLine,
  ChevronDown,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Loader2,
  SlidersHorizontal,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { GitDeliveryGraph, type GitDeliveryGraphPhase } from '@/crux/execution/GitDeliveryGraph'
import type { DeliveryTabMode } from '@/crux/execution/TaskCodeDeliveryDialog'
import { TaskEditorActions } from '@/crux/execution/TaskEditorActions'
import { taskExecutionApi } from '@/crux/execution/api'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { Button, Dropdown, DropdownDivider, DropdownItem } from '@/my/ui'
import { useInteractionGuard, useInteractionSignal } from '@/utils/interaction-scope'
import type { TaskExecutionSession } from '@shared/task-execution-session'

export interface ChangesDeliveryDockProps {
  readonly session: TaskExecutionSession
  readonly repoPath?: string
  readonly currentBranch?: string | null
  readonly fileCount: number
  readonly onRefreshChanges: () => void
  readonly onOpenDelivery: (
    preferredMode?: DeliveryTabMode,
    repoKey?: string,
  ) => void
}

function normalizeRepoKey(raw?: string): string {
  if (!raw) return '.'
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return cleaned || '.'
}

function folderHint(rawPath?: string): string | null {
  if (!rawPath) return null
  return rawPath.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? null
}

function resolveMemberContext(
  session: TaskExecutionSession,
  repoPath: string | undefined,
  currentBranch: string | null | undefined,
): {
  readonly memberKey: string
  readonly isolation: 'worktree' | 'direct'
  readonly sourceBranch: string | null
  readonly targetBranch: string | null
  readonly worktreeHint: string | null
  readonly remoteName: string
  readonly canDirectAdopt: boolean
} {
  const normalizedKey = normalizeRepoKey(repoPath)
  const child = session.workspace.childWorktrees?.find(item => normalizeRepoKey(item.relPath) === normalizedKey)
  const directMember = session.workspace.directMembers?.find(item => normalizeRepoKey(item.relPath) === normalizedKey)
  const savedRemote = session.codeDelivery?.choices?.[child?.relPath ?? directMember?.relPath ?? normalizedKey]?.remote
  const remoteName = savedRemote?.trim() || 'origin'

  if (session.workspace.isolation === 'worktree') {
    if (child) {
      return {
        memberKey: child.relPath,
        isolation: 'worktree',
        sourceBranch: child.worktreeBranch,
        targetBranch: session.workspace.targetBranches?.[child.relPath] ?? child.baseBranch ?? currentBranch ?? null,
        worktreeHint: folderHint(child.worktreePath),
        remoteName,
        canDirectAdopt: true,
      }
    }
    if (directMember) {
      const target = session.workspace.targetBranches?.[directMember.relPath] ?? directMember.baseBranch ?? currentBranch ?? null
      return {
        memberKey: directMember.relPath,
        isolation: 'direct',
        sourceBranch: currentBranch ?? target,
        targetBranch: target,
        worktreeHint: null,
        remoteName,
        canDirectAdopt: false,
      }
    }
    if (normalizedKey === '.') {
      return {
        memberKey: '.',
        isolation: 'worktree',
        sourceBranch: session.workspace.worktreeBranch ?? currentBranch ?? null,
        targetBranch: session.workspace.targetBranches?.['.'] ?? session.workspace.baseBranch ?? currentBranch ?? null,
        worktreeHint: folderHint(session.workspace.worktreePath),
        remoteName,
        canDirectAdopt: Boolean(session.workspace.worktreePath),
      }
    }
    return {
      memberKey: normalizedKey,
      isolation: 'direct',
      sourceBranch: currentBranch ?? null,
      targetBranch: currentBranch ?? null,
      worktreeHint: null,
      remoteName,
      canDirectAdopt: false,
    }
  }

  const memberKey = directMember?.relPath ?? normalizedKey
  const target = session.workspace.targetBranches?.[memberKey]
    ?? directMember?.baseBranch
    ?? session.workspace.baseBranch
    ?? currentBranch
    ?? null
  return {
    memberKey,
    isolation: 'direct',
    sourceBranch: currentBranch ?? target,
    targetBranch: target,
    worktreeHint: null,
    remoteName,
    canDirectAdopt: false,
  }
}

export function ChangesDeliveryDock({
  session,
  repoPath,
  currentBranch,
  fileCount,
  onRefreshChanges,
  onOpenDelivery,
}: ChangesDeliveryDockProps): JSX.Element {
  const canInteract = useInteractionGuard()
  const signal = useInteractionSignal()
  const adoptChanges = useTaskExecutions(state => state.adoptChanges)
  const inFlightRef = useRef(false)
  const [hoverPhase, setHoverPhase] = useState<GitDeliveryGraphPhase | null>(null)
  const [adopting, setAdopting] = useState(false)
  const [localAdopted, setLocalAdopted] = useState(false)
  const [conflictError, setConflictError] = useState('')
  const [mismatchWarning, setMismatchWarning] = useState('')

  const resolved = useMemo(
    () => resolveMemberContext(session, repoPath, currentBranch),
    [currentBranch, repoPath, session],
  )

  useEffect(() => {
    setHoverPhase(null)
    setLocalAdopted(false)
    setConflictError('')
    setMismatchWarning('')
  }, [resolved.memberKey, session.id])

  const effectiveFileCount = useMemo(() => {
    if (fileCount > 0) return fileCount
    return session.delivery?.files.length ?? 0
  }, [fileCount, session.delivery?.files.length])

  const latestAdoption = useMemo(() => {
    const records = session.adoptionRecords
    if (!records?.length) return undefined
    for (let i = records.length - 1; i >= 0; i -= 1) {
      if (records[i].key === resolved.memberKey) return records[i]
    }
    return undefined
  }, [resolved.memberKey, session.adoptionRecords])

  const latestPush = useMemo(() => {
    const records = session.codeDelivery?.records
    if (!records?.length) return undefined
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i]
      if (rec.key === resolved.memberKey && rec.action === 'push' && rec.status === 'succeeded') return rec
    }
    return undefined
  }, [resolved.memberKey, session.codeDelivery?.records])

  const settledInLocal = localAdopted || (resolved.isolation === 'worktree' && latestAdoption?.state === 'applied' && effectiveFileCount === 0)

  const phase: GitDeliveryGraphPhase = useMemo(() => {
    if (adopting) return 'running-local'
    if (conflictError) return 'conflict'
    if (hoverPhase) return hoverPhase
    if (settledInLocal) return 'in-local'
    if (latestPush && effectiveFileCount === 0) {
      return latestPush.mode === 'review' ? 'pr-opened' : 'pushed'
    }
    return 'idle'
  }, [adopting, conflictError, effectiveFileCount, hoverPhase, latestPush, settledInLocal])

  const clearHover = useCallback(() => setHoverPhase(null), [])

  const handleAdoptLocal = useCallback(async (allowJiraMismatch = false) => {
    if (inFlightRef.current || !canInteract()) return
    if (!resolved.canDirectAdopt) {
      onOpenDelivery('adopt', resolved.memberKey)
      return
    }
    const client = taskExecutionApi()
    if (!client?.previewAdoption) {
      setConflictError('请重启 Crux 桌面端后重试。')
      return
    }
    inFlightRef.current = true
    setAdopting(true)
    setConflictError('')
    setMismatchWarning('')
    try {
      const preview = await client.previewAdoption({ sessionId: session.id })
      if (!canInteract() || signal?.aborted) return
      if (!preview.ok) {
        setConflictError(preview.error)
        return
      }
      const member = preview.data.members.find(item => item.key === resolved.memberKey)
      if (!member) {
        onOpenDelivery('adopt', resolved.memberKey)
        return
      }
      if (member.applied) {
        setLocalAdopted(true)
        onRefreshChanges()
        return
      }
      const mismatch = Boolean(member.branch && member.target && member.branch !== member.target)
      if (mismatch) {
        setConflictError(`原项目当前在 ${member.branch}，请切到 ${member.target}`)
        return
      }
      if (member.problem) {
        setConflictError(member.problem)
        return
      }
      if (!member.target || member.files.length === 0) {
        setConflictError('暂无可合回改动')
        return
      }
      if (member.jiraMismatch && !allowJiraMismatch) {
        setMismatchWarning(`Jira 修复版本 ${member.jiraMismatch.jiraVersion} ≠ 当前分支 ${member.jiraMismatch.targetBranch}`)
        return
      }
      const response = await adoptChanges({
        sessionId: session.id,
        revision: preview.data.revision,
        selected: [member.key],
      })
      if (!canInteract() || signal?.aborted) return
      if (!response.ok) {
        setConflictError(response.error)
        return
      }
      setLocalAdopted(true)
      onRefreshChanges()
    } catch {
      if (canInteract() && !signal?.aborted) {
        setConflictError('合回结果待核对，请检查原项目。')
      }
    } finally {
      inFlightRef.current = false
      setAdopting(false)
    }
  }, [adoptChanges, canInteract, onOpenDelivery, onRefreshChanges, resolved.canDirectAdopt, resolved.memberKey, session.id, signal])

  return (
    <section className="conversation-changes-dock" aria-label="代码交付">
      <GitDeliveryGraph
        compact
        isolation={resolved.isolation}
        sourceBranch={resolved.sourceBranch}
        targetBranch={resolved.targetBranch}
        remoteName={resolved.remoteName}
        worktreeHint={resolved.worktreeHint}
        fileCount={effectiveFileCount}
        phase={phase}
      />

      {mismatchWarning && !conflictError && (
        <div className="conversation-changes-dock-alert my-decision-enter" data-tone="warning" role="status">
          <span className="min-w-0 flex-1 break-words">{mismatchWarning}</span>
          <div className="conversation-changes-dock-alert-actions">
            <Button
              size="sm"
              variant="soft"
              disabled={adopting}
              onClick={() => void handleAdoptLocal(true)}
            >
              仍合回
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onOpenDelivery('adopt', resolved.memberKey)}
            >
              详情
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setMismatchWarning('')}
            >
              关闭
            </Button>
          </div>
        </div>
      )}

      {conflictError && (
        <div className="conversation-changes-dock-alert my-decision-enter" role="alert">
          <span className="min-w-0 flex-1 break-words">{conflictError}</span>
          <div className="conversation-changes-dock-alert-actions">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onOpenDelivery('adopt', resolved.memberKey)}
            >
              详情
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setConflictError('')}
            >
              关闭
            </Button>
          </div>
        </div>
      )}

      <div className="conversation-changes-dock-actions">
        {resolved.isolation === 'worktree' && localAdopted ? (
          <>
            <TaskEditorActions
              sessionId={session.id}
              memberKey={resolved.memberKey}
              location="original"
            />
            <Button
              size="sm"
              variant="primary"
              onMouseEnter={() => setHoverPhase('hover-push-local')}
              onFocus={() => setHoverPhase('hover-push-local')}
              onMouseLeave={clearHover}
              onBlur={clearHover}
              onClick={() => onOpenDelivery('direct', resolved.memberKey)}
            >
              <ArrowUpFromLine size={13} aria-hidden="true" />
              <span>继续提交推送</span>
            </Button>
          </>
        ) : resolved.isolation === 'worktree' ? (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={adopting}
              aria-busy={adopting}
              onMouseEnter={() => setHoverPhase('hover-local')}
              onFocus={() => setHoverPhase('hover-local')}
              onMouseLeave={clearHover}
              onBlur={clearHover}
              onClick={() => void handleAdoptLocal()}
            >
              {adopting
                ? <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden="true" />
                : <GitMerge size={13} aria-hidden="true" />}
              <span>合回当前分支</span>
            </Button>
            <div className="conversation-changes-dock-primary">
              <Button
                size="sm"
                variant="primary"
                disabled={adopting}
                onMouseEnter={() => setHoverPhase('hover-push')}
                onFocus={() => setHoverPhase('hover-push')}
                onMouseLeave={clearHover}
                onBlur={clearHover}
                onClick={() => onOpenDelivery('direct', resolved.memberKey)}
              >
                <ArrowUpFromLine size={13} aria-hidden="true" />
                <span>合入并推送</span>
              </Button>
              <Dropdown
                align="right"
                placement="top"
                width={184}
                disabled={adopting}
                trigger={({ open, toggle }) => (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={adopting}
                    aria-label="更多交付方式"
                    title="更多交付方式"
                    aria-expanded={open}
                    aria-haspopup="menu"
                    onClick={toggle}
                  >
                    <ChevronDown size={13} aria-hidden="true" />
                  </Button>
                )}
              >
                {(dismiss) => (
                  <>
                    <DropdownItem
                      icon={<GitCommitHorizontal size={14} aria-hidden="true" />}
                      onPointerEnter={() => setHoverPhase('hover-commit-local')}
                      onFocus={() => setHoverPhase('hover-commit-local')}
                      onPointerLeave={clearHover}
                      onClick={() => {
                        dismiss()
                        clearHover()
                        onOpenDelivery('local', resolved.memberKey)
                      }}
                    >
                      本地提交
                    </DropdownItem>
                    <DropdownItem
                      icon={<GitPullRequest size={14} aria-hidden="true" />}
                      onPointerEnter={() => setHoverPhase('hover-pr')}
                      onFocus={() => setHoverPhase('hover-pr')}
                      onPointerLeave={clearHover}
                      onClick={() => {
                        dismiss()
                        clearHover()
                        onOpenDelivery('review', resolved.memberKey)
                      }}
                    >
                      推送分支提 PR
                    </DropdownItem>
                    <DropdownDivider />
                    <DropdownItem
                      icon={<SlidersHorizontal size={14} aria-hidden="true" />}
                      onPointerEnter={clearHover}
                      onClick={() => {
                        dismiss()
                        clearHover()
                        onOpenDelivery('adopt', resolved.memberKey)
                      }}
                    >
                      完整交付…
                    </DropdownItem>
                  </>
                )}
              </Dropdown>
            </div>
          </>
        ) : (
          <>
            <Button
              size="sm"
              variant="outline"
              onMouseEnter={() => setHoverPhase('hover-commit-local')}
              onFocus={() => setHoverPhase('hover-commit-local')}
              onMouseLeave={clearHover}
              onBlur={clearHover}
              onClick={() => onOpenDelivery('local', resolved.memberKey)}
            >
              <GitCommitHorizontal size={13} aria-hidden="true" />
              <span>本地提交</span>
            </Button>
            <div className="conversation-changes-dock-primary">
              <Button
                size="sm"
                variant="primary"
                onMouseEnter={() => setHoverPhase('hover-push')}
                onFocus={() => setHoverPhase('hover-push')}
                onMouseLeave={clearHover}
                onBlur={clearHover}
                onClick={() => onOpenDelivery('direct', resolved.memberKey)}
              >
                <ArrowUpFromLine size={13} aria-hidden="true" />
                <span>提交并推送</span>
              </Button>
              <Dropdown
                align="right"
                placement="top"
                width={168}
                trigger={({ open, toggle }) => (
                  <Button
                    size="sm"
                    variant="outline"
                    aria-label="更多交付方式"
                    title="更多交付方式"
                    aria-expanded={open}
                    aria-haspopup="menu"
                    onClick={toggle}
                  >
                    <ChevronDown size={13} aria-hidden="true" />
                  </Button>
                )}
              >
                {(dismiss) => (
                  <>
                    <DropdownItem
                      icon={<SlidersHorizontal size={14} aria-hidden="true" />}
                      onClick={() => {
                        dismiss()
                        clearHover()
                        onOpenDelivery(undefined, resolved.memberKey)
                      }}
                    >
                      完整交付…
                    </DropdownItem>
                  </>
                )}
              </Dropdown>
            </div>
          </>
        )}
      </div>
    </section>
  )
}

import { FolderGit2, FolderPlus, RefreshCw, Star, Terminal, Unlink } from 'lucide-react'
import { useCallback, useContext, useMemo, type JSX } from 'react'
import { hasIpc } from '@/api'
import { useCrux } from '@/crux/store'
import { GitWorkbench } from '@/my/git/GitWorkbench'
import { projectNameFromPath, projectRootKey } from '@/my/navigation'
import { Button, EmptyState } from '@/my/ui'
import { WorkspaceHostContext } from '@workspace/workspace-host'
import { cruxSpaceContextApi, useSpaceGitRepos } from './space-git-repos'

export function SpaceGitPage({ host = 'desktop' }: { host?: 'desktop' | 'web' }): JSX.Element {
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const snapshot = useCrux((s) => s.snapshot)
  const openTask = useCrux((s) => s.openTask)
  const setModule = useCrux((s) => s.setModule)
  const { openTerminal } = useContext(WorkspaceHostContext)

  const repos = useSpaceGitRepos(currentSpaceId)
  const space = useMemo(
    () => snapshot?.spaces.find((item) => item.id === currentSpaceId) ?? null,
    [snapshot?.spaces, currentSpaceId]
  )

  const knownTaskIds = useMemo(() => {
    const ids = new Set<string>()
    for (const task of snapshot?.tasks ?? []) {
      if (!currentSpaceId || task.spaceId === currentSpaceId) {
        ids.add(task.id)
      }
    }
    return ids
  }, [snapshot?.tasks, currentSpaceId])

  const handleOpenTask = useCallback(
    (taskId: string): void => {
      setModule('tasks')
      openTask(taskId)
    },
    [openTask, setModule]
  )

  const spaceContextBridge = host !== 'web' ? cruxSpaceContextApi() : null

  if (host === 'web' || !hasIpc) {
    return (
      <div className="flex h-full flex-1 items-center justify-center p-6">
        <EmptyState
          icon={<FolderGit2 size={22} />}
          title="仅桌面端支持本机 Git 仓库"
        />
      </div>
    )
  }

  if (!spaceContextBridge) {
    return (
      <div className="flex h-full flex-1 items-center justify-center p-6">
        <EmptyState
          icon={<RefreshCw size={22} />}
          title="桌面端主进程待重启"
          description="重启应用以加载空间仓库通道"
        />
      </div>
    )
  }

  if (!repos.loaded && !repos.selectedPath) {
    return <div className="flex h-full min-h-0 min-w-0 flex-1 bg-my-canvas" aria-busy="true" />
  }

  if (!repos.selectedPath) {
    return (
      <div
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-my-canvas p-6"
        aria-label={space ? `${space.name} Git 仓库` : '空间 Git 仓库'}
      >
        <EmptyState
          icon={<FolderGit2 size={24} />}
          title={space ? `${space.name} 暂无绑定仓库` : '暂无绑定仓库'}
          action={
            <Button
              size="sm"
              variant="primary"
              disabled={repos.picking || !currentSpaceId}
              onClick={() => void repos.pickAndAddRepo()}
            >
              <FolderPlus size={14} aria-hidden="true" />
              {repos.picking ? '选择中…' : '绑定仓库'}
            </Button>
          }
        />
        {repos.pickError && (
          <p role="alert" className="text-my-xs text-my-danger-text">{repos.pickError}</p>
        )}
      </div>
    )
  }

  const selectedKey = projectRootKey(repos.selectedPath)
  const isBound = repos.boundRepos.some((item) => projectRootKey(item.path) === selectedKey)
  const isDefault = Boolean(
    isBound && repos.defaultRepoPath && projectRootKey(repos.defaultRepoPath) === selectedKey
  )
  const isWorktree = repos.selectedChoice?.kind === 'worktree'

  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-my-canvas"
      aria-label={space ? `${space.name} Git 仓库` : '空间 Git 仓库'}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-my-line bg-my-canvas px-4 py-1.5">
        {isBound ? (
          <>
            {isDefault ? (
              <span className="my-chip inline-flex items-center gap-1 text-my-secondary">
                <Star size={11} aria-hidden="true" />
                默认仓库
              </span>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void repos.setDefaultRepo(repos.selectedPath)}
              >
                <Star size={13} aria-hidden="true" />
                设为默认
              </Button>
            )}
            <span
              className="min-w-0 flex-1 truncate font-mono text-my-xs text-my-tertiary"
              title={repos.selectedPath}
            >
              {repos.selectedPath}
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void repos.removePinnedRepo(repos.selectedPath!)}
            >
              <Unlink size={13} aria-hidden="true" />
              解绑
            </Button>
          </>
        ) : isWorktree ? (
          <>
            <span className="my-chip text-my-secondary">
              {repos.selectedChoice?.sourceLabel ?? '任务工作树'}
            </span>
            <span
              className="min-w-0 flex-1 truncate font-mono text-my-xs text-my-tertiary"
              title={repos.selectedPath}
            >
              {repos.selectedPath}
            </span>
            {repos.selectedChoice?.taskId && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => handleOpenTask(repos.selectedChoice!.taskId!)}
              >
                查看任务
              </Button>
            )}
          </>
        ) : (
          <>
            <span
              className="min-w-0 flex-1 truncate font-mono text-my-xs text-my-tertiary"
              title={repos.selectedPath}
            >
              {repos.selectedPath}
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void repos.pinPath(repos.selectedPath!)}
            >
              绑定到空间
            </Button>
          </>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-2">
          {openTerminal && repos.selectedPath && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => openTerminal({
                cwd: repos.selectedPath!,
                label: projectNameFromPath(repos.selectedPath!),
                source: 'space-git',
              })}
            >
              <Terminal size={13} aria-hidden="true" />
              终端
            </Button>
          )}
          {repos.boundRepos.length > 0 && (
            <span className="text-my-xs tabular-nums text-my-tertiary">
              {repos.boundRepos.length} 个仓库
            </span>
          )}
          <Button
            size="sm"
            variant="soft"
            disabled={repos.picking || !currentSpaceId}
            onClick={() => void repos.pickAndAddRepo()}
          >
            <FolderPlus size={14} aria-hidden="true" />
            {repos.picking ? '选择中…' : '绑定仓库'}
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        <GitWorkbench
          root={repos.selectedPath}
          mode="page"
          frameless
          repoChoices={repos.choices}
          pickingRepo={repos.picking}
          pickError={repos.pickError}
          knownTaskIds={knownTaskIds}
          emptyTitle={space ? `${space.name} 暂无绑定仓库` : '暂无绑定仓库'}
          onSelectRepo={repos.selectPath}
          onPickRepo={() => void repos.pickAndAddRepo()}
          onRemovePinnedRepo={(path) => void repos.removePinnedRepo(path)}
          onOpenTask={handleOpenTask}
        />
      </div>
    </div>
  )
}

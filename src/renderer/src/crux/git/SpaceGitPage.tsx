import { FolderGit2 } from 'lucide-react'
import { useCallback, useMemo, type JSX } from 'react'
import { useCrux } from '@/crux/store'
import { GitWorkbench } from '@/my/git/GitWorkbench'
import { EmptyState } from '@/my/ui'
import { useSpaceGitRepos } from './space-git-repos'

export function SpaceGitPage({ host = 'desktop' }: { host?: 'desktop' | 'web' }): JSX.Element {
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const snapshot = useCrux((s) => s.snapshot)
  const openTask = useCrux((s) => s.openTask)
  const setModule = useCrux((s) => s.setModule)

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

  if (host === 'web') {
    return (
      <div className="flex h-full flex-1 items-center justify-center p-6">
        <EmptyState
          icon={<FolderGit2 size={22} />}
          title="仅桌面端支持本机 Git 仓库"
        />
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-my-canvas" aria-label={space ? `${space.name} Git 仓库` : '空间 Git 仓库'}>
      <GitWorkbench
        root={repos.selectedPath}
        mode="page"
        frameless
        repoChoices={repos.choices}
        pickingRepo={repos.picking}
        pickError={repos.pickError}
        knownTaskIds={knownTaskIds}
        emptyTitle={space ? `「${space.name}」尚未关联本地仓库` : '尚未关联本地 Git 仓库'}
        onSelectRepo={repos.selectPath}
        onPickRepo={() => void repos.pickAndAddRepo()}
        onRemovePinnedRepo={repos.removePinnedRepo}
        onOpenTask={handleOpenTask}
      />
    </div>
  )
}

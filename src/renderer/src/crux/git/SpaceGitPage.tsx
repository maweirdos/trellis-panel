import { useCallback, useMemo, type JSX } from 'react'
import { FolderGit2 } from 'lucide-react'
import { EmptyState } from '../../my/ui'
import { GitWorkbench } from '../../my/git/GitWorkbench'
import { useCrux } from '../store'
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
          title="请在桌面端查看本机 Git 仓库"
          description="Web 端无法直接访问本机代码仓库，打开 Crux 桌面端即可在此空间内查看提交历史与工作区更改。"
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
        emptyDescription="关联一次本地代码目录后，本空间内随时可查看提交图谱、代码差异并直接暂存与提交，无需先打开全局项目。"
        onSelectRepo={repos.selectPath}
        onPickRepo={() => void repos.pickAndAddRepo()}
        onRemovePinnedRepo={repos.removePinnedRepo}
        onOpenTask={handleOpenTask}
      />
    </div>
  )
}

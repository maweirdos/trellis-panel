import { useMemo, useState, type JSX } from 'react'
import { useApp } from '../../store'
import { projectChoices, projectNameFromPath, projectRootKey } from '../navigation'
import { GitWorkbench } from './GitWorkbench'
import type { GitRepoChoice } from './types'

/** DevTools Git view: single surface, supports switching recent repos without forcing global open. */
export function GitViewer({ root }: { root: string | null }): JSX.Element {
  const recentProjects = useApp((s) => s.settings?.recentProjects)
  const [pickedRoot, setPickedRoot] = useState<string | null>(null)

  const repoChoices = useMemo<GitRepoChoice[]>(() => {
    const paths = projectChoices(root, recentProjects ?? [])
    return paths.map((dir) => ({
      path: dir,
      name: projectNameFromPath(dir),
      kind: root && projectRootKey(dir) === projectRootKey(root) ? 'space-repo' : 'recent',
      sourceLabel: root && projectRootKey(dir) === projectRootKey(root) ? '当前本地工程' : '最近打开'
    }))
  }, [root, recentProjects])

  const effectiveRoot = pickedRoot ?? root ?? repoChoices[0]?.path ?? null

  return (
    <section aria-label="Git 视图" className="my-git-viewer flex h-full min-h-0 flex-col">
      <GitWorkbench
        key={projectRootKey(effectiveRoot) ?? 'none'}
        root={effectiveRoot}
        mode="page"
        repoChoices={repoChoices}
        onSelectRepo={setPickedRoot}
        emptyTitle="尚未选择本地 Git 仓库"
        emptyDescription="可先在左侧空间里打开「Git」关联空间仓库，或打开一个本机项目目录。"
      />
    </section>
  )
}

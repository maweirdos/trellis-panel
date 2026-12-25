// 本机开发工具：项目只读 Git 查看与应用运行配置。
import type { JSX } from 'react'
import { ApplicationRuntimeView } from '@/applications/ApplicationPanel'
import { GitViewer } from '@/my/git/GitViewer'
import { PageContent } from '@/my/layout/PageLayout'
import { projectRootKey } from '@/my/navigation'
import { useMy } from '@/my/store'
import { useApp } from '@/store'

export function DevToolsPage(): JSX.Element {
  const root = useApp((state) => state.snapshot?.meta.root ?? null)
  const rootKey = projectRootKey(root)
  const toolView = useMy((state) => state.toolView)
  return (
    <PageContent key={rootKey ?? 'preview'} className="my-locked-canvas">
      <div className="my-locked-scroll">
        {toolView === 'run' ? <ApplicationRuntimeView /> : <GitViewer root={root} />}
      </div>
    </PageContent>
  )
}

import { useShallow } from 'zustand/react/shallow'
import { useEffect, useLayoutEffect, type JSX } from 'react'
import { useApp } from '../../store'
import { hasIpc } from '../../api'
import { useMy } from '../store'
import { projectRootKey } from '../navigation'
import { PageToolbar } from '../layout/PageLayout'
import { Button, EmptyState, Tabs } from '../ui'
import { WorkItemsPage } from './WorkItemsPage'
import { TaskWorkspace } from '../../crux/TaskWorkspace'
import { useCrux } from '../../crux/store'
import { useCollaborationWorkspace } from '../../crux/CruxApp'
import { ConnectionPanel } from '../../crux/ConnectionPanel'
import { NewTaskModal } from '../../crux/pages/TaskDetailDrawer'

function PersonalTeamTasks(): JSX.Element {
  useCollaborationWorkspace()
  const { snapshot, loadError, bootstrap, createTaskOpen, createTaskContext, setCreateTaskOpen } = useCrux(useShallow((s) => ({ snapshot: s.snapshot, loadError: s.loadError, bootstrap: s.bootstrap, createTaskOpen: s.createTaskOpen, createTaskContext: s.createTaskContext, setCreateTaskOpen: s.setCreateTaskOpen })))
  useEffect(() => () => {
    useCrux.getState().openTask(null)
    useCrux.getState().setCreateTaskOpen(false)
  }, [])
  if (loadError) return <EmptyState title={loadError} action={<Button variant="outline" onClick={() => void bootstrap()}>重新加载</Button>} />
  if (!snapshot) return <div role="status" className="grid h-full place-items-center text-my-sm text-my-tertiary">正在加载团队任务…</div>
  return <>
    <TaskWorkspace scope="mine" />
    <NewTaskModal {...createTaskContext} open={createTaskOpen} onClose={() => setCreateTaskOpen(false)} />
  </>
}

/** A source switch composes the existing task pages without sharing their mutations. */
export function PersonalTasksPage(): JSX.Element {
  const chosenSource = useApp((state) => state.personalTaskSource)
  const localTaskOpen = useApp((state) => state.openTaskDir !== null)
  const root = useApp((state) => projectRootKey(state.snapshot?.meta.root))
  const source = localTaskOpen ? 'local' : chosenSource
  useLayoutEffect(() => {
    if (localTaskOpen && chosenSource !== 'local') useApp.getState().setPersonalTaskSource('local')
  }, [localTaskOpen, chosenSource])
  const selectSource = (next: 'team' | 'local'): void => {
    if (next === source) return
    useMy.getState().closeIssue()
    useMy.getState().setCreateIssueOpen(false)
    useApp.getState().showTask(null)
    useApp.getState().setPersonalTaskSource(next)
  }
  return <div className="flex h-full min-h-0 min-w-0 flex-col" data-personal-task-source={source}>
    <PageToolbar>
      <Tabs<'team' | 'local'>
        tabs={[
          { id: 'team', label: '团队任务' },
          { id: 'local', label: '本地工作' }
        ]}
        active={source}
        onChange={selectSource}
      />
      {source === 'team' && hasIpc && <div className="ml-auto shrink-0"><ConnectionPanel /></div>}
    </PageToolbar>
    <div className="min-h-0 min-w-0 flex-1 flex flex-col overflow-hidden">
      {source === 'team' ? <PersonalTeamTasks /> : root ? <WorkItemsPage key={root} /> : <EmptyState title="先打开本机项目" action={<Button variant="outline" disabled={!hasIpc} onClick={() => void useApp.getState().pickAndOpen()}>打开项目</Button>} />}
    </div>
  </div>
}

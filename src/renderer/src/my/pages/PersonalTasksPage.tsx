import { useShallow } from 'zustand/react/shallow'
import { useEffect, useLayoutEffect, type JSX } from 'react'
import { useApp } from '../../store'
import { api, hasIpc } from '../../api'
import { useMy } from '../store'
import { projectRootKey } from '../navigation'
import { PageToolbar } from '../layout/PageLayout'
import { Button, EmptyState, LazyStage, Tabs } from '../ui'
import { WorkItemsPage } from './WorkItemsPage'
import { TaskWorkspace } from '../../crux/TaskWorkspace'
import { useCrux } from '../../crux/store'
import { useCollaborationWorkspace } from '../../crux/CruxApp'
import { ConnectionPanel } from '../../crux/ConnectionPanel'
import { NewTaskModal } from '../../crux/pages/TaskDetailDrawer'

function ResumePersonalTask(): JSX.Element | null {
  const context = useCrux(state => state.workspaceContext)
  const snapshot = useCrux(state => state.snapshot)
  const openTaskId = useCrux(state => state.openTaskId)
  const owner = snapshot?.members.find(member => member.id === context.actorId && member.role === 'owner')
  const key = context.state === 'local' && owner ? JSON.stringify(['crux.local.recent', owner.id, owner.joinedAt]) : null
  const opened = snapshot?.tasks.find(item => item.id === openTaskId)
  useEffect(() => {
    if (!key || !opened) return
    try { localStorage.setItem(key, JSON.stringify([opened.spaceId, opened.id, opened.createdAt])) }
    catch { /* The task still opens when the optional local history is unavailable. */ }
  }, [key, opened?.spaceId, opened?.id, opened?.createdAt])
  if (!key || !snapshot || !owner || openTaskId) return null
  let saved: string | null
  try { saved = localStorage.getItem(key) } catch { return null }
  if (!saved) return null
  const task = snapshot.tasks.find(item => JSON.stringify([item.spaceId, item.id, item.createdAt]) === saved)
  if (!task || !snapshot.spaces.some(space => space.id === task.spaceId && space.memberIds.includes(owner.id) && !space.archived)) return null
  return <Button size="sm" variant="ghost" title={task.title} onClick={() => {
    const current = useCrux.getState()
    if (current.workspaceContext.state !== 'local' || current.workspaceContext.actorId !== owner.id ||
      !current.snapshot?.tasks.some(item => item.id === task.id && item.spaceId === task.spaceId && item.createdAt === task.createdAt)) return
    current.setCurrentSpace(task.spaceId)
    current.openTask(task.id)
  }}>继续上次任务</Button>
}

function PersonalTeamTasks(): JSX.Element {
  useCollaborationWorkspace()
  const local = useCrux(state => state.workspaceContext.state === 'local')
  const busy = useCrux(state => state.busy)
  const { snapshot, loadError, bootstrap, createTaskOpen, createTaskContext, setCreateTaskOpen } = useCrux(useShallow((s) => ({ snapshot: s.snapshot, loadError: s.loadError, bootstrap: s.bootstrap, createTaskOpen: s.createTaskOpen, createTaskContext: s.createTaskContext, setCreateTaskOpen: s.setCreateTaskOpen })))
  useEffect(() => () => {
    useCrux.getState().openTask(null)
    useCrux.getState().setCreateTaskOpen(false)
  }, [])
  if (loadError) return <EmptyState title={loadError} action={<Button variant="outline" onClick={() => void bootstrap()}>重新加载</Button>} />
  if (local && snapshot && !snapshot.spaces.length) {
    const create = async (): Promise<void> => {
      const state = useCrux.getState()
      if (state.busy || state.workspaceContext.state !== 'local') return
      const result = await state.run('创建本机工作空间', () => api.crux.createSpace({
        name: '个人任务', key: 'MY', visibility: 'private', initialized: true
      }))
      const current = useCrux.getState()
      const space = result?.ok && result.context?.state === 'local' ? result.data.spaces.find(item => item.key === 'MY') : undefined
      if (space && current.workspaceContext.state === 'local' && current.snapshot?.spaces.some(item => item.id === space.id)) {
        current.beginCreateTask({ spaceId: space.id })
      }
    }
    return <EmptyState title="还没有本机任务" description="任务和流程保存在这台电脑上。"
      action={<Button variant="soft" disabled={busy} onClick={() => void create()}>新建本机任务</Button>} />
  }
  return (
    <LazyStage variant="subview" loading={!snapshot} label={local ? '正在加载本机任务' : '正在加载团队任务'}>
      {snapshot && (
        <>
          <TaskWorkspace scope="mine" />
          <NewTaskModal {...createTaskContext} open={createTaskOpen} onClose={() => setCreateTaskOpen(false)} />
        </>
      )}
    </LazyStage>
  )
}

/** A source switch composes the existing task pages without sharing their mutations. */
export function PersonalTasksPage(): JSX.Element {
  const local = useCrux(state => state.workspaceContext.state === 'local')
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
          { id: 'team', label: local ? '本机任务' : '团队任务' },
          { id: 'local', label: '本地工作' }
        ]}
        active={source}
        onChange={selectSource}
      />
      {source === 'team' && hasIpc && <div className="ml-auto flex min-w-0 items-center gap-2">
        {local && <ResumePersonalTask />}
        <ConnectionPanel />
      </div>}
    </PageToolbar>
    <div className="min-h-0 min-w-0 flex-1 flex flex-col overflow-hidden">
      {source === 'team' ? <PersonalTeamTasks /> : root ? <WorkItemsPage key={root} /> : <EmptyState title="先打开本机项目" action={<Button variant="outline" disabled={!hasIpc} onClick={() => void useApp.getState().pickAndOpen()}>打开项目</Button>} />}
    </div>
  </div>
}

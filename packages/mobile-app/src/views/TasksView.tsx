import { Check, ChevronDown, FolderGit2, GitBranch, ListChecks, Plus, RefreshCw } from 'lucide-react'
import { useEffect, useState, type FormEvent, type JSX } from 'react'
import { BottomSheet } from '@mobile/components/BottomSheet'
import { formatRelativeTime, middleTruncate } from '@mobile/lib/format'
import { haptics } from '@mobile/native/bridge'
import { useMobileStore } from '@mobile/store/mobileStore'
import { Button, Checkbox, EmptyState, ErrorState, LazyStage, Segmented } from '@workspace/controls/ui'

type Priority = 'P0' | 'P1' | 'P2' | 'P3'
const PRIORITIES: readonly Priority[] = ['P0', 'P1', 'P2', 'P3']

function priorityTone(priority: string): 'danger' | 'warning' | 'info' | undefined {
  if (priority === 'P0') return 'danger'
  if (priority === 'P1') return 'warning'
  if (priority === 'P2') return 'info'
  return undefined
}

function taskStatusLabel(status: string, archived: boolean): { readonly label: string; readonly tone?: 'success' | 'info' | 'warning' } {
  if (archived || status === 'completed' || status === 'done') return { label: '已完成', tone: 'success' }
  if (status === 'in_progress' || status === 'running' || status === 'implementing') return { label: '进行中', tone: 'info' }
  if (status === 'blocked' || status === 'review') return { label: '待评审', tone: 'warning' }
  return { label: status || '规划中' }
}

export function TasksView(): JSX.Element {
  const projects = useMobileStore((s) => s.projects)
  const tasksProjectId = useMobileStore((s) => s.tasksProjectId)
  const tasksData = useMobileStore((s) => s.tasksData)
  const tasksError = useMobileStore((s) => s.tasksError)
  const loadingTasks = useMobileStore((s) => s.loadingTasks)
  const setTasksProjectId = useMobileStore((s) => s.setTasksProjectId)
  const refreshTasks = useMobileStore((s) => s.refreshTasks)
  const createTodo = useMobileStore((s) => s.createTodo)
  const updateTodoStatus = useMobileStore((s) => s.updateTodoStatus)

  const [section, setSection] = useState<'tasks' | 'todos'>('tasks')
  const [projectPickerOpen, setProjectPickerOpen] = useState(false)
  const [newTodoTitle, setNewTodoTitle] = useState('')
  const [newTodoPriority, setNewTodoPriority] = useState<Priority>('P2')
  const [addingTodo, setAddingTodo] = useState(false)

  useEffect(() => {
    const current = useMobileStore.getState()
    if (!current.tasksData && !current.loadingTasks && !current.tasksError) void refreshTasks()
  }, [refreshTasks])

  const tasks = tasksData?.tasks ?? []
  const todos = tasksData?.todos ?? []
  const activeProjectName =
    tasksData?.projectName ??
    projects.find((p) => p.projectId === tasksProjectId)?.name ??
    '默认工程'

  const handleAddTodo = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    const title = newTodoTitle.trim()
    if (!title || addingTodo) return
    setAddingTodo(true)
    try {
      const ok = await createTodo({
        title,
        priority: newTodoPriority,
        projectId: tasksData?.projectId ?? tasksProjectId ?? undefined,
      })
      if (ok) setNewTodoTitle('')
    } finally {
      setAddingTodo(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="mobile-topbar">
        <div className="mobile-topbar-title-group">
          <h1 className="mobile-topbar-title">任务与待办</h1>
        </div>

        {projects.length > 0 && (
          <button
            type="button"
            className="mobile-filter-chip mobile-project-picker"
            aria-haspopup="dialog"
            onClick={() => {
              haptics.impactLight()
              setProjectPickerOpen(true)
            }}
          >
            <FolderGit2 size={13} aria-hidden="true" />
            <span className="truncate">{middleTruncate(activeProjectName, 14)}</span>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
        )}

        <button
          type="button"
          className="mobile-touch-btn"
          aria-label="刷新任务"
          disabled={loadingTasks}
          onClick={() => {
            haptics.impactLight()
            void refreshTasks()
          }}
        >
          <RefreshCw
            size={16}
            className={loadingTasks ? 'animate-spin' : undefined}
            aria-hidden="true"
          />
        </button>
      </header>

      <div className="flex-none border-b border-my-line bg-my-shell px-3 py-2">
        <Segmented value={section} size="sm" ariaLabel="切换任务和待办" className="w-full">
          <button
            type="button"
            className="my-segment flex-1"
            aria-pressed={section === 'tasks'}
            onClick={() => {
              haptics.impactLight()
              setSection('tasks')
            }}
          >
            <span>Trellis 任务</span>
            {tasksData && <span className="ml-1 text-my-2xs text-my-tertiary tabular-nums">{tasks.length}</span>}
          </button>
          <button
            type="button"
            className="my-segment flex-1"
            aria-pressed={section === 'todos'}
            onClick={() => {
              haptics.impactLight()
              setSection('todos')
            }}
          >
            <span>本地待办</span>
            {tasksData && <span className="ml-1 text-my-2xs text-my-tertiary tabular-nums">{todos.length}</span>}
          </button>
        </Segmented>
      </div>

      <div className="mobile-scroll-pane px-3 pb-6 pt-3">
        <LazyStage layout="flow" variant="page" loading={!tasksData && !tasksError} revealKey={section}>
          {tasksError && (
            <ErrorState
              layout="compact"
              title={tasksData ? '刷新任务失败' : '读取任务失败'}
              diagnostic={tasksError}
              primaryAction={{ label: '重试', onClick: () => void refreshTasks() }}
              className="mb-3"
            />
          )}
          {tasksData && (section === 'tasks' ? (
            tasks.length === 0 ? (
              <EmptyState
                icon={<ListChecks size={18} aria-hidden="true" />}
                title="当前工程暂无 Trellis 任务"
              />
            ) : (
              <div className="flex flex-col gap-2">
                {tasks.map((task) => {
                  const st = taskStatusLabel(task.status, task.archived)
                  return (
                    <div key={`${task.projectId}:${task.dirName}`} className="mobile-card flex flex-col gap-1.5 p-3">
                      <div className="flex items-start justify-between gap-2">
                        <span className="my-item-title min-w-0 flex-1">{task.title}</span>
                        <span className="mobile-status-pill shrink-0" data-tone={st.tone}>
                          {st.label}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="mobile-status-pill"
                          data-tone={priorityTone(task.priority)}
                        >
                          {task.priority}
                        </span>
                        {task.phase && <span className="mobile-status-pill">{task.phase}</span>}
                        {task.branch && (
                          <span className="mobile-status-pill">
                            <GitBranch size={11} aria-hidden="true" />
                            <span>{middleTruncate(task.branch, 20)}</span>
                          </span>
                        )}
                        {task.updatedAt && (
                          <span className="ml-auto text-my-2xs text-my-tertiary tabular-nums">
                            {formatRelativeTime(task.updatedAt)}
                          </span>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )
          ) : (
            <div className="flex flex-col gap-3">
              {/* Quick-add todo form */}
              <form onSubmit={(e) => void handleAddTodo(e)} className="mobile-card flex flex-col gap-2 p-3">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    className="my-input min-w-0 flex-1"
                    aria-label="待办事项"
                    placeholder="待办事项"
                    value={newTodoTitle}
                    onChange={(e) => setNewTodoTitle(e.target.value)}
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    disabled={addingTodo || !newTodoTitle.trim()}
                  >
                    <Plus size={15} aria-hidden="true" />
                    <span>添加</span>
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-my-2xs text-my-tertiary">优先级</span>
                  {PRIORITIES.map((p) => (
                    <button
                      key={p}
                      type="button"
                      className="mobile-filter-chip"
                      aria-pressed={newTodoPriority === p}
                      onClick={() => {
                        haptics.impactLight()
                        setNewTodoPriority(p)
                      }}
                    >
                      {p}
                    </button>
                  ))}
                </div>
              </form>

              {todos.length === 0 ? (
                <EmptyState
                  size="compact"
                  icon={<ListChecks size={18} aria-hidden="true" />}
                  title="暂无本地待办"
                />
              ) : (
                <div className="flex flex-col gap-2">
                  {todos.map((todo) => {
                    const done = todo.status !== 'pending'
                    return (
                      <div
                        key={todo.id}
                        className="mobile-card flex items-start gap-2.5 p-3"
                      >
                        <div className="pt-0.5">
                          <Checkbox
                            checked={done}
                            ariaLabel={`标记 ${todo.title} ${done ? '未完成' : '已完成'}`}
                            onChange={(checked) => {
                              void updateTodoStatus(
                                todo.id,
                                checked ? 'converted' : 'pending',
                                todo.projectId,
                              )
                            }}
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div
                            className={
                              done
                                ? 'my-item-title line-through text-my-tertiary'
                                : 'my-item-title'
                            }
                          >
                            {todo.title}
                          </div>
                          {todo.description && (
                            <div className="my-item-description mt-0.5 line-clamp-2">
                              {todo.description}
                            </div>
                          )}
                          <div className="mt-1.5 flex items-center gap-1.5">
                            <span
                              className="mobile-status-pill"
                              data-tone={priorityTone(todo.priority)}
                            >
                              {todo.priority}
                            </span>
                            <span className="text-my-2xs text-my-tertiary tabular-nums">
                              {formatRelativeTime(todo.createdAt)}
                            </span>
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          ))}
        </LazyStage>
      </div>

      {/* Project selector BottomSheet */}
      <BottomSheet
        open={projectPickerOpen}
        onClose={() => setProjectPickerOpen(false)}
        title="选择工程目录"
      >
        <div className="flex flex-col gap-1">
          {projects.map((proj) => {
            const selected = (tasksData?.projectId ?? tasksProjectId) === proj.projectId
            return (
              <button
                key={proj.projectId}
                type="button"
                className="mobile-sheet-option"
                aria-pressed={selected}
                onClick={() => {
                  setTasksProjectId(proj.projectId)
                  setProjectPickerOpen(false)
                }}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{proj.name}</span>
                  <span className="block truncate font-mono text-my-2xs text-my-tertiary">
                    {middleTruncate(proj.cwd, 42)}
                  </span>
                </span>
                <Check size={15} className="mobile-option-check" aria-hidden="true" />
              </button>
            )
          })}
        </div>
      </BottomSheet>
    </div>
  )
}

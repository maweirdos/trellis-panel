import { WorkerPoolContextProvider } from '@pierre/diffs/react'
import { ChevronRight, FileCode, Folder, RefreshCw } from 'lucide-react'
import { createContext, useContext, useEffect, useMemo, useState, type JSX, type ReactNode } from 'react'
import { api } from '@/api'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { Button } from '@/my/ui'
import { useInteractionGuard } from '@/utils/interaction-scope'
import type { ProjectWorkbenchAction, ProjectWorkbenchInput, ProjectWorkbenchResult } from '@shared/conversation/project-workbench'
import { CodeLoadingSkeleton } from './CodeLoadingSkeleton'
import { SourceCodePreview } from './SourceCodePreview'
import { conversationError } from './conversation-error'
import type { ConversationFilesSurface, ConversationRightPanelSurface } from './conversationRightPanelStore'
import { PIERRE_WORKER_HIGHLIGHTER_OPTIONS, PIERRE_WORKER_POOL_OPTIONS } from './readableDiffTheme'

type ProjectTarget = Omit<ProjectWorkbenchInput, 'action'>
type ReadState = { result?: ProjectWorkbenchResult; error?: string; refreshing?: boolean }
const ProjectTabActive = createContext(true)

function useProjectRead(target: ProjectTarget, action: ProjectWorkbenchAction | undefined, refresh: number, enabled = true): ReadState {
  const canInteract = useInteractionGuard()
  const tabActive = useContext(ProjectTabActive) && enabled
  const input = action ? JSON.stringify({ ...target, action } satisfies ProjectWorkbenchInput) : null
  const [read, setRead] = useState<{ input: string; refresh: number; state: ReadState }>()
  useEffect(() => {
    if (!input || !tabActive || !canInteract()) return
    let current = true
    const request: ProjectWorkbenchInput = JSON.parse(input)
    void api.conversationProjectWorkbench(request).then(result => {
      if (current && canInteract()) setRead({ input, refresh, state: { result } })
    }).catch(error => {
      if (current && canInteract()) setRead({ input, refresh, state: { error: conversationError(error) } })
    })
    return () => { current = false }
  }, [input, refresh, tabActive, canInteract])
  if (!read || read.input !== input) return {}
  return read.refresh === refresh ? read.state : { ...read.state, refreshing: true }
}

function ProjectReadStatus({ read, retry }: { read: ReadState; retry(): void }): JSX.Element {
  const error = read.error ?? (read.result && !read.result.ok ? read.result.error : undefined)
  return error ? <FeedbackNotice variant="bar-compact" tone="error" title="读取失败" description={error}
    actions={<Button size="sm" variant="outline" onClick={retry}>重试</Button>} />
    : <CodeLoadingSkeleton label="正在读取" />
}

function ProjectToolbar({ title, children }: { title: string; children?: ReactNode }): JSX.Element {
  return <div className="conversation-project-toolbar">
    <h2 className="my-item-title">{title}</h2>{children}
  </div>
}

function ProjectFile({ target, path, line, selected }: { target: ProjectTarget; path: string; line?: number; selected: boolean }): JSX.Element {
  const [refresh, reload] = useState(0)
  const read = useProjectRead(target, { kind: 'file', path }, refresh)
  const result = read.result
  const text = result?.ok && result.kind === 'file' ? result.text : undefined
  return <>
    <ProjectToolbar title={path}>
      {line !== undefined && <span className="conversation-changes-line-badge tabular-nums">L{line}</span>}
      <button type="button" className="my-icon-control" aria-label="刷新文件"
        onClick={() => reload(value => value + 1)}><RefreshCw size={14} aria-hidden="true" /></button>
    </ProjectToolbar>
    {text !== undefined ? (
      <SourceCodePreview
        key={`${path}:${refresh}`}
        path={path}
        contents={text}
        wrapLines
        focusLine={line}
        selected={selected}
        cachePrefix={`project-file:${target.threadId}`}
      />
    ) : <ProjectReadStatus read={read} retry={() => reload(value => value + 1)} />}
  </>
}

function ProjectFilesBrowser({
  target,
  directory,
  onSelectDirectory,
  onOpenFile,
}: {
  readonly target: ProjectTarget
  readonly directory?: string
  readonly onSelectDirectory: (directory?: string) => void
  readonly onOpenFile: (path: string) => void
}): JSX.Element {
  const [refresh, reload] = useState(0)
  const action = useMemo<ProjectWorkbenchAction>(
    () => (directory ? { kind: 'files', directory } : { kind: 'files' }),
    [directory],
  )
  const read = useProjectRead(target, action, refresh)
  const result = read.result
  const entries = result?.ok && result.kind === 'files' ? result.entries : undefined
  const sortedEntries = useMemo(() => {
    if (!entries) return undefined
    return [...entries].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    })
  }, [entries])

  const segments = useMemo(
    () => (directory ? directory.split('/').filter(Boolean) : []),
    [directory],
  )

  return (
    <div className="conversation-files-browser">
      <div className="conversation-files-bar">
        <nav className="conversation-files-crumbs" aria-label="目录路径">
          <button
            type="button"
            className="conversation-files-crumb"
            aria-current={segments.length === 0 ? 'location' : undefined}
            onClick={() => onSelectDirectory(undefined)}
          >
            根目录
          </button>
          {segments.map((segment, index) => {
            const nextDir = segments.slice(0, index + 1).join('/')
            const isCurrent = index === segments.length - 1
            return (
              <span key={nextDir} className="conversation-files-crumb-node">
                <ChevronRight size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                <button
                  type="button"
                  className="conversation-files-crumb"
                  aria-current={isCurrent ? 'location' : undefined}
                  onClick={() => onSelectDirectory(nextDir)}
                >
                  {segment}
                </button>
              </span>
            )
          })}
        </nav>
        <button
          type="button"
          className="my-icon-control shrink-0"
          aria-label="刷新目录"
          onClick={() => reload(value => value + 1)}
        >
          <RefreshCw size={13} aria-hidden="true" />
        </button>
      </div>

      {sortedEntries ? (
        sortedEntries.length === 0 ? (
          <div className="conversation-files-empty">空目录</div>
        ) : (
          <ul className="conversation-files-list my-scrollbar" role="list" aria-label="项目文件列表">
            {sortedEntries.map(entry => (
              <li key={entry.path}>
                <button
                  type="button"
                  className="conversation-files-row"
                  title={entry.path}
                  onClick={() => {
                    if (entry.kind === 'directory') onSelectDirectory(entry.path)
                    else onOpenFile(entry.path)
                  }}
                >
                  {entry.kind === 'directory' ? (
                    <Folder size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                  ) : (
                    <FileCode size={14} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  {entry.kind === 'directory' && (
                    <ChevronRight size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  )}
                </button>
              </li>
            ))}
          </ul>
        )
      ) : (
        <ProjectReadStatus read={read} retry={() => reload(value => value + 1)} />
      )}
    </div>
  )
}

export function ConversationProjectSurfaces({
  target,
  surface,
  selected,
  onSelectDirectory,
  onOpenFile,
}: {
  readonly target: ProjectTarget
  readonly surface: Extract<ConversationRightPanelSurface, { kind: 'file' }> | ConversationFilesSurface
  readonly selected: boolean
  readonly onSelectDirectory?: (directory?: string) => void
  readonly onOpenFile?: (path: string) => void
}): JSX.Element {
  if (surface.kind === 'files') {
    return (
      <ProjectTabActive.Provider value={selected}>
        <div className="conversation-project-content">
          <ProjectFilesBrowser
            target={target}
            directory={surface.directory}
            onSelectDirectory={(dir) => onSelectDirectory?.(dir)}
            onOpenFile={(path) => onOpenFile?.(path)}
          />
        </div>
      </ProjectTabActive.Provider>
    )
  }

  return (
    <ProjectTabActive.Provider value={selected}>
      <WorkerPoolContextProvider
        poolOptions={PIERRE_WORKER_POOL_OPTIONS}
        highlighterOptions={PIERRE_WORKER_HIGHLIGHTER_OPTIONS}
      >
        <div className="conversation-project-content">
          <ProjectFile key={surface.path} target={target} path={surface.path} line={surface.line} selected={selected} />
        </div>
      </WorkerPoolContextProvider>
    </ProjectTabActive.Provider>
  )
}

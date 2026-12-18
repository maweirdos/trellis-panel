import { RefreshCw } from 'lucide-react'
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { api } from '@/api'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { Button } from '@/my/ui'
import { useInteractionGuard } from '@/utils/interaction-scope'
import type { ProjectWorkbenchAction, ProjectWorkbenchInput, ProjectWorkbenchResult } from '@shared/conversation/project-workbench'
import { conversationError } from './conversation-error'
import type { ConversationRightPanelSurface } from './conversationRightPanelStore'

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
    : <p className="my-item-description" role="status">正在读取…</p>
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
  const focusedLine = useRef<HTMLSpanElement>(null)
  const text = result?.ok && result.kind === 'file' ? result.text : undefined
  useLayoutEffect(() => {
    if (selected) focusedLine.current?.scrollIntoView({ block: 'center', inline: 'nearest' })
  }, [line, text, selected])
  const lines = line === undefined ? undefined : text?.split('\n')
  const foundLine = line !== undefined && lines && line <= lines.length
  return <>
    <ProjectToolbar title={path}><button type="button" className="my-icon-control" aria-label="刷新文件"
      onClick={() => reload(value => value + 1)}><RefreshCw size={14} aria-hidden="true" /></button></ProjectToolbar>
    {text !== undefined ? <pre className="conversation-project-code my-scrollbar" tabIndex={0} aria-label={foundLine ? `${path}，第 ${line} 行` : path}>
      {foundLine ? <>{lines.slice(0, line - 1).join('\n')}{line > 1 && '\n'}
        <span ref={focusedLine} className="conversation-project-code-line">{lines[line - 1]}</span>
        {line < lines.length && '\n'}{lines.slice(line).join('\n')}</> : text}
    </pre>
      : <ProjectReadStatus read={read} retry={() => reload(value => value + 1)} />}
  </>
}

export function ConversationProjectSurfaces({ target, surface, selected }: {
  target: ProjectTarget
  surface: Extract<ConversationRightPanelSurface, { kind: 'file' }>
  selected: boolean
}): JSX.Element {
  return (
    <ProjectTabActive.Provider value={selected}>
      <div className="conversation-project-content">
        <ProjectFile key={surface.path} target={target} path={surface.path} line={surface.line} selected={selected} />
      </div>
    </ProjectTabActive.Provider>
  )
}

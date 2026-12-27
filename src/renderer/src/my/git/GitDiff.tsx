import { WorkerPoolContextProvider } from '@pierre/diffs/react'
import { useEffect, useState, type JSX } from 'react'
import { DiffCodeCard } from '@/conversation-workbench/DiffCodeCard'
import { conversationError } from '@/conversation-workbench/conversation-error'
import { PIERRE_WORKER_HIGHLIGHTER_OPTIONS, PIERRE_WORKER_POOL_OPTIONS } from '@/conversation-workbench/readableDiffTheme'
import type { GitReadonlyFileDiff } from '@shared/types'
import type { RouteFile, RouteFileStatus } from './workspaceRouteModel'

const noop = (): void => {}

/** One file's difference, drawn the same wherever Git is shown: under a row, beside the list, or in a commit. */
export function GitDiff({ path, status, additions, deletions, data, error, header = false, onRetry }: {
  readonly path: string
  readonly status: RouteFileStatus
  readonly additions: number
  readonly deletions: number
  readonly data?: Pick<GitReadonlyFileDiff, 'diff' | 'added' | 'removed' | 'binary' | 'truncated'>
  readonly error?: string
  /** Names the file above the lines, for when nothing next to it does. */
  readonly header?: boolean
  readonly onRetry: () => void
}): JSX.Element {
  return (
    <WorkerPoolContextProvider poolOptions={PIERRE_WORKER_POOL_OPTIONS} highlighterOptions={PIERRE_WORKER_HIGHLIGHTER_OPTIONS}>
      <DiffCodeCard
        fileKey={`git:${path}`} path={path} status={status}
        additions={data?.added ?? additions} deletions={data?.removed ?? deletions}
        diff={data?.diff} binary={data?.binary} truncated={data?.truncated} loading={!data && !error} error={error}
        collapsible={false} hideHeader={!header} expanded focused layout="unified" wrapLines={header}
        onToggle={noop} onRetry={onRetry}
      />
    </WorkerPoolContextProvider>
  )
}

/** The uncommitted difference of a file. While it is read again, the last one stays on screen. */
export function GitFileDiff({ file, revision, read, header }: {
  readonly file: RouteFile
  readonly revision: string
  readonly read: (file: RouteFile) => Promise<GitReadonlyFileDiff>
  readonly header?: boolean
}): JSX.Element {
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<{ readonly data?: GitReadonlyFileDiff; readonly error?: string }>({})
  useEffect(() => {
    let current = true
    read(file).then(
      data => { if (current) setState({ data }) },
      (error: unknown) => { if (current) setState({ error: conversationError(error) }) },
    )
    return () => { current = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the path and revision identify the content; the file object is rebuilt on every read
  }, [attempt, file.path, read, revision])
  return <GitDiff {...file} {...state} header={header} onRetry={() => { setState({}); setAttempt(value => value + 1) }} />
}

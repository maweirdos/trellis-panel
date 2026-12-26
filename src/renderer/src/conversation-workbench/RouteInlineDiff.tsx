import { WorkerPoolContextProvider } from '@pierre/diffs/react'
import { useEffect, useState, type JSX } from 'react'
import type { GitReadonlyFileDiff } from '@shared/types'
import { DiffCodeCard } from './DiffCodeCard'
import { conversationError } from './conversation-error'
import { PIERRE_WORKER_HIGHLIGHTER_OPTIONS, PIERRE_WORKER_POOL_OPTIONS } from './readableDiffTheme'
import type { RouteFile } from './workspaceRouteModel'

const noop = (): void => {}

/** 文件行下方就地展开的差异：限高、内部滚动，重新读取期间画面不闪空。 */
export function RouteInlineDiff({ file, revision, read }: {
  readonly file: RouteFile
  readonly revision: string
  readonly read: (file: RouteFile) => Promise<GitReadonlyFileDiff>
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
  const { data, error } = state
  return (
    <WorkerPoolContextProvider poolOptions={PIERRE_WORKER_POOL_OPTIONS} highlighterOptions={PIERRE_WORKER_HIGHLIGHTER_OPTIONS}>
      <div className="cwr-diff-scroll my-scrollbar">
        <DiffCodeCard
          fileKey={`route:${file.path}`}
          path={file.path}
          status={file.status}
          additions={data?.added ?? file.additions}
          deletions={data?.removed ?? file.deletions}
          diff={data?.diff}
          binary={data?.binary}
          truncated={data?.truncated}
          loading={!data && !error}
          error={error}
          collapsible={false}
          hideHeader
          expanded
          focused
          layout="unified"
          wrapLines={false}
          onToggle={noop}
          onRetry={() => { setState({}); setAttempt(value => value + 1) }}
        />
      </div>
    </WorkerPoolContextProvider>
  )
}

import { useEffect, useRef, useState, type JSX } from 'react'
import { Pause, Play } from 'lucide-react'
import type { ApplicationInstanceTarget, ApplicationLogsResult } from '@shared/app-runtime'
import { api } from '../api'
import { Button } from '../my/ui'

export function InstanceOutput({ target }: { target: ApplicationInstanceTarget }): JSX.Element {
  const [logs, setLogs] = useState<Extract<ApplicationLogsResult, { ok: true }> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [follow, setFollow] = useState(true)
  const [retry, setRetry] = useState(0)
  const output = useRef<HTMLPreElement>(null)
  const { root, appId, expectedRunId, handle } = target

  useEffect(() => {
    let live = true
    let reading = false
    const read = async (): Promise<void> => {
      if (reading) return
      reading = true
      try {
        const result = await api.appRuntimeLogsInstance({ root, appId, expectedRunId, handle })
        if (!live) return
        if (!result.ok) setError(result.error)
        else if (result.root === root && result.appId === appId && result.runId === expectedRunId) {
          setLogs(result)
          setError(null)
        } else {
          setError('输出实例不匹配，请重新核对')
        }
      } catch {
        if (live) setError('输出读取失败，请重试')
      } finally {
        reading = false
      }
    }
    void read()
    const timer = setInterval(() => { void read() }, 2000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [root, appId, expectedRunId, handle, retry])

  useEffect(() => {
    if (follow && output.current) output.current.scrollTop = output.current.scrollHeight
  }, [follow, logs?.output])

  return (
    <section className="my-application-output" aria-label="原实例输出">
      <div className="flex items-center gap-2 px-3 py-2">
        <h4 className="flex-1 text-my-xs text-my-secondary">实例输出</h4>
        <Button variant="ghost" size="sm" aria-pressed={follow} onClick={() => setFollow(!follow)}>
          {follow ? <Pause size={12} /> : <Play size={12} />}
          {follow ? '暂停跟随' : '继续跟随'}
        </Button>
      </div>
      {logs?.outputTruncated && <p className="px-3 text-my-xs text-my-tertiary">早期输出已截断或不可恢复</p>}
      {error && (
        <div role="alert" className="my-application-message text-my-danger-text">
          {error}
          <Button variant="ghost" size="sm" onClick={() => setRetry(retry + 1)}>重试</Button>
        </div>
      )}
      <pre ref={output} tabIndex={0} aria-label="原实例日志内容" className="my-application-console my-scrollbar is-compact">
        {logs ? logs.output || '暂无输出' : error ? '输出尚未取得' : '正在读取输出…'}
      </pre>
    </section>
  )
}

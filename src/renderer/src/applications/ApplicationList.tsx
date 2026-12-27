import { ChevronRight, Pause, Play, RefreshCw, Settings2, Square, Terminal, Trash2, TriangleAlert } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { Button, DisclosureGrid, EmptyState, LazyStage, LoadingState, Tooltip, useFlipList, useRetainedValue } from '@/my/ui'
import type { ApplicationLogsResult, ApplicationRun, ApplicationSummary } from '@shared/app-runtime'
import { ApplicationRunFacts } from './ApplicationRunFacts'
import { ProcessStatus, ReadinessStatus } from './ApplicationStatus'
import { applicationsGeneration, matchesApplicationRoot, refreshApplications, runApplication, useApplications, type ApplicationEditor } from './useApplications'
export { ProcessStatus, ReadinessStatus } from './ApplicationStatus'

export function ApplicationOutput({ app, root, generation, docked = false }: { app: ApplicationSummary; root: string; generation: number; docked?: boolean }): JSX.Element {
  const [logs, setLogs] = useState<Extract<ApplicationLogsResult, { ok: true }> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [follow, setFollow] = useState(true)
  const preRef = useRef<HTMLPreElement>(null)
  const id = app.definition.id
  const runId = app.run?.id

  useEffect(() => {
    let live = true
    let sequence = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    setLogs(null)
    setError(null)
    if (!runId) return
    const read = async (): Promise<void> => {
      const requested = ++sequence
      try {
        const result = await api.appRuntimeLogs(root, id, undefined, runId)
        if (!live || generation !== applicationsGeneration() || requested !== sequence) return
        if (result.ok === true && matchesApplicationRoot(result.root) && result.appId === id && result.runId === (runId ?? null)) { setLogs(result); setError(null) }
        else if (result.ok === false) setError(result.error)
      } catch { if (live && generation === applicationsGeneration() && requested === sequence) setError('输出读取失败，请重新展开。') }
    }
    const unsubscribe = api.onAppRuntimeEvent((event) => {
      if (event.appId !== id || event.runId !== runId || !matchesApplicationRoot(event.root)) return
      if (timer) return
      timer = setTimeout(() => { timer = undefined; void read() }, 150)
    })
    void read()
    const recovery = setInterval(() => { void read() }, 2000)
    return () => { live = false; sequence += 1; clearTimeout(timer); clearInterval(recovery); unsubscribe() }
  }, [root, generation, id, runId])

  useEffect(() => {
    if (follow && preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight
  }, [logs?.output, follow])

  return <section aria-label={`${app.definition.name} 输出`} className={`my-application-output ${docked ? 'is-docked' : ''}`}>
    <div className="flex flex-wrap items-center gap-2 px-3 py-2">
      <h4 className="flex-1 text-my-xs font-medium text-my-secondary">运行输出</h4>
      <Button variant="ghost" size="sm" aria-pressed={follow} onClick={() => setFollow((value) => !value)}>{follow ? <Pause size={12} /> : <Play size={12} />}{follow ? '暂停跟随' : '继续跟随'}</Button>
    </div>
    {logs?.outputTruncated && <p className="px-3 pb-2 text-my-xs text-my-tertiary">早期输出已截断</p>}
    {error ? <p role="alert" className="my-application-message text-my-danger-text">{error}</p>
      : <pre ref={preRef} aria-label="应用输出内容" tabIndex={0} className="my-application-console my-scrollbar">{!runId ? '应用尚未启动' : logs ? logs.output || '暂无输出' : '正在读取输出…'}</pre>}
  </section>
}

function OutputDisclosure({ output, animated }: { output: JSX.Element | null; animated: boolean }): JSX.Element {
  const retained = useRetainedValue(output)
  return <DisclosureGrid mode="flow" open={Boolean(output)} animated={animated}>{retained}</DisclosureGrid>
}

export function ApplicationList({ onOpenEditor }: {
  onOpenEditor: (editor: ApplicationEditor, opener: HTMLButtonElement) => void
}): JSX.Element {
  const state = useApplications()
  const [expanded, setExpanded] = useState<{ id: string; run: ApplicationRun | null } | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const animated = state.apps.length <= 40
  const moveCards = animated && !expanded && state.apps.length > 0
  useFlipList(listRef, moveCards ? JSON.stringify(state.apps.map((app) => app.definition.id)) : '', { enabled: moveCards })
  useEffect(() => setExpanded(null), [state.generation])

  if (!hasIpc || !state.root) return <div className="my-application-empty"><Terminal size={20} aria-hidden="true" /><p>{hasIpc ? '未选择项目' : '本地应用不可用'}</p></div>

  return <LazyStage layout="flow" loading={state.loading && state.apps.length === 0} label="读取应用" animateOnlyAfterLoad>
    <div className="my-application-list" ref={listRef} data-app-root={state.root}>
      {state.error && <div role="alert" className="my-application-message text-my-danger-text"><span>{state.error}</span><Button variant="ghost" size="sm" onClick={() => void refreshApplications()}>重试</Button></div>}
      {state.apps.length === 0 && !state.error && <EmptyState size="compact" title="暂无应用" />}
      {state.apps.map((app) => {
        const { definition } = app
        const busy = state.busy[definition.id]
        const startLabel = app.approval === 'approved' ? '启动' : '确认并启动'
        const outputOpen = expanded?.id === definition.id
        const error = state.errors[definition.id] || app.lastError
        return <article key={`${state.generation}:${definition.id}`} className="my-application-card" data-app-id={definition.id} data-flip-id={definition.id}>
          <div className="flex min-w-0 items-start gap-2">
            <div className="min-w-0 flex-1">
              <h3 className="my-item-title break-words">{definition.name}</h3>
              <div className="relative mt-0.5">
                <p title={definition.cwd} className="my-item-description truncate">{definition.cwd === '.' ? '项目目录' : definition.cwd}</p>
                {busy && app.processState !== 'starting' && app.processState !== 'stopping' && (
                  <LoadingState layout="inline" size="sm" className="my-application-busy" delayed label={busy} />
                )}
              </div>
            </div>
            <Tooltip label={`编辑 ${definition.name}`}>
              <button type="button" className="my-icon-control" disabled={Boolean(busy)} aria-label={`编辑 ${definition.name}`}
                aria-haspopup="dialog" onClick={(event) => onOpenEditor({ kind: 'edit', definition }, event.currentTarget)}>
                <Settings2 size={14} aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
          <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1.5 text-my-xs"><ProcessStatus app={app} /><ReadinessStatus readiness={app.readiness} /></div>
          <p className="mt-1 break-words text-my-xs text-my-tertiary">{{ unknown: '环境待核实', local: '本地环境', test: '测试环境', other: '其他环境' }[definition.environment.selection]} · {state.root?.split(/[\\/]/).filter(Boolean).at(-1)}</p>
          {app.ports.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5" aria-label="端口状态">{app.ports.map((port) => <span key={`${port.host}:${port.port}`} title={[port.host, port.pid ? `PID ${port.pid}` : '', port.message].filter(Boolean).join(' · ')} className={`my-chip ${port.state === 'external-conflict' ? 'bg-my-warning-subtle text-my-warning-text' : 'bg-my-layer-1 text-my-secondary'}`}>
            {port.port}{port.state === 'external-conflict' ? ' · 被占用' : port.state === 'unknown' ? ' · 未知' : port.state === 'owned' ? ' · 本应用' : app.processState === 'running' ? '' : ' · 可用'}
          </span>)}</div>}
          {app.run && <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 font-mono text-my-2xs text-my-tertiary">{app.run.pid !== null && <span>{app.run.pidRole === 'supervisor' ? '托管 PID' : 'PID'} {app.run.pid}</span>}{app.run.exitCode !== null && <span>退出码 {app.run.exitCode}</span>}{app.run.signal && <span>{app.run.signal}</span>}</div>}
          {app.run && <ApplicationRunFacts run={app.run} configChanged={app.configChanged} serviceUses={app.serviceUses} environmentCheck={app.environmentCheck} runEnvironmentCheck={app.runEnvironmentCheck} />}
          <DisclosureGrid open={app.approval === 'pending'} animated={animated}>
            <p role="status" className="mt-2 flex items-center gap-1.5 text-my-xs text-my-warning-text"><TriangleAlert size={13} aria-hidden="true" />等待你确认启动配置</p>
          </DisclosureGrid>
          {error && <p role="alert" className="my-application-message mt-2 text-my-danger-text">{error}</p>}
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            {app.canStart && <Button size="sm" variant="soft" disabled={Boolean(busy)} onClick={() => void runApplication(app, 'start', state.generation)} aria-label={`${startLabel} ${definition.name}`}><Play size={12} />{startLabel}</Button>}
            {app.canStop && <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void runApplication(app, 'stop', state.generation)} aria-label={`停止 ${definition.name}`}><Square size={12} />停止</Button>}
            {app.canRestart && app.run && <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void runApplication(app, 'restart', state.generation)} aria-label={`重启 ${definition.name}`}><RefreshCw size={12} />重启</Button>}
            <Button size="sm" variant="ghost" aria-expanded={outputOpen} aria-label={`${outputOpen ? '收起' : '查看'} ${definition.name} 输出`} onClick={() => setExpanded(outputOpen ? null : { id: definition.id, run: app.run })}>
              <ChevronRight size={13} className="my-disclosure-chevron" data-open={outputOpen} aria-hidden="true" />输出
            </Button>
            <button type="button" className="my-icon-control ml-auto" aria-label={`删除 ${definition.name}`} aria-haspopup="dialog"
              disabled={Boolean(busy) || app.canStop || app.processState === 'unknown' || app.processState === 'cleanup-required'}
              onClick={(event) => onOpenEditor({ kind: 'remove', definition }, event.currentTarget)}>
              <Trash2 size={13} aria-hidden="true" />
            </button>
          </div>
          <OutputDisclosure animated={animated} output={outputOpen && expanded && state.root ? <>
            {expanded.run && <p className="mt-2 break-all text-my-xs text-my-tertiary">
              {expanded.run.id !== app.run?.id ? '原实例输出' : '实例'} {expanded.run.id}
            </p>}
            <ApplicationOutput key={expanded.run?.id ?? 'unstarted'} app={{ ...app, run: expanded.run }} root={state.root} generation={state.generation} />
          </> : null} />
        </article>
      })}
    </div>
  </LazyStage>
}

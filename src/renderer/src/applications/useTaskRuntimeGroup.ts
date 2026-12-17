import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { TaskRuntimeGroupNode, TaskRuntimeGroupPlan, TaskRuntimeGroupRequest } from '@shared/task-runtime-group'
import { api } from '../api'
import { useInteractionActive, useInteractionGuard, useInteractionSignal } from '../utils/interaction-scope'

type Operation = Exclude<TaskRuntimeGroupRequest, { action: 'plan' }>
type Pending = Operation['action'] | 'sleep' | 'page'
type SleepReport = { stopped: number; detached: number; retained: string[] }

export function useTaskRuntimeGroup(sessionId: string, active: boolean) {
  const interactive = useInteractionActive()
  const canInteract = useInteractionGuard()
  const signal = useInteractionSignal()
  const visible = active && interactive
  const [plan, setPlan] = useState<TaskRuntimeGroupPlan>()
  const [pending, setPending] = useState<Pending>()
  const [reading, setReading] = useState(false)
  const [problem, setProblem] = useState('')
  const [failure, setFailure] = useState('')
  const [sleepReport, setSleepReport] = useState<SleepReport>()
  const readingNow = useRef(false)
  const writing = useRef<Pending>()
  const generation = useRef(0)
  const live = useRef(false)

  const refresh = useCallback(async (silent = false) => {
    const observingStart = silent && (writing.current === 'start' || writing.current === 'retry' || writing.current === 'changePorts')
    if (!visible || !live.current || !canInteract() || readingNow.current ||
      (writing.current && !observingStart) || (silent && document.hidden)) return
    const owner = generation.current
    readingNow.current = true
    if (!silent) {
      setReading(true)
      setFailure('')
    }
    try {
      const result = await api.appRuntimeTaskGroup({ sessionId, action: 'plan' })
      if (owner !== generation.current || signal?.aborted) return
      if (!result.ok || result.sessionId !== sessionId) {
        setProblem(result.ok ? '任务已变化，请重新打开联调。' : result.error)
        return
      }
      setPlan(result)
      setProblem('')
    } catch {
      if (owner === generation.current) setProblem('无法读取联调计划，请刷新重试。')
    } finally {
      if (owner === generation.current) {
        readingNow.current = false
        setReading(false)
      }
    }
  }, [sessionId, visible, canInteract, signal])

  useLayoutEffect(() => {
    if (!visible) return
    live.current = true
    void refresh()
    return () => {
      live.current = false
      generation.current++
      readingNow.current = false
    }
  }, [visible, refresh])

  const following = pending === 'start' || pending === 'retry' || pending === 'changePorts' || plan?.busy || plan?.queued || plan?.nodes.some(node =>
    node.state === 'starting' || node.state === 'waiting' || node.readiness === 'checking')
  useEffect(() => {
    if (!visible) return
    const check = () => void refresh(true)
    let scheduled: number | undefined
    const unsubscribe = api.onAppRuntimeEvent?.(event => {
      if (event.kind === 'output' || scheduled !== undefined || !plan?.nodes.some(node => node.appId === event.appId)) return
      scheduled = window.setTimeout(() => { scheduled = undefined; check() }, 300)
    })
    const timer = following ? window.setInterval(check, 2000) : undefined
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      unsubscribe?.()
      window.clearInterval(timer)
      window.clearTimeout(scheduled)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [visible, refresh, following, plan])

  async function perform(input: Operation | { action: 'sleep'; nodes: TaskRuntimeGroupNode[] } |
    { action: 'page'; node: TaskRuntimeGroupNode }): Promise<TaskRuntimeGroupPlan> {
    if (!visible || !canInteract() || writing.current || reading || problem) throw new Error('请重新核对联调计划。')
    const owner = ++generation.current
    readingNow.current = false
    writing.current = input.action
    setPending(input.action)
    setFailure('')
    setSleepReport(undefined)
    const current = () => owner === generation.current && canInteract() && !signal?.aborted
    let reread = false
    try {
      if (input.action === 'sleep') {
        const groups = new Map<string, string[]>()
        for (const node of input.nodes) {
          if (node.referenceId) groups.set(node.memberKey, [...groups.get(node.memberKey) ?? [], node.referenceId])
        }
        const report: SleepReport = { stopped: 0, detached: 0, retained: [] }
        for (const [memberKey, referenceIds] of groups) {
          if (!current()) break
          const result = await api.appRuntimeTaskSleep({ sessionId, memberKey, referenceIds })
          if (!result.ok) throw new Error(result.error)
          report.stopped += result.stopped.length
          report.detached += result.detached.length
          for (const item of result.retained) {
            const name = input.nodes.find(node => node.referenceId === item.referenceId)?.name ?? memberKey
            report.retained.push(`${name} · ${item.reason}`)
          }
          if (current()) setSleepReport({ ...report, retained: [...report.retained] })
        }
        if (!current()) throw new Error('请重新核对休眠结果。')
      }
      const result = await api.appRuntimeTaskGroup(input.action === 'sleep' || input.action === 'page' ? { sessionId, action: 'plan' } : input)
      if (!current() || result.ok && result.sessionId !== sessionId) throw new Error('任务已变化，请重新核对。')
      if (!result.ok) throw new Error(result.error)
      setPlan(result)
      setProblem('')
      if (input.action === 'page') {
        const { node } = input
        const latest = result.nodes.find(item => item.id === node.id)
        if (!latest?.page || latest.page !== node.page || latest.runId !== node.runId ||
            latest.referenceId !== node.referenceId || latest.state !== 'ready') {
          throw new Error('测试页面或运行实例已变化，请重新选择。')
        }
        await api.openExternal(latest.page)
      }
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : '结果待核对，请刷新联调计划。'
      reread = true
      if (current() && !['save', 'exportTemplate', 'previewTemplate', 'adoptTemplate'].includes(input.action)) setFailure(message)
      throw new Error(message)
    } finally {
      const changed = owner !== generation.current
      generation.current++
      readingNow.current = false
      writing.current = undefined
      setPending(undefined)
      if (live.current && (changed || reread)) void refresh(true)
    }
  }

  return { plan, pending, reading, problem, failure, sleepReport, refresh, perform }
}

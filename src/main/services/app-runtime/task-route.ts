import { randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { IpcErrorCode } from '../../../shared/ipc-errors'
import type { ApplicationInstanceTarget } from '../../../shared/app-runtime'
import type { RouteChallenge, RouteTrace, TraceRouteRequest } from '../../../shared/task-route'
import { appRuntime } from './procedures'
import { changed, type GroupInspection } from './task-runtime-group-inspection'
import type { TaskRuntimeGroupReview } from './task-runtime-group'
import type { RuntimeGroupStep } from './task-runtime-group-store'
import { AppRuntimeError } from './types'

type Source = { target: ApplicationInstanceTarget; referenceId: string; shared: boolean }
type Challenge = RouteChallenge & { binding: string; cursors: { after: number; partial: boolean }[] }

function source(group: GroupInspection, id: string): Source {
  const node = group.plan.nodes.find(item => item.id === id)
  const plan = group.plans.get(id)
  if (!node?.runId || !node.referenceId || !plan || !['running', 'ready'].includes(node.state)) throw changed()
  const reference = group.members.get(node.memberKey)?.references.find(use => use.id === node.referenceId)
  const target = reference?.consumerRoot
    ? plan.shared?.find(item => item.target.root === reference.root && item.target.expectedRunId === node.runId)?.target
    : plan.instance
  if (!reference || !target || target.expectedRunId !== node.runId || target.root !== reference.root ||
      target.appId !== node.appId || reference.coordination !== 'ready') throw changed()
  return { target, referenceId: reference.id, shared: !!reference.consumerRoot }
}

/** Recognize inbound access records only. Gateway output and incidental ID echoes are insufficient. */
function received(line: string, path: string, requestId: string): boolean {
  if (!line.includes(requestId) || line.length > 16_384) return false
  const access = /(?:^|\s)\[preHandle\]\[开始请求 URL\(([^)]+)\) 参数\(\{([^{}]*)\}\)\]\s*$/.exec(line)
  if (access && access[1] === path) {
    const ids = access[2].split(',').map(pair => pair.trim()).filter(pair => pair.startsWith('cruxRouteId='))
    return ids.length === 1 && ids[0] === `cruxRouteId=${requestId}`
  }
  if (!line.trimStart().startsWith('{')) return false
  try {
    const record = JSON.parse(line)
    return record.event === 'http.request' && record.method === 'GET' &&
      record.requestId === requestId && record.path === path
  } catch { return false }
}

async function output({ target, referenceId }: Source, after?: number) {
  const result = await appRuntime.logsInstance(target, after)
  const live = await appRuntime.inspectInstance(target)
  if (!result.ok || result.runId !== target.expectedRunId || !live.ok || live.app.processState !== 'running' ||
      !live.app.serviceUses?.some(use => use.id === referenceId && use.coordination === 'ready')) throw changed()
  return result
}

/** No cookies, credentials, arbitrary hosts, response bodies or redirect following. */
function send(origin: URL, path: string, requestId: string): Promise<number | undefined> {
  const url = new URL(path, origin)
  url.searchParams.set('cruxRouteId', requestId)
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise(resolve => {
    const req = request(url, {
      agent: false, ...(url.hostname === 'localhost' && { hostname: '127.0.0.1', servername: 'localhost' }),
      headers: { Host: url.host, 'X-Request-ID': requestId, 'Cache-Control': 'no-store' },
      signal: AbortSignal.timeout(8000),
    }, response => {
      response.destroy()
      resolve(response.statusCode)
    })
    req.on('error', () => resolve(undefined))
    req.end()
  })
}

export function createRouteVerifier() {
  const pending = new Map<string, Challenge>()
  return async function verify(input: TraceRouteRequest, group: GroupInspection, review: TaskRuntimeGroupReview,
    inspect: () => Promise<GroupInspection>, save: (group: GroupInspection, step: RuntimeGroupStep) => void) {
    const { sessionId, nodeId, runId, entryId, fallbackId, path, servicePath = path, mode } = input
    const node = group.plan.nodes.find(item => item.id === nodeId)
    const entry = group.plan.nodes.find(item => item.id === entryId)
    if (!node || node.runId !== runId || !entry?.page || entry.state !== 'ready' || !entry.runId) throw changed()
    const gateway = source(group, entryId)
    const services = [source(group, nodeId)]
    if (fallbackId) services.push(source(group, fallbackId))
    const all = [gateway, ...services]
    if (new Set(all.map(item => item.target.expectedRunId)).size !== all.length) {
      throw new AppRuntimeError('入口、目标和共享服务须为不同实例。', IpcErrorCode.InvalidArg)
    }
    for (const id of [entryId, nodeId, ...(fallbackId ? [fallbackId] : [])]) {
      const member = group.plan.nodes.find(item => item.id === id)?.memberKey
      if (!member || !group.changes.get(member)?.revision) throw new AppRuntimeError('缺少可信的代码快照，请手动核对。')
      const probe = group.plans.get(id)?.app.definition.readiness
      if (probe?.kind === 'http' && [path, servicePath].includes(new URL(probe.url).pathname)) {
        throw new AppRuntimeError('请选择业务接口，健康检查仅用于判断就绪。', IpcErrorCode.InvalidArg)
      }
    }
    const binding = JSON.stringify([group.evidence, all, path, servicePath])
    const step: RuntimeGroupStep = { id: node.id, runId, referenceId: node.referenceId, state: node.state === 'ready' ? 'ready' : 'running' }
    const recheck = async () => {
      const fresh = await inspect()
      if (!review.current() || fresh.evidence !== group.evidence) throw changed()
      return fresh
    }
    if (mode === 'send') {
      if (!await review.confirmRoute?.({ entry: entry.page, path, name: node.name, runId })) {
        throw new AppRuntimeError('已取消请求。', IpcErrorCode.Denied)
      }
      await recheck()
    }
    let challenge: Challenge
    if (mode === 'read') {
      const saved = pending.get(sessionId)
      if (!saved || saved.requestId !== input.requestId || saved.expiresAt < Date.now() || saved.binding !== binding) {
        throw new AppRuntimeError('关联 ID 已失效，请重新生成。', IpcErrorCode.Conflict)
      }
      challenge = saved
    } else {
      const cursors = await Promise.all(services.map(async item => {
        const log = await output(item)
        return { after: log.cursor, partial: log.cursor > 0 && !log.output.endsWith('\n') }
      }))
      challenge = { binding, requestId: randomUUID(), expiresAt: Date.now() + 120_000, cursors }
    }
    await group.ctx.assertCurrent()
    const origin = await appRuntime.routeOrigin(gateway.target, gateway.referenceId)
    if (origin.origin !== entry.page || !review.current() || challenge.expiresAt < Date.now()) throw changed()
    pending.delete(sessionId)
    save(group, step)
    const { requestId, expiresAt, cursors } = challenge
    if (mode === 'prepare') {
      for (const [key, item] of pending) if (item.expiresAt < Date.now()) pending.delete(key)
      if (pending.size >= 64) throw new AppRuntimeError('请先完成其他任务的路由核对。', IpcErrorCode.Busy)
      pending.set(sessionId, challenge)
      node.route = 'unknown'
      node.routeAt = undefined
      node.routeTrace = undefined
      return { group, challenge: { requestId, expiresAt } }
    }
    const status = mode === 'send' ? await send(origin, path, requestId) : undefined
    // Allow buffered stdout/stderr to reach the runtime, then inspect the entire interval once.
    await delay(650)
    const fresh = await recheck()
    const hits: Source[] = []
    let incomplete = mode === 'send' && (!status || status < 200 || status >= 300)
    for (const [index, item] of services.entries()) {
      const { after, partial } = cursors[index]
      const log = await output(item, after)
      // outputTruncated covers the entire run. Only gaps since this request matter.
      if (Buffer.byteLength(log.output) !== log.cursor - after) incomplete = true
      const lines = log.output.split(/\r?\n/)
      const tail = lines.pop()
      if (tail?.includes(requestId)) incomplete = true
      if (partial && lines.shift()?.includes(requestId)) incomplete = true
      if (lines.some(line => received(line, servicePath, requestId))) hits.push(item)
    }
    await fresh.ctx.assertCurrent()
    if (!review.current()) throw changed()
    const [hit] = hits
    const outcome = incomplete ? 'unavailable' : hits.length > 1 ? 'multiple' :
      !hit ? 'missing' : hit.shared || hit !== services[0] ? 'shared' : 'target'
    const trace: RouteTrace = { requestId, entryId, path, servicePath: servicePath !== path ? servicePath : undefined, status, outcome,
      observedRunId: hits.length === 1 ? hit.target.expectedRunId : undefined }
    const result = outcome === 'target' ? 'confirmed' : outcome === 'shared' ? 'mismatch' : 'unknown'
    const at = Date.now()
    save(fresh, { ...step, route: { evidence: fresh.evidence, at, result, trace } })
    const updated = fresh.plan.nodes.find(item => item.id === nodeId)
    if (!updated) throw changed()
    updated.route = result
    updated.routeAt = at
    updated.routeTrace = trace
    return { group: fresh }
  }
}

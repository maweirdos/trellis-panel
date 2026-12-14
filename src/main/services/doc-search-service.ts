import type { Worker } from 'node:worker_threads'
import { ipcFail, IpcErrorCode } from '../../shared/ipc-errors'
import type { ResourceGovernor } from '../../shared/resource-tier'
import type { ProjectSnapshot } from '../../shared/types'
import type { DocScope, DocSearchResult } from './doc-search'
import { createBoundedWorker } from './worker-limits'
import { neighborWorkerFile } from './worker-path'

export type DocSearchRequest = {
  root: string
  query: string
  scope: DocScope
  revision: ProjectSnapshot['documentsRevision']
  cancel: Int32Array
}

type Job = {
  owner: number
  generation: number
  register: ResourceGovernor['register']
  request: DocSearchRequest
  resolve: (result: DocSearchResult) => void
}

type Session = { worker: Worker; root: string; generation: number; detach: () => void }

const IDLE_MS = 30_000
const TIMEOUT_MS = 30_000
const MAX_WAITING = 8
const waiting = new Map<number, Job>()
let current: Job | undefined
let session: Session | undefined
let timer: NodeJS.Timeout | undefined
let reclaim = false

function failure(code: IpcErrorCode, error: string): DocSearchResult {
  return { ...ipcFail(code, error), hits: [] }
}

function cancel(job: Job): void {
  Atomics.store(job.request.cancel, 0, 1)
  job.resolve(failure(IpcErrorCode.Conflict, '检索已取消'))
}

export function cancelDocSearch(owner: number): void {
  const pending = waiting.get(owner)
  if (pending) {
    waiting.delete(owner)
    cancel(pending)
  }
  if (current?.owner === owner) cancel(current)
}

export function stopDocSearch(): void {
  if (current) cancel(current)
  for (const pending of waiting.values()) cancel(pending)
  waiting.clear()
  releaseWorker()
}

function releaseWorker(): void {
  clearTimeout(timer)
  current = undefined
  const active = session
  session = undefined
  active?.detach()
  void active?.worker.terminate().catch(() => undefined)
}

function interrupt(code: IpcErrorCode, error: string): void {
  current?.resolve(failure(code, error))
  releaseWorker()
  dispatch()
}

function dispatch(): void {
  if (current) return
  clearTimeout(timer)
  const job = waiting.values().next().value
  if (!job) {
    if (!session) return
    if (reclaim) stopDocSearch()
    else timer = setTimeout(stopDocSearch, IDLE_MS).unref()
    return
  }
  waiting.delete(job.owner)
  current = job
  try {
    session ??= start(job.request.root, job.generation, job.register)
    timer = setTimeout(() => interrupt(IpcErrorCode.Timeout, '文档检索超时，请重试'), TIMEOUT_MS)
    session.worker.postMessage(job.request)
  } catch {
    interrupt(IpcErrorCode.Io, '文档检索启动失败')
  }
}

function start(root: string, generation: number, register: ResourceGovernor['register']): Session {
  const worker = createBoundedWorker(neighborWorkerFile('doc-search-worker.js', 'TRELLIS_DOC_SEARCH_WORKER_FILE'))
  worker.on('message', (result: DocSearchResult | null) => {
    if (session?.worker !== worker || !current) return
    if (result && !Atomics.load(current.request.cancel, 0)) current.resolve(result)
    current = undefined
    dispatch()
  })
  const failed = (): void => {
    if (session?.worker !== worker) return
    interrupt(IpcErrorCode.Io, '文档检索中断，请重试')
  }
  worker.on('error', failed)
  worker.on('exit', failed)
  worker.unref()
  reclaim = false
  const detach = register({
    id: 'doc-search',
    onTier(tier) {
      reclaim = tier === 'pressure' || tier === 'background'
      if (reclaim && session?.worker === worker && !current) stopDocSearch()
    }
  })
  return { worker, root, generation, detach }
}

export function searchProjectDocs(
  root: string, generation: number, owner: number, query: string, scope: DocScope,
  register: ResourceGovernor['register'], revision?: DocSearchRequest['revision']
): Promise<DocSearchResult> {
  if (session && (session.root !== root || session.generation !== generation)) stopDocSearch()
  cancelDocSearch(owner)
  if (waiting.size >= MAX_WAITING) return Promise.resolve(failure(IpcErrorCode.Busy, '文档检索繁忙，请稍后重试'))
  return new Promise((resolve) => {
    const cancel = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    waiting.set(owner, { owner, generation, register, request: { root, query, scope, revision, cancel }, resolve })
    dispatch()
  })
}

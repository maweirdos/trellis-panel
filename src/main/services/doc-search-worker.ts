import { parentPort } from 'node:worker_threads'
import { ipcFail, IpcErrorCode } from '../../shared/ipc-errors'
import { clearDocSearchCache, searchDocs } from './doc-search'
import type { DocSearchRequest } from './doc-search-service'

let revision: DocSearchRequest['revision']

parentPort?.on('message', (request: DocSearchRequest) => {
  if (revision !== request.revision) {
    clearDocSearchCache()
    revision = request.revision
  }
  const cancelled = (): boolean => Atomics.load(request.cancel, 0) !== 0
  try {
    const result = cancelled() ? null : searchDocs(request.root, request.query, request.scope, cancelled)
    parentPort?.postMessage(cancelled() ? null : result)
  } catch {
    parentPort?.postMessage(ipcFail(IpcErrorCode.Io, '文档检索失败，请重试', { hits: [] }))
  }
})

import type { BrowserWindow } from 'electron'
import { z } from 'zod'
import type { ConversationThreadEventCursor, ConversationThreadEventPage } from '../../shared/conversation/command-runtime'
import { runtimeBodies } from '../../shared/daemon-runtime'
import { ipcEvent, ipcInvoke } from '../../shared/ipc-channels'
import { ipcFail, IpcErrorCode, type IpcFail } from '../../shared/ipc-errors'
import { DaemonError } from '../platform/errors'
import { cruxStableWorkspaceGeneration, cruxWorkspaceStatus } from '../services/crux/connection-service'
import { DAEMON_OBSERVATION } from '../services/daemon-client/pool'
import { readObservedConversationEvents, type ConversationReadBinding, type ConversationReadSource } from '../services/daemon-client/runtime'
import { pathKey } from '../services/private-conversations/files'
import { captureAppWindowDocument } from '../services/window-navigation'
import { handle } from './registry'

const observationId = z.uuid()
const eventCursor = runtimeBodies['runtime.conversationEventDelta'].shape.cursor
const MAX_OBSERVATIONS = 8

export function losesConversationReadAccess(code: string): boolean {
  return code === IpcErrorCode.Denied || code === IpcErrorCode.Conflict || code === IpcErrorCode.NotFound ||
    code === IpcErrorCode.Unauthorized || code === IpcErrorCode.NoProject
}

type ReadResult = IpcFail | { ok: true; cursor: ConversationThreadEventCursor } | { ok: true; page: ConversationThreadEventPage }
type ReadScope = { root: string; canObserve: boolean; isCurrent: () => boolean }
type Reader = {
  window: BrowserWindow
  root: string
  threadId: string
  binding: ConversationReadBinding
  observation?: Observation
  unsupported?: ConversationReadSource['client']
  reading: boolean
  current: (push?: boolean) => Promise<boolean>
  stop: () => void
}
type Observation = {
  source: ConversationReadSource
  cursor: ConversationThreadEventCursor
  checking?: Promise<unknown>
  endRead: () => void
  stop: () => void
}

async function accountIdentity() {
  const context = await cruxWorkspaceStatus()
  return {
    key: JSON.stringify([context.key, context.connectionId, context.projectId, context.actorId, context.instanceId, context.epoch, context.authorizationRevision]),
    state: context.state,
  }
}

export function registerConversationObservations(getMain: () => BrowserWindow | null) {
  const readers = new Map<string, Reader>()
  const unavailable = (): IpcFail => ipcFail(IpcErrorCode.Unavailable, '会话通知暂不可用。')
  const denied = (): IpcFail => ipcFail(IpcErrorCode.Denied, '原会话授权已变化。')
  const busy = (): IpcFail => ipcFail(IpcErrorCode.Busy, '会话读取中。', { outcome: 'not-admitted' })

  function createReader(id: string, window: BrowserWindow, scope: ReadScope, threadId: string): Reader {
    const generation = cruxStableWorkspaceGeneration()
    const account = accountIdentity().catch(() => undefined)
    const contents = window.webContents
    const isCurrent = (): boolean => readers.get(id) === reader && generation === cruxStableWorkspaceGeneration() && scope.isCurrent()
    const navigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
      if (details.isMainFrame && !details.isSameDocument) stop()
    }
    function stop(): void {
      if (readers.get(id) !== reader) return
      readers.delete(id)
      reader.observation?.stop()
      contents.removeListener('did-start-navigation', navigate)
      contents.removeListener('render-process-gone', stop)
      contents.removeListener('destroyed', stop)
    }
    const reader: Reader = {
      window, root: scope.root, threadId, binding: { isCurrent, authorized: () => reader.current() }, reading: false, stop,
      async current(push = false) {
        const original = await account
        if (!isCurrent() || original?.state === 'access-revoked') return false
        if (!original) return !push
        const latest = await accountIdentity().catch(() => undefined)
        return latest?.key === original.key && latest.state !== 'access-revoked' &&
          (!push || latest.state === 'local' || latest.state === 'connected') && isCurrent()
      },
    }
    readers.set(id, reader)
    contents.on('did-start-navigation', navigate)
    contents.once('render-process-gone', stop)
    contents.once('destroyed', stop)
    return reader
  }

  function attach(id: string, reader: Reader, source: ConversationReadSource, cursor: ConversationThreadEventCursor): void {
    const previous = reader.observation
    if (previous?.source.client === source.client && previous.cursor.storageId === cursor.storageId) {
      if (cursor.sequence > previous.cursor.sequence) previous.cursor = cursor
      return
    }
    previous?.stop()
    if (reader.unsupported === source.client || !source.client.connected || !reader.binding.isCurrent()) return
    const frame = reader.window.webContents.mainFrame
    let dispose: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let probing = false
    let dirty = false
    let failures = 0
    let disconnect: (() => void) | undefined
    const live = (): boolean => reader.observation === entry && source.client.connected && reader.binding.isCurrent()
    function stop(): void {
      if (reader.observation !== entry) return
      reader.observation = undefined
      if (timer) clearTimeout(timer)
      disconnect?.()
      dispose?.()
    }
    function schedule(): void {
      dirty = true
      if (timer || probing || reader.reading || reader.observation !== entry) return
      const delay = failures ? Math.min(DAEMON_OBSERVATION.healthMs, DAEMON_OBSERVATION.retryMs * 2 ** (failures - 1)) : DAEMON_OBSERVATION.hintMs
      timer = setTimeout(() => {
        timer = undefined
        if (!reader.reading) void probe()
      }, delay)
    }
    async function probe(): Promise<void> {
      probing = true
      dirty = false
      try {
        if (!await reader.current(true) || !live()) return stop()
        if (!dispose) {
          const status = await source.pool.status(source.client)
          if (!live()) return stop()
          if (!status.capabilities.includes('push-events')) {
            reader.unsupported = source.client
            return stop()
          }
          const release = await source.pool.subscribe(source.client, source.workspace, hint => {
            if (hint.source === 'runtime' && hint.epoch === source.client.epoch && hint.workspaceId === source.workspace.workspaceId) schedule()
          })
          if (!live()) { release(); return stop() }
          dispose = release
        }
        if (reader.reading) { dirty = true; return }
        const check = readObservedConversationEvents(source, cursor, 'head')
        entry.checking = check.catch(() => undefined)
        const sequence = await check
        if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || !await reader.current(true) || !live()) return stop()
        failures = 0
        if (sequence > entry.cursor.sequence) {
          entry.cursor = { ...cursor, sequence }
          frame.send(ipcEvent.conversationActivity, id)
        }
      } catch (error) {
        if (error instanceof DaemonError && error.code === 'E_INVALID_ARG') reader.unsupported = source.client
        if (!(error instanceof DaemonError && error.code === 'E_BUSY' && error.outcome === 'not-admitted')) return stop()
        failures = Math.min(5, failures + 1)
        dirty = true
      } finally {
        entry.checking = undefined
        probing = false
        if (dirty) schedule()
      }
    }
    const entry: Observation = {
      source, cursor, stop,
      endRead() {
        if (dirty) schedule()
      },
    }
    reader.observation = entry
    disconnect = source.client.onDisconnect(stop)
    void probe()
  }

  handle(ipcInvoke.conversation.releaseObservation, (event, raw: unknown, ...extra: unknown[]) => {
    const window = getMain()
    if (!window || !captureAppWindowDocument(window, event)) return denied()
    const parsed = observationId.safeParse(raw)
    if (!parsed.success || extra.length) return ipcFail(IpcErrorCode.InvalidArg, '会话通知编号无效。')
    const reader = readers.get(parsed.data)
    if (reader?.window === window) reader.stop()
    return { ok: true }
  })

  handle(ipcInvoke.conversation.observedDelta, async (event, raw: unknown, input: unknown, ...extra: unknown[]) => {
    const window = getMain()
    const document = window && captureAppWindowDocument(window, event)
    if (!document) return denied()
    const parsed = observationId.safeParse(raw)
    const cursor = eventCursor.safeParse(input)
    if (!parsed.success || !cursor.success || extra.length) return ipcFail(IpcErrorCode.InvalidArg, '会话通知参数无效。')
    const reader = readers.get(parsed.data)
    const entry = reader?.observation
    if (!reader || !entry) return unavailable()
    if (reader.window !== window || entry.cursor.threadId !== cursor.data.threadId || entry.cursor.storageId !== cursor.data.storageId) return denied()
    if (reader.reading) return busy()
    const checkAccess = async (): Promise<IpcFail | undefined> => {
      if (reader.observation !== entry) return unavailable()
      if (await reader.current(true) && document() && reader.observation === entry) return
      entry.stop()
      return entry.source.client.connected && !await reader.current() ? denied() : unavailable()
    }
    reader.reading = true
    try {
      await entry.checking
      const before = await checkAccess()
      if (before) return before
      const page = await readObservedConversationEvents(entry.source, cursor.data, 'events')
      const after = await checkAccess()
      if (after) return after
      if (page === null) { entry.stop(); return denied() }
      if (typeof page !== 'object') return unavailable()
      if (page.kind === 'events' && page.cursor.sequence > entry.cursor.sequence) entry.cursor = page.cursor
      return { ok: true, page }
    } catch (error) {
      if (error instanceof DaemonError && error.code === 'E_BUSY' && error.outcome === 'not-admitted') {
        return ipcFail(IpcErrorCode.Busy, '会话通知暂时繁忙。', { outcome: error.outcome })
      }
      entry.stop()
      if (error instanceof DaemonError && losesConversationReadAccess(error.code)) return denied()
      return unavailable()
    } finally {
      reader.reading = false
      entry.endRead()
    }
  })

  return async function readWithObservation<Result extends ReadResult>(
    raw: unknown, scope: ReadScope, threadId: string,
    read: (binding?: ConversationReadBinding) => Promise<Result>,
  ): Promise<Result | IpcFail> {
    if (raw === undefined) return read()
    const parsed = observationId.safeParse(raw)
    if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '会话通知编号无效。')
    const id = parsed.data
    const window = getMain()
    const previous = readers.get(id)
    if (!window || (previous && (!scope.canObserve || previous.window !== window || previous.threadId !== threadId ||
      pathKey(previous.root) !== pathKey(scope.root)))) return denied()
    if (!scope.canObserve || (!previous && readers.size >= MAX_OBSERVATIONS)) return read()
    if (previous?.reading) return busy()
    // A new private read still has its native window and directory grant during a team switch.
    if (!Number.isFinite(cruxStableWorkspaceGeneration())) return previous ? unavailable() : read()
    const reader = previous ?? createReader(id, window, scope, threadId)
    reader.reading = true
    try {
      if (previous) {
        await reader.observation?.checking
        if (!reader.binding.isCurrent()) { reader.stop(); return denied() }
      } else if (!await reader.current()) {
        const active = reader.binding.isCurrent()
        reader.stop()
        return active ? read() : denied()
      }
      const result = await read(reader.binding)
      if (!await reader.current() || !scope.isCurrent()) { reader.stop(); return denied() }
      if (!result.ok && losesConversationReadAccess(result.code)) reader.stop()
      const source = reader.binding.source
      if (result.ok && source) {
        const cursor = 'cursor' in result ? result.cursor : result.page.kind === 'reset' ? result.page.snapshot.cursor : result.page.cursor
        if (cursor.threadId !== threadId || pathKey(source.workspace.root) !== pathKey(scope.root)) { reader.stop(); return denied() }
        attach(id, reader, source, cursor)
      }
      return result
    } finally {
      reader.reading = false
      reader.observation?.endRead()
    }
  }
}

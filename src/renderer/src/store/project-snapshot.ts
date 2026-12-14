import type { StoreApi } from 'zustand'
import { IpcErrorCode } from '@shared/ipc-errors'
import { MAX_SNAPSHOT_CHANGES, snapshotCursor, type ProjectSnapshotDelta } from '@shared/project-snapshot'
import type { DesktopApi, ProjectSnapshot } from '@shared/types'
import type { AppState } from './types'

function mergeDelta(snapshot: ProjectSnapshot | null, delta: ProjectSnapshotDelta): ProjectSnapshot | null {
  if (!snapshot || !snapshotCursor(snapshot) || !delta || !Number.isSafeInteger(delta.revision) ||
    delta.baseRevision !== snapshot.revision || delta.revision !== delta.baseRevision + 1 ||
    delta.projectRoot !== snapshot.meta.root || delta.projectGeneration !== snapshot.projectGeneration ||
    delta.documentsRevision !== snapshot.documentsRevision || !Number.isFinite(delta.scannedAt) ||
    !Array.isArray(delta.changes) || !delta.changes.length || delta.changes.length > MAX_SNAPSHOT_CHANGES) return null
  const tasks = snapshot.tasks.slice()
  const replaced = new Set<number>()
  for (const change of delta.changes) {
    if (!change || !Number.isSafeInteger(change.index)) return null
    const { index, task } = change
    const previous = snapshot.tasks[index]
    if (!previous || replaced.has(index) || previous.archived || !task || task.archived ||
      previous.path !== task.path || previous.dirName !== task.dirName || !Array.isArray(task.artifacts) ||
      !task.record || typeof task.record !== 'object' || typeof task.phase !== 'string' ||
      !Number.isFinite(task.taskJsonMtime) || !Number.isFinite(task.updatedAt)) return null
    replaced.add(index)
    tasks[index] = task
  }
  return { ...snapshot, tasks, revision: delta.revision, scannedAt: delta.scannedAt }
}

export function subscribeProjectSnapshots(api: DesktopApi, store: StoreApi<AppState>): () => void {
  const sync = api.syncProjectSnapshot
  if (!sync || !api.onSnapshotDelta) return api.onSnapshotUpdated(snapshot => store.getState().setSnapshot(snapshot))

  let active = true
  let reading = false
  const detach = (): void => { void sync('detach').catch(() => undefined) }
  const acknowledge = (snapshot: ProjectSnapshot | null): void => {
    if (!snapshot) return detach()
    const cursor = snapshotCursor(snapshot)
    if (!cursor) return
    void sync(cursor).then(result => {
      if (!result.ok && result.code === IpcErrorCode.Conflict && active && store.getState().snapshot === snapshot) void recover()
    }).catch(() => undefined)
  }
  const recover = async (): Promise<void> => {
    if (!active || reading) return
    reading = true
    const { snapshot: current, projectOpenRevision } = store.getState()
    try {
      const result = await sync('read')
      const state = store.getState()
      if (!active || state.projectOpenRevision !== projectOpenRevision ||
        (state.snapshot !== current && (!state.snapshot || !snapshotCursor(state.snapshot)))) return
      if (!result.ok) throw new Error(result.error)
      if (result.snapshot) {
        state.setSnapshot(result.snapshot)
        if (state.snapshot && store.getState().snapshot === state.snapshot &&
          result.snapshot.projectGeneration === state.snapshot.projectGeneration &&
          result.snapshot.revision === state.snapshot.revision) acknowledge(state.snapshot)
      } else if (result.snapshot === null && current && state.snapshot === current) state.setSnapshot(null)
    } catch (error) {
      if (active && store.getState().projectOpenRevision === projectOpenRevision && store.getState().snapshot === current) {
        store.getState().pushToast({ kind: 'warn', title: '项目同步失败', body: String(error), action: { label: '重试', onClick: () => void recover() } })
      }
    } finally {
      reading = false
    }
  }
  const offSnapshot = api.onSnapshotUpdated(snapshot => {
    const state = store.getState()
    if (!snapshot?.meta?.root || !snapshotCursor(snapshot) || (!state.snapshot && state.projectOpenRevision > 0)) {
      void recover()
      return
    }
    state.setSnapshot(snapshot)
    if (state.snapshot && store.getState().snapshot === state.snapshot) acknowledge(state.snapshot)
  })
  const offDelta = api.onSnapshotDelta(delta => {
    const state = store.getState()
    const snapshot = mergeDelta(state.snapshot, delta)
    if (snapshot) state.setSnapshot(snapshot, delta.changes.map(change => change.task))
    else void recover()
  })
  const offStore = store.subscribe((state, previous) => {
    if (state.snapshot !== previous.snapshot) acknowledge(state.snapshot)
  })
  const initial = store.getState()
  if (initial.snapshot && snapshotCursor(initial.snapshot)) acknowledge(initial.snapshot)
  else if (initial.bootstrapped) void recover()
  return () => {
    active = false
    offStore()
    offDelta()
    offSnapshot()
    detach()
  }
}

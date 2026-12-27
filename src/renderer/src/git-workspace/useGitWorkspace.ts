import { useEffect, useSyncExternalStore } from 'react'
import { api, hasIpc } from '@/api'
import { useCrux } from '@/crux/store'
import { projectRootKey } from '@/my/navigation'
import { useApp } from '@/store'
import type { GitWorkspaceSnapshot } from '@shared/git-workspace'

/** The Git state of the project that is open, for surfaces that only show it. */
export interface GitWorkspaceState {
  readonly root: string | null
  readonly snapshot: GitWorkspaceSnapshot | null
}

let state: GitWorkspaceState = { root: null, snapshot: null }
const listeners = new Set<() => void>()
let consumers = 0
let sequence = 0
let releaseRoot: (() => void) | undefined
let releaseTask: (() => void) | undefined

function publish(patch: Partial<GitWorkspaceState>): void {
  state = { ...state, ...patch }
  listeners.forEach((listener) => listener())
}

function setRoot(root: string | null): void {
  if (projectRootKey(root) === projectRootKey(state.root)) return
  sequence += 1
  publish({ root, snapshot: null })
  void refresh()
}

async function refresh(): Promise<void> {
  const { root } = state
  if (!root || !hasIpc) return
  const request = ++sequence
  const result = await api.gitWorkspace.status({ expectedRoot: root }).catch(() => null)
  if (request !== sequence || consumers === 0) return
  publish({ snapshot: result?.ok && projectRootKey(result.snapshot.root) === projectRootKey(root) ? result.snapshot : null })
}

function onFocus(): void { void refresh() }

function attach(): () => void {
  consumers += 1
  if (consumers === 1) {
    releaseRoot = useApp.subscribe((next) => setRoot(next.snapshot?.meta.root ?? null))
    releaseTask = useCrux.subscribe((next, previous) => {
      if (next.developmentRevision !== previous.developmentRevision) void refresh()
    })
    const root = useApp.getState().snapshot?.meta.root ?? null
    if (projectRootKey(root) === projectRootKey(state.root)) void refresh()
    else setRoot(root)
    window.addEventListener('focus', onFocus)
  }
  return () => {
    consumers -= 1
    if (consumers > 0) return
    sequence += 1
    releaseRoot?.()
    releaseTask?.()
    releaseRoot = releaseTask = undefined
    window.removeEventListener('focus', onFocus)
  }
}

export function useGitWorkspace(): GitWorkspaceState {
  useEffect(attach, [])
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener) }, () => state)
}

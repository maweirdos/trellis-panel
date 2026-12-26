import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { api } from '@/api'
import { useApp } from '@/store'
import { codeRepositoryIdentity } from '@shared/code-repository-identity'
import type {
  ProjectWorkbenchAction,
  ProjectWorkbenchProject,
  ProjectWorkbenchPullRequest,
  ProjectWorkbenchResult,
  ProjectWorkbenchRoute,
  ProjectWorkbenchStats,
  ProjectWorkbenchSuccess,
} from '@shared/conversation/project-workbench'
import type { ConversationTaskLocator } from '@shared/conversation/task-scope'
import type { GitWorkspaceShelfEntry, GitWorkspaceShelfKind, GitWorkspaceSnapshot } from '@shared/git-workspace'
import type { GitReadonlyFileDiff } from '@shared/types'
import { conversationError } from './conversation-error'
import type { RouteFile, RouteRange } from './workspaceRouteModel'

export type RouteBusy = 'commit' | 'push' | 'fetch' | 'pull' | 'create-pr' | 'branch-create' | 'branch-switch' | 'shelve' | 'unshelve' | 'shelf'
/** A step that needs details first; it unfolds under its own stop and survives closing the surface. */
export type RouteForm =
  | { readonly kind: 'create-pr'; readonly title: string; readonly target: string; readonly description: string }
  | { readonly kind: 'push'; readonly remote: string; readonly remoteBranch: string; readonly setUpstream: boolean }

export interface WorkspaceRouteEntry {
  readonly loading: boolean
  readonly project?: ProjectWorkbenchProject
  readonly route: ProjectWorkbenchRoute | null
  readonly pull: ProjectWorkbenchPullRequest | null
  /** Why the pull request state is unknown; null when it was read. */
  readonly pullIssue: string | null
  readonly error?: string
  readonly busy: RouteBusy | null
  /** The file or shelf entry the running step belongs to. */
  readonly acting: string | null
  readonly message: string
  /** A model is writing the commit message. */
  readonly drafting: boolean
  /** Files the user added to or took out of the default choice. */
  readonly picked: ReadonlyMap<string, boolean>
  readonly range: RouteRange | null
  readonly staging: boolean
  readonly form: RouteForm | null
}

export interface WorkspaceRouteTarget {
  readonly cwd: string
  readonly threadId: string
  readonly task?: ConversationTaskLocator
  readonly repoPath?: string
}

const EMPTY: WorkspaceRouteEntry = {
  loading: false, route: null, pull: null, pullIssue: null, busy: null, acting: null, message: '', drafting: false, picked: new Map(), range: null, staging: false, form: null,
}
const MAX_ENTRIES = 32
const PULL_TTL_MS = 60_000
const MAX_DIFFS = 80
const UNDO_MS = 8000
const entries = new Map<string, WorkspaceRouteEntry>()
const listeners = new Set<() => void>()
const sequence = new Map<string, number>()
const diffs = new Map<string, Promise<GitReadonlyFileDiff>>()
const pullRead = new Map<string, { readonly key: string; readonly at: number }>()

const keyOf = (target: WorkspaceRouteTarget): string => `${target.cwd}|${target.threadId}|${target.repoPath ?? '__auto__'}`

function patch(key: string, next: Partial<WorkspaceRouteEntry>): void {
  const merged = { ...(entries.get(key) ?? EMPTY), ...next }
  entries.delete(key)
  entries.set(key, merged)
  if (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value
    if (oldest !== undefined) entries.delete(oldest)
  }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function call(target: WorkspaceRouteTarget, action: ProjectWorkbenchAction): Promise<ProjectWorkbenchResult> {
  return api.conversationProjectWorkbench({ cwd: target.cwd, threadId: target.threadId, ...(target.task ? { task: target.task } : {}), action })
}

/** The repository every Git action must name: the chosen one, or the one the inspection settled on. */
function repoOf(target: WorkspaceRouteTarget, project: ProjectWorkbenchProject | undefined): { repoPath?: string } {
  const repoPath = target.repoPath !== undefined ? target.repoPath : project?.activeRepo
  return repoPath ? { repoPath } : {}
}

async function readPull(
  target: WorkspaceRouteTarget, project: ProjectWorkbenchProject, snapshot: GitWorkspaceSnapshot, remoteName: string,
): Promise<Pick<WorkspaceRouteEntry, 'pull' | 'pullIssue'>> {
  const url = snapshot.remotes.find(remote => remote.name === remoteName)?.pushUrl ?? ''
  const repo = repoOf(target, project)
  if (codeRepositoryIdentity(url)?.startsWith('github.com/')) {
    const result = await call(target, { kind: 'github.status', remote: remoteName, ...repo })
    if (!result.ok) return { pull: null, pullIssue: result.error }
    return { pull: result.kind === 'github.status' ? result.pull : null, pullIssue: null }
  }
  const result = await call(target, { kind: 'gitlab.status', remote: remoteName, ...repo })
  if (!result.ok) return { pull: null, pullIssue: result.error }
  const mr = result.kind === 'gitlab.status' && result.status.ok ? result.status.mr : null
  return {
    pullIssue: null,
    pull: mr ? { number: mr.iid, title: mr.title, url: mr.webUrl, base: mr.targetBranch, state: 'open', mergedAt: null, checks: [] } : null,
  }
}

/** An unnamed repository keeps its first pick while work is under way there, so a commit does not jump to another one. */
function inspectedRepo(target: WorkspaceRouteTarget): { repoPath?: string } {
  if (target.repoPath !== undefined) return { repoPath: target.repoPath }
  const entry = entries.get(keyOf(target))
  const settled = entry?.project?.activeRepo
  return settled !== undefined && settled !== null && entry && (entry.busy || entry.message.trim() || entry.route?.local.count) ? { repoPath: settled } : {}
}

function readDiff(target: WorkspaceRouteTarget, file: RouteFile): Promise<GitReadonlyFileDiff> {
  const project = entries.get(keyOf(target))?.project
  const id = `${keyOf(target)}|${project?.git.available ? project.git.snapshot.revision : ''}|${file.path}`
  const known = diffs.get(id)
  if (known) return known
  const reading = call(target, { kind: 'diff', path: file.path, mode: file.untracked ? 'untracked' : 'uncommitted', ...repoOf(target, project) }).then(result => {
    if (!result.ok) throw new Error(result.error)
    if (result.kind !== 'diff') throw new Error('无法读取文件差异')
    return result
  })
  diffs.set(id, reading)
  void reading.catch(() => { diffs.delete(id) })
  if (diffs.size > MAX_DIFFS) diffs.delete(diffs.keys().next().value!)
  return reading
}

const shelfFiles = new Map<string, Promise<ProjectWorkbenchStats>>()

/** A shelf entry never changes, so its files are read once. */
function readShelfFiles(target: WorkspaceRouteTarget, item: GitWorkspaceShelfEntry): Promise<ProjectWorkbenchStats> {
  const known = shelfFiles.get(item.id)
  if (known) return known
  const reading = call(target, { kind: 'git.shelf.files', id: item.id, shelf: item.kind, ...repoOf(target, entries.get(keyOf(target))?.project) }).then(result => {
    if (!result.ok) throw new Error(result.error)
    if (result.kind !== 'git.shelf.files') throw new Error('无法读取文件列表')
    return result.stats
  })
  shelfFiles.set(item.id, reading)
  void reading.catch(() => { shelfFiles.delete(item.id) })
  if (shelfFiles.size > MAX_DIFFS) shelfFiles.delete(shelfFiles.keys().next().value!)
  return reading
}

async function load(target: WorkspaceRouteTarget, fresh: boolean): Promise<void> {
  const key = keyOf(target)
  const turn = (sequence.get(key) ?? 0) + 1
  sequence.set(key, turn)
  const current = (): boolean => sequence.get(key) === turn
  patch(key, { loading: true })
  try {
    const result = await call(target, { kind: 'inspect', ...inspectedRepo(target) })
    if (!current()) return
    if (!result.ok || result.kind !== 'inspect') {
      patch(key, { loading: false, error: result.ok ? '无法读取工作区' : result.error })
      return
    }
    const { project } = result
    if (!project.git.available) {
      patch(key, { loading: false, project, route: null, pull: null, pullIssue: null, error: undefined })
      return
    }
    const { snapshot } = project.git
    const routed = await call(target, { kind: 'git.route', ...repoOf(target, project) })
    if (!current()) return
    const route = routed.ok && routed.kind === 'git.route' ? routed.route : null
    const pullKey = `${snapshot.repoRoot}|${snapshot.branch}|${snapshot.head}`
    const last = pullRead.get(key)
    const keepsPull = last?.key === pullKey
    patch(key, {
      loading: false, project, route, error: routed.ok ? undefined : routed.error,
      ...(keepsPull ? {} : { pull: null, pullIssue: null }),
    })
    if (!route?.remote || route.onBase || !snapshot.branch || !route.published) return
    if (!fresh && keepsPull && Date.now() - last.at < PULL_TTL_MS) return
    const pull = await readPull(target, project, snapshot, route.remote)
    if (!current()) return
    pullRead.set(key, { key: pullKey, at: Date.now() })
    patch(key, pull)
  } catch (error) {
    if (current()) patch(key, { loading: false, error: conversationError(error) })
  }
}

export function prewarmConversationWorkspace(target: WorkspaceRouteTarget): void {
  const entry = entries.get(keyOf(target))
  if (!entry?.project && !entry?.loading) void load(target, false)
}

export interface WorkspaceRouteActions {
  readonly refresh: () => void
  readonly dismissError: () => void
  readonly setMessage: (message: string) => void
  /** Asks this conversation's engine to write the message from the chosen files. */
  readonly draftMessage: (paths: readonly string[]) => Promise<void>
  readonly readDiff: (file: RouteFile) => Promise<GitReadonlyFileDiff>
  readonly setRange: (range: RouteRange) => void
  readonly pick: (paths: readonly string[], value: boolean) => void
  readonly setStaging: (value: boolean) => void
  /** Leaves other sessions' files alone again when none of them was chosen. */
  readonly settleStaging: () => void
  readonly openForm: (kind: RouteForm['kind']) => void
  readonly editForm: (form: RouteForm) => void
  readonly closeForm: () => void
  /** Takes files out of the working tree; a copy stays on the shelf, so it can be undone. */
  readonly shelve: (paths: readonly string[], kind: GitWorkspaceShelfKind) => Promise<boolean>
  readonly unshelve: (item: GitWorkspaceShelfEntry) => Promise<boolean>
  readonly dropShelf: (item: GitWorkspaceShelfEntry) => Promise<boolean>
  readonly shelfFiles: (item: GitWorkspaceShelfEntry) => Promise<ProjectWorkbenchStats>
  readonly commit: (paths: readonly string[], pushes: boolean) => Promise<boolean>
  readonly push: (options?: { readonly remote: string; readonly remoteBranch: string; readonly setUpstream: boolean }) => Promise<boolean>
  /** Brings the remote's commits in; with uncommitted files it only looks, so nothing under edit moves. */
  readonly pullRemote: () => Promise<boolean>
  readonly createPull: (input: { readonly title: string; readonly target: string; readonly description: string }) => Promise<boolean>
  readonly createBranch: (name: string, switchAfter: boolean) => Promise<boolean>
  readonly switchBranch: (name: string) => Promise<boolean>
}

export function useWorkspaceRoute(input: WorkspaceRouteTarget & {
  readonly active: boolean
  /** Changes when the conversation may have changed files, such as a round ending. */
  readonly freshness: string
}): { readonly entry: WorkspaceRouteEntry; readonly actions: WorkspaceRouteActions } {
  const { cwd, threadId, task, repoPath, active, freshness } = input
  const target = useMemo<WorkspaceRouteTarget>(
    () => ({ cwd, threadId, ...(task ? { task } : {}), ...(repoPath !== undefined ? { repoPath } : {}) }),
    [cwd, repoPath, task, threadId],
  )
  const key = keyOf(target)
  const entry = useSyncExternalStore(subscribe, () => entries.get(key) ?? EMPTY)

  useEffect(() => {
    if (active) void load(target, false)
  }, [active, freshness, target])

  useEffect(() => {
    if (!active) return
    const onFocus = (): void => void load(target, false)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [active, target])

  const run = useCallback(async (busy: RouteBusy, work: (state: WorkspaceRouteEntry, snapshot: GitWorkspaceSnapshot) => Promise<ProjectWorkbenchResult>, done?: string | ((result: ProjectWorkbenchSuccess) => void), acting: string | null = null): Promise<boolean> => {
    const state = entries.get(key)
    if (!state?.project?.git.available || state.busy) return false
    patch(key, { busy, acting, error: undefined })
    try {
      const result = await work(state, state.project.git.snapshot)
      // Stay busy until the state is read again, so the finished step cannot be pressed twice.
      await load(target, result.ok && (busy === 'create-pr' || busy === 'push' || busy === 'fetch'))
      patch(key, { busy: null, acting: null, ...(result.ok ? {} : { error: result.error }) })
      if (!result.ok) return false
      if (typeof done === 'function') done(result)
      else if (done) useApp.getState().pushToast({ kind: 'info', title: done })
      return true
    } catch (error) {
      patch(key, { busy: null, acting: null, error: conversationError(error) })
      return false
    }
  }, [key, target])

  const actions = useMemo<WorkspaceRouteActions>(() => {
    const push: WorkspaceRouteActions['push'] = options => run('push', (state, snapshot) => {
      const { branch } = snapshot
      const remote = options?.remote ?? state.route?.remote
      const upstream = snapshot.branches.find(item => item.current)?.upstream
      const tracked = upstream && remote && upstream.startsWith(`${remote}/`) ? upstream.slice(remote.length + 1) : null
      if (!branch || !remote) throw new Error('当前分支没有可推送的远端')
      return call(target, {
        kind: 'git.push', revision: snapshot.revision, remote, branch,
        remoteBranch: options?.remoteBranch ?? tracked ?? branch, setUpstream: options?.setUpstream ?? !upstream, ...repoOf(target, state.project),
      })
    }, '已推送到远端')
    const undoable = (title: string, undo: () => void): void => useApp.getState().pushToast({ kind: 'info', title, durationMs: UNDO_MS, action: { label: '撤销', onClick: undo } })
    const put = (paths: readonly string[], kind: GitWorkspaceShelfKind, label: string | undefined): Promise<boolean> => {
      const count = `${paths.length} 个文件`
      return run('shelve', (state, snapshot) => call(target, {
        kind: 'git.shelve', revision: snapshot.revision, paths: [...paths], shelf: kind, ...(label ? { label } : {}), ...repoOf(target, state.project),
      }), result => {
        const picked = new Map(entries.get(key)?.picked)
        for (const path of paths) picked.delete(path)
        patch(key, { picked })
        const shelved = result.kind === 'git.shelve' ? result.shelved : undefined
        const item = entries.get(key)?.route?.shelf.find(entry => entry.id === shelved?.id && entry.kind === kind)
        const title = kind === 'stash' ? `${count}已存入 Stash` : `已放弃 ${count}`
        if (item) undoable(title, () => void restore(item, false))
        else useApp.getState().pushToast({ kind: 'info', title })
      }, paths.length === 1 ? paths[0] : kind)
    }
    const restore = (item: GitWorkspaceShelfEntry, offersUndo: boolean): Promise<boolean> => run('unshelve', (state, snapshot) => call(target, {
      kind: 'git.unshelve', revision: snapshot.revision, id: item.id, shelf: item.kind, ...repoOf(target, state.project),
    }), result => {
      const paths = result.kind === 'git.unshelve' ? result.paths ?? [] : []
      const title = `已恢复 ${paths.length} 个文件`
      if (offersUndo && paths.length > 0) undoable(title, () => void put(paths, item.kind, item.label))
      else useApp.getState().pushToast({ kind: 'info', title })
    }, item.id)
    return {
      refresh: () => void load(target, true),
      dismissError: () => patch(key, { error: undefined }),
      setMessage: message => patch(key, { message }),
      draftMessage: async paths => {
        const state = entries.get(key)
        if (!state?.project || state.drafting || paths.length === 0) return
        const before = state.message
        patch(key, { drafting: true, error: undefined })
        const result = await call(target, {
          kind: 'git.message', paths: [...paths], ...(before.trim() ? { draft: before.trim().slice(0, 2000) } : {}), ...repoOf(target, state.project),
        }).catch((error: unknown) => ({ ok: false as const, error: conversationError(error) }))
        // What the user typed meanwhile wins over the draft.
        const untouched = entries.get(key)?.message === before
        patch(key, {
          drafting: false,
          ...(!result.ok ? { error: result.error } : untouched && result.kind === 'git.message' ? { message: result.message } : {}),
        })
        if (result.ok && untouched && before.trim()) {
          useApp.getState().pushToast({ kind: 'info', title: '已改写提交说明', action: { label: '撤销', onClick: () => patch(key, { message: before }) } })
        }
      },
      readDiff: file => readDiff(target, file),
      setRange: range => patch(key, { range, picked: new Map() }),
      pick: (paths, value) => {
        const picked = new Map(entries.get(key)?.picked)
        for (const path of paths) picked.set(path, value)
        patch(key, { picked })
      },
      settleStaging: () => {
        const state = entries.get(key)
        if (state?.staging && ![...state.picked.values()].includes(true)) patch(key, { staging: false, picked: new Map() })
      },
      setStaging: staging => patch(key, { staging, picked: new Map() }),
      openForm: kind => {
        const state = entries.get(key)
        if (!state?.project?.git.available) return
        const { snapshot } = state.project.git
        const upstream = snapshot.branches.find(item => item.current)?.upstream
        const remote = state.route?.remote ?? snapshot.remotes[0]?.name ?? ''
        const pushed = state.route?.pushed.items ?? []
        patch(key, { error: undefined, form: kind === 'push' ? {
          kind, remote, remoteBranch: upstream?.startsWith(`${remote}/`) ? upstream.slice(remote.length + 1) : snapshot.branch ?? '', setUpstream: !upstream,
        } : {
          kind, title: pushed[0]?.subject ?? snapshot.branch ?? '', target: state.route?.base ?? '',
          description: pushed.length > 1 ? pushed.map(item => `- ${item.subject}`).reverse().join('\n') : '',
        } })
      },
      editForm: form => patch(key, { form }),
      closeForm: () => patch(key, { form: null, error: undefined }),
      // Half-done work is easiest to recognise by the message already being written for it.
      shelve: (paths, kind) => put(paths, kind, kind === 'stash' ? entries.get(key)?.message.trim().split('\n')[0].slice(0, 200) : undefined),
      unshelve: item => restore(item, true),
      dropShelf: item => run('shelf', (state, snapshot) => call(target, {
        kind: 'git.shelf.drop', revision: snapshot.revision, id: item.id, shelf: item.kind, ...repoOf(target, state.project),
      }), () => undoable(item.kind === 'stash' ? '已删除 Stash' : '已彻底放弃', () => void run('shelf', (state, snapshot) => call(target, {
        kind: 'git.shelf.keep', revision: snapshot.revision, id: item.id, shelf: item.kind, label: item.label, branch: item.branch, ...repoOf(target, state.project),
      }))), item.id),
      shelfFiles: item => readShelfFiles(target, item),
      commit: async (paths, pushes) => {
        const message = entries.get(key)?.message.trim() ?? ''
        if (!message || paths.length === 0) return false
        const ok = await run('commit', (state, snapshot) => call(target, {
          kind: 'git.commit', revision: snapshot.revision, message, paths: [...paths], ...repoOf(target, state.project),
        }), pushes ? undefined : '已提交')
        if (!ok) return false
        patch(key, { message: '', picked: new Map(), staging: false })
        return pushes ? push() : true
      },
      push,
      pullRemote: () => {
        const before = entries.get(key)
        const snapshot = before?.project?.git.available ? before.project.git.snapshot : undefined
        const looks = snapshot?.clean === false && !before?.route?.behind
        return run(looks ? 'fetch' : 'pull', (state, current) => call(target, looks
          ? { kind: 'git.fetch', revision: current.revision, remote: state.route?.remote ?? '', ...repoOf(target, state.project) }
          : { kind: 'git.pull', revision: current.revision, ...repoOf(target, state.project) }), () => {
          const after = entries.get(key)
          const moved = after?.project?.git.available && after.project.git.snapshot.head !== snapshot?.head
          const behind = after?.route?.behind ?? 0
          useApp.getState().pushToast({ kind: 'info', title: moved ? '已拉取远端提交' : behind > 0 ? `远端有 ${behind} 个新提交` : '已是最新' })
        })
      },
      createPull: input => run('create-pr', (state, snapshot) => {
        const remote = state.route?.remote ?? ''
        const github = codeRepositoryIdentity(snapshot.remotes.find(item => item.name === remote)?.pushUrl ?? '')?.startsWith('github.com/')
        return call(target, {
          kind: github ? 'github.pr.create' : 'gitlab.pr.create', revision: snapshot.revision, remote, sourceBranch: snapshot.branch ?? '',
          targetBranch: input.target, title: input.title, ...(input.description ? { description: input.description } : {}), ...repoOf(target, state.project),
        })
      }, '已创建 PR'),
      createBranch: (name, switchAfter) => run('branch-create', (state, snapshot) => call(target, {
        kind: 'git.branch.create', revision: snapshot.revision, name, switchAfter, ...repoOf(target, state.project),
      }), `已创建分支 ${name}`),
      switchBranch: name => run('branch-switch', (state, snapshot) => call(target, {
        kind: 'git.branch.switch', revision: snapshot.revision, name, ...repoOf(target, state.project),
      }), `已切换到 ${name}`),
    }
  }, [key, run, target])

  return { entry, actions }
}

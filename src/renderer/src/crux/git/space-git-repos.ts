import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, hasIpc } from '@/api'
import { taskExecutionApi } from '@/crux/execution/api'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { useLocalExecutionSlot } from '@/crux/local-execution-slot'
import { useCrux } from '@/crux/store'
import { warmGitRepoHistory } from '@/my/git/git-cache'
import type { GitRepoChoice } from '@/my/git/types'
import { projectNameFromPath, projectRootKey } from '@/my/navigation'
import type { CruxTask } from '@shared/crux'
import type {
  CruxSpaceContextApi,
  PickAndBindRepoResult,
  SpaceContextResult,
  SpaceRepoBinding,
  SpaceRepoState
} from '@shared/space-context'
import {
  matchesExternalPanelIdentity,
  type TaskExecutionSession
} from '@shared/task-execution-session'
import { resolveAgentBoundRepo } from '@workspace/collaboration/execution/agent-config'

const repoStateCache = new Map<string, SpaceRepoState>()
const loadedKeys = new Set<string>()
const mutationVersions = new Map<string, number>()
const selectSeqs = new Map<string, number>()
const inflightFetches = new Map<string, { startVersion: number; promise: Promise<SpaceRepoState | null> }>()
const cacheListeners = new Set<() => void>()

function repoCacheKey(scopeKey: string, spaceId: string): string {
  return `${scopeKey}\0${spaceId}`
}

function currentMutationVersion(key: string): number {
  return mutationVersions.get(key) ?? 0
}

function bumpMutationVersion(key: string): number {
  const next = currentMutationVersion(key) + 1
  mutationVersions.set(key, next)
  return next
}

function currentSelectSeq(key: string): number {
  return selectSeqs.get(key) ?? 0
}

function bumpSelectSeq(key: string): number {
  const next = currentSelectSeq(key) + 1
  selectSeqs.set(key, next)
  return next
}

function notifyCache(): void {
  for (const listener of cacheListeners) {
    try {
      listener()
    } catch {
      // 单个监听器异常不得阻断其余订阅者
    }
  }
}

function subscribeRepoCache(listener: () => void): () => void {
  cacheListeners.add(listener)
  return () => {
    cacheListeners.delete(listener)
  }
}

function publishRepoState(state: SpaceRepoState): void {
  const key = repoCacheKey(state.scopeKey, state.spaceId)
  repoStateCache.set(key, state)
  loadedKeys.add(key)
  notifyCache()
}

function currentScopeKey(): string {
  return useCrux.getState().workspaceContext.key || 'local'
}

/** 同步读取主进程空间仓库的共享渲染层缓存（唯一前端真相源，供跨模块复用）。 */
export function readCachedSpaceRepoState(scopeKey: string, spaceId: string): SpaceRepoState | null {
  const trimmedSpace = spaceId.trim()
  if (!trimmedSpace) return null
  const scope = scopeKey.trim() || 'local'
  return repoStateCache.get(repoCacheKey(scope, trimmedSpace)) ?? null
}

/**
 * 返回桌面端 CruxSpaceContext IPC 接口；在浏览器预览 / team-web 等无 IPC 环境下安全降级为 null。
 * 必须使用 Object.hasOwn 检查，避免在 team-web Proxy 上触发未知属性访问异常。
 */
export function cruxSpaceContextApi(): CruxSpaceContextApi | null {
  if (!hasIpc || !api) return null
  if (!Object.hasOwn(api, 'cruxSpaceContext')) return null
  return api.cruxSpaceContext ?? null
}

export async function fetchSpaceRepoState(
  scopeKey: string,
  spaceId: string,
  options?: { force?: boolean }
): Promise<SpaceRepoState | null> {
  const trimmedSpace = spaceId.trim()
  if (!trimmedSpace) return null
  const scope = scopeKey.trim() || 'local'
  const bridge = cruxSpaceContextApi()
  const key = repoCacheKey(scope, trimmedSpace)
  if (!bridge) {
    if (!loadedKeys.has(key)) {
      loadedKeys.add(key)
      notifyCache()
    }
    return repoStateCache.get(key) ?? null
  }
  const startVersion = currentMutationVersion(key)
  if (!options?.force) {
    const existing = inflightFetches.get(key)
    if (existing && existing.startVersion === startVersion) return existing.promise
  }
  const promise = (async (): Promise<SpaceRepoState | null> => {
    try {
      const reply = await bridge.getRepos({ scopeKey: scope, spaceId: trimmedSpace })
      if (currentMutationVersion(key) !== startVersion) {
        return repoStateCache.get(key) ?? null
      }
      if (reply.ok) {
        publishRepoState(reply.data)
        return reply.data
      }
      loadedKeys.add(key)
      notifyCache()
      return repoStateCache.get(key) ?? null
    } catch {
      if (currentMutationVersion(key) === startVersion) {
        loadedKeys.add(key)
        notifyCache()
      }
      return repoStateCache.get(key) ?? null
    }
  })()
  const entry = { startVersion, promise }
  inflightFetches.set(key, entry)
  void promise.finally(() => {
    if (inflightFetches.get(key) === entry) {
      inflightFetches.delete(key)
    }
  })
  return promise
}

export async function bindSpaceRepoDirect(input: {
  scopeKey?: string
  spaceId: string
  path: string
  name?: string
  defaultBranch?: string
  codeResourceId?: string
  setAsDefault?: boolean
}): Promise<SpaceContextResult<SpaceRepoState> | null> {
  const bridge = cruxSpaceContextApi()
  if (!bridge) return null
  const scopeKey = input.scopeKey?.trim() || currentScopeKey()
  const key = repoCacheKey(scopeKey, input.spaceId)
  const myVersion = bumpMutationVersion(key)
  const reply = await bridge.bindRepo({
    scopeKey,
    spaceId: input.spaceId,
    path: input.path,
    ...(input.name ? { name: input.name } : {}),
    ...(input.defaultBranch ? { defaultBranch: input.defaultBranch } : {}),
    ...(input.codeResourceId ? { codeResourceId: input.codeResourceId } : {}),
    ...(input.setAsDefault !== undefined ? { setAsDefault: input.setAsDefault } : {})
  })
  if (reply.ok && currentMutationVersion(key) === myVersion) {
    publishRepoState(reply.data)
  }
  return reply
}

export async function unbindSpaceRepoDirect(input: {
  scopeKey?: string
  spaceId: string
  repoPath: string
}): Promise<SpaceContextResult<SpaceRepoState> | null> {
  const bridge = cruxSpaceContextApi()
  if (!bridge) return null
  const scopeKey = input.scopeKey?.trim() || currentScopeKey()
  const key = repoCacheKey(scopeKey, input.spaceId)
  const myVersion = bumpMutationVersion(key)
  bumpSelectSeq(key)
  const reply = await bridge.unbindRepo({
    scopeKey,
    spaceId: input.spaceId,
    repoPath: input.repoPath
  })
  if (reply.ok && currentMutationVersion(key) === myVersion) {
    publishRepoState(reply.data)
  }
  return reply
}

export async function setDefaultSpaceRepoDirect(input: {
  scopeKey?: string
  spaceId: string
  repoPath: string | null
}): Promise<SpaceContextResult<SpaceRepoState> | null> {
  const bridge = cruxSpaceContextApi()
  if (!bridge) return null
  const scopeKey = input.scopeKey?.trim() || currentScopeKey()
  const key = repoCacheKey(scopeKey, input.spaceId)
  const myVersion = bumpMutationVersion(key)
  const reply = await bridge.setDefaultRepo({
    scopeKey,
    spaceId: input.spaceId,
    repoPath: input.repoPath
  })
  if (reply.ok && currentMutationVersion(key) === myVersion) {
    publishRepoState(reply.data)
  }
  return reply
}

export async function setSelectedSpaceRepoDirect(input: {
  scopeKey?: string
  spaceId: string
  repoPath: string | null
}): Promise<SpaceContextResult<SpaceRepoState> | null> {
  const bridge = cruxSpaceContextApi()
  if (!bridge) return null
  const scopeKey = input.scopeKey?.trim() || currentScopeKey()
  const key = repoCacheKey(scopeKey, input.spaceId)
  const mySelectSeq = bumpSelectSeq(key)
  const myVersion = bumpMutationVersion(key)
  const cached = repoStateCache.get(key)
  if (cached) {
    repoStateCache.set(key, { ...cached, selectedRepoPath: input.repoPath })
    notifyCache()
  }
  const reply = await bridge.setSelectedRepo({
    scopeKey,
    spaceId: input.spaceId,
    repoPath: input.repoPath
  })
  if (reply.ok && currentSelectSeq(key) === mySelectSeq && currentMutationVersion(key) === myVersion) {
    publishRepoState(reply.data)
  }
  return reply
}

export async function mapSpaceCodeResourceDirect(input: {
  scopeKey?: string
  spaceId: string
  codeResourceId: string
  localPath: string
  name?: string
  defaultBranch?: string
}): Promise<SpaceContextResult<SpaceRepoState> | null> {
  const bridge = cruxSpaceContextApi()
  if (!bridge) return null
  const scopeKey = input.scopeKey?.trim() || currentScopeKey()
  const key = repoCacheKey(scopeKey, input.spaceId)
  const myVersion = bumpMutationVersion(key)
  const reply = await bridge.mapCodeResource({
    scopeKey,
    spaceId: input.spaceId,
    codeResourceId: input.codeResourceId,
    localPath: input.localPath,
    ...(input.name ? { name: input.name } : {}),
    ...(input.defaultBranch ? { defaultBranch: input.defaultBranch } : {})
  })
  if (reply.ok && currentMutationVersion(key) === myVersion) {
    publishRepoState(reply.data)
  }
  return reply
}

export async function pickAndBindSpaceRepoDirect(input: {
  scopeKey?: string
  spaceId: string
  codeResourceId?: string
  setAsDefault?: boolean
}): Promise<SpaceContextResult<PickAndBindRepoResult> | null> {
  const bridge = cruxSpaceContextApi()
  if (!bridge) return null
  const scopeKey = input.scopeKey?.trim() || currentScopeKey()
  const key = repoCacheKey(scopeKey, input.spaceId)
  const reply = await bridge.pickAndBindRepo({
    scopeKey,
    spaceId: input.spaceId,
    ...(input.codeResourceId ? { codeResourceId: input.codeResourceId } : {}),
    ...(input.setAsDefault !== undefined ? { setAsDefault: input.setAsDefault } : {})
  })
  if (reply.ok && !reply.data.canceled && reply.data.state) {
    bumpMutationVersion(key)
    bumpSelectSeq(key)
    publishRepoState(reply.data.state)
  }
  return reply
}

export function resolveTaskExecutionCwd(session: TaskExecutionSession): string {
  return session.workspace.isolation === 'worktree' && session.workspace.worktreePath
    ? session.workspace.worktreePath
    : session.workspace.repoRoot
}

/** Find the best Git directory & metadata for a specific task (preferring its latest execution worktree/repo). */
export function resolveTaskGitChoices(
  task: Pick<CruxTask, 'id' | 'spaceId' | 'title'> & Partial<Pick<CruxTask, 'createdAt' | 'externalRef'>>,
  sessions: readonly TaskExecutionSession[],
  spaceDefaultRepo?: string,
  workspaceKey?: string
): GitRepoChoice[] {
  const seen = new Set<string>()
  const list: GitRepoChoice[] = []
  const push = (choice: GitRepoChoice): void => {
    const key = projectRootKey(choice.path)
    if (!key || seen.has(key)) return
    seen.add(key)
    list.push(choice)
  }

  const taskSessions = sessions
    .filter((s) =>
      ((!workspaceKey || s.workspaceKey === workspaceKey) && s.taskId === task.id && s.spaceId === task.spaceId)
      || matchesExternalPanelIdentity(s, {
        workspaceKey: workspaceKey ?? s.workspaceKey,
        taskId: task.id,
        taskCreatedAt: task.createdAt,
        spaceId: task.spaceId,
        externalRef: task.externalRef
      }).matched
    )
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))

  for (const session of taskSessions) {
    const files = session.delivery?.files ?? []
    const children = session.workspace.childWorktrees ?? []
    const rootHasDirectChanges = files.some((file) => {
      const normalized = file.path.replace(/\\/g, '/')
      return !children.some((child) => {
        const prefix = child.relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        return normalized === prefix || normalized.startsWith(`${prefix}/`)
      })
    })
    const changedChildren = children.filter((child) => {
      const prefix = child.relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      return files.some((file) => {
        const normalized = file.path.replace(/\\/g, '/')
        return normalized === prefix || normalized.startsWith(`${prefix}/`)
      })
    })

    // 若多仓工程仅子仓有改动，优先把有改动的子仓工作树排在首位，打开即见本任务差异
    if (!rootHasDirectChanges && changedChildren.length > 0) {
      for (const child of changedChildren) {
        push({
          path: child.worktreePath,
          name: child.relPath,
          kind: 'worktree',
          sourceLabel: '任务改动子仓',
          branchHint: child.worktreeBranch,
          taskId: task.id,
          taskTitle: task.title
        })
      }
    }

    if (session.workspace.isolation === 'worktree' && session.workspace.worktreePath) {
      push({
        path: session.workspace.worktreePath,
        name: session.workspace.repoName || projectNameFromPath(session.workspace.worktreePath),
        kind: 'worktree',
        sourceLabel: '任务隔离副本',
        branchHint: session.workspace.worktreeBranch,
        taskId: task.id,
        taskTitle: task.title
      })
    }

    for (const child of children) {
      push({
        path: child.worktreePath,
        name: child.relPath,
        kind: 'worktree',
        sourceLabel: '任务子仓副本',
        branchHint: child.worktreeBranch,
        taskId: task.id,
        taskTitle: task.title
      })
    }

    if (session.workspace.repoRoot) {
      push({
        path: session.workspace.repoRoot,
        name: session.workspace.repoName || projectNameFromPath(session.workspace.repoRoot),
        kind: 'space-repo',
        sourceLabel: '主仓库',
        branchHint: session.workspace.baseBranch,
        taskId: task.id,
        taskTitle: task.title
      })
    }
  }

  if (spaceDefaultRepo) {
    push({
      path: spaceDefaultRepo,
      name: projectNameFromPath(spaceDefaultRepo),
      kind: 'space-repo',
      sourceLabel: '空间默认仓库'
    })
  }

  return list
}

/** 仅读取当前空间已缓存的主进程仓库绑定或本空间任务工作树，绝不回退到无关的全局工程目录。 */
export function peekSpaceGitSelectedRepo(spaceId: string | null): string | null {
  if (!spaceId) return null
  const scopeKey = currentScopeKey()
  const cached = repoStateCache.get(repoCacheKey(scopeKey, spaceId))
  if (cached) {
    const candidate = cached.selectedRepoPath ?? cached.defaultRepoPath ?? cached.repos[0]?.path ?? null
    if (candidate) return candidate
  }
  const sessions = useTaskExecutions.getState().sessions
  const latest = sessions
    .filter(
      (s) =>
        s.spaceId === spaceId &&
        (!s.workspaceKey || s.workspaceKey === scopeKey) &&
        Boolean(s.workspace.worktreePath || s.workspace.repoRoot)
    )
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))[0]
  if (latest) {
    return latest.workspace.isolation === 'worktree' && latest.workspace.worktreePath
      ? latest.workspace.worktreePath
      : latest.workspace.repoRoot
  }
  return null
}

/** Pre-warm the selected repository's Git history before the user finishes clicking the sidebar Git nav item. */
export function warmSpaceGitForSpace(spaceId: string | null): void {
  if (!spaceId) return
  const repoPath = peekSpaceGitSelectedRepo(spaceId)
  if (repoPath) {
    void warmGitRepoHistory(repoPath)
    return
  }
  if (!cruxSpaceContextApi()) return
  const scopeKey = currentScopeKey()
  void fetchSpaceRepoState(scopeKey, spaceId).then((state) => {
    const target = state?.selectedRepoPath ?? state?.defaultRepoPath ?? state?.repos[0]?.path ?? null
    if (target) void warmGitRepoHistory(target)
  })
}

/** 将本地 Git 仓库绑定到指定空间（写入主进程空间上下文真源，不污染其他空间或个人目录）。 */
export function bindSpaceGitRepo(spaceId: string | null, path: string): void {
  const trimmed = path.trim()
  if (!spaceId || !trimmed) return
  const scopeKey = currentScopeKey()
  void bindSpaceRepoDirect({ scopeKey, spaceId, path: trimmed, setAsDefault: true })
}

export interface SpaceGitReposState {
  scopeKey: string
  loaded: boolean
  repoState: SpaceRepoState | null
  boundRepos: readonly SpaceRepoBinding[]
  defaultRepoPath: string | null
  choices: GitRepoChoice[]
  selectedPath: string | null
  selectedChoice: GitRepoChoice | null
  picking: boolean
  pickError: string | null
  selectPath: (path: string) => void
  pinPath: (path: string) => Promise<boolean>
  setDefaultRepo: (path: string | null) => Promise<boolean>
  pickAndAddRepo: () => Promise<string | null>
  removePinnedRepo: (path: string) => Promise<boolean>
  mapCodeResource: (input: {
    codeResourceId: string
    localPath: string
    name?: string
    defaultBranch?: string
  }) => Promise<boolean>
  pickAndBindForResource: (input: {
    codeResourceId: string
    name?: string
    setAsDefault?: boolean
  }) => Promise<string | null>
  refresh: () => Promise<void>
}

export function useSpaceGitRepos(spaceId: string | null): SpaceGitReposState {
  const scopeKey = useCrux((s) => s.workspaceContext.key || 'local')
  const ensureSubscribed = useTaskExecutions((s) => s.ensureSubscribed)
  const sessions = useTaskExecutions((s) => s.sessions)
  const snapshot = useCrux((s) => s.snapshot)
  const resolveAgentSlot = useLocalExecutionSlot((s) => s.resolveAgentSlot)

  const [, setCacheVersion] = useState(0)
  const [picking, setPicking] = useState(false)
  const [pickError, setPickError] = useState<string | null>(null)

  useEffect(() => ensureSubscribed(), [ensureSubscribed])
  useEffect(() => subscribeRepoCache(() => setCacheVersion((v) => v + 1)), [])

  useEffect(() => {
    setPickError(null)
    if (!spaceId) return
    void fetchSpaceRepoState(scopeKey, spaceId)
  }, [scopeKey, spaceId])

  const cacheKey = spaceId ? repoCacheKey(scopeKey, spaceId) : null
  const repoState = cacheKey ? repoStateCache.get(cacheKey) ?? null : null
  const hasDesktopBridge = Boolean(cruxSpaceContextApi())
  const loaded = !spaceId || !hasDesktopBridge || Boolean(cacheKey && loadedKeys.has(cacheKey))

  const boundRepos = useMemo<readonly SpaceRepoBinding[]>(() => {
    const raw = repoState?.repos ?? []
    if (raw.length <= 1 || !repoState?.defaultRepoPath) return raw
    const defaultKey = projectRootKey(repoState.defaultRepoPath)
    return [...raw].sort((left, right) => {
      const leftDefault = projectRootKey(left.path) === defaultKey ? 0 : 1
      const rightDefault = projectRootKey(right.path) === defaultKey ? 0 : 1
      return leftDefault - rightDefault
    })
  }, [repoState])

  const defaultRepoPath = repoState?.defaultRepoPath ?? null

  const choices = useMemo<GitRepoChoice[]>(() => {
    if (!spaceId) return []
    const seen = new Set<string>()
    const result: GitRepoChoice[] = []
    const push = (item: GitRepoChoice): void => {
      const key = projectRootKey(item.path)
      if (!key || seen.has(key)) return
      seen.add(key)
      result.push(item)
    }

    const defaultKey = projectRootKey(defaultRepoPath)

    // 1. 主进程持久化的空间绑定仓库（默认仓库置顶）
    for (const repo of boundRepos) {
      if (!repo.path.trim()) continue
      const isDefault = Boolean(defaultKey && projectRootKey(repo.path) === defaultKey)
      push({
        path: repo.path,
        name: repo.name || projectNameFromPath(repo.path),
        kind: isDefault ? 'space-repo' : 'pinned',
        sourceLabel: isDefault ? '空间默认仓库' : '空间绑定仓库',
        ...(repo.defaultBranch ? { branchHint: repo.defaultBranch } : {}),
        removable: true
      })
    }

    // 2. 仅限当前空间与当前工作区的任务隔离工作树及仓库
    const spaceSessions = sessions
      .filter((s) => s.spaceId === spaceId && (!s.workspaceKey || s.workspaceKey === scopeKey))
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))

    for (const session of spaceSessions) {
      const taskDisplay = session.externalRef?.displayKey ?? session.taskId
      if (session.workspace.isolation === 'worktree' && session.workspace.worktreePath) {
        push({
          path: session.workspace.worktreePath,
          name: session.workspace.repoName || projectNameFromPath(session.workspace.worktreePath),
          kind: 'worktree',
          sourceLabel: `任务工作树 · ${taskDisplay}`,
          branchHint: session.workspace.worktreeBranch,
          taskId: session.taskId,
          taskTitle: session.brief.taskTitle
        })
      }
      if (session.workspace.repoRoot) {
        push({
          path: session.workspace.repoRoot,
          name: session.workspace.repoName || projectNameFromPath(session.workspace.repoRoot),
          kind: 'space-repo',
          sourceLabel: '任务仓库',
          branchHint: session.workspace.baseBranch
        })
      }
    }

    // 3. 当前空间 Agent 绑定的本机工作目录
    if (snapshot) {
      for (const agent of snapshot.agents) {
        if (agent.spaceId !== spaceId || agent.archived) continue
        const bound = resolveAgentBoundRepo(agent, resolveAgentSlot(agent.id).slot)
        if (bound) {
          push({
            path: bound,
            name: projectNameFromPath(bound),
            kind: 'agent-repo',
            sourceLabel: `Agent · ${agent.name}`
          })
        }
      }
    }

    return result
  }, [spaceId, scopeKey, boundRepos, defaultRepoPath, sessions, snapshot, resolveAgentSlot])

  const selectedPath = useMemo(() => {
    if (!spaceId || choices.length === 0) return null
    const preferred = repoState?.selectedRepoPath ?? defaultRepoPath
    if (preferred) {
      const preferredKey = projectRootKey(preferred)
      const matched = choices.find((item) => projectRootKey(item.path) === preferredKey)
      if (matched) return matched.path
    }
    return choices[0]?.path ?? null
  }, [spaceId, choices, repoState?.selectedRepoPath, defaultRepoPath])

  const selectedChoice = useMemo(
    () => (selectedPath ? choices.find((item) => projectRootKey(item.path) === projectRootKey(selectedPath)) ?? null : null),
    [choices, selectedPath]
  )

  const selectPath = useCallback(
    (path: string): void => {
      if (!spaceId || !path.trim()) return
      setPickError(null)
      void setSelectedSpaceRepoDirect({ scopeKey, spaceId, repoPath: path })
    },
    [scopeKey, spaceId]
  )

  const pinPath = useCallback(
    async (path: string): Promise<boolean> => {
      const trimmed = path.trim()
      if (!spaceId || !trimmed) return false
      setPickError(null)
      const reply = await bindSpaceRepoDirect({
        scopeKey,
        spaceId,
        path: trimmed,
        setAsDefault: boundRepos.length === 0
      })
      if (!reply) {
        setPickError('当前环境不支持绑定本机仓库。')
        return false
      }
      if (!reply.ok) {
        setPickError(reply.error)
        return false
      }
      void setSelectedSpaceRepoDirect({ scopeKey, spaceId, repoPath: trimmed })
      return true
    },
    [scopeKey, spaceId, boundRepos.length]
  )

  const setDefaultRepo = useCallback(
    async (path: string | null): Promise<boolean> => {
      if (!spaceId) return false
      setPickError(null)
      const reply = await setDefaultSpaceRepoDirect({ scopeKey, spaceId, repoPath: path })
      if (!reply) {
        setPickError('当前环境不支持设置空间默认仓库。')
        return false
      }
      if (!reply.ok) {
        setPickError(reply.error)
        return false
      }
      return true
    },
    [scopeKey, spaceId]
  )

  const pickAndAddRepo = useCallback(async (): Promise<string | null> => {
    if (!spaceId) return null
    if (!cruxSpaceContextApi()) {
      setPickError('当前环境不支持绑定本机仓库。')
      return null
    }
    setPicking(true)
    setPickError(null)
    try {
      const reply = await pickAndBindSpaceRepoDirect({
        scopeKey,
        spaceId,
        setAsDefault: boundRepos.length === 0
      })
      if (!reply) {
        setPickError('当前环境不支持绑定本机仓库。')
        return null
      }
      if (!reply.ok) {
        setPickError(reply.error)
        return null
      }
      if (reply.data.canceled || !reply.data.repoPath) return null
      void setSelectedSpaceRepoDirect({ scopeKey, spaceId, repoPath: reply.data.repoPath })
      return reply.data.repoPath
    } catch (cause) {
      setPickError(cause instanceof Error ? cause.message : '目录选择失败')
      return null
    } finally {
      setPicking(false)
    }
  }, [scopeKey, spaceId, boundRepos.length])

  const removePinnedRepo = useCallback(
    async (path: string): Promise<boolean> => {
      if (!spaceId || !path.trim()) return false
      setPickError(null)
      const reply = await unbindSpaceRepoDirect({ scopeKey, spaceId, repoPath: path })
      if (!reply) return false
      if (!reply.ok) {
        setPickError(reply.error)
        return false
      }
      return true
    },
    [scopeKey, spaceId]
  )

  const mapCodeResource = useCallback(
    async (input: {
      codeResourceId: string
      localPath: string
      name?: string
      defaultBranch?: string
    }): Promise<boolean> => {
      if (!spaceId) return false
      setPickError(null)
      const reply = await mapSpaceCodeResourceDirect({
        scopeKey,
        spaceId,
        ...input
      })
      if (!reply) {
        setPickError('当前环境不支持映射本机目录。')
        return false
      }
      if (!reply.ok) {
        setPickError(reply.error)
        return false
      }
      return true
    },
    [scopeKey, spaceId]
  )

  const pickAndBindForResource = useCallback(
    async (input: {
      codeResourceId: string
      name?: string
      setAsDefault?: boolean
    }): Promise<string | null> => {
      if (!spaceId) return null
      if (!cruxSpaceContextApi()) {
        setPickError('当前环境不支持绑定本机目录。')
        return null
      }
      setPicking(true)
      setPickError(null)
      try {
        const execBridge = taskExecutionApi()
        if (execBridge) {
          const picked = await execBridge.pickRepo()
          if (!picked.ok) {
            setPickError(picked.error)
            return null
          }
          if (!picked.data) return null
          const mapped = await mapSpaceCodeResourceDirect({
            scopeKey,
            spaceId,
            codeResourceId: input.codeResourceId,
            localPath: picked.data.repoRoot,
            name: input.name || picked.data.repoName,
            ...(picked.data.currentBranch ? { defaultBranch: picked.data.currentBranch } : {})
          })
          if (!mapped || !mapped.ok) {
            setPickError(mapped && !mapped.ok ? mapped.error : '绑定本地目录失败')
            return null
          }
          if (input.setAsDefault) {
            await setDefaultSpaceRepoDirect({ scopeKey, spaceId, repoPath: picked.data.repoRoot })
          }
          return picked.data.repoRoot
        }
        const reply = await pickAndBindSpaceRepoDirect({
          scopeKey,
          spaceId,
          codeResourceId: input.codeResourceId,
          setAsDefault: input.setAsDefault
        })
        if (!reply || !reply.ok) {
          setPickError(reply && !reply.ok ? reply.error : '绑定本地目录失败')
          return null
        }
        if (reply.data.canceled || !reply.data.repoPath) return null
        return reply.data.repoPath
      } catch (cause) {
        setPickError(cause instanceof Error ? cause.message : '绑定本地目录失败')
        return null
      } finally {
        setPicking(false)
      }
    },
    [scopeKey, spaceId]
  )

  const refresh = useCallback(async (): Promise<void> => {
    if (!spaceId) return
    await fetchSpaceRepoState(scopeKey, spaceId, { force: true })
  }, [scopeKey, spaceId])

  return {
    scopeKey,
    loaded,
    repoState,
    boundRepos,
    defaultRepoPath,
    choices,
    selectedPath,
    selectedChoice,
    picking,
    pickError,
    selectPath,
    pinPath,
    setDefaultRepo,
    pickAndAddRepo,
    removePinnedRepo,
    mapCodeResource,
    pickAndBindForResource,
    refresh
  }
}

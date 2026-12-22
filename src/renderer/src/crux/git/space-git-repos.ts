import { useCallback, useEffect, useMemo, useState } from 'react'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { taskExecutionApi } from '@/crux/execution/api'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { useLocalExecutionSlot } from '@/crux/local-execution-slot'
import { useCrux } from '@/crux/store'
import { warmGitRepoHistory } from '@/my/git/git-cache'
import type { GitRepoChoice } from '@/my/git/types'
import { projectNameFromPath, projectRootKey } from '@/my/navigation'
import { useApp } from '@/store'
import type { CruxTask } from '@shared/crux'
import {
  matchesExternalPanelIdentity,
  type TaskExecutionSession,
} from '@shared/task-execution-session'
import { resolveAgentBoundRepo } from '@workspace/collaboration/execution/agent-config'

const PINNED_KEY = 'crux:space-git-pinned-repos:v1'
const SELECTED_KEY = 'crux:space-git-selected-repo:v1'

function readRecord<T>(key: string): Record<string, T> {
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, T>) : {}
  } catch {
    return {}
  }
}

function writeRecord<T>(key: string, value: Record<string, T>): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // ignore storage quota restrictions
  }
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

export function peekSpaceGitSelectedRepo(spaceId: string | null): string | null {
  const scopeKey = spaceId ? `space:${spaceId}` : 'global'
  const selected = readRecord<string>(SELECTED_KEY)[scopeKey]?.trim()
  if (selected) return selected
  const pinned = readRecord<string[]>(PINNED_KEY)[scopeKey]?.[0]?.trim()
  if (pinned) return pinned
  if (spaceId) {
    const remembered = useCollaborationPlatform.getState().projectRepoMemory[`space:${spaceId}`]?.trim()
    if (remembered) return remembered
    const sessions = useTaskExecutions.getState().sessions
    const latest = sessions
      .filter((s) => s.spaceId === spaceId && (s.workspace.worktreePath || s.workspace.repoRoot))
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))[0]
    if (latest) {
      return latest.workspace.isolation === 'worktree' && latest.workspace.worktreePath
        ? latest.workspace.worktreePath
        : latest.workspace.repoRoot
    }
  }
  return useApp.getState().snapshot?.meta.root ?? useApp.getState().settings?.recentProjects?.[0] ?? null
}

/** Pre-warm the selected repository's Git history before the user finishes clicking the sidebar Git nav item. */
export function warmSpaceGitForSpace(spaceId: string | null): void {
  const repoPath = peekSpaceGitSelectedRepo(spaceId)
  if (repoPath) warmGitRepoHistory(repoPath)
}

/** 原子化地将本地 Git 仓库绑定到指定团队空间（只写当前空间映射，不污染全局或个人目录）。 */
export function bindSpaceGitRepo(spaceId: string | null, path: string): void {
  const trimmed = path.trim()
  if (!trimmed) return
  const scopeKey = spaceId ? `space:${spaceId}` : 'global'
  const key = projectRootKey(trimmed)

  const pinnedMap = readRecord<string[]>(PINNED_KEY)
  const existing = pinnedMap[scopeKey] ?? []
  pinnedMap[scopeKey] = [trimmed, ...existing.filter((item) => projectRootKey(item) !== key)]
  writeRecord(PINNED_KEY, pinnedMap)

  const selectedMap = readRecord<string>(SELECTED_KEY)
  selectedMap[scopeKey] = trimmed
  writeRecord(SELECTED_KEY, selectedMap)

  if (spaceId) {
    useCollaborationPlatform.getState().rememberProjectRepo(`space:${spaceId}`, trimmed)
  }
}

export interface SpaceGitReposState {
  choices: GitRepoChoice[]
  selectedPath: string | null
  selectedChoice: GitRepoChoice | null
  picking: boolean
  pickError: string | null
  selectPath: (path: string) => void
  pinPath: (path: string) => void
  pickAndAddRepo: () => Promise<string | null>
  removePinnedRepo: (path: string) => void
}

export function useSpaceGitRepos(spaceId: string | null): SpaceGitReposState {
  const scopeKey = spaceId ? `space:${spaceId}` : 'global'
  const ensureSubscribed = useTaskExecutions((s) => s.ensureSubscribed)
  const sessions = useTaskExecutions((s) => s.sessions)
  const snapshot = useCrux((s) => s.snapshot)
  const resolveAgentSlot = useLocalExecutionSlot((s) => s.resolveAgentSlot)
  const projectRepoMemory = useCollaborationPlatform((s) => s.projectRepoMemory)
  const rememberProjectRepo = useCollaborationPlatform((s) => s.rememberProjectRepo)
  const appRoot = useApp((s) => s.snapshot?.meta.root ?? null)
  const recentProjects = useApp((s) => s.settings?.recentProjects)

  const [pinnedMap, setPinnedMap] = useState<Record<string, string[]>>(() => readRecord<string[]>(PINNED_KEY))
  const [selectedMap, setSelectedMap] = useState<Record<string, string>>(() => readRecord<string>(SELECTED_KEY))
  const [picking, setPicking] = useState(false)
  const [pickError, setPickError] = useState<string | null>(null)

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  const pinnedList = useMemo(() => pinnedMap[scopeKey] ?? [], [pinnedMap, scopeKey])

  const choices = useMemo<GitRepoChoice[]>(() => {
    const seen = new Set<string>()
    const result: GitRepoChoice[] = []
    const push = (item: GitRepoChoice): void => {
      const key = projectRootKey(item.path)
      if (!key || seen.has(key)) return
      seen.add(key)
      result.push(item)
    }

    // 1. Pinned / manually linked repos for this space
    for (const dir of pinnedList) {
      if (!dir.trim()) continue
      push({
        path: dir,
        name: projectNameFromPath(dir),
        kind: 'pinned',
        sourceLabel: '空间已关联',
        removable: true
      })
    }

    // 2. Space remembered default repo (shared with task launch flow)
    if (spaceId) {
      const remembered = projectRepoMemory[`space:${spaceId}`]?.trim()
      if (remembered) {
        push({
          path: remembered,
          name: projectNameFromPath(remembered),
          kind: 'space-repo',
          sourceLabel: '空间默认仓库'
        })
      }
    }

    // 3. Task execution worktrees & repos in this space (newest first)
    const spaceSessions = sessions
      .filter((s) => !spaceId || s.spaceId === spaceId)
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))

    for (const session of spaceSessions) {
      const taskDisplay = session.externalRef?.displayKey ?? session.taskId
      if (session.workspace.isolation === 'worktree' && session.workspace.worktreePath) {
        push({
          path: session.workspace.worktreePath,
          name: `${session.workspace.repoName || projectNameFromPath(session.workspace.worktreePath)}`,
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
          sourceLabel: '空间任务仓库',
          branchHint: session.workspace.baseBranch
        })
      }
    }

    // 4. Space Agents' bound local working directories
    if (snapshot && spaceId) {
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

    // 5. Fallback: currently opened local project & recent local projects
    if (appRoot) {
      push({
        path: appRoot,
        name: projectNameFromPath(appRoot),
        kind: 'recent',
        sourceLabel: '当前本地工程'
      })
    }
    for (const dir of recentProjects ?? []) {
      if (!dir.trim()) continue
      push({
        path: dir,
        name: projectNameFromPath(dir),
        kind: 'recent',
        sourceLabel: '最近打开'
      })
    }

    return result
  }, [pinnedList, spaceId, projectRepoMemory, sessions, snapshot, resolveAgentSlot, appRoot, recentProjects])

  const selectedPath = useMemo(() => {
    const remembered = selectedMap[scopeKey]
    if (remembered) {
      const matched = choices.find((item) => projectRootKey(item.path) === projectRootKey(remembered))
      if (matched) return matched.path
    }
    return choices[0]?.path ?? null
  }, [choices, selectedMap, scopeKey])

  const selectedChoice = useMemo(
    () => (selectedPath ? choices.find((item) => projectRootKey(item.path) === projectRootKey(selectedPath)) ?? null : null),
    [choices, selectedPath]
  )

  const selectPath = useCallback(
    (path: string): void => {
      setPickError(null)
      setSelectedMap((prev) => {
        const next = { ...prev, [scopeKey]: path }
        writeRecord(SELECTED_KEY, next)
        return next
      })
      if (spaceId) {
        const match = choices.find((c) => projectRootKey(c.path) === projectRootKey(path))
        if (!match || match.kind !== 'worktree') {
          rememberProjectRepo(`space:${spaceId}`, path)
        }
      }
    },
    [choices, rememberProjectRepo, scopeKey, spaceId]
  )

  const pinPath = useCallback(
    (path: string): void => {
      const trimmed = path.trim()
      if (!trimmed) return
      setPickError(null)
      setPinnedMap((prev) => {
        const existing = prev[scopeKey] ?? []
        const key = projectRootKey(trimmed)
        const nextList = [trimmed, ...existing.filter((item) => projectRootKey(item) !== key)]
        const next = { ...prev, [scopeKey]: nextList }
        writeRecord(PINNED_KEY, next)
        return next
      })
      if (spaceId) rememberProjectRepo(`space:${spaceId}`, trimmed)
      setSelectedMap((prev) => {
        const next = { ...prev, [scopeKey]: trimmed }
        writeRecord(SELECTED_KEY, next)
        return next
      })
    },
    [rememberProjectRepo, scopeKey, spaceId]
  )

  const pickAndAddRepo = useCallback(async (): Promise<string | null> => {
    const bridge = taskExecutionApi()
    if (!bridge) {
      setPickError('当前环境不支持选择本机目录，请在桌面端打开。')
      return null
    }
    setPicking(true)
    setPickError(null)
    try {
      const reply = await bridge.pickRepo()
      if (!reply.ok) {
        setPickError(reply.error)
        return null
      }
      if (!reply.data) return null
      if (!reply.data.isGit && !(reply.data.childRepos && reply.data.childRepos.length > 0)) {
        setPickError(`所选目录「${reply.data.repoName}」不是 Git 仓库，也未发现子仓库。`)
        return null
      }
      const pickedRoot = reply.data.repoRoot
      setPinnedMap((prev) => {
        const existing = prev[scopeKey] ?? []
        const key = projectRootKey(pickedRoot)
        const nextList = [pickedRoot, ...existing.filter((item) => projectRootKey(item) !== key)]
        const next = { ...prev, [scopeKey]: nextList }
        writeRecord(PINNED_KEY, next)
        return next
      })
      if (spaceId) rememberProjectRepo(`space:${spaceId}`, pickedRoot)
      setSelectedMap((prev) => {
        const next = { ...prev, [scopeKey]: pickedRoot }
        writeRecord(SELECTED_KEY, next)
        return next
      })
      return pickedRoot
    } catch (cause) {
      setPickError(cause instanceof Error ? cause.message : '目录选择失败')
      return null
    } finally {
      setPicking(false)
    }
  }, [rememberProjectRepo, scopeKey, spaceId])

  const removePinnedRepo = useCallback(
    (path: string): void => {
      const key = projectRootKey(path)
      setPinnedMap((prev) => {
        const existing = prev[scopeKey] ?? []
        const nextList = existing.filter((item) => projectRootKey(item) !== key)
        const next = { ...prev, [scopeKey]: nextList }
        writeRecord(PINNED_KEY, next)
        return next
      })
    },
    [scopeKey]
  )

  return {
    choices,
    selectedPath,
    selectedChoice,
    picking,
    pickError,
    selectPath,
    pinPath,
    pickAndAddRepo,
    removePinnedRepo
  }
}

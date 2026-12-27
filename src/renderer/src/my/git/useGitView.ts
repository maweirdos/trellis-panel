import { useMemo } from 'react'
import { api } from '@/api'
import { codeRepositoryIdentity } from '@shared/code-repository-identity'
import type { GitWorkspaceSnapshot } from '@shared/git-workspace'
import { checksFailed, incoming, reviewable, routeFiles, stageOf, stopsOf, type ReviewTerm, type RouteFacts, type RouteFile, type RouteStop, type SessionPaths, type StopId } from './workspaceRouteModel'
import type { WorkspaceRouteActions, WorkspaceRouteEntry } from './workspaceRouteStore'

export interface GitView {
  readonly snapshot: GitWorkspaceSnapshot | undefined
  readonly files: readonly RouteFile[]
  /** The files the next commit takes. */
  readonly chosen: readonly RouteFile[]
  readonly review: ReviewTerm
  /** The work is in an isolated copy of the project. */
  readonly copy: boolean
  /** Git writes are possible right now. */
  readonly writable: boolean
  /** This conversation's engine can write the commit message. */
  readonly drafts: boolean
  readonly stopped: boolean
  readonly stops: readonly RouteStop[]
  /** Where the work waits; null when nothing does. */
  readonly stage: RouteStop['id'] | null
  /** The stop whose contents are on show. */
  readonly shown: StopId
  /** The branch the work came from and goes back to. `touches` are files changed on both sides. */
  readonly source: { readonly name: string; readonly forks: boolean; readonly ahead: number; readonly touches: ReadonlySet<string> }
  /** Hands a problem to this conversation; absent when it cannot take one or there is none. */
  readonly ask: { readonly checks?: () => void; readonly clash?: () => void; readonly merge?: () => void }
  /** What is left to do once the request was merged. */
  readonly finish: { readonly label: string; readonly run: () => void } | null
}

const MR: ReviewTerm = { noun: 'MR', mark: '!' }
const PR: ReviewTerm = { noun: 'PR', mark: '#' }

export function useGitView(input: {
  readonly entry: WorkspaceRouteEntry
  readonly actions: WorkspaceRouteActions
  readonly repoPath: string | undefined
  /** null outside a conversation. */
  readonly paths: SessionPaths | null
  readonly copy: boolean
  readonly base?: string
  readonly readOnly: boolean
  readonly onHandOff?: (text: string) => void
  readonly onCleanCopy?: () => void
}): GitView {
  const { entry, actions, repoPath, paths, copy, base, readOnly, onHandOff, onCleanCopy } = input
  const { project, route, pull, picked, clash, stop, repos } = entry
  const files = useMemo(() => routeFiles(project, repoPath, paths, copy), [copy, paths, project, repoPath])
  const chosen = useMemo(() => files.filter(file => picked.get(file.path) ?? file.session), [files, picked])
  const snapshot = project?.git.available ? project.git.snapshot : undefined
  const stopped = Boolean(snapshot?.operation || snapshot?.conflicts)
  const writable = Boolean(project?.gitWrite.available && snapshot && !stopped && !readOnly)

  return useMemo<GitView>(() => {
    const url = snapshot?.remotes.find(remote => remote.name === route?.remote)?.pushUrl ?? ''
    const review = codeRepositoryIdentity(url)?.startsWith('github.com/') ? PR : MR
    const branch = snapshot?.branch ?? snapshot?.head?.slice(0, 7) ?? ''
    const facts: RouteFacts | null = route ? { files, chosen: chosen.length, route, pull, review, stopped } : null
    const stage = facts ? stageOf(facts) : null
    const stops = facts ? stopsOf(facts) : []
    const wanted = stop === 'source' || stops.some(item => item.id === stop && item.reachable) ? stop : null
    const forks = Boolean(route && reviewable(route))
    const upstream = route?.behind ? `${route.remote}/${branch}` : base ?? route?.base ?? branch
    const elsewhere = (repos ?? []).some(repo => repo.path !== (project?.activeRepo ?? '') && (repo.changed > 0 || repo.unpushed > 0 || repo.error))
    // Removing the copy would lose nothing.
    const spent = files.length === 0 && route?.local.count === 0 && !elsewhere
    const back = pull && snapshot?.clean && snapshot.branches.some(item => item.name === pull.base && !item.worktree)
    return {
      snapshot, files, chosen, review, copy, writable, drafts: Boolean(project?.threadId), stopped, stage, stops,
      shown: wanted ?? (clash ? 'source' : stage ?? 'commit'),
      source: { name: forks ? base ?? route?.base ?? branch : branch, forks, ahead: route ? incoming(route) : 0, touches: new Set(clash?.files ?? route?.arriving.touches) },
      ask: !onHandOff ? {} : {
        ...(checksFailed(pull) && pull ? { checks: () => {
          const failed = pull.checks.filter(check => check.outcome === 'failed')
          onHandOff(`${review.noun} ${review.mark}${pull.number} 的检查没有通过：${failed.map(check => check.name).join('、')}。请查看失败日志并修复。\n${failed.map(check => check.url).filter(Boolean).join('\n') || pull.url}`)
        } } : {}),
        ...(clash ? { clash: () => onHandOff(`把 ${upstream} 合并到当前分支 ${branch}。这些文件两边都改过：${clash.files.join('、')}。请保留两边的意图解决冲突，我未提交的改动不要丢。`) } : {}),
        ...(stopped ? { merge: () => onHandOff(`分支 ${branch} 停在没有完成的合并上。请检查冲突文件，保留两边的意图解决后完成合并。`) } : {}),
      },
      finish: copy ? (spent && onCleanCopy ? { label: '清理副本', run: onCleanCopy } : null)
        : back && writable ? { label: `切回 ${pull.base}`, run: () => void actions.switchBranch(pull.base) } : null,
    }
  }, [actions, base, chosen, clash, copy, files, onCleanCopy, onHandOff, project?.activeRepo, project?.threadId, pull, repos, route, snapshot, stop, stopped, writable])
}

export const openPull = (url: string): void => { void api.openExternal?.(url) }

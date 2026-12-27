import { ChevronRight } from 'lucide-react'
import type { JSX, Ref } from 'react'
import { RouteStat } from '@/my/git/RouteBits'
import type { GitView } from '@/my/git/useGitView'
import { checksFailed } from '@/my/git/workspaceRouteModel'
import type { WorkspaceRouteEntry } from '@/my/git/workspaceRouteStore'
import type { ProjectWorkbenchRepo } from '@shared/conversation/project-workbench'
import { ShimmerText } from '@workspace/controls/motion-primitives'
import type { SignalTone } from './WorkspaceCards'

export interface RepoStatus {
  readonly tone: SignalTone
  readonly text: string
  readonly lines?: { readonly additions: number; readonly deletions: number }
  /** Something about it that will need care, said beside the count. */
  readonly warning?: string
  /** There is something here the user may want to act on. */
  readonly waits: boolean
  readonly loading?: boolean
}

/** Where one repository stands, in the few words its row has room for. */
export function repoStatus(view: GitView, entry: WorkspaceRouteEntry): RepoStatus {
  const { chosen, files, stage, source, review, stopped } = view
  const { route, pull, clash, pullPending } = entry
  if (!route) return { tone: 'idle', text: '读取改动…', waits: true, loading: true }
  if (clash) return { tone: 'danger', text: `${clash.files.length} 个文件冲突`, waits: true }
  if (stopped) return { tone: 'danger', text: '合并未完成', waits: true }
  if (stage === 'commit') {
    const touched = files.filter(file => source.touches.has(file.path)).length
    return {
      tone: 'you', text: chosen.length > 0 ? `${chosen.length} 个文件` : `${files.length} 个文件暂不提交`, waits: true,
      ...(touched > 0 ? { warning: `${touched} 个来源也改了` } : { lines: { additions: chosen.reduce((sum, file) => sum + file.additions, 0), deletions: chosen.reduce((sum, file) => sum + file.deletions, 0) } }),
    }
  }
  if (stage === 'push') return { tone: 'you', text: `${route.local.count} 个提交待推送`, waits: true }
  if (stage === 'review') {
    if (!pull) return { tone: pullPending ? 'idle' : 'you', text: pullPending ? '已推送' : `待创建 ${review.noun}`, waits: true }
    const name = `${review.noun} ${review.mark}${pull.number}`
    const failed = pull.checks.filter(check => check.outcome === 'failed')
    if (checksFailed(pull)) return { tone: 'danger', text: `${name} · ${failed.length > 1 ? `${failed.length} 项检查` : failed[0].name}没通过`, waits: true }
    return { tone: 'running', text: `${name} · ${pull.checks.some(check => check.outcome === 'pending') ? '检查中' : '等待合并'}`, waits: true }
  }
  if (stage === 'merge') return { tone: 'done', text: `已合入 ${pull?.base ?? ''}`, waits: true }
  if (files.length > 0) return { tone: 'idle', text: `${files.length} 个其他对话的改动`, waits: true }
  return { tone: 'idle', text: route.local.count > 0 ? `${route.local.count} 个提交` : '没有改动', waits: route.local.count > 0 }
}

/** What is known of a repository that is not open: its counts. */
export function waitingStatus(repo: ProjectWorkbenchRepo): RepoStatus {
  if (repo.error) return { tone: 'danger', text: repo.error, waits: true }
  if (repo.changed > 0) return { tone: 'you', text: `${repo.changed} 个文件`, lines: repo, waits: true }
  return { tone: 'you', text: `${repo.unpushed} 个提交待推送`, waits: true }
}

export function WorkspaceRepoRow({ name, status, open, onOpen, buttonRef }: {
  /** Absent when there is only one repository, which then goes without saying. */
  readonly name: string | null
  readonly status: RepoStatus
  readonly open: boolean
  readonly onOpen: () => void
  readonly buttonRef?: Ref<HTMLButtonElement>
}): JSX.Element {
  const { tone, text, lines, warning, loading } = status
  return (
    <button ref={buttonRef} type="button" className="cwp-row cwp-repo" aria-haspopup="dialog" aria-expanded={open} data-single={name ? undefined : 'true'} onClick={onOpen}>
      <i className="cwp-signal" data-tone={tone} aria-hidden="true" />
      <span className="cwp-row-text">
        {name && <span className="truncate" title={name}>{name}</span>}
        <small className="tabular-nums" data-tone={tone === 'danger' ? 'danger' : undefined}>
          <span key={text.replace(/\d+/g, '')} className="my-phase-swap truncate"><ShimmerText active={Boolean(loading)}>{text}</ShimmerText></span>
          {warning ? <span className="truncate" data-tone="warning">{warning}</span> : lines && <RouteStat additions={lines.additions} deletions={lines.deletions} />}
        </small>
      </span>
      <ChevronRight size={13} aria-hidden="true" />
    </button>
  )
}

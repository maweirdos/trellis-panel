import { homedir } from 'node:os'
import { z } from 'zod'
import { DaemonError } from '@main/platform/errors'
import { readGit } from '@main/services/git-readonly-reader'
import { defaultCommandRunner } from '@main/services/integrations/onboarding/local-credentials'
import { codeRepositoryIdentity } from '@shared/code-repository-identity'
import type { ProjectWorkbenchAction, ProjectWorkbenchCheck, ProjectWorkbenchPullRequest, ProjectWorkbenchResult } from '@shared/conversation/project-workbench'
import type { GitWorkspaceSnapshot } from '@shared/git-workspace'

type GithubAction = Extract<ProjectWorkbenchAction, { kind: 'github.status' | 'github.pr.create' }>
interface GithubScope {
  root: string
  status(): Promise<GitWorkspaceSnapshot>
  revalidate(): Promise<void>
  current(): void
}

const time = z.string().nullish()
const checkSchema = z.object({
  name: z.string().optional(), context: z.string().optional(), status: z.string().optional(), conclusion: z.string().nullish(), state: z.string().optional(),
  startedAt: time, completedAt: time, detailsUrl: z.string().nullish(), targetUrl: z.string().nullish(),
})
const pullSchema = z.object({
  number: z.number().int().positive(), title: z.string(), url: z.string().url(), state: z.enum(['OPEN', 'CLOSED', 'MERGED']), isDraft: z.boolean(),
  baseRefName: z.string(), headRefOid: z.string(), mergedAt: time, isCrossRepository: z.boolean(), statusCheckRollup: z.array(checkSchema).nullish(),
})

/** `gh` runs outside the repository so a planted executable there is never picked up. */
async function gh(args: string[], input?: string): Promise<string> {
  const result = await defaultCommandRunner('gh', args, { cwd: homedir(), timeoutMs: 20_000, ...(input === undefined ? {} : { input }) })
  if (result.ok) return result.stdout
  if (/auth login|not logged in|authentication/i.test(result.stderr)) throw new DaemonError('E_DENIED', '请先在终端运行 gh auth login')
  if (!result.stderr.trim()) throw new DaemonError('E_UNAVAILABLE', '未找到 GitHub CLI（gh）或请求超时')
  throw new DaemonError('E_UNAVAILABLE', result.stderr.trim().split(/\r?\n/)[0].slice(0, 300))
}

function checkOf(raw: z.infer<typeof checkSchema>): ProjectWorkbenchCheck {
  const verdict = (raw.conclusion || raw.state || '').toUpperCase()
  const start = Date.parse(raw.startedAt ?? ''), end = Date.parse(raw.completedAt ?? '')
  return {
    name: raw.name || raw.context || 'check',
    outcome: ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(verdict) ? 'passed'
      : ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'].includes(verdict) ? 'failed' : 'pending',
    seconds: end >= start ? Math.round((end - start) / 1000) : null,
    url: raw.detailsUrl || raw.targetUrl || null,
  }
}

function pullOf(raw: z.infer<typeof pullSchema>): ProjectWorkbenchPullRequest {
  return {
    number: raw.number, title: raw.title, url: raw.url, base: raw.baseRefName, mergedAt: raw.mergedAt ? Date.parse(raw.mergedAt) : null,
    state: raw.state === 'MERGED' ? 'merged' : raw.isDraft ? 'draft' : 'open', checks: (raw.statusCheckRollup ?? []).map(checkOf),
  }
}

export async function workbenchGithub(action: GithubAction, scope: GithubScope): Promise<ProjectWorkbenchResult> {
  await scope.revalidate()
  const repositoryOf = async (): Promise<string> => {
    const remote = await readGit(scope.root, ['remote', 'get-url', '--push', action.remote])
    const match = /^github\.com\/([\w.-]+\/[\w.-]+)$/.exec(codeRepositoryIdentity(remote.out.trim()) ?? '')
    if (remote.code !== 0 || !match) throw new DaemonError('E_UNAVAILABLE', '此远端不是 GitHub 仓库')
    return match[1]
  }
  const repository = await repositoryOf()
  const state = await scope.status()
  if (!state.branch || !state.head) throw new DaemonError('E_UNAVAILABLE', '当前没有可用的分支')
  if (action.kind === 'github.status') {
    const rows = z.array(pullSchema).parse(JSON.parse(await gh(['pr', 'list', `--repo=${repository}`, `--head=${state.branch}`, '--state=all', '--limit=10',
      '--json=number,title,url,state,isDraft,baseRefName,headRefOid,mergedAt,isCrossRepository,statusCheckRollup'])))
      .filter(row => !row.isCrossRepository)
    scope.current()
    // A merged request only describes the branch while the branch has gained nothing since.
    const row = rows.find(item => item.state === 'OPEN') ?? rows.find(item => item.state === 'MERGED' && item.headRefOid === state.head)
    return { ok: true, kind: action.kind, pull: row ? pullOf(row) : null }
  }
  if (state.revision !== action.revision || state.branch !== action.sourceBranch) throw new DaemonError('E_CONFLICT', '当前分支或仓库状态已变化，请刷新')
  if (action.sourceBranch === action.targetBranch) throw new DaemonError('E_INVALID_ARG', '请选择与源分支不同的合并目标')
  await scope.revalidate()
  if (await repositoryOf() !== repository) throw new DaemonError('E_CONFLICT', '远端地址已变化，请刷新')
  const out = await gh(['pr', 'create', `--repo=${repository}`, `--head=${action.sourceBranch}`, `--base=${action.targetBranch}`, `--title=${action.title}`, '--body-file=-'], action.description ?? '')
  const url = out.trim().split(/\s+/).at(-1) ?? ''
  if (!url.toLowerCase().startsWith(`https://github.com/${repository.toLowerCase()}/pull/`)) throw new DaemonError('E_UNKNOWN', '创建结果未确认，请在 GitHub 上核对', 'unknown')
  return { ok: true, kind: action.kind, url }
}

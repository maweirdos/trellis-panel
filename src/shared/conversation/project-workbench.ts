import { z } from 'zod'
import { applicationIdSchema, applicationRunIdSchema, type ApplicationLogsResult, type ApplicationResult, type ApplicationSummary } from '@shared/app-runtime'
import { gitWorkspaceShelfKindSchema, type GitWorkspaceFailure, type GitWorkspaceMutationResult, type GitWorkspaceShelfEntry, type GitWorkspaceSnapshot } from '@shared/git-workspace'
import type { IpcFail } from '@shared/ipc-errors'
import type { GitReadonlyFileDiff } from '@shared/types'
import { conversationTaskLocatorSchema } from './task-scope'

const text = z.string().min(1).max(4096).regex(/^[^\u0000-\u001f\u007f]+$/u)
const id = z.string().min(1).max(200).regex(/^[\w.-]+$/)
const gitName = text.max(250)
const repoPath = text.max(250).optional()
const inspectRepoPath = z.union([z.literal(''), text.max(250)]).optional()
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const shelfItem = { id: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/), shelf: gitWorkspaceShelfKindSchema }
const run = { appId: applicationIdSchema, runId: applicationRunIdSchema }
export const projectWorkbenchActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('inspect'), repoPath: inspectRepoPath, near: z.array(text.max(250)).max(8).optional() }),
  z.strictObject({ kind: z.literal('files'), directory: text.optional() }),
  z.strictObject({ kind: z.literal('file'), path: text }),
  z.strictObject({ kind: z.literal('files.search'), query: z.string().trim().min(1).max(200) }),
  z.strictObject({ kind: z.literal('diff'), path: text, mode: z.enum(['uncommitted', 'untracked']), repoPath }),
  z.strictObject({ kind: z.literal('open.directory') }),
  z.strictObject({
    kind: z.literal('open.ide'),
    ideId: z.string().min(1).max(120).optional(),
    executable: text.optional(),
    setDefault: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal('terminal.open') }),
  z.strictObject({ kind: z.literal('script.start'), appId: applicationIdSchema, revision: text.max(100) }),
  z.strictObject({ kind: z.literal('script.logs'), ...run, after: z.number().int().nonnegative().safe().optional() }),
  z.strictObject({ kind: z.literal('script.stop'), ...run }),
  z.strictObject({ kind: z.literal('git.commit'), revision, message: z.string().trim().min(1).max(65_536), paths: z.array(text).min(1).max(5000), repoPath }),
  z.strictObject({ kind: z.literal('git.route'), base: gitName.optional(), repoPath }),
  z.strictObject({ kind: z.literal('git.repos') }),
  z.strictObject({ kind: z.literal('git.uncommit'), revision, commit: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/), repoPath }),
  z.strictObject({ kind: z.literal('git.message'), paths: z.array(text).min(1).max(5000), draft: z.string().max(2000).optional(), repoPath }),
  z.strictObject({ kind: z.literal('git.shelve'), revision, paths: z.array(text).min(1).max(5000), shelf: gitWorkspaceShelfKindSchema, label: z.string().max(200).optional(), repoPath }),
  z.strictObject({ kind: z.literal('git.unshelve'), revision, ...shelfItem, repoPath }),
  z.strictObject({ kind: z.literal('git.shelf.drop'), revision, ...shelfItem, repoPath }),
  z.strictObject({ kind: z.literal('git.shelf.keep'), revision, ...shelfItem, label: z.string().min(1).max(500), branch: gitName.nullable(), repoPath }),
  z.strictObject({ kind: z.literal('git.shelf.files'), ...shelfItem, repoPath }),
  z.strictObject({ kind: z.literal('git.fetch'), revision, remote: gitName, repoPath }),
  z.strictObject({ kind: z.literal('git.pull'), revision, base: gitName.optional(), repoPath }),
  z.strictObject({ kind: z.literal('git.branch.create'), revision, name: gitName, switchAfter: z.boolean().optional(), repoPath }),
  z.strictObject({ kind: z.literal('git.branch.switch'), revision, name: gitName, repoPath }),
  z.strictObject({ kind: z.literal('git.push'), revision, remote: gitName, branch: gitName, remoteBranch: gitName, setUpstream: z.boolean().optional(),
    /** The user agreed to push to a branch others share. */
    shared: z.boolean().optional(), repoPath }),
  z.strictObject({ kind: z.literal('github.status'), remote: gitName, repoPath }),
  z.strictObject({ kind: z.literal('github.pr.create'), revision, remote: gitName, sourceBranch: gitName, targetBranch: gitName,
    title: z.string().trim().min(1).max(250), description: z.string().max(16_000).optional(), repoPath }),
  z.strictObject({ kind: z.literal('gitlab.status'), remote: gitName, repoPath }),
  z.strictObject({ kind: z.literal('gitlab.pr.create'), revision, remote: gitName, sourceBranch: gitName, targetBranch: gitName,
    title: z.string().trim().min(1).max(500), description: z.string().max(16_000).optional(), repoPath }),
  z.strictObject({ kind: z.literal('gitlab.issue.open'), remote: gitName, iid: z.number().int().positive().safe(), repoPath }),
  z.strictObject({ kind: z.literal('checkpoint.restore'), runId: id, checkpointId: id, revision }),
])
export const projectWorkbenchInputSchema = z.strictObject({
  cwd: text.max(8192),
  task: conversationTaskLocatorSchema.optional(),
  /** Absent for a repository folder opened on its own, outside any conversation. */
  threadId: id.optional(),
  action: projectWorkbenchActionSchema,
})
export type ProjectWorkbenchInput = z.infer<typeof projectWorkbenchInputSchema>
export type ProjectWorkbenchAction = ProjectWorkbenchInput['action']

export interface ProjectWorkbenchFileStat {
  path: string
  previousPath: string | null
  additions: number
  deletions: number
  binary: boolean
}
export interface ProjectWorkbenchStats {
  files: readonly ProjectWorkbenchFileStat[]
  additions: number
  deletions: number
}
export interface ProjectWorkbenchCommit {
  hash: string
  at: number
  subject: string
  body: string
  /** Joins two lines of work, such as a pull from another branch. */
  merge: boolean
}
export interface ProjectWorkbenchCommits { items: readonly ProjectWorkbenchCommit[]; count: number }
/** Where the branch's commits stand between this computer, the remote and the base branch. */
export interface ProjectWorkbenchRoute {
  base: string | null
  onBase: boolean
  remote: string | null
  published: boolean
  local: ProjectWorkbenchCommits
  pushed: ProjectWorkbenchCommits
  behind: number
  /** Commits the branch an isolated copy came from has gained since; 0 outside copies. */
  baseAhead: number
  /** What the next pull would bring: its latest commits, and the files changed on both sides. */
  arriving: { readonly items: readonly ProjectWorkbenchCommit[]; readonly touches: readonly string[] }
  /** The copy holds base commits its original folder does not have yet, so bringing it back would carry them along. */
  carriesBase: boolean
  /** When the remote was last read. */
  fetchedAt: number | null
  /** The host's page for opening a merge request by hand. */
  comparePage: string | null
  /** Work set aside: the stash list, then recently discarded files. */
  shelf: readonly GitWorkspaceShelfEntry[]
}
export interface ProjectWorkbenchRepo {
  path: string
  branch: string | null
  changed: number
  additions: number
  deletions: number
  /** Commits of its branch that exist only on this computer. */
  unpushed: number
  error: string | null
}
export interface ProjectWorkbenchCheck { name: string; outcome: 'passed' | 'failed' | 'pending'; seconds: number | null; url: string | null }
export interface ProjectWorkbenchPullRequest {
  number: number
  title: string
  url: string
  base: string
  state: 'open' | 'draft' | 'merged'
  mergedAt: number | null
  checks: readonly ProjectWorkbenchCheck[]
}
export type ProjectWorkbenchAvailability = { available: true } | { available: false; reason: string }
export type ProjectWorkbenchGit = { available: true; snapshot: GitWorkspaceSnapshot; stats: ProjectWorkbenchStats | IpcFail } |
  { available: false; reason: string; code: IpcFail['code'] }
export type ProjectWorkbenchScript = Pick<ApplicationSummary, 'processState' | 'canStart' | 'canStop'> & {
  appId: string
  name: string
  revision: string
  runId: string | null
}
export interface ProjectWorkbenchIde {
  readonly id: string
  readonly label: string
  readonly executable?: string
  readonly iconDataUrl?: string
  readonly saved?: boolean
}
export interface ProjectWorkbenchProject {
  cwd: string
  /** null for a repository folder opened on its own. */
  threadId: string | null
  machine: string
  git: ProjectWorkbenchGit
  gitRepos?: readonly string[]
  activeRepo?: string | null
  gitWrite: ProjectWorkbenchAvailability
  scripts: { available: true; items: readonly ProjectWorkbenchScript[] } | { available: false; reason: string }
  ides: readonly ProjectWorkbenchIde[]
  terminal: ProjectWorkbenchAvailability
  restore: ProjectWorkbenchAvailability
}
export interface ProjectWorkbenchFileEntry { name: string; path: string; kind: 'file' | 'directory' }
export type ProjectWorkbenchSuccess =
  | { ok: true; kind: 'inspect'; project: ProjectWorkbenchProject }
  | { ok: true; kind: 'files'; entries: readonly ProjectWorkbenchFileEntry[]; truncated: boolean }
  | { ok: true; kind: 'files.search'; paths: readonly string[] }
  | { ok: true; kind: 'file'; path: string; text: string; modifiedAt: number; revision: string }
  | ({ ok: true; kind: 'diff' } & GitReadonlyFileDiff)
  | { ok: true; kind: 'open.directory' | 'open.ide' | 'terminal.open' | 'checkpoint.restore' }
  | ({ kind: 'script.start' | 'script.stop' } & Extract<ApplicationResult, { ok: true }>)
  | ({ kind: 'script.logs' } & Extract<ApplicationLogsResult, { ok: true }>)
  | ({ kind: 'git.commit' | 'git.fetch' | 'git.pull' | 'git.branch.create' | 'git.branch.switch' | 'git.push' | 'git.shelve' | 'git.unshelve' | 'git.shelf.drop' | 'git.shelf.keep' | 'git.uncommit' } & Extract<GitWorkspaceMutationResult, { ok: true }>)
  | { ok: true; kind: 'git.route'; route: ProjectWorkbenchRoute }
  | { ok: true; kind: 'git.message'; message: string }
  | { ok: true; kind: 'git.shelf.files'; stats: ProjectWorkbenchStats }
  | { ok: true; kind: 'github.status'; pull: ProjectWorkbenchPullRequest | null }
  | { ok: true; kind: 'gitlab.status'; pull: ProjectWorkbenchPullRequest | null }
  | { ok: true; kind: 'git.repos'; repos: readonly ProjectWorkbenchRepo[] }
  | { ok: true; kind: 'gitlab.pr.create' | 'github.pr.create'; url: string }
  | { ok: true; kind: 'gitlab.issue.open' }

export type ProjectWorkbenchResult = ProjectWorkbenchSuccess | (GitWorkspaceFailure & { outcome?: 'not-admitted' | 'unknown' })
export type ProjectWorkbenchApi = (input: ProjectWorkbenchInput) => Promise<ProjectWorkbenchResult>

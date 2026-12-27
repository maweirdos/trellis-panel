import type { createChangedFilesSelector } from '@/conversation-workbench/turnChangedFiles'
import type { ConversationRun } from '@/conversation-workbench/useConversationThread'
import type { ProjectWorkbenchProject, ProjectWorkbenchPullRequest, ProjectWorkbenchRoute } from '@shared/conversation/project-workbench'

/** Where the code can be; `source` is the branch it came from. */
export type StopId = 'source' | 'commit' | 'push' | 'review' | 'merge'
export type RouteFileStatus = 'added' | 'modified' | 'deleted' | 'renamed'

export interface RouteFile {
  readonly path: string
  readonly status: RouteFileStatus
  readonly untracked: boolean
  readonly additions: number
  readonly deletions: number
  /** Changed by this conversation, so it is this conversation's to commit. In an isolated copy, or outside a conversation, every file is. */
  readonly session: boolean
}

export interface SessionPaths { readonly session: ReadonlySet<string> }

export const EMPTY_SESSION_PATHS: SessionPaths = { session: new Set() }

const normalize = (path: string): string => path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').toLowerCase()

/** Files this conversation touched in any round. */
export function sessionPathsOf(
  changed: ReturnType<ReturnType<typeof createChangedFilesSelector>>,
  runs: readonly ConversationRun[],
): SessionPaths {
  const session = new Set<string>()
  for (const run of runs) for (const file of changed.get(run.id) ?? []) session.add(normalize(file.path))
  return { session }
}

const FOLDERS_NAMED = 8

/** Top folders this conversation changed files in, latest first; in a workspace of repositories, one of them is its repository. */
export function recentFolders(paths: SessionPaths, cwd: string): readonly string[] {
  const root = `${normalize(cwd).replace(/\/$/, '')}/`
  const folders = [...paths.session].reverse().map(path => (path.startsWith(root) ? path.slice(root.length) : path))
    .filter(path => path.includes('/') && !/^([a-z]:)?\//.test(path)).map(path => path.split('/')[0])
  return [...new Set(folders)].slice(0, FOLDERS_NAMED)
}

function owns(paths: ReadonlySet<string>, cwd: string, relative: string): boolean {
  const path = normalize(relative)
  return paths.has(path) || paths.has(`${normalize(cwd).replace(/\/$/, '')}/${path}`)
}

export function routeFiles(project: ProjectWorkbenchProject | undefined, repoPath: string | undefined, paths: SessionPaths | null, copy: boolean): readonly RouteFile[] {
  if (!project?.git.available) return []
  const { snapshot, stats } = project.git
  const statByPath = new Map(('files' in stats ? stats.files : []).map(item => [item.path, item]))
  const codes = new Map<string, string>()
  for (const item of [...snapshot.staged, ...snapshot.unstaged]) codes.set(item.path, item.x + item.y)
  for (const path of snapshot.untracked) codes.set(path, '??')
  return [...codes].map(([path, code]) => {
    const relative = repoPath ? `${repoPath}/${path}` : path
    const stat = statByPath.get(path)
    return {
      path,
      untracked: code === '??',
      status: code === '??' || code.includes('A') ? 'added' : code.includes('D') ? 'deleted' : /[RC]/.test(code) ? 'renamed' : 'modified',
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      session: copy || !paths || owns(paths.session, project.cwd, relative),
    } satisfies RouteFile
  })
}

export interface FileGroup { readonly id: string; readonly label: string; readonly files: readonly { readonly file: RouteFile; readonly name: string; readonly folder: string }[] }

const PLAIN_FOLDERS = new Set(['src', 'lib', 'app', 'main', 'java', 'views', 'pages', 'components', 'utils', 'common', 'index', 'resources'])

export const isTest = (path: string): boolean => /(?:\.(?:test|spec)\.|(?:^|\/)(?:__tests__|tests?)\/)/i.test(path)

/** Files by module. What a module's files share is said once in its heading, so a row only adds what tells it apart. */
export function groupFiles(files: readonly RouteFile[]): readonly FileGroup[] {
  const modules = new Map<string, RouteFile[]>()
  for (const file of files) {
    const id = file.path.includes('/') ? file.path.split('/')[0] : ''
    modules.set(id, [...(modules.get(id) ?? []), file])
  }
  return [...modules].sort(([a], [b]) => a.localeCompare(b)).map(([id, members]) => {
    const folders = members.map(file => file.path.split('/').slice(0, -1))
    const [first] = folders
    const split = first.findIndex((part, index) => folders.some(folder => folder[index] !== part))
    const shared = split < 0 ? first : first.slice(0, split)
    const telling = shared.slice(1).reverse().find(part => !PLAIN_FOLDERS.has(part.toLowerCase()))
    return {
      id, label: [id, telling].filter(Boolean).join(' › '),
      files: [...members].sort((a, b) => Number(isTest(a.path)) - Number(isTest(b.path)) || a.path.localeCompare(b.path)).map(file => {
        const parts = file.path.split('/')
        const name = parts.at(-1) ?? file.path
        const rest = parts.slice(shared.length, -1)
        const twin = members.some(other => other !== file && other.path.split('/').at(-1) === name)
        return { file, name, folder: twin || rest.some(part => !PLAIN_FOLDERS.has(part.toLowerCase())) ? rest.join('/') : '' }
      }),
    }
  })
}

export interface ReviewTerm { readonly noun: 'PR' | 'MR'; readonly mark: '#' | '!' }

export interface RouteFacts {
  readonly files: readonly RouteFile[]
  /** How many files the next commit takes. */
  readonly chosen: number
  readonly route: ProjectWorkbenchRoute
  readonly pull: ProjectWorkbenchPullRequest | null
  /** What the host calls a request to merge, and how it numbers one. */
  readonly review: ReviewTerm
  /** Git stopped in the middle of a merge, or files hold conflict marks. */
  readonly stopped: boolean
}

/** Commits the next pull brings: the branch's own remote first, then the branch a copy came from. */
export const incoming = (route: ProjectWorkbenchRoute): number => route.behind || route.baseAhead

/** This branch is merged into another one through a request. */
export const reviewable = (route: ProjectWorkbenchRoute): boolean => Boolean(route.remote && route.base && !route.onBase)

export const checksFailed = (pull: ProjectWorkbenchPullRequest | null): boolean => pull?.state !== 'merged' && Boolean(pull?.checks.some(check => check.outcome === 'failed'))

/** Where the work waits; null when nothing does. Other conversations' files never hold the branch back. */
export function stageOf({ files, chosen, route, pull, stopped }: RouteFacts): Exclude<StopId, 'source'> | null {
  if (stopped || chosen > 0 || files.some(file => file.session)) return 'commit'
  if (route.local.count > 0) return route.remote ? 'push' : null
  if (pull?.state === 'merged') return 'merge'
  return reviewable(route) && (pull || route.pushed.count > 0) ? 'review' : null
}

export interface RouteStop {
  readonly id: Exclude<StopId, 'source'>
  readonly label: string
  readonly state: 'todo' | 'now' | 'done' | 'failed'
  readonly count?: number
  /** There is something to see here. */
  readonly reachable: boolean
}

export function stopsOf(facts: RouteFacts): readonly RouteStop[] {
  const { files, chosen, route, pull, review, stopped } = facts
  const stage = stageOf(facts)
  const ids: readonly RouteStop['id'][] = reviewable(route) ? ['commit', 'push', 'review', 'merge'] : route.remote ? ['commit', 'push'] : ['commit']
  const at = stage ? ids.indexOf(stage) : -1
  const about: Record<RouteStop['id'], Pick<RouteStop, 'label' | 'count' | 'reachable'>> = {
    commit: { label: '提交', count: stopped ? files.length : chosen, reachable: true },
    push: { label: '推送', count: route.local.count, reachable: route.local.count + route.pushed.count > 0 },
    review: { label: pull ? `${review.noun} ${review.mark}${pull.number}` : review.noun, reachable: Boolean(pull) || stage === 'review' },
    merge: { label: '合入', reachable: stage === 'merge' },
  }
  return ids.map((id, index) => {
    const { label, count, reachable } = about[id]
    const broken = id === 'commit' ? stopped : id === 'review' && checksFailed(pull)
    return {
      id, label, reachable, ...(count ? { count } : {}),
      state: index === at && broken ? 'failed' : index < at || index === at && id === 'merge' ? 'done' : index === at ? 'now' : 'todo',
    }
  })
}

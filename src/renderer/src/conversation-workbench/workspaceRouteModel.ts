import type { ProjectWorkbenchProject, ProjectWorkbenchPullRequest, ProjectWorkbenchRoute } from '@shared/conversation/project-workbench'
import type { WorkspaceDeliveryFlowState, WorkspaceDeliveryHoverPreview } from '@workspace/workspace-host'
import type { createChangedFilesSelector } from './turnChangedFiles'
import type { ConversationRun } from './useConversationThread'

export type RouteStopId = 'source' | 'local' | 'remote' | 'pull' | 'base'
export type RouteTone = 'source' | 'local' | 'done' | 'danger'
export type RouteRange = 'turn' | 'session' | 'all'
export type RouteFileStatus = 'added' | 'modified' | 'deleted' | 'renamed'

export interface RouteFile {
  readonly path: string
  readonly status: RouteFileStatus
  readonly untracked: boolean
  readonly additions: number
  readonly deletions: number
  readonly session: boolean
  readonly turn: boolean
}

export interface RouteStop {
  readonly id: RouteStopId
  readonly label: string
  /** Files or commits waiting at this stop. */
  readonly count?: number
}

/** One answer to "where is the code now", shared by the card, the drawer and their buttons. */
export interface RouteModel {
  /** False until the repository was read: nothing may look done or pending before that. */
  readonly known: boolean
  readonly stops: readonly RouteStop[]
  readonly current: number
  readonly tone: RouteTone
  /** The code reached the last stop. */
  readonly settled: boolean
  /** The way to the next stop is broken, not just ahead. */
  readonly blocked: boolean
}

export interface SessionPaths {
  readonly session: ReadonlySet<string>
  readonly turn: ReadonlySet<string>
}

export const EMPTY_SESSION_PATHS: SessionPaths = { session: new Set(), turn: new Set() }

const normalize = (path: string): string => path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').toLowerCase()

/** Files this conversation touched in any round, and in its latest round that changed files. */
export function sessionPathsOf(
  changed: ReturnType<ReturnType<typeof createChangedFilesSelector>>,
  runs: readonly ConversationRun[],
): SessionPaths {
  const session = new Set<string>()
  let turn = new Set<string>()
  for (const run of [...runs].sort((a, b) => a.ordinal - b.ordinal)) {
    const files = changed.get(run.id)
    if (!files?.length) continue
    turn = new Set(files.map(file => normalize(file.path)))
    for (const path of turn) session.add(path)
  }
  return { session, turn }
}

function owns(paths: ReadonlySet<string>, cwd: string, relative: string): boolean {
  const path = normalize(relative)
  return paths.has(path) || paths.has(`${normalize(cwd).replace(/\/$/, '')}/${path}`)
}

export function routeFiles(project: ProjectWorkbenchProject | undefined, repoPath: string | undefined, paths: SessionPaths): readonly RouteFile[] {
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
      session: owns(paths.session, project.cwd, relative),
      turn: owns(paths.turn, project.cwd, relative),
    } satisfies RouteFile
  })
}

const ISOLATED_STOP: Record<WorkspaceDeliveryFlowState, number> = {
  clean: 0, ready_adopt: 0, conflict: 0, branch_mismatch: 0, direct_dirty: 1, check_failed: 1, adopted: 1, delivered: 2,
}

export function buildRoute(input: {
  readonly files: readonly RouteFile[]
  readonly route: ProjectWorkbenchRoute | null
  readonly pull: ProjectWorkbenchPullRequest | null
  readonly isolated: WorkspaceDeliveryFlowState | null
  /** The user turned to files this conversation did not change, to commit them. */
  readonly staging: boolean
}): RouteModel {
  const { files, route, pull, isolated, staging } = input
  if (isolated) {
    const current = ISOLATED_STOP[isolated]
    return {
      known: true,
      stops: [{ id: 'source', label: '副本', ...(current === 0 && files.length > 0 ? { count: files.length } : {}) }, { id: 'local', label: '本地' }, { id: 'remote', label: '远端' }],
      current,
      settled: isolated === 'delivered',
      blocked: isolated === 'conflict' || isolated === 'branch_mismatch',
      tone: current === 0 ? 'source' : current === 1 ? 'local' : 'done',
    }
  }
  if (!route) {
    return {
      known: false, current: 0, settled: false, blocked: false, tone: 'source',
      stops: [{ id: 'source', label: '改动' }, { id: 'local', label: '本地' }, { id: 'remote', label: '远端' }],
    }
  }
  const own = files.filter(file => file.session).length
  const owned = own > 0
  const beyond = Boolean(route.remote && route.base && !route.onBase)
  const stops: RouteStop[] = [
    { id: 'source', label: owned ? '本会话' : '改动', ...(files.length > 0 ? { count: own || files.length } : {}) },
    { id: 'local', label: '本地', ...(route.local.count ? { count: route.local.count } : {}) },
    ...(route.remote ? [{ id: 'remote', label: '远端' } as const] : []),
    ...(beyond ? [{ id: 'pull', label: pull ? `PR #${pull.number}` : 'PR' } as const, { id: 'base', label: pull?.base ?? route.base! } as const] : []),
  ]
  const at = (id: RouteStopId): number => stops.findIndex(stop => stop.id === id)
  // Files other sessions left behind do not hold this branch back while it has a clearer next step.
  const id: RouteStopId = owned || (staging && files.length > 0) ? 'source'
    : route.local.count ? 'local'
      : pull?.state === 'merged' ? 'base'
        : pull ? 'pull'
          : beyond && route.pushed.count ? 'remote'
            : files.length > 0 ? 'source'
              : route.published ? 'remote' : 'local'
  const current = Math.max(0, at(id))
  const failed = id === 'pull' && pull!.checks.some(check => check.outcome === 'failed')
  return {
    known: true,
    stops,
    current,
    settled: id !== 'source' && !route.local.count && current === stops.length - 1,
    blocked: false,
    tone: id === 'source' ? 'source' : failed ? 'danger' : id === 'local' && route.local.count ? 'local' : 'done',
  }
}

/** How many stops a delivery action moves the code. */
export function previewSteps(preview: WorkspaceDeliveryHoverPreview | undefined): number {
  return preview === 'direct_push' || preview === 'mr' ? 2 : preview ? 1 : 0
}

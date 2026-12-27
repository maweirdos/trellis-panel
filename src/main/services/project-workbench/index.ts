import { existsSync, readdirSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { DaemonError } from '@main/platform/errors'
import { fileVersion } from '@main/platform/files'
import { accessEventLog } from '@main/services/access/event-log'
import { appRuntime } from '@main/services/app-runtime'
import {
  desktopEditorPreferenceFile,
  detectDesktopEditorCandidates,
  detectDesktopEditorsWithIcons,
  isPathInsideRoots,
  persistDesktopEditorPreference,
  resolveSavedDesktopEditor,
  validateDesktopEditorProgram,
} from '@main/services/desktop-editors'
import { clearGitCache } from '@main/services/git'
import { invalidateFilterSafetyCache } from '@main/services/git-filter-safety'
import { GitReadError, readGit } from '@main/services/git-readonly-reader'
import { gitWorkspace, type GitWorkspaceOperationOptions } from '@main/services/git-workspace'
import { FileSizeLimitError, checkedDirectory, directoryIdentity, pathKey } from '@main/services/private-conversations/files'
import { clearRepoInspectionCache } from '@main/services/task-execution/worktree-manager'
import type { ApplicationLaunchPreview } from '@shared/app-runtime'
import type { ConversationThreadSnapshot } from '@shared/conversation/command-runtime'
import type { ProjectWorkbenchGit, ProjectWorkbenchIde, ProjectWorkbenchInput, ProjectWorkbenchProject, ProjectWorkbenchRepo, ProjectWorkbenchResult } from '@shared/conversation/project-workbench'
import { isSharedBranch, type GitWorkspaceMutationResult, type GitWorkspaceReview } from '@shared/git-workspace'
import { IpcErrorCode, ipcFail, type IpcFail } from '@shared/ipc-errors'
import { assertWorkbenchCheckpointRestore, boundWorkbenchRoot } from './checkpoint'
import { assertScriptDirectory, workbenchEditor, workbenchLaunch, workbenchLaunchTerminal, workbenchTerminal } from './desktop'
import { WorkbenchError } from './errors'
import { searchWorkbenchFiles } from './file-search'
import { workbenchFile, workbenchFiles, workbenchPath } from './files'
import { assertWorkbenchGitRoot, workbenchCommitMaterial, workbenchDiff, workbenchGitStatus, workbenchShelfStats, workbenchStats } from './git'
import { workbenchGithub } from './github'
import { workbenchGitlab } from './gitlab'
import { workbenchRemote, workbenchRoute, workbenchUnpushed } from './route'

const MAX_NESTED_GIT_REPOS = 16
const NESTED_REPO_SKIP_DIRS = new Set(['node_modules', 'dist', 'out', 'build', 'target'])

function discoverNestedGitRepos(root: string): readonly string[] {
  try {
    const entries = readdirSync(root, { withFileTypes: true })
    const nested: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || NESTED_REPO_SKIP_DIRS.has(entry.name)) continue
      if (existsSync(join(root, entry.name, '.git'))) nested.push(entry.name)
    }
    return nested.sort((left, right) => left.localeCompare(right)).slice(0, MAX_NESTED_GIT_REPOS)
  } catch {
    return []
  }
}

type ThreadResponse = ({ ok: true } & ConversationThreadSnapshot) | IpcFail
interface WorkbenchPorts {
  root: string
  task: boolean
  isCurrent(): boolean
  canWrite(): boolean
  /** Absent for a repository folder opened on its own: there is no conversation it has to match. */
  readThread?(): Promise<ThreadResponse>
  confirm(title: string, message: string, detail: string, button: string): Promise<boolean>
  draftCommitMessage(material: string): Promise<string>
  openPath(path: string): Promise<string>
  openExternal(url: string): Promise<void>
}

function codeFailure(code: string, message: string): IpcFail {
  return ipcFail(Object.values(IpcErrorCode).find(value => value === code) ?? IpcErrorCode.Io, message)
}

export function projectWorkbenchFailure(error: unknown): IpcFail & { outcome?: 'unknown' } {
  if (error instanceof DaemonError || error instanceof WorkbenchError) {
    const failure = codeFailure(error.code, error.message)
    return error.outcome === 'unknown' ? { ...failure, outcome: 'unknown' } : failure
  }
  if (error instanceof GitReadError) return codeFailure(error.code, 'Git 读取无法确认，请刷新原工作区。')
  if (error instanceof FileSizeLimitError) return ipcFail(IpcErrorCode.Unavailable, '文件超过预览安全上限。')
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT') return ipcFail(IpcErrorCode.NotFound, '找不到原工程资源。')
  if (code === 'EACCES' || code === 'EPERM') return ipcFail(IpcErrorCode.Denied, '无法访问原工程资源。')
  return ipcFail(IpcErrorCode.Io, '无法读取或核实原工程资源。')
}

/** Reads the remote, then moves the branch onto what it tracks, or onto the branch an isolated copy came from. */
async function pullInto(root: string, action: Extract<ProjectWorkbenchInput['action'], { kind: 'git.pull' }>, options: GitWorkspaceOperationOptions): Promise<GitWorkspaceMutationResult> {
  const scope = { expectedRoot: root, confirm: true as const }
  const before = await gitWorkspace.status(root)
  if (!before.ok) return before
  const { upstream, remote } = workbenchRemote(before.snapshot)
  let { revision } = action
  if (remote) {
    const read = await gitWorkspace.fetch(root, { ...scope, revision, remote: remote.name }, options)
    if (!read.ok) return read
    revision = read.snapshot.revision
  }
  const candidates = action.base
    ? [...(remote ? [`refs/remotes/${remote.name}/${action.base}`] : []), `refs/heads/${action.base}`]
    : [upstream ? `refs/remotes/${upstream}` : `refs/remotes/${remote?.name}/${before.snapshot.branch}`]
  for (const ref of candidates) {
    const source = (await readGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).out.trim()
    if (!source) continue
    return gitWorkspace.update(root, { ...scope, revision, sourceHead: source, message: `Merge ${ref.replace(/^refs\/(?:remotes|heads)\//, '')} into ${before.snapshot.branch}` }, options)
  }
  return ipcFail(IpcErrorCode.NotFound, action.base ? `找不到 ${action.base}` : '远端还没有这个分支')
}

const noCheckpoint = '原会话尚无已核实的原生回退与文件检查点。'
const readOnly = '仅已核实的当前 Code 工程可以执行此操作。'

export async function projectWorkbench(input: ProjectWorkbenchInput, ports: WorkbenchPorts): Promise<ProjectWorkbenchResult> {
  const projectIdentity = directoryIdentity(ports.root)
  const projectCurrent = (): void => {
    if (!ports.isCurrent() || directoryIdentity(ports.root) !== projectIdentity) {
      throw new DaemonError('E_CONFLICT', '原项目页面或物理工作区已变化。')
    }
  }
  const read = async () => {
    projectCurrent()
    if (!ports.readThread) return null
    const snapshot = await ports.readThread()
    projectCurrent()
    if (!snapshot.ok) throw new WorkbenchError(snapshot.code, snapshot.error)
    if (snapshot.thread.id !== input.threadId) throw new DaemonError('E_DENIED', '无法核实原会话与工程的绑定。')
    return snapshot
  }
  const initial = await read()
  const delegated = initial?.relations?.parent?.kind === 'delegated' ? initial.relations.parent : undefined
  if (delegated?.access === 'worktree-write' && (!delegated.worktreeId || !initial?.thread.worktreePath)) {
    throw new DaemonError('E_UNAVAILABLE', '原子会话的独立工作树尚未准备好。')
  }
  const cwd = await boundWorkbenchRoot(ports.root, initial?.thread.worktreePath ?? null, projectCurrent, delegated?.worktreeId)
  const cwdIdentity = directoryIdentity(cwd)
  const current = (): void => {
    projectCurrent()
    if (directoryIdentity(cwd) !== cwdIdentity) throw new DaemonError('E_CONFLICT', '原会话工作树目录已变化。')
  }
  const revalidate = async () => {
    current()
    const now = await read()
    if (!initial || !now) return null
    if (initial.thread.projectId !== now.thread.projectId || initial.thread.worktreePath !== now.thread.worktreePath ||
        initial.thread.archivedAt?.toString() !== now.thread.archivedAt?.toString() ||
        now.relations?.parent?.worktreeId !== initial.relations?.parent?.worktreeId ||
        pathKey(await boundWorkbenchRoot(ports.root, now.thread.worktreePath, current, delegated?.worktreeId)) !== pathKey(cwd)) {
      throw new DaemonError('E_CONFLICT', '原会话的工程或工作树绑定已变化。')
    }
    current()
    return now
  }
  const confirm: WorkbenchPorts['confirm'] = async (...args) => {
    await revalidate()
    const accepted = await ports.confirm(...args)
    if (accepted) await revalidate()
    return accepted
  }
  const guard = (): boolean => {
    try { current(); return true } catch { return false }
  }
  const write = async (): Promise<void> => {
    const thread = await revalidate()
    if (delegated || ports.task || !ports.canWrite()) throw new DaemonError('E_DENIED', readOnly)
    if (thread?.thread.archivedAt) throw new DaemonError('E_DENIED', '请先恢复已归档会话。')
  }
  const writeCurrent = (): boolean => !delegated && !ports.task && ports.canWrite() && guard()
  const resolveGitCwd = (repoPath?: string): { readonly gitCwd: string; readonly activeRepo: string | null } => {
    if (!repoPath) return { gitCwd: cwd, activeRepo: null }
    const safeRepo = workbenchPath(repoPath)
    if (safeRepo.includes('/')) throw new DaemonError('E_DENIED', '仅支持访问当前工程的一级子仓库。')
    return { gitCwd: checkedDirectory(join(cwd, safeRepo)), activeRepo: safeRepo }
  }
  const inspectGitAt = (targetCwd: string): Promise<ProjectWorkbenchGit> =>
    workbenchGitStatus(targetCwd, current).then(async snapshot => ({
      available: true, snapshot, stats: await workbenchStats(targetCwd, snapshot, current).catch(projectWorkbenchFailure),
    }) satisfies ProjectWorkbenchGit).catch((error: unknown): ProjectWorkbenchGit => {
      const failure = projectWorkbenchFailure(error)
      return { available: false, reason: failure.error, code: failure.code }
    })
  const hasUncommittedChanges = (git: ProjectWorkbenchGit): boolean =>
    git.available && (git.snapshot.staged.length > 0 || git.snapshot.unstaged.length > 0 || git.snapshot.untracked.length > 0)
  const action = input.action
  const kind = action.kind
  let result: ProjectWorkbenchResult
  switch (kind) {
    case 'inspect': {
      const nestedRepos = discoverNestedGitRepos(cwd)
      const rootHasGit = existsSync(join(cwd, '.git'))
      // Unasked, the repository this conversation works in comes before whichever one has changes.
      const requestedRepo = action.repoPath ?? action.near?.map(folder => nestedRepos.find(repo => repo.toLowerCase() === folder)).find(Boolean)
      let targetCwd = cwd
      let activeRepo: string | null = null
      if (requestedRepo !== undefined) {
        if (requestedRepo.length > 0) {
          const resolved = resolveGitCwd(requestedRepo)
          targetCwd = resolved.gitCwd
          activeRepo = resolved.activeRepo
        }
      } else if (!rootHasGit && nestedRepos.length > 0) {
        const resolved = resolveGitCwd(nestedRepos[0])
        targetCwd = resolved.gitCwd
        activeRepo = resolved.activeRepo
      }
      const gitRepos = nestedRepos.length > 0
        ? (rootHasGit ? ['', ...nestedRepos] : nestedRepos)
        : undefined
      const excludedRoots = [ports.root, cwd]
      // Scripts and editors belong to the conversation's card; a repository on its own only shows its Git.
      let [observed, scripts, detectedEditors] = await Promise.all([
        inspectGitAt(targetCwd),
        initial ? appRuntime.list(cwd) : { ok: true as const, apps: [] },
        initial ? detectDesktopEditorsWithIcons(excludedRoots, cwd).catch(() => ({ saved: null, candidates: [] })) : { saved: null, candidates: [] },
      ])
      if (requestedRepo === undefined && nestedRepos.length > 0 && !hasUncommittedChanges(observed)) {
        const candidates = rootHasGit ? nestedRepos : nestedRepos.slice(1)
        for (const repo of candidates) {
          current()
          const resolved = resolveGitCwd(repo)
          const candidateGit = await inspectGitAt(resolved.gitCwd)
          current()
          if (hasUncommittedChanges(candidateGit)) {
            observed = candidateGit
            activeRepo = resolved.activeRepo
            break
          }
        }
      }
      const savedKey = detectedEditors.saved ? pathKey(detectedEditors.saved.executable) : null
      const ideList: ProjectWorkbenchIde[] = detectedEditors.candidates.map(item => ({
        id: item.name.toLowerCase().replace(/\s+/g, '-'),
        label: item.name,
        executable: item.executable,
        ...(item.iconDataUrl ? { iconDataUrl: item.iconDataUrl } : {}),
        ...(savedKey && pathKey(item.executable) === savedKey ? { saved: true } : {}),
      }))
      if (savedKey) {
        ideList.sort((a, b) => Number(Boolean(b.saved)) - Number(Boolean(a.saved)))
      }
      if (initial && ideList.length === 0) {
        const fallbackVsCode = workbenchEditor()
        if (fallbackVsCode) {
          ideList.push({ id: 'vscode', label: 'VS Code', executable: fallbackVsCode })
        }
      }
      const terminal = workbenchTerminal()
      const writable = writeCurrent() && !initial?.thread.archivedAt
      const project: ProjectWorkbenchProject = {
        cwd, threadId: input.threadId ?? null, machine: hostname(), git: observed,
        ...(gitRepos ? { gitRepos, activeRepo } : {}),
        gitWrite: !writable ? { available: false, reason: readOnly } :
          observed.available ? { available: true } : { available: false, reason: observed.reason },
        scripts: scripts.ok ? { available: true, items: scripts.apps.map(app => ({
          appId: app.definition.id, name: app.definition.name, revision: app.definition.revision, runId: app.run?.id ?? null,
          processState: app.processState, canStart: writable && app.canStart, canStop: writable && app.canStop,
        })) } : { available: false, reason: scripts.error },
        ides: ideList,
        terminal: !writable ? { available: false, reason: readOnly } :
          terminal ? { available: true } : { available: false, reason: '未找到可启动的本机终端。' },
        restore: { available: false, reason: initial?.thread.worktreePath ? noCheckpoint : '主工程只能回看对话和差异。' },
      }
      result = { ok: true, kind, project }
      break
    }
    case 'files':
      result = { ok: true, kind, ...workbenchFiles(cwd, action.directory) }
      break
    case 'file':
      result = { ok: true, kind, ...workbenchFile(cwd, action.path) }
      break
    case 'files.search': {
      const nested = discoverNestedGitRepos(cwd)
      result = { ok: true, kind, paths: await searchWorkbenchFiles(cwd, existsSync(join(cwd, '.git')) ? ['', ...nested] : nested, action.query) }
      break
    }
    case 'diff': {
      const { gitCwd } = resolveGitCwd(action.repoPath)
      const diff = await workbenchDiff(gitCwd, action.path, action.mode, current)
      result = diff.ok ? { ...diff, ok: true, kind } : ipcFail(IpcErrorCode.Io, '无法读取原文件差异。')
      break
    }
    case 'git.route': {
      const { gitCwd } = resolveGitCwd(action.repoPath)
      result = { ok: true, kind, route: await workbenchRoute(gitCwd, await workbenchGitStatus(gitCwd, current), action.base) }
      break
    }
    case 'git.repos': {
      const nested = discoverNestedGitRepos(cwd)
      const paths = existsSync(join(cwd, '.git')) ? ['', ...nested] : nested
      const repos: ProjectWorkbenchRepo[] = []
      // One at a time: each read already runs several Git processes, and a workspace may hold many repositories.
      for (const path of paths) {
        const git = await inspectGitAt(resolveGitCwd(path || undefined).gitCwd)
        current()
        if (!git.available) { repos.push({ path, branch: null, changed: 0, additions: 0, deletions: 0, unpushed: 0, error: git.reason }); continue }
        const { snapshot, stats } = git
        repos.push({
          path, branch: snapshot.branch, error: null, unpushed: await workbenchUnpushed(resolveGitCwd(path || undefined).gitCwd, snapshot),
          changed: new Set([...snapshot.staged, ...snapshot.unstaged].map(item => item.path).concat(snapshot.untracked)).size,
          additions: 'files' in stats ? stats.additions : 0, deletions: 'files' in stats ? stats.deletions : 0,
        })
      }
      result = { ok: true, kind, repos }
      break
    }
    case 'git.message': {
      const { gitCwd } = resolveGitCwd(action.repoPath)
      const material = await workbenchCommitMaterial(gitCwd, action.paths, action.draft, current)
      result = { ok: true, kind, message: await ports.draftCommitMessage(material) }
      break
    }
    case 'git.shelf.files': {
      const { gitCwd } = resolveGitCwd(action.repoPath)
      await assertWorkbenchGitRoot(gitCwd, current)
      result = { ok: true, kind, stats: await workbenchShelfStats(gitCwd, action.id, action.shelf) }
      break
    }
    case 'open.directory': {
      await revalidate()
      current()
      if (await ports.openPath(cwd)) throw new DaemonError('E_UNAVAILABLE', '系统无法打开原工程目录。')
      return { ok: true, kind }
    }
    case 'open.ide': {
      await revalidate()
      const excludedRoots = [ports.root, cwd]
      const prefFile = desktopEditorPreferenceFile()
      const canPersistPref = !isPathInsideRoots(prefFile, excludedRoots)
      let program: { executable: string; version: string; name: string } | null = null
      if (action.executable) {
        try {
          program = validateDesktopEditorProgram(action.executable, excludedRoots)
        } catch {
          throw new DaemonError('E_DENIED', '请选择工程目录外的本机 IDE 程序。')
        }
        if (action.setDefault && canPersistPref) {
          persistDesktopEditorPreference(program, prefFile)
        }
      } else {
        if (action.ideId === 'vscode') {
          const fallbackVsCode = workbenchEditor()
          if (fallbackVsCode) {
            try {
              program = validateDesktopEditorProgram(fallbackVsCode, excludedRoots)
            } catch {
              program = null
            }
          }
        }
        if (!program && canPersistPref) {
          program = await resolveSavedDesktopEditor(excludedRoots, cwd, prefFile)
        }
        if (!program) {
          const candidates = await detectDesktopEditorCandidates(excludedRoots, cwd)
          const matched = action.ideId
            ? candidates.find(item => item.name.toLowerCase().replace(/\s+/g, '-') === action.ideId)
            : candidates[0]
          const picked = matched ?? candidates[0]
          if (picked) {
            try {
              program = validateDesktopEditorProgram(picked.executable, excludedRoots)
            } catch {
              program = null
            }
          }
        }
      }
      if (!program) throw new DaemonError('E_UNAVAILABLE', '未找到可启动的本机 IDE。')
      await workbenchLaunch(program.executable, [cwd], dirname(program.executable), () => {
        current()
        if (fileVersion(program.executable) !== program.version) {
          throw new DaemonError('E_CONFLICT', 'IDE 程序已变化。')
        }
      }, true)
      return { ok: true, kind }
    }
    case 'terminal.open': {
      await write()
      if (!await confirm('打开本机终端', '在原会话目录打开交互终端？', cwd, '打开终端')) throw new DaemonError('E_DENIED', '已取消打开终端。')
      const terminal = workbenchTerminal()
      if (!terminal) throw new DaemonError('E_UNAVAILABLE', '未找到可启动的本机终端。')
      await write()
      await workbenchLaunchTerminal(terminal, cwd, () => {
        current()
        if (!writeCurrent()) throw new DaemonError('E_CONFLICT', readOnly)
      })
      return { ok: true, kind }
    }
    case 'script.start': {
      await write()
      const approved = async (preview: ApplicationLaunchPreview) => {
        assertScriptDirectory(cwd, preview.cwd)
        return confirm('确认脚本启动', `启动 ${preview.name}？`, `${preview.cwd}\n${preview.command}`, '启动')
      }
      const app = await appRuntime.start(cwd, action.appId, {
        expectedRevision: action.revision, requireConfirmation: true, confirm: approved, isCurrent: writeCurrent, assertCurrent: write,
      })
      return app.ok ? { ...app, kind } : app
    }
    case 'script.logs': {
      const logs = await appRuntime.logs(cwd, action.appId, action.after, action.runId)
      result = logs.ok ? { ...logs, kind } : logs
      break
    }
    case 'script.stop': {
      await write()
      const app = await appRuntime.stop(cwd, action.appId, action.runId, undefined, false, writeCurrent)
      return app.ok ? { ...app, kind } : app
    }
    case 'git.uncommit': case 'git.shelve': case 'git.unshelve': case 'git.shelf.drop': case 'git.shelf.keep':
    case 'git.commit': case 'git.fetch': case 'git.pull': case 'git.branch.create': case 'git.branch.switch': case 'git.push': {
      await write()
      const { gitCwd } = resolveGitCwd(action.repoPath)
      await assertWorkbenchGitRoot(gitCwd, current)
      const gitArguments = { expectedRoot: gitCwd, revision: action.revision, confirm: true }
      const guardGit = async () => {
        await write()
        await assertWorkbenchGitRoot(gitCwd, current)
      }
      // The request names everything it does. Only a push to a branch others share needs its own yes.
      const review = async (review: GitWorkspaceReview): Promise<boolean> => review.kind === 'commit' ||
        kind === 'git.push' && (action.shared || !isSharedBranch(action.remoteBranch))
      const options: GitWorkspaceOperationOptions = { guard: writeCurrent, review, validateContext: guardGit }
      let git: GitWorkspaceMutationResult
      switch (kind) {
        case 'git.uncommit': git = await gitWorkspace.uncommit(gitCwd, { ...gitArguments, commit: action.commit }, options); break
        case 'git.shelve': git = await gitWorkspace.shelve(gitCwd, { ...gitArguments, paths: action.paths, kind: action.shelf, label: action.label }, options); break
        case 'git.unshelve': git = await gitWorkspace.unshelve(gitCwd, { ...gitArguments, id: action.id, kind: action.shelf }, options); break
        case 'git.shelf.drop': git = await gitWorkspace.dropShelf(gitCwd, { ...gitArguments, id: action.id, kind: action.shelf }, options); break
        case 'git.shelf.keep': git = await gitWorkspace.keepShelf(gitCwd, { ...gitArguments, id: action.id, kind: action.shelf, label: action.label, branch: action.branch }, options); break
        case 'git.commit': git = await gitWorkspace.commit(gitCwd, { ...gitArguments, message: action.message, paths: action.paths }, options); break
        case 'git.fetch': git = await gitWorkspace.fetch(gitCwd, { ...gitArguments, remote: action.remote }, options); break
        case 'git.pull': git = await pullInto(gitCwd, action, options); break
        case 'git.branch.create': git = await gitWorkspace.createBranch(gitCwd, { ...gitArguments, name: action.name, switchAfter: action.switchAfter }, options); break
        case 'git.branch.switch': git = await gitWorkspace.switchBranch(gitCwd, { ...gitArguments, name: action.name }, options); break
        case 'git.push': git = await gitWorkspace.push(gitCwd, { ...gitArguments, remote: action.remote, branch: action.branch,
          remoteBranch: action.remoteBranch, setUpstream: action.setUpstream }, options); break
      }
      accessEventLog.append('git.workspaceMutation', { root: gitCwd, operation: kind, ok: git.ok })
      if (git.ok || git.mutationCompleted) {
        clearGitCache()
        clearRepoInspectionCache()
        // Another branch or a merge can bring other filter settings with it.
        if (kind === 'git.pull' || kind === 'git.branch.create' || kind === 'git.branch.switch') invalidateFilterSafetyCache(gitCwd)
      }
      if (!guard()) return { ...ipcFail(IpcErrorCode.Conflict, '工程页面已变化，请回到原工作区核对 Git 操作。'), outcome: 'unknown' }
      return git.ok ? { ...git, kind } : git
    }
    case 'github.status': case 'github.pr.create': {
      const { gitCwd } = resolveGitCwd(action.repoPath)
      return workbenchGithub(action, { root: gitCwd, status: () => workbenchGitStatus(gitCwd, current), current,
        revalidate: kind === 'github.pr.create' ? write : async () => { await revalidate() } })
    }
    case 'gitlab.status': case 'gitlab.pr.create': case 'gitlab.issue.open': {
      const { gitCwd } = resolveGitCwd(action.repoPath)
      if (kind === 'gitlab.pr.create') await write()
      return workbenchGitlab(action, { root: gitCwd, status: () => workbenchGitStatus(gitCwd, current), revalidate: kind === 'gitlab.pr.create' ? write : async () => { await revalidate() },
        current, openExternal: ports.openExternal })
    }
    case 'checkpoint.restore': {
      const snapshot = await revalidate()
      if (!snapshot) throw new DaemonError('E_DENIED', '没有可回退的会话。')
      await assertWorkbenchCheckpointRestore(ports.root, snapshot, action, undefined, current)
      throw new DaemonError('E_UNAVAILABLE', noCheckpoint)
    }
  }
  await revalidate()
  return result
}

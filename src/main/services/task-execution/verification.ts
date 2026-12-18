import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileVersion } from '@main/platform/files'
import { appRuntime } from '@main/services/app-runtime'
import { runtimeGroupStore } from '@main/services/app-runtime/task-runtime-group-store'
import { gitWorkspace } from '@main/services/git-workspace'
import { components, hash, pathKey } from '@main/services/private-conversations/files'
import type { ApplicationSummary } from '@shared/app-runtime'
import type { CodeDeliveryLocation } from '@shared/task-code-delivery'
import { taskRuntimeNodeId } from '@shared/task-runtime-group'
import type { TaskVerificationRequest, TaskVerificationSnapshot } from '@shared/task-verification'
import { assertSnapshotRoot, fingerprint, snapshot, type AdoptionSnapshot } from './adoption-snapshot'
import { resolveTaskMember } from './member-context'
import { getTaskExecutionOrchestrator } from './orchestrator'

type MemberContext = Awaited<ReturnType<typeof resolveTaskMember>>
type Location = CodeDeliveryLocation

function memberPath(root: string, path: string): string | undefined {
  const part = relative(root, path)
  if (isAbsolute(part) || part === '..' || part.startsWith(`..${sep}`)) return undefined
  return part.split(sep).join('/')
}

/** Ignored build outputs can change independently of the Git tree. */
async function artifactDigest(root: string, name: string): Promise<string> {
  const candidate = components(root, name)
  const file = realpathSync.native(candidate)
  if (pathKey(file) !== pathKey(candidate)) throw new Error('启动产物已重定向，请重新核对运行版本。')
  const version = fileVersion(file)
  if (!version) throw new Error('启动产物已移除，请重新核对运行版本。')
  const handle = await open(file, 'r')
  try {
    const digest = createHash('sha256')
    let bytes = 0
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      bytes += chunk.length
      if (bytes > 512 * 1024 * 1024) throw new Error('启动产物过大，无法核实运行版本。')
      digest.update(chunk)
    }
    if (fileVersion(file) !== version) throw new Error('读取期间启动产物已变化，请重新验证。')
    return digest.digest('hex')
  } finally {
    await handle.close()
  }
}

async function observeMember(context: MemberContext, key: string, delivery?: { location: Location; state: AdoptionSnapshot }) {
  const { root, copy } = context
  const workspace = context.session.workspace
  const children = key === '.' ? workspace.directMembers ?? workspace.childWorktrees : undefined
  const includes = (path: string): boolean => !children?.some(child =>
    pathKey(path) === pathKey(child.relPath) || pathKey(path).startsWith(`${pathKey(child.relPath)}/`))
  const status = !delivery && copy.repoRoot ? await gitWorkspace.status(root) : null
  if (status && !status.ok) throw new Error(status.error)
  const git = status?.snapshot
  const untracked = git?.untracked.filter(includes) ?? []
  const content = delivery ? [delivery.state.tree, delivery.state.revision] : [git?.revision, fingerprint(root, untracked)]
  const paths = git && new Set([
    ...git.staged.map(file => file.path).filter(includes),
    ...git.unstaged.map(file => file.path).filter(includes),
    ...untracked,
  ])
  const applications = await appRuntime.memberApplications(context)
  const observed = applications.filter(application => {
    const cwd = memberPath(root, resolve(root, application.app.definition.cwd))
    return cwd !== undefined && includes(cwd)
  }).map(application => {
    try {
      const inspection = application.inspect()
      return { app: inspection.app, plan: inspection.planId, source: application.sourceRoot, snapshot: inspection.snapshot }
    } catch {
      // An unusable launch configuration must not prevent manual IDE testing.
      return { app: application.app, plan: null, source: application.sourceRoot }
    }
  })
  const candidates = applications.map(item => item.app)
  // A project-level configuration can have started directly in a nested repository.
  if (delivery && pathKey(root) === pathKey(context.originalRoot) && pathKey(root) !== pathKey(context.projectRoot)) {
    const parent = await appRuntime.list(context.projectRoot)
    if (!parent.ok) throw new Error(parent.error)
    candidates.push(...parent.apps)
  }
  const belongs = (app: ApplicationSummary): boolean => {
    const snapshot = app.run?.snapshot
    if (snapshot?.status !== 'known') return false
    const cwd = memberPath(root, snapshot.cwd)
    return cwd !== undefined && includes(cwd) && (!copy.repoRoot || snapshot.workcopy?.id === copy.id)
  }
  const running = candidates.filter(app => app.processState === 'running' && belongs(app))
  const services = running.flatMap(app => {
    if (!app.run || app.run.snapshot.status !== 'known') return []
    return [{
      appId: app.definition.id,
      runId: app.run.id,
      configRevision: app.run.snapshot.configRevision,
      readiness: app.readiness.state,
    }]
  })
  const environment = observed.map(({ app, plan, source }) => [
    source, plan,
    app.definition.id, app.definition.revision, app.processState, app.environmentCheck?.id,
    app.environmentCheck?.status, app.runEnvironmentCheck?.status, app.configChanged,
  ])
  const artifacts = new Set<string>()
  if (delivery) {
    const snapshots = [...observed.map(item => item.snapshot), ...running.map(app => app.run?.snapshot)]
    for (const snapshot of snapshots) {
      if (snapshot?.status !== 'known' || !snapshot.entry.artifact) continue
      const name = memberPath(root, snapshot.entry.artifact.path)
      if (!name || !includes(name)) throw new Error('启动产物不在当前仓库，请核对运行版本。')
      artifacts.add(name)
    }
  }
  const builds = []
  for (const file of artifacts) builds.push([file, await artifactDigest(root, file)])
  const inputs: unknown[] = [copy.revision, content, environment, builds]
  if (services.length && !context.integrationId) {
    const group = runtimeGroupStore(context.projectRoot, context.taskKey).history()
    const active = new Map(services.map(service => [taskRuntimeNodeId(key, service.appId), service.runId]))
    const routes = group.steps.filter(step => step.runId && active.get(step.id) === step.runId)
    if (routes.length) inputs.push(group.pinned, group.selected, routes)
  }
  await context.assertCurrent()
  const member = {
    key, branch: copy.branch?.replace(/^refs\/heads\//, '') ?? null, head: copy.head, services,
    changes: delivery?.state.localFiles.length ?? paths?.size ?? null,
    ...(delivery && { location: delivery.location, root, configurations: observed.map(({ app, plan }) => ({
      appId: app.definition.id, revision: app.definition.revision, available: plan !== null,
    })) }),
  }
  return { member, fingerprint: [member, ...inputs] }
}

async function inspectMembers(context: MemberContext): Promise<TaskVerificationSnapshot> {
  const { workspace } = context.session
  const children = workspace.isolation === 'direct' ? workspace.directMembers : workspace.childWorktrees
  const keys = ['.', ...(children ?? []).map(child => child.relPath)]
  const members: TaskVerificationSnapshot['members'] = []
  const inputs = []
  // Limit concurrent Git and application inspection on large composite projects.
  for (const key of keys) {
    const member = key === '.' ? context : await resolveTaskMember(context.session.id, key)
    const observed = await observeMember(member, key)
    members.push(observed.member)
    inputs.push(observed.fingerprint)
  }
  await context.assertCurrent()
  return {
    members,
    observedAt: new Date().toISOString(),
    revision: hash(JSON.stringify([context.taskKey, inputs])),
  }
}

export async function inspectVerification(sessionId: string): Promise<TaskVerificationSnapshot> {
  return inspectMembers(await resolveTaskMember(sessionId, '.'))
}

export async function inspectDeliveryVerification(
  sessionId: string, memberKey: string, location: Location,
  existing?: AdoptionSnapshot, integrationId?: string,
): Promise<TaskVerificationSnapshot> {
  const context = await resolveTaskMember(sessionId, memberKey, location, integrationId)
  const { root, copy, session } = context
  if (!copy.repoRoot || pathKey(copy.repoRoot) !== pathKey(root) || !copy.head || !copy.branch) {
    throw new Error('无法确认交付仓库的分支和提交，请核对目录。')
  }
  const children = session.workspace.directMembers ?? session.workspace.childWorktrees ?? []
  const exclude = memberKey === '.' ? children.map(child => child.relPath) : []
  // Reuse only the native plan's snapshot from this inspection. A new review reads a fresh tree.
  const state = existing ?? await snapshot(root, exclude)
  if (state.head !== copy.head || !state.branch || `refs/heads/${state.branch}` !== copy.branch) {
    throw new Error('交付仓库或分支已变化，请重新核对。')
  }
  await assertSnapshotRoot(root, state)
  const observed = await observeMember(context, memberKey, { location, state })
  return {
    members: [observed.member],
    observedAt: new Date().toISOString(),
    revision: hash(JSON.stringify([context.taskKey, observed.fingerprint])),
  }
}

export async function recordVerification(input: TaskVerificationRequest, current: () => boolean) {
  const context = await resolveTaskMember(input.sessionId, '.')
  const actual = await inspectMembers(context)
  if (input.revision !== actual.revision) {
    throw new Error('代码、运行实例或配置已变化，请刷新后重新验证。')
  }
  await context.assertCurrent()
  return getTaskExecutionOrchestrator().saveVerification(context.session, {
    ...actual,
    observedAt: input.observedAt,
    recordedAt: new Date().toISOString(),
    route: input.route,
    result: input.result,
    note: input.note,
  }, current)
}

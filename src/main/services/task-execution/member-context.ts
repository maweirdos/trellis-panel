import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isActiveTaskExecutionStatus, type TaskExecutionSession } from '../../../shared/task-execution-session'
import type { CodeDeliveryLocation } from '../../../shared/task-code-delivery'
import type { WorkcopyIdentity } from '../../../shared/workcopy-use'
import { checkedDirectory, directoryIdentity, hash, pathKey, readRegular } from '../private-conversations/files'
import { resolveWorkcopy, assertWorkcopyObservation } from '../workcopy-use'
import { assertPanelDirectories, capturePanelSource } from './panel-admission'
import { getTaskExecutionOrchestrator } from './orchestrator'
import { activeIntegrations, integrationIdentity } from './code-delivery-copies'

function childDirectory(parent: string, key: string, recorded: string): string {
  const directory = checkedDirectory(recorded)
  const part = relative(parent, directory)
  if (!part || isAbsolute(part) || part === '..' || part.startsWith(`..${sep}`) ||
    pathKey(resolve(parent, key)) !== pathKey(directory)) {
    throw new Error('子仓库已移动，请重新核对任务目录。')
  }
  return directory
}

export function memberDirectories(session: TaskExecutionSession, key: string) {
  const workspace = session.workspace
  const taskRoot = assertPanelDirectories(workspace)
  const projectRoot = checkedDirectory(workspace.repoRoot)
  if (key === '.') return { root: taskRoot, originalRoot: projectRoot, projectRoot, taskRoot }
  if (workspace.isolation === 'direct') {
    const members = workspace.directMembers?.filter(child => child.relPath === key)
    if (members?.length !== 1) throw new Error('当前任务未绑定此仓库，请重新选择。')
    const root = childDirectory(projectRoot, key, members[0].repoRoot)
    if (directoryIdentity(root) !== members[0].repoIdentity) throw new Error('子仓库目录已被替换，请重新选择。')
    return { root, originalRoot: root, projectRoot, taskRoot }
  }
  const matches = workspace.childWorktrees?.filter(child => child.relPath === key)
  if (matches?.length !== 1 || workspace.isolation !== 'worktree' || !workspace.worktreeIdentity) {
    throw new Error('当前任务未绑定此仓库，请重新选择。')
  }
  const [child] = matches
  const root = childDirectory(taskRoot, key, child.worktreePath)
  const originalRoot = childDirectory(projectRoot, key, child.repoRoot)
  return { root, originalRoot, projectRoot, taskRoot }
}

function assertLinkedDirectory(root: string, copy: WorkcopyIdentity): void {
  if (!copy.worktreeGitDir || !copy.gitCommonDir || pathKey(copy.canonicalRoot) !== pathKey(root)) {
    throw new Error('无法核实仓库根目录，请重新选择。')
  }
  const gitDirectory = checkedDirectory(copy.worktreeGitDir)
  // A submodule may keep its own Git directory in the parent's modules directory.
  if (pathKey(gitDirectory) === pathKey(checkedDirectory(copy.gitCommonDir))) return
  const backlink = readRegular(gitDirectory, 'gitdir', 32 * 1024).bytes.toString('utf8').trimEnd()
  if (pathKey(resolve(gitDirectory, backlink)) !== pathKey(join(root, '.git'))) {
    throw new Error('工作树已指向其他目录，请重新选择。')
  }
}

/** Resolve a recorded member, never a renderer-provided filesystem path. */
export async function resolveTaskMember(
  sessionId: string, memberKey: string, location: CodeDeliveryLocation = 'task', integrationId?: string,
) {
  if (!['task', 'original', 'integration'].includes(location) || (location === 'integration') !== Boolean(integrationId)) {
    throw new Error('请重新选择任务、原项目或集成目录。')
  }
  const orchestrator = getTaskExecutionOrchestrator()
  const result = await orchestrator.get(sessionId)
  if (!result.ok) throw new Error(result.error)
  const session = result.data
  if (isActiveTaskExecutionStatus(session.status) || session.stopIntent || session.botDelegation?.state === 'driving') {
    throw new Error('请等待本轮写入和工具调用结束。')
  }
  if (!session.workspace.repoIdentity || !session.sourceDigest ||
    (session.workspace.isolation === 'worktree' && !session.workspace.worktreeIdentity)) {
    throw new Error('旧会话缺少可信的工作目录记录，请重新核对项目。')
  }
  const isCurrent = () => orchestrator.isCurrentMemberSession(session)
  const source = await capturePanelSource(session, isCurrent, 'follow-up')
  const directories = memberDirectories(session, memberKey)
  const taskCopy = resolveWorkcopy(directories.root)
  if (memberKey !== '.' && (!taskCopy.repoRoot || pathKey(taskCopy.repoRoot) !== pathKey(directories.root))) {
    throw new Error('子仓库已变化，请重新核对仓库根目录。')
  }
  const isolated = session.workspace.isolation === 'worktree'
  const original = isolated ? resolveWorkcopy(directories.originalRoot) : taskCopy
  if (isolated && (taskCopy.repoRoot || original.repoRoot)) {
    if (!taskCopy.commonId || taskCopy.commonId !== original.commonId || taskCopy.id === original.id ||
      pathKey(taskCopy.canonicalRoot) !== pathKey(directories.root) ||
      pathKey(original.canonicalRoot) !== pathKey(directories.originalRoot)) {
      throw new Error('任务工作树与原仓库的关联已变化，请重新核对。')
    }
  }
  const integration = integrationId && activeIntegrations(session).find(row =>
    row.key === memberKey && row.status === 'succeeded' && row.integrationId === integrationId)?.integrationCopy
  if (location === 'integration' && (!integration || !integration.workcopyId || integration.id !== integrationId)) {
    throw new Error('集成目录已释放或尚未准备完成。')
  }
  const root = integration ? integration.root : location === 'original' ? directories.originalRoot : directories.root
  const copy = integration ? integrationIdentity(session.id, memberKey, integration, directories.root)
    : location === 'original' ? original : taskCopy
  const assertCurrent = async (): Promise<void> => {
    if (!source.isCurrent()) throw new Error('任务或工作区已变化，请重新打开。')
    const latest = memberDirectories(session, memberKey)
    assertWorkcopyObservation(resolveWorkcopy(latest.root), taskCopy)
    if (integration) assertWorkcopyObservation(integrationIdentity(session.id, memberKey, integration, latest.root), copy)
    if (location === 'original') {
      if (isolated) assertWorkcopyObservation(resolveWorkcopy(latest.originalRoot), original)
      if (original.repoRoot) {
        assertLinkedDirectory(latest.originalRoot, original)
        if (isolated) assertLinkedDirectory(latest.root, taskCopy)
      } else if ((isolated && session.workspace.baseBranch !== 'multi-repo') || session.delivery?.baseSha) {
        throw new Error('原项目的 Git 绑定已失效，请重新选择。')
      }
    }
  }
  await assertCurrent()
  const taskKey = hash(JSON.stringify(['panel', session.workspaceKey, session.spaceId,
    session.taskId, session.taskCreatedAt, session.id, session.sourceDigest]))
  return { ...directories, root, taskKey, assertCurrent, session, copy, integrationId: integration ? integration.id : undefined }
}

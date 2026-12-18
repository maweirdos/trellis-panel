import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, rmdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { hostPaths } from '@main/platform/host-env'
import { runGit } from '@main/services/git-workspace/lib/git'
import { directoryIdentity, pathKey } from '@main/services/private-conversations/files'
import { acquireWorkcopyUse, assertWorkcopyUse, inspectWorkcopyUse, releaseWorkcopyUse } from '@main/services/workcopy-use/client'
import { resolveWorkcopy } from '@main/services/workcopy-use/identity'
import type { CodeDeliveryIntegrationCopy, CodeDeliveryRecord } from '@shared/task-code-delivery'
import { withTreeChanges } from './adoption-guard'
import { snapshot } from './adoption-snapshot'
import { assertIntegrationPath, integrationIdentity, integrationPaths } from './code-delivery-copies'
import { commitTree, contains } from './code-delivery-git'
import type { DeliveryPlan } from './code-delivery-plan'
import { adoptionGit, removeManagedMember } from './worktree-manager'

type Copy = CodeDeliveryIntegrationCopy
const envExtra = { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' }

export async function localTarget(root: string, branch: string): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`
  await runGit(root, ['check-ref-format', ref])
  const result = await runGit(root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', ref])
  const entry = result.stdout.split(/\r?\n/).find(line => line.startsWith(`${ref}\0`))
  if (!entry && !result.stderr) return
  const [, head, symbolic] = entry?.split('\0') ?? []
  if (!head || symbolic || result.stderr) throw new Error('目标分支引用异常，请在 IDE 中核对。')
  return head
}

/** Keep application readers on the task/original tree running while adding a sibling. */
async function withRefs<T>(root: string, guard: () => void, operation: (check: () => Promise<void>) => Promise<T>): Promise<T> {
  const generation = randomUUID()
  guard()
  const lease = await acquireWorkcopyUse(root, {
    kind: 'git-mutation', expected: resolveWorkcopy(root),
    owner: { kind: 'git', id: generation, generation, label: '集成分支操作' },
  })
  try {
    return await operation(async () => {
      await assertWorkcopyUse(root, lease)
      guard()
    })
  } finally {
    await releaseWorkcopyUse(root, lease, 'settled')
  }
}

async function checkCheckout(root: string, start: string): Promise<void> {
  const entries = (await runGit(root, ['ls-tree', '-r', '-z', start])).stdout.split('\0').filter(Boolean)
  if (entries.some(line => !/^100(?:644|755) blob /.test(line) || line.includes('\uFFFD'))) {
    throw new Error('目标包含链接、子模块或无法核对的路径，请在 IDE 中准备。')
  }
  if (!entries.length) return
  const paths = entries.map(line => line.slice(line.indexOf('\t') + 1))
  const attributes = await runGit(root, ['check-attr', `--source=${start}`, '-z', '--stdin', 'filter'], {
    input: paths.join('\0') + '\0',
  })
  const values = attributes.stdout.split('\0')
  if (values.length !== 3 * paths.length + 1 || paths.some((path, index) =>
    values[index * 3] !== path || !['unspecified', 'unset'].includes(values[index * 3 + 2]))) {
    throw new Error('目标使用内容过滤器，请在 IDE 中核对。')
  }
}

export async function prepareIntegration(
  sessionId: string, plan: DeliveryPlan, guard: () => void, reserve: (item: Copy) => void,
): Promise<Partial<CodeDeliveryRecord>> {
  const { task, member, target, targetTip } = plan
  if (!targetTip) throw new Error('缺少目标分支起点。')
  await checkCheckout(task.root, targetTip)
  return withRefs(task.root, guard, async check => {
    const taskCopy = resolveWorkcopy(task.root)
    if (!taskCopy.commonId || taskCopy.head !== task.state.head) throw new Error('任务目录已变化。')
    const id = randomUUID()
    await check()
    mkdirSync(hostPaths().worktrees, { recursive: true })
    const paths = integrationPaths(sessionId, member.key, id)
    mkdirSync(paths.root, { mode: 0o700 })
    const item: Copy = {
      ...paths, id, target, start: targetTip, commonId: taskCopy.commonId, directoryIdentity: directoryIdentity(paths.root),
    }
    // Persist the exclusive directory identity before Git can create a branch or materialize files.
    reserve(item)
    await check()
    assertIntegrationPath(sessionId, member.key, item)
    if (directoryIdentity(item.root) !== item.directoryIdentity) throw new Error('集成目录已变化。')
    await adoptionGit.text(['update-ref', '--create-reflog', '--no-deref', '-m', `crux integration ${item.id}`,
      `refs/heads/${item.branch}`, targetTip, ''], { cwd: task.root, envExtra })
    await check()
    if (directoryIdentity(item.root) !== item.directoryIdentity) throw new Error('集成目录已变化。')
    await adoptionGit.text(['worktree', 'add', item.root, item.branch],
      { cwd: task.root, envExtra })
    await check()
    return prepared(sessionId, plan, item)
  })
}

async function prepared(sessionId: string, plan: DeliveryPlan, item: Copy): Promise<Partial<CodeDeliveryRecord>> {
  const copy = integrationIdentity(sessionId, plan.member.key, item, plan.task.root)
  const actual = await snapshot(item.root, [])
  if (copy.head !== item.start || actual.head !== item.start || actual.localFiles.length ||
      actual.tree !== await commitTree(item.root, item.start)) throw new Error('集成目录的检出结果待核对。')
  return { integrationCopy: { ...item, workcopyId: copy.id }, head: item.start, tree: actual.tree }
}

async function assertOwnedBranch(root: string, item: Copy): Promise<void> {
  const ref = `refs/heads/${item.branch}`
  const history = await runGit(root, ['reflog', 'show', '--format=%H%x00%gs', ref])
  const entries = history.stdout.trimEnd().split(/\r?\n/)
  if (entries.at(-1) !== `${item.start}\0crux integration ${item.id}`) {
    throw new Error('临时分支的创建记录已变化，已保留现场。')
  }
  // A reset can leave a local commit reachable only through this branch's reflog.
  const heads = entries.map(entry => entry.split('\0')[0])
  if (heads.length > 1) {
    const lost = await runGit(root, ['rev-list', '--max-count=1', '--stdin'], {
      input: [...heads.slice(1), `^${heads[0]}`, ''].join('\n'),
    })
    if (lost.stdout.trim()) throw new Error('临时分支历史中仍有未合入的本地提交，请先在 IDE 中核对。')
  }
}

async function checkContents(root: string): Promise<void> {
  const [status, entries] = await Promise.all([
    runGit(root, ['status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=all', '--ignore-submodules=none']),
    runGit(root, ['ls-files', '-v', '-z']),
  ])
  if (status.stdout || entries.stdout.split('\0').some(entry => entry && !entry.startsWith('H '))) {
    throw new Error('集成目录有本地修改、忽略文件或跳过检查的文件，请先手工保留。')
  }
}

export async function checkRelease(plan: DeliveryPlan): Promise<void> {
  const { destination, targetTip, copy } = plan
  if (!copy) throw new Error('缺少集成目录身份。')
  if (destination.state.localFiles.length || !destination.git.clean) throw new Error('请先保存集成目录的修改。')
  if (!targetTip || !await contains(destination.root, targetTip, destination.state.head)) {
    throw new Error('集成目录仍有未合入目标的提交，请交付后重新同步。')
  }
  if ((await inspectWorkcopyUse(destination.root)).uses.length) throw new Error('集成目录仍有运行占用。')
  await Promise.all([checkContents(destination.root), assertOwnedBranch(destination.root, copy)])
}

async function checkUnlinked(root: string, item: Copy): Promise<void> {
  const entries = (await runGit(root, ['worktree', 'list', '--porcelain', '-z'])).stdout.split('\0')
  if (lstatSync(item.root, { throwIfNoEntry: false }) || entries.some(line =>
    line === `branch refs/heads/${item.branch}` ||
    line.startsWith('worktree ') && pathKey(resolve(line.slice(9))) === pathKey(item.root))) {
    throw new Error('集成目录或临时分支仍在使用，请核对 Git 工作树登记。')
  }
}

async function releaseRef(sessionId: string, plan: DeliveryPlan, item: Copy, head: string, guard: () => void): Promise<void> {
  const { root } = plan.task
  await withRefs(root, guard, async check => {
    assertIntegrationPath(sessionId, plan.member.key, item)
    await checkUnlinked(root, item)
    const current = await localTarget(root, item.branch)
    if (!current) return
    const ref = `refs/heads/${item.branch}`
    await assertOwnedBranch(root, item)
    if (current !== head || resolveWorkcopy(root).commonId !== item.commonId) {
      throw new Error('临时分支或仓库已变化，已保留引用。')
    }
    await check()
    await adoptionGit.text(['update-ref', '--no-deref', '-d', ref, head], { cwd: root, envExtra })
  })
}

export async function releaseIntegration(sessionId: string, plan: DeliveryPlan, guard: () => void): Promise<void> {
  const item = plan.copy
  if (!item?.workcopyId) throw new Error('缺少集成目录身份。')
  const expected = plan.destination.state
  await checkRelease(plan)
  await withTreeChanges([item.root], guard, async check => {
    await removeManagedMember(plan.task.root, item.root, true, async () => {
      await check()
      const current = await snapshot(item.root, [])
      if (current.revision !== expected.revision) throw new Error('回收前集成内容已变化。')
      await Promise.all([checkContents(item.root), assertOwnedBranch(item.root, item)])
      if (!plan.remoteId && await localTarget(plan.task.root, plan.target) !== plan.targetTip) {
        throw new Error('回收前本地目标分支已变化。')
      }
      await check()
      const actual = integrationIdentity(sessionId, plan.member.key, item, plan.task.root)
      if (actual.head !== expected.head) throw new Error('临时分支已变化。')
      guard()
    })
  })
  await releaseRef(sessionId, plan, item, expected.head, guard)
}

export async function reconcileIntegration(
  sessionId: string, plan: DeliveryPlan, previous: CodeDeliveryRecord, guard: () => void,
): Promise<Partial<CodeDeliveryRecord>> {
  const item = previous.integrationCopy ?? plan.copy
  if (!item || item.id !== previous.integrationId) throw new Error('无法确认原集成目录。')
  assertIntegrationPath(sessionId, previous.key, item)
  const exists = lstatSync(item.root, { throwIfNoEntry: false })
  if (previous.action === 'prepare') {
    if (exists && directoryIdentity(item.root) === item.directoryIdentity && readdirSync(item.root).length) {
      return prepared(sessionId, plan, item)
    }
    if (exists) {
      guard()
      if (directoryIdentity(item.root) !== item.directoryIdentity) throw new Error('集成目录已被替换。')
      rmdirSync(item.root)
    }
    await releaseRef(sessionId, plan, item, item.start, guard)
    return { status: 'failed', problem: '集成目录未创建，请重新准备。' }
  }
  if (exists) {
    integrationIdentity(sessionId, previous.key, item, plan.task.root)
    return { status: 'failed', problem: '集成目录仍在，请核对内容后重新回收。' }
  }
  if (!previous.before) throw new Error('缺少回收时的分支记录。')
  await releaseRef(sessionId, plan, item, previous.before, guard)
  return {}
}

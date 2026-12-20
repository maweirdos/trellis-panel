import { runGit } from '@main/services/git-workspace/lib/git'
import type { CodeDeliveryRecord } from '@shared/task-code-delivery'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { withTreeChanges } from './adoption-guard'
import { changedFiles, changedFilesIgnoreEol, checkedPatch, mergedTree, snapshot, writePatch } from './adoption-snapshot'
import { deliveryRecords, integrationIdentity } from './code-delivery-copies'
import { commitTree, contains, deliveryEffect } from './code-delivery-git'
import type { DeliveryPlan } from './code-delivery-plan'

async function candidatesFor(session: TaskExecutionSession, plan: DeliveryPlan) {
  const { task, member, base } = plan
  const { root } = task
  // A direct session starts at a tree. Only its own reviewed commit receipts identify the source.
  const direct = session.workspace.isolation === 'direct'
  const approved = deliveryRecords(session).filter(row => row.key === member.key && row.status === 'succeeded' &&
    row.action === 'commit' && row.location === 'original' && row.head && row.before)
  const start = direct ? approved[0]?.before : base
  if (!start) return []
  const history = await runGit(root, ['log', '--first-parent', '--format=%H%x00%P%x00%s', '-101', `${start}..${task.state.head}`])
  const entries = history.stdout.trimEnd().split(/\r?\n/).filter(Boolean).reverse().map(line => {
    const [head, parent, subject] = line.split('\0')
    return { head, parent, subject: subject.slice(0, 240) }
  })
  if (entries.length > 100 || entries.some((entry, index) => entry.parent.split(' ')[0] !== (entries[index - 1]?.head ?? start))) {
    throw new Error('任务历史超过范围或起点已变化，请在 IDE 中核对修复提交。')
  }
  return entries.filter(item => !item.parent.includes(' ') && (!direct || approved.some(row => row.head === item.head)))
}

/** The source is the task's own first-parent history, never an arbitrary local object. */
export async function planFixes(session: TaskExecutionSession, plan: DeliveryPlan): Promise<void> {
  const { task, member, copy, destination } = plan
  const { root } = task
  const candidates = await candidatesFor(session, plan)
  const applied = new Set<string>()
  for (const row of member.records) {
    if (row.target !== plan.target || row.action !== 'commit' || row.status !== 'succeeded' || !row.head || !row.fixCommits?.length) continue
    const tip = copy ? destination.state.head : plan.targetTip
    if (tip && await contains(root, tip, row.head) &&
        await deliveryEffect(root, { ...row, deltaBase: row.before }, tip, plan.exclude) === 'present') {
      for (const head of row.fixCommits) applied.add(head)
    }
  }
  member.fixCommits = candidates.map(({ head, subject }) => ({ head, subject, applied: applied.has(head) }))
  const selected = member.choice.fixCommits ?? []
  const ordered = candidates.filter(entry => selected.includes(entry.head))
  if (ordered.length !== selected.length) throw new Error('所选提交重复、属于其他分支或已超出任务范围。')
  const remaining = ordered.filter(item => !applied.has(item.head))
  member.choice.fixCommits = remaining.map(entry => entry.head)
  const lastPatch = member.records.findLast(row => row.integrationId === copy?.id && row.status === 'succeeded' &&
    row.action === 'integrate' && row.fixCommits?.length && row.before === destination.state.head)
  if (copy && destination.state.localFiles.length) {
    if (lastPatch && lastPatch.tree === destination.state.tree) {
      plan.picks = lastPatch.fixCommits
      member.choice.fixCommits = lastPatch.fixCommits
    } else if (remaining.length) {
      const allowed = new Set<string>()
      for (const item of remaining) {
        for (const path of await changedFiles(root, item.parent, item.head, plan.exclude)) allowed.add(path)
      }
      // A manual IDE resolution must cover the selected files and be explicitly reviewed.
      if (destination.state.localFiles.length === allowed.size && destination.state.localFiles.every(path => allowed.has(path))) {
        plan.picks = member.choice.fixCommits
      } else member.problem = '本地修改与所选移植范围不同，请在 IDE 中拆分或先取消选择。'
    }
    return
  }
  if (!remaining.length) {
    if (!applied.size && !member.problem) member.problem = '请选择要移植的任务提交。'
    return
  }
  if (member.problem || copy && member.incoming) return
  const start = copy ? destination.state.tree : plan.targetTip ?? plan.base
  let tree = start
  for (const entry of remaining) {
    try {
      tree = await mergedTree(root, entry.parent, entry.head, tree, plan.exclude)
    } catch {
      plan.pickConflict = true
      member.problem = `移植 ${entry.head.slice(0, 12)} 有冲突或缺少前置修改，请核对依赖，或在集成目录用 IDE 解决后返回审阅提交。`
      return
    }
  }
  if (tree === await commitTree(root, start)) {
    member.problem = '所选修复没有新增差异，请核对目标版本已包含的修改。'
    return
  }
  plan.tree = tree
  plan.picks = member.choice.fixCommits
}

/** Apply only the reviewed net delta. Commit is a separate native review with hooks and signing. */
export async function applyFixes(sessionId: string, plan: DeliveryPlan, guard: () => void): Promise<void> {
  const { copy, task, destination, member, tree } = plan
  if (!copy || !plan.picks?.length) throw new Error('请重新选择修复和集成目录。')
  const { root, state } = destination
  await withTreeChanges([root], guard, async check => {
    const patch = await checkedPatch(root, state.head, tree, plan.exclude)
    const [actual, source] = await Promise.all([snapshot(root, []), snapshot(task.root, plan.exclude)])
    if (actual.revision !== state.revision || source.revision !== task.state.revision) throw new Error('移植范围已变化。')
    await check()
    integrationIdentity(sessionId, member.key, copy, task.root)
    guard()
    await writePatch(root, patch)
    const result = await snapshot(root, [])
    let treeMatched = result.tree === tree
    if (!treeMatched) {
      const [eolDiff, expectedFiles, touchedFiles] = await Promise.all([
        changedFilesIgnoreEol(root, tree, result.tree, plan.exclude),
        changedFiles(root, state.head, tree, plan.exclude),
        changedFiles(root, state.tree, result.tree, plan.exclude),
      ])
      const expectedSet = new Set(expectedFiles)
      treeMatched = eolDiff.length === 0 && touchedFiles.every(file => expectedSet.has(file))
    }
    if (result.head !== state.head || !treeMatched || result.index !== state.index) {
      throw new Error('移植后的文件与预览有差异，请在集成目录核对。')
    }
    await check()
  })
}

/** An IDE conflict resolution is eligible only for the exact pair of reviewed parents. */
export async function reviewExternalMerge(plan: DeliveryPlan): Promise<void> {
  const { copy, destination, task, member, targetTip } = plan
  if (!copy || !targetTip) return
  const previous = member.records.findLast(row => row.integrationId === copy.id && row.status === 'succeeded' &&
    (row.action === 'prepare' || row.action === 'commit' || row.action === 'integrate'))
  const head = destination.state.head
  if (!previous?.head || previous.head === head) return
  const result = await runGit(destination.root, ['rev-list', '-1', '--parents', head])
  const [, first, second, extra] = result.stdout.trim().split(' ')
  if (first === previous.head && !extra && (second === targetTip ||
      !plan.additional && !member.choice.fixCommits?.length && second === task.state.head && await contains(task.root, second, plan.base))) {
    plan.externalCommit = head
  }
}

export async function reconcilePatch(plan: DeliveryPlan, record: CodeDeliveryRecord): Promise<Partial<CodeDeliveryRecord>> {
  const { destination } = plan
  const { state } = destination
  if (state.head === record.before && state.tree === record.tree) return { head: state.head }
  if (state.head === record.before && state.tree === await commitTree(destination.root, state.head)) {
    return { status: 'failed', problem: '移植未写入，请重新审阅。' }
  }
  return { status: 'unknown', problem: '移植内容已变化，请在 IDE 中核对原始差异。' }
}

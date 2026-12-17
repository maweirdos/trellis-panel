import type { CodeDeliveryRecord } from '../../../shared/task-code-delivery'
import type { TaskExecutionSession } from '../../../shared/task-execution-session'
import { readRemoteHead } from '../git-workspace'
import { deliveryChoices, deliveryRecords } from './code-delivery-copies'
import { contains, deliveryEffect, remoteIdentity } from './code-delivery-git'
import { inspectPlan, type DeliveryPlan } from './code-delivery-plan'

// Both sides of the native confirmation use the same plan. A new attempt gets a new plan.
const reviewedPeers = new WeakMap<DeliveryPlan, Map<string, string>>()

function hasChanges(plan: DeliveryPlan): boolean {
  const { member, source, destination } = plan
  if (member.needsSource || member.availablePaths.length || member.integration === 'pick' || member.integration === 'merge') return true
  // Isolated tasks start from a commit, direct tasks from a working tree.
  if (source.state.head === plan.base || source.state.tree === plan.base) return false
  if (member.outgoing) return true
  // An update preview can consist entirely of incoming changes from colleagues.
  if (member.integration === 'update' && source === destination) return false
  return member.files.length > 0
}

async function checkRemote(plan: DeliveryPlan, guard: () => void): Promise<void> {
  const { member, target, branch, destination, remoteId, pushHead } = plan
  const remote = member.choice.remote
  if (!remote || !remoteId || !member.remoteHead || pushHead === undefined) {
    throw new Error('请先同步交付远端。')
  }
  guard()
  const targetHead = await readRemoteHead(destination.root, remote, target)
  guard()
  if (targetHead !== member.remoteHead) throw new Error('远端目标已变化，请重新同步。')
  const actual = branch === target ? targetHead : await readRemoteHead(destination.root, remote, branch)
  guard()
  if (actual !== pushHead || await remoteIdentity(destination.root, remote) !== remoteId) {
    throw new Error('推送分支或远端地址已变化，请重新同步。')
  }
}

async function received(plan: DeliveryPlan, push: CodeDeliveryRecord | undefined): Promise<boolean> {
  const { member, destination, branch, target, pushHead } = plan
  if (!push?.head || push.remoteIdentity !== plan.remoteId || push.branch !== branch || push.integrationId !== plan.copy?.id ||
      push.target !== target || push.mode !== member.choice.mode) return false
  if (member.head !== push.head && (member.outgoing || member.head !== member.remoteHead)) return false
  // Review branches may disappear after the platform merges them.
  if (member.remoteHead && await contains(destination.root, member.remoteHead, push.head)) {
    return member.effect === 'present'
  }
  return pushHead === push.head
}

async function checkReleased(plan: DeliveryPlan, push: CodeDeliveryRecord, guard: () => void) {
  const { root } = plan.task
  if (!push.head || !push.remote || !push.remoteIdentity || push.target !== plan.target ||
      await remoteIdentity(root, push.remote) !== push.remoteIdentity) {
    throw new Error('集成目录回收后，原推送目标已变化，请核对交付记录。')
  }
  guard()
  const tip = await readRemoteHead(root, push.remote, push.target)
  guard()
  if (!tip || await remoteIdentity(root, push.remote) !== push.remoteIdentity ||
      !await contains(root, tip, push.head) || await deliveryEffect(root, push, tip, plan.exclude) !== 'present') {
    throw new Error('请重新同步目标并核对已回收的集成结果。')
  }
  return tip
}

/** Recheck peers only. The selected repository has its own native review and push guards. */
export async function preflightBatch(
  session: TaskExecutionSession, selected: DeliveryPlan, guard: () => void,
): Promise<string[]> {
  guard()
  const selectedKey = selected.member.key
  const versionId = selected.member.versionId
  const choices = deliveryChoices(session, versionId)
  const records = deliveryRecords(session, versionId).filter(row => row.turnId === session.turnDelivery?.commandId && row.mode !== 'local')
  const pushes = records.filter(row => row.action === 'push' && row.status === 'succeeded')
  const savedOrder = pushes.findLast(row => row.batch?.length)?.batch
  const order = new Set(savedOrder ?? [selectedKey])
  for (const row of records) order.add(row.key)
  order.add(selectedKey)

  const batch: string[] = []
  const revisions = new Map<string, string>()
  for (const key of order) {
    if (key === selectedKey) {
      batch.push(key)
      continue
    }
    const history = records.filter(row => row.key === key)
    const push = pushes.findLast(row => row.key === key)
    const choice = choices && Object.hasOwn(choices, key) ? choices[key] : undefined
    if (history.some(row => row.action === 'push' && (row.status === 'unknown' || row.status === 'pending'))) {
      throw new Error(`${key} 的推送结果待核对，请先核对上次操作。`)
    }
    const sync = history.findLast(row => row.action === 'sync' && row.mode === choice?.mode &&
      Boolean(row.isolated) === Boolean(choice?.isolated))
    if (!push && !sync) continue
    const route = choice && choice.mode !== 'local' ? choice : push && {
      mode: push.mode, remote: push.remote,
      ...(push.location === 'integration' ? { isolated: true, fixCommits: push.fixCommits } : { location: push.location }),
    }
    if (!route) continue
    guard()
    try {
      const plan = await inspectPlan(session, key, route, versionId)
      guard()
      if (!push && !hasChanges(plan)) continue
      const { member } = plan
      if (member.actions.includes('reconcile') || member.needsSource || member.availablePaths.length) {
        throw new Error(member.problem ?? '请先核对未完成操作和本地修改。')
      }
      if (push?.integrationId && !plan.copy && member.records.some(row =>
        row.action === 'release' && row.integrationId === push.integrationId && row.status === 'succeeded')) {
        const tip = await checkReleased(plan, push, guard)
        revisions.set(key, `${member.revision}:${tip}`)
        batch.push(key)
        continue
      }
      if (plan.destination.state.branch !== (plan.copy?.branch ?? plan.branch)) {
        throw new Error('交付分支已变化，请重新核对。')
      }
      const accepted = await received(plan, push)
      if (!accepted) {
        if (sync?.status !== 'succeeded' || sync.remoteIdentity !== plan.remoteId || sync.target !== plan.target || sync.branch !== plan.branch ||
            !member.verified || !member.actions.includes('push')) {
          throw new Error(member.problem ?? '请先同步、核对改动并完成验证。')
        }
        if (!batch.includes(selectedKey)) throw new Error('请按本轮交付顺序先推送此仓库。')
      }
      await checkRemote(plan, guard)
      revisions.set(key, member.revision)
      batch.push(key)
    } catch (error) {
      guard()
      throw new Error(`${key}：${error instanceof Error ? error.message : '无法核对本轮交付状态。'}`, { cause: error })
    }
  }
  guard()
  const reviewed = reviewedPeers.get(selected)
  if (reviewed && (reviewed.size !== revisions.size || [...reviewed].some(([key, value]) => revisions.get(key) !== value))) {
    throw new Error('确认期间其他仓库的交付范围或内容已变化，请重新审阅。')
  }
  reviewedPeers.set(selected, revisions)
  return batch
}

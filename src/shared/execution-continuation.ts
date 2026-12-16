import { taskInputCanonical } from './team-canonical'
import { executionArtifactDigestText, type ExecutionHandoffCheckpoint } from './team-execution-artifacts'
import { sameTeamTaskRef, teamTaskIdentity, type ExecutionContinuation, type TeamExecutionRecord, type TeamTaskRef } from './team-task-execution'

type Digest = (text: string) => string

/** A stopped attempt links the run history, but only a finalized ancestor supplies code. */
export async function collaborationHandoff(task: TeamTaskRef, epoch: string, generation: number,
  predecessorId: string, history: (id: string) => Promise<TeamExecutionRecord>) {
  let previous: TeamExecutionRecord | undefined
  let id = predecessorId
  let upperBound = generation
  for (;;) {
    const record = await history(id)
    if (record.executionId !== id || record.epoch !== epoch || !sameTeamTaskRef(record.task, task) ||
      record.authority === 'active' || record.generation >= upperBound || !previous && record.generation + 1 !== generation) {
      throw new Error('原执行仍占用任务，或交接记录的任务和代次不一致。')
    }
    previous ??= record
    if (record.finalization?.outcome === 'completed' && record.finalization.outputs.length) {
      return { previous, delivery: record }
    }
    if (!record.predecessorExecutionId) return { previous, delivery: undefined }
    id = record.predecessorExecutionId
    upperBound = record.generation
  }
}

export type CollaborationHandoff = Awaited<ReturnType<typeof collaborationHandoff>>

export function collaborationExecutionHead(generation: number, deviceId: string, handoff?: CollaborationHandoff) {
  return {
    generation, deviceId, executionId: handoff?.previous.executionId ?? null,
    deliveryId: handoff?.delivery?.executionId ?? null,
    checkpointDigest: handoff?.delivery?.finalization?.checkpoint?.digest ?? null,
  }
}

/** Check immutable provenance before either the service or a receiving device uses a checkpoint. */
export function verifiedExecutionCheckpoint(record: TeamExecutionRecord, digest: Digest): ExecutionHandoffCheckpoint {
  const final = record.finalization
  if (final?.outcome !== 'completed' || !final.manifest || !final.checkpoint) {
    throw new Error('请在原设备保存交付清单、代码版本和剩余工作。')
  }
  const manifest = record.deliveries?.find(item => item.versionId === final.manifest?.versionId)
  const checkpoint = record.checkpoints?.find(item => item.versionId === final.checkpoint?.versionId)
  const matches = (item: ExecutionHandoffCheckpoint | NonNullable<typeof manifest>): boolean =>
    item.taskIdentity === teamTaskIdentity(record.task) && item.executionId === record.executionId &&
    item.generation === record.generation && item.nodeId === record.nodeId && item.attempt === record.attempt &&
    digest(executionArtifactDigestText(item)) === item.digest
  if (!manifest || !matches(manifest) || manifest.digest !== final.manifest.digest ||
    taskInputCanonical(manifest.entries.map(item => item.ref)) !== taskInputCanonical(final.outputs)) {
    throw new Error('原交付清单与已确认的成果版本不一致，请在原设备核对。')
  }
  if (!checkpoint || !matches(checkpoint) || checkpoint.digest !== final.checkpoint.digest ||
    taskInputCanonical(checkpoint.manifest) !== taskInputCanonical(final.manifest)) {
    throw new Error('原代码检查点与交付清单不一致，请核对原执行。')
  }
  const { source, observation } = checkpoint
  if (source.kind === 'none' ? observation !== null : !record.deviceId || observation?.sourceDigest !== digest(taskInputCanonical(source))) {
    throw new Error('原交付缺少匹配的设备代码核验记录。')
  }
  const files = source.kind === 'selected-files' ? source.files : source.kind === 'git-patch' ? [source.patch] : []
  if (new Set(files.map(file => file.versionId)).size !== files.length ||
    files.some(file => !manifest.entries.some(entry => taskInputCanonical(entry.ref) === taskInputCanonical(file)))) {
    throw new Error('所选代码版本重复或不属于本次交付。')
  }
  if (source.kind === 'selected-files' && source.targetPaths && (Object.keys(source.targetPaths).length !== files.length ||
    files.some(file => !source.targetPaths?.[file.versionId]))) throw new Error('交付文件和工程相对路径未能逐项对应。')
  return checkpoint
}

export function checkContinuationSource(previous: TeamExecutionRecord, selection: ExecutionContinuation, deviceId: string,
  digest: Digest): ExecutionHandoffCheckpoint | null {
  if (previous.executionId !== selection.executionId || previous.generation !== selection.generation ||
    previous.deviceId !== selection.deviceId || previous.ownership !== 'product-managed' ||
    taskInputCanonical(previous.finalization?.manifest ?? null) !== taskInputCanonical(selection.manifest) ||
    taskInputCanonical(previous.finalization?.checkpoint ?? null) !== taskInputCanonical(selection.checkpoint)) {
    throw new Error('原设备、执行代次或交付版本已变化，请回到任务核对。')
  }
  if (selection.mode === 'revision' && !previous.collaboration) {
    if (deviceId !== previous.deviceId || previous.authority !== 'revoked' ||
      !['inputs-changed', 'task-basis-changed'].includes(previous.revocationReason ?? '')) {
      throw new Error('需求变更需先核对本机原执行已撤权。')
    }
    // A revision may retain local edits without adopting any old result.
    return null
  }
  if (selection.mode === 'revision') {
    if (previous.deviceId !== deviceId || previous.authority !== 'released' ||
      previous.inputBundle?.bundleId === selection.inputBundle.bundleId) {
      throw new Error('请先核对原协作已交付并释放执行权，再按新采用的流程继续。')
    }
  } else if (previous.deviceId === deviceId) {
    throw new Error('请选择另一台已授权的设备接续原交付。')
  }
  if (previous.nativeState !== 'completed') {
    throw new Error('请先在原设备确认运行结束并保存交接。')
  }
  const checkpoint = verifiedExecutionCheckpoint(previous, digest)
  if (checkpoint.source.kind === 'none') throw new Error('请在原设备补齐提交、补丁或选定的代码文件。')
  if (checkpoint.source.kind === 'selected-files' && !checkpoint.source.targetPaths) {
    throw new Error('原交付缺少工程相对路径。请在原设备保存可接续的工程文件或 Git 版本。')
  }
  return checkpoint
}

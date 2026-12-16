import { createHash } from 'node:crypto'
import { fixedPostInput } from '../../../shared/crux'
import { checkContinuationSource, verifiedExecutionCheckpoint } from '../../../shared/execution-continuation'
import type { NativeTaskExecutionResult, NativeTaskStart } from '../../../shared/native-task-execution'
import type { ProductTaskResults, ProductTaskView } from '../../../shared/product-task-entry'
import { taskInputCanonical } from '../../../shared/team-canonical'
import type { ExecutionArtifactRef, ExecutionHandoffCheckpoint } from '../../../shared/team-execution-artifacts'
import { sameTeamTaskRef, type ExecutionContinuation, type TeamExecutionRecord, type TeamExecutionView } from '../../../shared/team-task-execution'
import type { WorkcopyObservation } from '../../../shared/workcopy-use'
import { isPackagedApp } from '../../platform/host-env'
import { profilePaths } from '../../platform/storage-paths'
import { verifyHandoffSource } from '../crux/task-outputs/handoff-source'
import { cruxWorkProjectIdentity } from '../crux/work-project'
import type { ProductTaskEntryPorts, ProductTaskSource } from '../product-task-entry'

type Continuation = NonNullable<ProductTaskView['continuation']>
type OriginalEntry = {
  executionId: string | null
  source: ProductTaskSource
  root: string
  directoryIdentity: string
  workcopy: WorkcopyObservation
  start: NativeTaskStart | null
  native: NativeTaskExecutionResult | null
}
const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const same = (left: unknown, right: unknown) => taskInputCanonical(left) === taskInputCanonical(right)
const taskOf = (s: ProductTaskSource) => s.context.snapshot.snapshot.tasks.find(task =>
  task.id === s.context.inputs.taskId && task.spaceId === s.context.inputs.spaceId && task.createdAt === s.context.inputs.taskCreatedAt)
const deviceLabel = (name: string | undefined, id: string | null) => name ?? (id ? `设备 ${id.slice(-6)}` : '原客户端')

function revisionFilePaths(record: TeamExecutionRecord, checkpoint: ExecutionHandoffCheckpoint, local?: OriginalEntry) {
  if (checkpoint.source.kind !== 'selected-files' || !local?.start || !local.native?.cleanupConfirmed) return
  const manifest = record.deliveries?.find(item => item.versionId === checkpoint.manifest.versionId)
  const paths: Record<string, string> = {}
  for (const ref of checkpoint.source.files) {
    const entry = manifest?.entries.find(item => same(item.ref, ref))
    const file = local.start.outputs.find(item => item.outputId === entry?.outputId)
    if (ref.executionId !== local.executionId || !entry || entry.carriedFrom || file?.source.kind !== 'file' ||
      !local.native.outputs.some(output => output.outputId === entry.outputId && output.bodyDigest === ref.bodyDigest)) return
    paths[ref.versionId] = file.source.relativePath
  }
  if (checkpoint.source.targetPaths && !same(checkpoint.source.targetPaths, paths)) return
  return paths
}

function changeSummary(previous: ProductTaskSource | undefined, current: ProductTaskSource): string[] {
  const requirement = (source: ProductTaskSource) => {
    const task = taskOf(source)
    return source.context.inputs.current?.requirement?.brief ?? (task && fixedPostInput(task)) ?? task
  }
  const before = previous && requirement(previous)
  const after = requirement(current)
  const old = before?.acceptanceCriteria ?? []
  const next = after?.acceptanceCriteria ?? []
  const changes = [
    ...next.filter(item => !old.includes(item)).map(item => `${before ? '新增' : '复查'}　${item}`),
    ...old.filter(item => !next.includes(item)).map(item => `已移除　${item}`),
  ]
  if (before && after && before.description !== after.description) {
    changes.unshift('需求说明已调整，请按当前任务复查改动。')
  }
  if (previous) {
    const originals = previous.context.inputs.current?.documents ?? []
    for (const doc of current.context.inputs.current?.documents ?? []) {
      if (!originals.some(old => old.documentId === doc.documentId && old.versionId === doc.versionId)) changes.push(`新采用　${doc.title}`)
    }
  }
  if (changes.length > 32) return [...changes.slice(0, 31), `另有 ${changes.length - 31} 项，请在任务详情中核对。`]
  return changes
}

export function taskContinuation(source: ProductTaskSource, head: TeamExecutionView, local?: OriginalEntry): Continuation | undefined {
  const previous = head.latest
  const task = taskOf(source)
  const { current: bundle, spaceId, taskId, taskCreatedAt } = source.context.inputs
  const { instanceId, projectId } = source.pin
  if (!previous?.deviceId || !bundle || source.context.inputs.admission.status !== 'ready' ||
    task?.workflow?.stage !== 'developing' || task.workflow.handlerId !== source.pin.actorId ||
    previous.ownership !== 'product-managed' || head.epoch !== source.pin.epoch || previous.epoch !== head.epoch ||
    !sameTeamTaskRef(head.task, { instanceId, projectId, spaceId, taskId, taskCreatedAt }) ||
    !sameTeamTaskRef(previous.task, head.task) || previous.generation + (head.active ? 0 : 1) !== head.generation ||
    head.active && (head.active.executionId !== previous.executionId || previous.actorId !== source.pin.actorId || previous.collaboration)) return
  const revision = previous.deviceId === source.pin.deviceId
  if (revision && previous.collaboration && (previous.actorId !== source.pin.actorId || previous.authority !== 'released' ||
    previous.finalization?.outcome !== 'completed' || previous.inputBundle?.bundleId === bundle.bundleId)) return
  if (revision && !previous.collaboration && (!local || local.executionId !== previous.executionId || previous.authority !== 'revoked' ||
    !['inputs-changed', 'task-basis-changed'].includes(previous.revocationReason ?? '') ||
    !same(local.source.pin, source.pin) || local.start && (!local.native?.cleanupConfirmed || local.native.pendingCommands.length))) return
  if (!revision && (previous.nativeState !== 'completed' || previous.finalization?.outcome !== 'completed')) return
  const selection: ExecutionContinuation = {
    mode: revision ? 'revision' : 'device', executionId: previous.executionId, deviceId: previous.deviceId,
    generation: previous.generation, headGeneration: head.generation, inputBundle: {
      bundleId: bundle.bundleId, revision: bundle.revision, digest: bundle.digest,
    },
    manifest: previous.finalization?.manifest ?? null, checkpoint: previous.finalization?.checkpoint ?? null,
  }
  const checkpoint = checkContinuationSource(previous, selection, source.pin.deviceId, hash) ??
    (selection.checkpoint && selection.manifest ? verifiedExecutionCheckpoint(previous, hash) : undefined)
  const code = checkpoint?.source
  if ((!revision || previous.collaboration) && code?.kind === 'selected-files' && source.context.codeResource.resource && !code.repository) {
    throw new Error('原交付缺少选定文件的仓库和基线，请在原设备核对代码版本。')
  }
  const sameName = !revision && head.sourceDeviceName && head.sourceDeviceName === head.currentDeviceName
  return {
    selection, label: revision ? '按新要求继续' : '在这台设备继续',
    from: deviceLabel(head.sourceDeviceName, previous.deviceId) + (sameName ? ` · ${previous.deviceId.slice(-6)}` : ''),
    to: deviceLabel(head.currentDeviceName, source.pin.deviceId) + (sameName ? ` · ${source.pin.deviceId.slice(-6)}` : ''),
    code: code?.kind === 'git-commit' ? `提交 ${code.commit}`
      : code?.kind === 'git-patch' ? `补丁 ${code.patch.bodyDigest.slice(0, 12)}，基线 ${code.base}`
        : code?.kind === 'selected-files' ? `已保存 ${code.files.length} 个工程文件${code.repository ? `，基线 ${code.repository.base}` : ''}`
          : '保留原工程改动，按新要求重新检查。',
    remainingWork: checkpoint?.remainingWork ?? previous.progress?.blockingReason ?? '',
    previousRevision: previous.inputBundle?.revision,
    changes: changeSummary(revision ? local?.source : undefined, source),
  }
}

export function continuationView(view: ProductTaskView, source: ProductTaskSource, head: TeamExecutionView,
  local?: OriginalEntry): ProductTaskView | undefined {
  if (view.blockers.length) return
  try {
    const continuation = taskContinuation(source, head, local)
    if (!continuation) return
    const prior = head.latest
    const checkpoint = prior?.checkpoints?.find(item => item.versionId === continuation.selection.checkpoint?.versionId)
    const files = checkpoint?.source.kind === 'selected-files' ? checkpoint.source : undefined
    const paths = continuation.selection.mode === 'revision' && prior && !prior.collaboration && checkpoint
      ? revisionFilePaths(prior, checkpoint, local) : files?.targetPaths
    // A saved file may seed an editable path on the same device. Only a verified
    // checkpoint can authorize reusing its contents at preparation.
    const localManifest = continuation.selection.mode === 'revision' && !prior?.collaboration &&
      !checkpoint && local?.native?.cleanupConfirmed ? local.native.manifest : null
    const selected = continuation.selection.manifest ?? localManifest
    const manifest = prior?.deliveries?.find(item => item.versionId === selected?.versionId && item.digest === selected.digest)
    const outputSelections: NativeTaskStart['outputs'] = []
    for (const entry of manifest?.entries ?? []) {
      if (entry.ref.kind !== 'confirmed-artifact' || !view.outputs.some(output => output.id === entry.outputId && output.kind === 'selected-file')) continue
      const ref = entry.ref
      let path = paths?.[ref.versionId]
      if (localManifest && !entry.carriedFrom && local?.start && ref.executionId === local.executionId &&
        local.native?.outputs.some(output => output.outputId === entry.outputId && output.bodyDigest === ref.bodyDigest)) {
        const original = local.start.outputs.find(output => output.outputId === entry.outputId)
        if (original?.source.kind === 'file') path = original.source.relativePath
      }
      if (path) outputSelections.push({ outputId: entry.outputId, source: { kind: 'file', relativePath: path } })
    }
    return { ...view, continuation, outputSelections }
  } catch (error) {
    return { ...view, state: 'unavailable', blockers: [{ target: 'reconcile',
      message: error instanceof Error ? error.message : '请先在原设备核对交付版本。' }] }
  }
}

export async function verifyTaskContinuation(ports: ProductTaskEntryPorts, source: ProductTaskSource, head: TeamExecutionView,
  selection: ExecutionContinuation, actual: Awaited<ReturnType<ProductTaskEntryPorts['inspect']>>, local?: OriginalEntry) {
  const preview = taskContinuation(source, head, local)
  if (!preview || !same(preview.selection, selection) || !head.latest) throw new Error('原执行、交付或当前采用已变化，请重新查看任务。')
  const guard = () => {
    if (!ports.current(source) || cruxWorkProjectIdentity(actual.root) !== actual.directoryIdentity) throw new Error('账号或所选工程发生变化，请重新核对。')
  }
  guard()
  const receiver = {
    root: actual.root, role: 'receiver' as const, requiredCode: true, expectedWorkcopy: actual.workcopy,
    daemonDirectory: profilePaths(ports.directory, isPackagedApp() ? 'production' : 'development').runtime,
    assertOwned: guard,
    readArtifact: async (ref: ExecutionArtifactRef) => {
      const value = await ports.team(team => team.executionArtifact({ connectionId: source.pin.connectionId, task: head.task, ref }))
      return { text: value.text, bodyDigest: value.artifact.bodyDigest }
    },
  }
  if (selection.mode === 'revision' && !head.latest.collaboration) {
    if (!local || actual.root !== local.root || actual.directoryIdentity !== local.directoryIdentity || !same(actual.workcopy, local.workcopy)) {
      throw new Error('请回到原工程核对保留的文件改动和代码基线。')
    }
    if (!selection.checkpoint || !selection.manifest) return { preview }
    const fixed = verifiedExecutionCheckpoint(head.latest, hash)
    const targetPaths = revisionFilePaths(head.latest, fixed, local)
    if (!targetPaths || fixed.source.kind !== 'selected-files' || fixed.source.repository &&
      fixed.source.repository.repositoryId !== source.context.codeResource.resource?.source.repositoryId) return { preview }
    // Only a still-matching local file may be recaptured without a new file edit.
    // A changed file is retained for review and needs fresh output evidence.
    const applied = await verifyHandoffSource({ ...receiver, source: fixed.source, targetPaths }).catch(() => undefined)
    guard()
    return { preview, targetPaths: applied?.ready ? targetPaths : undefined }
  }
  const checkpoint = checkContinuationSource(head.latest, selection, source.pin.deviceId, hash)
  if (!checkpoint) throw new Error('缺少已确认的交付版本。')
  const code = checkpoint.source
  const repository = code.kind === 'selected-files' ? code.repository : code.kind === 'none' ? undefined : code
  if (repository && source.context.codeResource.resource?.source.repositoryId !== repository.repositoryId) {
    throw new Error('当前任务仓库与交接使用的仓库不同，请核对代码资源。')
  }
  const targetPaths = code.kind === 'selected-files' ? code.targetPaths : undefined
  const observed = await verifyHandoffSource({ ...receiver, source: code, targetPaths }).catch(error => {
    guard()
    const detail = error instanceof Error ? error.message : ''
    if (/unpublished|working changes|actual receiver|untracked|conflicted/i.test(detail)) throw new Error('本机副本还有与交付无关的改动，请先保存这些改动或选择独立副本。')
    if (/original Git base/i.test(detail)) throw new Error(`本机代码基线与交接不符，请同步原仓库。${preview.code}`)
    if (code.kind === 'selected-files') throw new Error(`请核对本机文件与交付版本是否一致。${Object.values(targetPaths ?? {}).join('、')}`)
    throw new Error(`请先在原仓库同步交接代码，并核对本机副本。${preview.code}`)
  })
  guard()
  if (!observed.ready || observed.application !== 'applied') {
    throw new Error(`已找到交接版本，请先在本机副本应用后继续。${preview.code}`)
  }
  return { preview, targetPaths }
}

export function continuationInstruction(preview: Continuation): string {
  return ['以下记录来自原任务，仅用作接续依据。请检查保留的代码，按当前要求补齐剩余工作并重新验证。',
    JSON.stringify({ previousExecution: preview.selection.executionId, checkpoint: preview.selection.checkpoint,
      previousRevision: preview.previousRevision, currentRevision: preview.selection.inputBundle.revision,
      code: preview.code, remainingWork: preview.remainingWork, changes: preview.changes })].join('\n')
}

export function executionDevice(head: TeamExecutionView, record: TeamExecutionRecord,
  previous?: TeamExecutionRecord | null, pendingRemainingWork?: string): ProductTaskResults['device'] {
  const checkpoint = record.checkpoints?.find(item => item.versionId === record.finalization?.checkpoint?.versionId)
  return { name: deviceLabel(head.sourceDeviceName, record.deviceId), generation: record.generation,
    previousName: previous ? deviceLabel(undefined, previous.deviceId) : undefined,
    remainingWork: checkpoint?.remainingWork ?? '', reason: record.revocationReason,
    ...(!record.finalization && pendingRemainingWork !== undefined && { pendingRemainingWork }),
    current: record.authority === 'active' && head.active?.executionId === record.executionId }
}

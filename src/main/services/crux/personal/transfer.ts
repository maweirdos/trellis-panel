import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { assertCruxSpaceMutation, cruxMutationInputSchemas } from '../../../../shared/crux-domain/commands'
import type { CruxRemoteSnapshot } from '../../../../shared/crux-remote'
import type { CruxTask } from '../../../../shared/crux'
import {
  personalTransferBodySchema, personalTransferRequestSchema, type PersonalTransferRequest, type PersonalTransferView
} from '../../../../shared/personal-transfer'
import { taskInputCanonical } from '../../../../shared/team-canonical'
import type { GovernanceReply } from '../../../../shared/team-governance'
import { containsRuleCredential } from '../../../../shared/team-rule-safety'
import { isTerminalCruxRevisionConflict, isVerifiedCruxCommandDenial } from '../../team-platform/http'
import { DesktopTeamError } from '../../team-platform/types'
import type { GovernanceHost } from '../governance/service'
import { loadPersonalWorkspace, mutatePersonalWorkspace } from '../store'
import { checkPersonalSource, personalTask } from './governance'
import { digestOf, personalFailure, readBody, saveBody, type PersonalTransfer, type PersonalWorkspace } from './storage'

type Selection = Extract<PersonalTransferRequest, { personalTransfer: 'preview' | 'confirm' }>
type Binding = Pick<PersonalTransfer, 'actorId' | 'spaceId' | 'taskId' | 'taskCreatedAt' | 'connectionId' | 'projectId' | 'ownerId' |
  'deviceId' | 'pairingId' | 'origin' | 'instanceId' | 'epoch'>

function shareBody(task: CruxTask, request: Selection) {
  const notes = request.includeNotes ? task.clarifications?.filter(note => !note.withdrawn).map(note => note.body) : []
  const description = [request.includeDescription ? task.description : '', ...(notes ?? [])].filter(Boolean).join('\n\n').trim()
  const criteria = request.includeCriteria ? task.acceptanceCriteria?.map(item => item.trim()).filter(Boolean) : []
  const body = personalTransferBodySchema.parse({
    title: task.title.trim(), ...(description && { description }), ...(criteria?.length && { acceptanceCriteria: criteria })
  })
  for (const text of [body.title, body.description ?? '', ...body.acceptanceCriteria ?? []]) {
    if (containsRuleCredential(text) || /(?:(?<![a-z])[a-z]:[/\\]|\\\\[^\\\s]+\\|file:\/\/|\/(?:Users|home|private|var|tmp|mnt)\/|\.crux[/\\]conversations[/\\])/iu.test(text)) {
      personalFailure('PRIVATE_CONTENT', '所选内容含凭据或本机目录，请移除后再预览。')
    }
  }
  return body
}

function mapped(state: PersonalWorkspace, binding: Binding, targetSpaceId: string) {
  const row = state.personal.transfers.find(item => item.actorId === binding.actorId && item.spaceId === binding.spaceId &&
    item.taskId === binding.taskId && item.taskCreatedAt === binding.taskCreatedAt && item.instanceId === binding.instanceId &&
    item.projectId === binding.projectId && item.targetSpaceId === targetSpaceId)
  if (row && (row.ownerId !== binding.ownerId || row.epoch !== binding.epoch || row.origin !== binding.origin ||
    !row.target && (row.connectionId !== binding.connectionId || row.deviceId !== binding.deviceId || row.pairingId !== binding.pairingId))) {
    personalFailure('BINDING_CHANGED', '该任务已绑定原团队账号或服务代次，请用原连接核对。')
  }
  return row
}

function targetFrom(receipt: CruxRemoteSnapshot, row: PersonalTransfer) {
  const task = receipt.snapshot.tasks.find(item => item.id === receipt.taskId && item.spaceId === row.targetSpaceId &&
    item.creatorId === row.ownerId && item.handoff?.id === row.commandId)
  if (receipt.instanceId !== row.instanceId || receipt.projectId !== row.projectId || receipt.actor.id !== row.ownerId ||
    receipt.epoch !== row.epoch || receipt.revision !== row.revision + 1 || !task) {
    personalFailure('RECEIPT_MISMATCH', '团队回执与原操作不符，请在原连接核对。')
  }
  return { taskId: task.id, taskCreatedAt: task.createdAt }
}

const active = new Set<string>()

/** Opening local work never consults a team. Only an explicit target request enters this transport. */
export async function personalTransfer(
  host: GovernanceHost, raw: unknown, ownsDocument: () => boolean
): Promise<GovernanceReply<PersonalTransferView>> {
  try {
    const request = personalTransferRequestSchema.parse(raw)
    const { connectionId, spaceId, taskId, taskCreatedAt } = request
    const generation = host.workspaceGeneration()
    const source = await host.workspaceStatus()
    const actorId = source.actorId
    if (source.state !== 'local' || source.key !== 'local' || !actorId) personalFailure('BINDING_CHANGED', '请先回到本机工作台。')
    const current = (state = loadPersonalWorkspace()): CruxTask => {
      if (!ownsDocument() || host.workspaceGeneration() !== generation || state.personal.epoch !== request.expectedEpoch) {
        personalFailure('BINDING_CHANGED', '本机任务或工作区已更换，请重新打开。')
      }
      checkPersonalSource(state, actorId, request, true)
      return personalTask(state, request)
    }
    current()
    return await host.withService(async service => {
      const connection = (await service.connections()).find(item => item.connectionId === connectionId)
      if (!connection || connection.state !== 'active' || connection.accessLocked || !connection.ownerId || !connection.projectId) {
        personalFailure('ACCESS_LOCKED', '请先恢复目标团队的登录与访问权限。')
      }
      current()
      const context = await service.connectionContext(connectionId)
      current()
      const remote = await service.cruxSnapshot(connectionId)
      const { ownerId, origin, deviceId, pairingId, projectId } = connection
      const { instanceId, epoch, revision, authorizationRevision } = remote
      const binding = { actorId, spaceId, taskId, taskCreatedAt, connectionId, ownerId, origin, deviceId, pairingId, projectId, instanceId, epoch }
      if (context.person.userId !== ownerId || remote.actor.id !== ownerId || context.project.projectId !== projectId || remote.projectId !== projectId) {
        personalFailure('BINDING_CHANGED', '目标团队身份已变化。')
      }
      const spaces = remote.snapshot.spaces.filter(space => !space.archived && space.memberIds.includes(ownerId))
      const view = (): PersonalTransferView => {
        const state = loadPersonalWorkspace()
        current(state)
        return {
          project: context.project.name, actor: context.person.displayName,
          spaces: spaces.map(space => {
            const existing = mapped(state, binding, space.id)
            return { spaceId: space.id, name: space.name, pending: existing && !existing.target ? existing.commandId : null, taskId: existing?.target?.taskId ?? null }
          })
        }
      }
      if (request.personalTransfer === 'destinations') return { ok: true, value: view() }
      const { targetSpaceId } = request
      const target = spaces.find(space => space.id === targetSpaceId)
      if (!target) personalFailure('FORBIDDEN', '请选择已加入且可写的团队空间。')
      const local = current()
      let intent = mapped(loadPersonalWorkspace(), binding, targetSpaceId)
      if (intent?.target) return { ok: true, value: view() }
      if (request.personalTransfer === 'reconcile') {
        if (intent?.commandId !== request.commandId) personalFailure('RECONCILE_REQUIRED', '请核对原迁入操作。')
      } else {
        if (intent) personalFailure('RECONCILE_REQUIRED', '上一次迁入结果待核对，请继续原操作。')
        const body = shareBody(local, request)
        const digest = digestOf(taskInputCanonical({
          binding, targetSpaceId, name: target.name, revision, authorizationRevision, body, updatedAt: local.updatedAt
        }))
        if (request.personalTransfer === 'preview') return { ok: true, value: { ...view(), preview: { body, digest } } }
        if (request.previewDigest !== digest) personalFailure('PREVIEW_CHANGED', '原任务或目标团队有更新，请重新预览。')
        intent = mutatePersonalWorkspace(state => {
          current(state)
          const row: PersonalTransfer = {
            ...binding, targetSpaceId, revision, authorizationRevision, commandId: randomUUID(), target: null,
            ...saveBody(state.directory, taskInputCanonical(body))
          }
          state.personal.transfers.push(row)
          return row
        }).result
      }
      const row = intent
      const { commandId } = row
      if (active.has(commandId)) personalFailure('RECONCILE_REQUIRED', '正在核对原迁入操作。')
      active.add(commandId)
      try {
        let receipt = request.personalTransfer === 'reconcile' ? await service.cruxReceipt(connectionId, commandId, instanceId) : null
        if (!receipt) {
          const latest = (await service.connections()).find(item => item.connectionId === connectionId)
          if (!latest || latest.state !== 'active' || latest.accessLocked || latest.projectId !== projectId || latest.ownerId !== ownerId ||
            latest.deviceId !== deviceId || latest.pairingId !== pairingId || latest.origin !== origin) {
            personalFailure('BINDING_CHANGED', '目标连接已变化，请回到原团队账号。')
          }
          current()
          const body = personalTransferBodySchema.parse(JSON.parse(readBody(loadPersonalWorkspace().directory, row)))
          const input = cruxMutationInputSchemas.createTask.parse({ ...body, spaceId: targetSpaceId, handoff: { id: commandId }, triagePending: true, assigneeIds: [] })
          assertCruxSpaceMutation(remote.snapshot, 'createTask', input, ownerId)
          const operation = { commandId, expectedEpoch: epoch, expectedRevision: row.revision, expectedAuthorizationRevision: row.authorizationRevision, operation: 'createTask' as const, input }
          const reply = await service.cruxCommand(connectionId, operation, instanceId, {
            instanceId, epoch, revision: row.revision, authorizationRevision: row.authorizationRevision
          })
          if (reply.commandId !== commandId) personalFailure('RECEIPT_MISMATCH', '团队回执与原操作不符。')
          receipt = reply.result
        }
        const saved = targetFrom(receipt, row)
        mutatePersonalWorkspace(state => {
          const selected = mapped(state, binding, targetSpaceId)
          if (selected?.commandId !== commandId) personalFailure('BINDING_CHANGED', '本机来源映射已变化。')
          selected.target = saved
        })
        return { ok: true, value: view() }
      } catch (error) {
        if (isTerminalCruxRevisionConflict(error) || request.personalTransfer === 'confirm' && isVerifiedCruxCommandDenial(error)) {
          mutatePersonalWorkspace(state => {
            state.personal.transfers = state.personal.transfers.filter(item => item.commandId !== commandId || item.target)
          })
          personalFailure('PREVIEW_CHANGED', '团队已拒绝这次提交，请核对权限和最新空间后重新预览。')
        }
        throw new DesktopTeamError('RECONCILE_REQUIRED', '原迁入操作已保存在本机，请用原团队连接核对结果。', true)
      } finally { active.delete(commandId) }
    })
  } catch (error) {
    if (error instanceof DesktopTeamError) return { ok: false, code: error.code, error: error.message, outcomeUnknown: error.outcomeUnknown }
    if (error instanceof z.ZodError) return { ok: false, code: 'INVALID_INPUT', error: '请核对原任务和所选内容。' }
    return { ok: false, code: 'TRANSFER_UNAVAILABLE', error: '无法核对本机或团队记录，请稍后重试。' }
  }
}

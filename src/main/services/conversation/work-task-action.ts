import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { cruxStableWorkspaceGeneration, cruxWorkspaceStatus } from '@main/services/crux/connection-service'
import {
  readConversationThread, readConversationThreadCommand,
} from '@main/services/daemon-client/conversation'
import { runtimeCall } from '@main/services/daemon-client/runtime'
import { checkedDirectory, directoryIdentity, hash, ownedDirectory, pathKey } from '@main/services/private-conversations/files'
import { readOptional, writeRevision } from '@main/services/private-conversations/requirement-files'
import { withDesktopTeamService } from '@main/services/team-desktop'
import { DesktopTeamError } from '@main/services/team-platform/types'
import { workTaskActionSchema, workTaskDraftResultSchema, type WorkTaskAction, type WorkTaskActionValue } from '@shared/conversation/work-task-action'
import { assertCruxSpaceMutation } from '@shared/crux-domain/commands'
import { cruxRemoteCommandSchema, type CruxRemoteSnapshot } from '@shared/crux-remote'
import { taskInputCanonical } from '@shared/team-canonical'
import { isActiveRun } from './orchestration/CommandPolicy'

const directory = 'conversation-v2-work-task-actions'
const selectionSchema = z.object({ model: z.string().min(1), instanceId: z.string().min(1),
  options: z.array(z.object({ id: z.string(), value: z.union([z.string(), z.boolean()]) })).optional() }).strict()
const recordSchema = z.object({
  action: z.enum(['generate', 'bind']),
  intentDigest: z.string(),
  workspaceKey: z.string(), actorId: z.string(), projectId: z.string(), connectionId: z.string(), instanceId: z.string(), epoch: z.string(),
  rootIdentity: z.string(), threadId: z.string(), spaceId: z.string(), commandId: z.string().uuid(),
  generation: z.object({ commandId: z.string().uuid(), messageId: z.string().uuid(), selection: selectionSchema,
    isolated: z.literal(true).optional() }).strict().nullable(),
  candidate: z.object({ title: z.string().max(300), description: z.string().max(32_000), revision: z.string() }).strict().nullable(),
  confirmedCandidateRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** Frozen together with the confirmed text; retries must keep this exact target. */
  confirmedSpaceId: z.string().min(1).max(200).optional(),
  competingLink: z.literal(true).optional(),
  teamCommand: cruxRemoteCommandSchema.nullable(), failure: z.string().nullable(),
}).strict()
type Record = z.infer<typeof recordSchema>

const canonical = taskInputCanonical
const identical = (left: unknown, right: unknown): boolean => canonical(left) === canonical(right)

function candidateOf(title: string, description: string): NonNullable<Record['candidate']> {
  const text = { title, description }
  return { ...text, revision: hash(canonical(text)) }
}

const linkedTask = (packet: CruxRemoteSnapshot, record: Record) => packet.snapshot.tasks.find(task =>
  task.conversations?.some(link => link.id === record.threadId && link.actorId === record.actorId))

function readLink(packet: CruxRemoteSnapshot, record: Record, checkPublishedText = false): WorkTaskActionValue | null {
  const task = linkedTask(packet, record)
  if (!task || task.spaceId !== (record.confirmedSpaceId ?? record.spaceId)) return null
  if (checkPublishedText && record.action === 'generate' &&
    (!record.candidate || task.title !== record.candidate.title || task.description !== record.candidate.description)) return null
  return { state: 'bound', taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt }
}

const competingPublication = { state: 'conflict', detail: '此对话已有其他操作关联了任务，本次确认稿未发布。', canCheck: false } as const
const confirmedOffline = { state: 'unknown', detail: '确认稿已保存在本机。连接恢复后可继续发送原稿。', canRetry: true } as const

export class WorkConversationTaskActions {
  private readonly lanes = new Map<string, Promise<unknown>>()
  constructor(private readonly profile: string) {}

  async execute(raw: unknown, isDocumentCurrent: () => boolean): Promise<WorkTaskActionValue> {
    const input = workTaskActionSchema.parse(raw)
    const activeGeneration = cruxStableWorkspaceGeneration()
    const before = await cruxWorkspaceStatus()
    const expected = ownedDirectory(this.profile, 'conversation-v2-workspace')
    const given = checkedDirectory(input.cwd)
    const rootIdentity = directoryIdentity(expected)
    const current = (): boolean => {
      try { return isDocumentCurrent() && activeGeneration === cruxStableWorkspaceGeneration() && directoryIdentity(expected) === rootIdentity }
      catch { return false }
    }
    if (!current() || pathKey(given) !== pathKey(expected) || before.state !== 'connected' || before.key !== input.workspaceKey
      || !before.actorId || !before.projectId || !before.connectionId || !before.instanceId || !before.epoch) {
      throw Error('请在原 Work 对话选择已连接的团队空间。')
    }
    const owner = { workspaceKey: before.key, actorId: before.actorId, projectId: before.projectId,
      connectionId: before.connectionId, instanceId: before.instanceId, epoch: before.epoch, rootIdentity }
    const lane = hash(canonical([owner, input.threadId]))
    const previous = this.lanes.get(lane) ?? Promise.resolve()
    const next = previous.then(
      () => this.apply(input, owner, expected, current),
      () => this.apply(input, owner, expected, current),
    )
    this.lanes.set(lane, next)
    try { return await next }
    finally { if (this.lanes.get(lane) === next) this.lanes.delete(lane) }
  }

  private async apply(input: WorkTaskAction, owner: Pick<Record, 'workspaceKey' | 'actorId' | 'projectId' | 'connectionId' | 'instanceId' | 'epoch' | 'rootIdentity'>,
    root: string, current: () => boolean): Promise<WorkTaskActionValue> {
    const assertCurrent = (): void => { if (!current()) throw Error('原 Work 线程或团队账号已变化。') }
    assertCurrent()
    const thread = await readConversationThread(root, input.threadId, current)
    assertCurrent()
    if (!thread.ok || thread.thread.id !== input.threadId || thread.thread.archivedAt || thread.thread.deletedAt) {
      throw Error('当前 Work 窗口不能操作原私有线程。')
    }
    const name = `${hash(canonical([owner, input.threadId, input.commandId]))}.json`
    const data = ownedDirectory(this.profile, directory)
    const previous = readOptional(data, name, 6 * 1024 * 1024)
    let revision = previous ? hash(previous.bytes) : null
    let record = previous ? recordSchema.parse(JSON.parse(previous.bytes.toString('utf8'))) : null
    const save = (value: Record): void => {
      const bytes = Buffer.from(JSON.stringify(recordSchema.parse(value)))
      if (bytes.length > 6 * 1024 * 1024) throw Error('原转换记录超过私有存储上限。')
      writeRevision(this.profile, `${directory}/${name}`, bytes, revision, assertCurrent)
      revision = hash(bytes)
    }
    const saveCandidate = (active: Record, final: string): WorkTaskActionValue => {
      const parsed = /^#[\t ]+([^\r\n]+)\r?\n+([\s\S]+)$/u.exec(final)
      const title = parsed?.[1]?.trim(), description = parsed?.[2]?.trim()
      if (!title || title.length > 300 || !description || description.length > 32_000) {
        return { state: 'failed', detail: '任务草稿缺少完整的标题或正文。' }
      }
      active.candidate = candidateOf(title, description)
      save(active)
      return { state: 'candidate', title, description, candidateRevision: active.candidate.revision }
    }
    const isolatedDraft = async (active: Record, start: boolean): Promise<WorkTaskActionValue> => {
      const generation = active.generation
      if (!generation?.isolated) return { state: 'unknown', detail: '未取得原任务草稿的身份。' }
      const request = { threadId: active.threadId, commandId: generation.commandId }
      const result = workTaskDraftResultSchema.parse(start
        ? await runtimeCall(root, 'runtime.conversationWorkTaskDraftStart', { ...request, messageId: generation.messageId }, generation.commandId, current)
        : await runtimeCall(root, 'runtime.conversationWorkTaskDraftRead', request, undefined, current))
      assertCurrent()
      if (result.state === 'completed') return saveCandidate(active, result.text)
      return result.state === 'unknown' ? { ...result, canRetry: true } : result
    }
    const validatePacket = (packet: CruxRemoteSnapshot): void => {
      assertCurrent()
      if (packet.actor.id !== owner.actorId || packet.projectId !== owner.projectId || packet.instanceId !== owner.instanceId
        || packet.epoch !== owner.epoch) throw Error('原团队身份或世代已变化。')
    }
    const update = async () => {
      const packet = await withDesktopTeamService(team => team.cruxSnapshot(owner.connectionId, { expectedInstanceId: owner.instanceId }))
      validatePacket(packet)
      return packet
    }
    const findSpace = (packet: CruxRemoteSnapshot, spaceId: string): void => {
      if (!packet.snapshot.spaces.some(space => space.id === spaceId && !space.archived && space.memberIds.includes(owner.actorId))) {
        throw Error('当前账号无权操作选定的团队空间。')
      }
    }
    if (record && (!identical(owner, { workspaceKey: record.workspaceKey, actorId: record.actorId, projectId: record.projectId,
      connectionId: record.connectionId, instanceId: record.instanceId, epoch: record.epoch, rootIdentity: record.rootIdentity })
      || record.commandId !== input.commandId || record.threadId !== input.threadId)) throw Error('原 Work 转换记录身份不一致。')
    if (input.action === 'generate' || input.action === 'bind') {
      const intentDigest = hash(canonical(input))
      if (record && intentDigest !== record.intentDigest) throw Error('同一命令不能更改任务或共享范围。')
      if (record?.teamCommand) return this.publish(record, update, validatePacket, current, false)
      const packet = await update()
      if (input.action === 'bind' && !record && input.expectedAuthorizationRevision !== undefined
        && packet.authorizationRevision !== input.expectedAuthorizationRevision) throw Error('团队授权已变化，请重新选择任务。')
      findSpace(packet, input.spaceId)
      const linked = packet.snapshot.tasks.find(task => task.conversations?.some(link => link.id === input.threadId && link.actorId === owner.actorId))
      if (linked && (linked.spaceId !== input.spaceId || input.action === 'bind' &&
        (linked.id !== input.taskId || linked.createdAt !== input.taskCreatedAt))) throw Error('原 Work 线程已关联另一张任务。')
      if (linked) {
        if (input.action === 'bind' || !record) return { state: 'bound', taskId: linked.id, spaceId: linked.spaceId, taskCreatedAt: linked.createdAt }
        if (!record.teamCommand) return competingPublication
      }
      if (!record) {
        record = { ...owner, action: input.action, intentDigest, threadId: input.threadId, spaceId: input.spaceId, commandId: input.commandId,
          generation: null, candidate: null, teamCommand: null, failure: null }
        if (input.action === 'bind') {
          const target = packet.snapshot.tasks.find(task => task.id === input.taskId && task.createdAt === input.taskCreatedAt && task.spaceId === input.spaceId)
          if (!target) throw Error('原任务或创建时间已变化，请重新选择。')
          record.teamCommand = this.teamCommand(packet, input.commandId, 'updateTask', { id: target.id,
            patch: { bindConversation: { id: input.threadId, title: 'Work 对话' } } })
        } else {
          if (thread.runs.some(run => run.status === 'queued' || isActiveRun(run) || run.lifecycle?.backgroundRunning)) {
            throw Error('请等待原对话当前操作结束后再整理任务。')
          }
          const { instanceId, model, options } = thread.thread.modelSelection
          record.generation = { commandId: randomUUID(), messageId: randomUUID(), isolated: true,
            selection: { instanceId, model, ...(options?.length && { options: [...options] }) } }
        }
        save(record)
        if (record.generation) {
          assertCurrent()
          return isolatedDraft(record, true)
        }
        return this.publish(record, update, validatePacket, current, true)
      }
    }
    if (!record) return { state: 'idle', detail: '还没有原任务操作。' }
    if (record.competingLink) return competingPublication
    if (record.failure) return { state: 'failed', detail: record.failure }
    if (input.action === 'publish' || input.action === 'retry' && !record.teamCommand && record.confirmedCandidateRevision) {
      const candidate = record.candidate
      if (record.action !== 'generate' || !candidate) throw Error('请核对并确认原候选正文。')
      const edited = input.action === 'publish' ? input.candidate : undefined
      const targetSpaceId = input.action === 'publish' ? input.targetSpaceId ?? record.spaceId : record.confirmedSpaceId ?? record.spaceId
      const supplied = edited ? candidateOf(edited.title, edited.description) : candidate
      const frozen = record.teamCommand || record.confirmedCandidateRevision
      if (frozen) {
        const frozenSpace = record.confirmedSpaceId ?? record.spaceId
        if (supplied.revision !== candidate.revision || targetSpaceId !== frozenSpace
          || input.action === 'publish' && !edited && input.candidateRevision !== candidate.revision) {
          return { state: 'conflict', detail: '标题、正文及目标空间已确认，请核对原结果。', canCheck: true }
        }
        if (record.teamCommand) return this.publish(record, update, validatePacket, current, false)
        if (record.confirmedCandidateRevision !== candidate.revision) throw Error('原确认正文的修订不一致。')
      } else if (input.action !== 'publish' || candidate.revision !== input.candidateRevision) {
        return { state: 'conflict', detail: '候选正文已在别处更新，请比较当前内容。', canCheck: true }
      }
      const confirmed = { ...record, candidate: supplied, confirmedCandidateRevision: supplied.revision, confirmedSpaceId: targetSpaceId }
      let packet: CruxRemoteSnapshot
      try { packet = await update() }
      catch (error) {
        if (error instanceof DesktopTeamError && ['NETWORK_UNAVAILABLE', 'SERVICE_UNAVAILABLE', 'SERVICE_CLOSED'].includes(error.code)) {
          if (!frozen) save(confirmed)
          return confirmedOffline
        }
        throw error
      }
      findSpace(packet, targetSpaceId)
      if (linkedTask(packet, record)) {
        record.competingLink = true
        save(record)
        return competingPublication
      }
      confirmed.teamCommand = this.teamCommand(packet, input.commandId, 'createTask', { spaceId: targetSpaceId, creatorId: owner.actorId,
        title: supplied.title, description: supplied.description, lightweightSource: 'conversation',
        bindConversation: { id: record.threadId, title: supplied.title } })
      save(confirmed)
      return this.publish(confirmed, update, validatePacket, current, true)
    }
    if (record.teamCommand) return this.publish(record, update, validatePacket, current, input.action === 'retry')
    if (record.confirmedCandidateRevision) {
      return confirmedOffline
    }
    if (record.candidate) return { state: 'candidate', candidateRevision: record.candidate.revision, title: record.candidate.title, description: record.candidate.description }
    if (!record.generation) return { state: 'unknown', detail: '未取得原转换记录。' }
    if (record.generation.isolated) return isolatedDraft(record, input.action === 'retry')
    const receipt = await readConversationThreadCommand(root, { threadId: input.threadId, commandId: record.generation.commandId }, current)
    if (!receipt.ok || !receipt.receipt || receipt.receipt.dispatch === 'pending-reconciliation') return { state: 'unknown', detail: '原转换回合需要核对。' }
    if (['failed', 'cancelled'].includes(receipt.receipt.dispatch)) return { state: 'failed', detail: receipt.receipt.detail ?? '原转换回合未完成。' }
    if (receipt.receipt.dispatch !== 'completed') return { state: 'working', detail: '正在整理任务草稿。' }
    const result = await readConversationThread(root, input.threadId, current)
    assertCurrent()
    if (!result.ok || result.thread.id !== input.threadId || result.thread.archivedAt || result.thread.deletedAt) {
      throw Error('当前 Work 窗口不能读取原转换结果。')
    }
    const run = result.runs.find(item => item.id === receipt.receipt?.runId && item.userMessageId === record?.generation?.messageId)
    const replies = result.messages.filter(item => item.runId === run?.id && item.role === 'assistant' && !item.streaming && item.nodeId === null)
    const final = replies.at(-1)?.text.trim()
    if (!run?.engineAcceptedAt || run.status !== 'completed' || run.outcomeUnknown || !final) {
      return { state: 'unknown', detail: '原转换结果或送达证据尚不完整。' }
    }
    return saveCandidate(record, final)
  }

  private teamCommand(packet: CruxRemoteSnapshot, commandId: string, operation: 'updateTask' | 'createTask', input: unknown) {
    assertCruxSpaceMutation(packet.snapshot, operation, input, packet.actor.id)
    return cruxRemoteCommandSchema.parse({ commandId, expectedEpoch: packet.epoch, expectedRevision: packet.revision,
      expectedAuthorizationRevision: packet.authorizationRevision, operation, input })
  }
  private async publish(record: Record, update: () => Promise<CruxRemoteSnapshot>, validate: (packet: CruxRemoteSnapshot) => void,
    current: () => boolean, send: boolean): Promise<WorkTaskActionValue> {
    const command = record.teamCommand
    if (!command) throw Error('没有可核对的原团队命令。')
    const original = await withDesktopTeamService(team => team.cruxReceipt(record.connectionId, command.commandId, record.instanceId))
    if (original) {
      validate(original)
      if (original.revision !== command.expectedRevision + 1) throw Error('原任务回执版本不一致。')
      const bound = readLink(original, record, true)
      if (!bound) throw Error('回执缺少原线程关联。')
      const fresh = await update()
      if (!identical(readLink(fresh, record), bound)) throw Error('原任务关联已不可读或已变化。')
      return bound
    }
    const packet = await update()
    // A command can commit between receipt lookup and snapshot. Recheck the
    // receipt if the snapshot now shows a binding before attributing it.
    if (record.action === 'generate' && linkedTask(packet, record)) {
      const late = await withDesktopTeamService(team => team.cruxReceipt(record.connectionId, command.commandId, record.instanceId))
      if (!late) return competingPublication
      validate(late)
      const bound = readLink(late, record, true)
      if (late.revision !== command.expectedRevision + 1 || !bound || !identical(readLink(packet, record), bound)) {
        throw Error('原任务回执和当前关联不一致。')
      }
      return bound
    }
    if (!send) return { state: 'unknown', detail: '尚未收到原团队命令回执。', canRetry: true }
    if (packet.revision !== command.expectedRevision || packet.authorizationRevision !== command.expectedAuthorizationRevision) {
      return { state: 'unknown', detail: '原命令的工作区版本已变化，请继续核对原回执。' }
    }
    if (!current()) throw Error('原团队授权已变化。')
    try {
      const result = await withDesktopTeamService(team => {
        if (!current()) throw Error('原团队授权已变化。')
        return team.cruxCommand(record.connectionId, command, record.instanceId, { instanceId: packet.instanceId,
          epoch: packet.epoch, revision: packet.revision, authorizationRevision: packet.authorizationRevision })
      })
      validate(result.result)
      const bound = readLink(result.result, record, true)
      if (!bound) throw Error('原命令回执缺少能核对的任务关联。')
      return bound
    } catch (error) {
      return { state: 'unknown', detail: error instanceof Error ? error.message : '原团队命令结果待核对。', canRetry: true }
    }
  }
}

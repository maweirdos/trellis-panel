import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { cruxStableWorkspaceGeneration, cruxWorkspaceCurrentView, cruxWorkspaceSnapshot, cruxWorkspaceStatus } from '@main/services/crux/connection-service'
import { nativeWorkflowCutover } from '@main/services/daemon-client/runtime'
import { withDesktopTeamService } from '@main/services/team-desktop'
import { nativeContentPinSchema, type NativeContentPin } from '@main/services/team-platform/content-transport'
import { fileDigest, within } from '@main/services/workflow-cutover/files'
import type { CruxSnapshot, CruxSpace } from '@shared/crux'
import type { CruxWorkspaceContext } from '@shared/crux-remote'
import type { TeamContentRequest } from '@shared/team-content-transport'
import { importCandidateSchema, IMPORT_LIMITS, type ImportPreview } from '@shared/team-import'
import type { MigrationRequest, MigrationView } from '@shared/trellis-migration'
import { assertHistoryOwner, historyQuerySchema, type TaskHistoryResult } from '@shared/trellis-task-history'
import { captureRoot, assertRoot } from './lib/files'
import { MigrationJournal, type MigrationBatch } from './lib/journal'
import { controlCutover, reviewCutover, type NativeCutover } from './procedures/cutover'
import { ProjectImportDiscovery } from './procedures/discovery'
import { importToPersonal, personalAliases } from './procedures/personal'
import { reviewSources, type ReviewedSources } from './procedures/review'
import { importToTeam, sourceNamespaces, teamAliases } from './procedures/team'
import { ProjectImportError, type NativeImportIdentity } from './types'

function changed(): never {
  throw new ProjectImportError('IMPORT_SCOPE_CONFLICT', '原工程、账号或目标空间已变化，请重新选择工程核对。')
}
function owner(context: CruxWorkspaceContext): string {
  return JSON.stringify([context.key, context.connectionId, context.actorId, context.origin, context.projectId,
    context.instanceId, context.epoch, context.authorizationRevision, context.state])
}

async function capturePin(context: CruxWorkspaceContext): Promise<NativeContentPin | undefined> {
  if (context.state === 'local') return
  const { connectionId, actorId, origin, instanceId, epoch, projectId } = context
  if (context.state !== 'connected' || !connectionId || !actorId || !origin || !instanceId || !projectId || !epoch) changed()
  return withDesktopTeamService(async service => {
    const connection = (await service.connections()).find(item => item.connectionId === connectionId)
    if (!connection || connection.state !== 'active' || connection.accessLocked || connection.ownerId !== actorId ||
      connection.origin !== origin || connection.projectId !== projectId) changed()
    const active = await service.connectionContext(connectionId)
    if (active.person.userId !== actorId || active.project.projectId !== projectId) changed()
    return nativeContentPinSchema.parse({ connectionId, actorId, origin, instanceId, epoch, projectId, workspaceKey: context.key,
      deviceId: connection.deviceId, pairingId: connection.pairingId, teamId: active.project.teamId })
  })
}

export async function taskImportHistory(raw: unknown): Promise<TaskHistoryResult> {
  const input = historyQuerySchema.parse(raw)
  const generation = cruxStableWorkspaceGeneration()
  const context = await cruxWorkspaceStatus()
  assertHistoryOwner(context, input)
  const connectionId = context.connectionId
  if (!connectionId || generation !== cruxStableWorkspaceGeneration()) changed()
  const result = await withDesktopTeamService(service => service.taskImportHistory(connectionId, input), 'passive')
  const current = await cruxWorkspaceStatus()
  if (generation !== cruxStableWorkspaceGeneration() || owner(context) !== owner(current)) changed()
  return result
}

/** A renderer gets a preview handle. Only the original main-window picker supplies a path. */
export class TrellisMigration {
  private space?: CruxSpace
  private sourceId?: string
  private aliases?: MigrationView['aliases']
  private spaces: CruxSpace[]
  private revision: number
  private readonly generation = cruxStableWorkspaceGeneration()
  private constructor(private readonly profile: string, private readonly identity: NativeImportIdentity,
    private readonly discovery: ProjectImportDiscovery, private readonly preview: ImportPreview,
    private readonly review: ReviewedSources, private readonly context: CruxWorkspaceContext,
    private snapshot: CruxSnapshot, private readonly pin: NativeContentPin | undefined,
    private readonly isCurrent: () => boolean) {
    this.revision = context.revision
    this.spaces = snapshot.spaces.filter(space => !space.archived && context.actorId && space.memberIds.includes(context.actorId))
    this.space = this.spaces[0]
  }

  static async open(profile: string, root: string, isCurrent: () => boolean): Promise<TrellisMigration> {
    const generation = cruxStableWorkspaceGeneration()
    const identity = captureRoot(root)
    if (within(identity.root, profile) || within(profile, identity.root)) {
      throw new ProjectImportError('IMPORT_STORAGE_CONFLICT', '请选择与本机应用数据目录分开的工程。')
    }
    if (!existsSync(join(identity.root, '.trellis'))) throw new ProjectImportError('IMPORT_NOT_PROJECT', '这个工程没有 Trellis 记录，可直接在 Crux 中使用。')
    const discovery = await ProjectImportDiscovery.open(identity.root)
    const preview = await discovery.preview()
    const review = await reviewSources(identity, preview)
    const { context, snapshot } = await cruxWorkspaceSnapshot()
    const pin = await capturePin(context)
    if (!isCurrent() || generation !== cruxStableWorkspaceGeneration()) changed()
    const session = new TrellisMigration(profile, identity, discovery, preview, review, context, snapshot, pin, isCurrent)
    await session.check()
    return session
  }

  private check = async (): Promise<void> => {
    const current = await cruxWorkspaceStatus()
    assertRoot(this.identity)
    if (!this.isCurrent() || this.generation !== cruxStableWorkspaceGeneration() || owner(current) !== owner(this.context)) changed()
    const pin = this.pin
    if (pin && current.revision !== this.revision) {
      const { snapshot, context } = await cruxWorkspaceCurrentView()
      if (!this.isCurrent() || this.generation !== cruxStableWorkspaceGeneration() || owner(context) !== owner(this.context)) changed()
      const spaces = snapshot.spaces.filter(item => !item.archived && item.memberIds.includes(pin.actorId))
      const selected = this.space
      if (selected) this.space = spaces.find(item => item.id === selected.id && item.createdAt === selected.createdAt) ?? changed()
      this.snapshot = snapshot
      this.spaces = spaces
      this.revision = context.revision
    }
  }
  private team<T>(pin: NativeContentPin, call: (request: TeamContentRequest) => Promise<T>): Promise<T> {
    return withDesktopTeamService(service => service.withContentTransport(pin, this.check, call))
  }
  private invoke: NativeCutover = async (root, input) => {
    await this.check()
    const value = await nativeWorkflowCutover(root, input)
    await this.check()
    return value
  }
  private journal(space: CruxSpace): MigrationJournal {
    const target = JSON.stringify([this.pin ?? this.context.actorId, space.id, space.createdAt])
    return new MigrationJournal(this.profile, this.identity, target)
  }
  private async readDocument(journal: MigrationJournal, batch: MigrationBatch, itemKey: string): Promise<MigrationView['document']> {
    const capture = journal.capture(batch)
    const asset = capture.manifest.assets.find(item => item.itemKey === itemKey)
    if (!asset) changed()
    let text: string | undefined
    const pin = this.pin
    if (pin) {
      const id = batch.candidates?.find(item => item.itemKey === itemKey)?.candidateId
      if (!id) changed()
      const result = await this.team(pin, request => request(`/api/projects/${pin.projectId}/imports/items/${id}`,
        z.object({ candidate: importCandidateSchema, text: z.string().max(IMPORT_LIMITS.fileBytes) }).strict()))
      if (result.candidate.candidateId !== id || result.candidate.namespaceId !== batch.namespaceId ||
        result.candidate.itemKey !== itemKey || result.candidate.asset.bodyDigest !== asset.bodyDigest) changed()
      text = result.text
    } else text = capture.bodies.find(item => item.itemKey === itemKey)?.text
    await this.check()
    if (text === undefined || Buffer.byteLength(text) !== asset.bodyByteLength || fileDigest(text) !== asset.bodyDigest) changed()
    return { relativePath: asset.relativePath, text }
  }
  async view(): Promise<MigrationView> {
    await this.check()
    const pin = this.pin, space = this.space
    const namespaces = pin && space ? await this.team(pin, request => sourceNamespaces(request, pin.projectId, space)) : []
    const journal = space && this.journal(space), batch = journal?.load()
    const sourceId = batch?.namespaceId ?? this.sourceId
    if (pin && sourceId && !namespaces.some(item => item.id === sourceId)) changed()
    if (space && journal && !this.aliases) {
      if (!pin) this.aliases = personalAliases(this.snapshot, journal.scope, this.preview.tasks)
      else if (sourceId && (!batch || ['imported', 'rolled-back'].includes(batch.phase))) {
        this.aliases = await this.team(pin, request => teamAliases(request, pin, space, sourceId, this.preview.tasks))
      }
    }
    await this.check()
    return {
      name: basename(this.identity.root), workspaceKey: this.context.key, epoch: this.context.epoch,
      authorizationRevision: this.context.authorizationRevision, revision: this.revision,
      destination: this.context.projectName ?? '本机个人工作区',
      spaces: this.spaces.map(({ id, name }) => ({ id, name })), spaceId: space?.id ?? '',
      members: this.snapshot.members.filter(item => this.space?.memberIds.includes(item.id)).map(({ id, name }) => ({ id, name })),
      namespaces, aliases: this.aliases ?? [], preview: this.preview, conversions: this.review.rows,
      targets: pin && space ? this.snapshot.tasks.filter(item => item.spaceId === space.id).map(item => ({
        title: item.title, task: { projectId: pin.projectId, instanceId: pin.instanceId, taskId: item.id, spaceId: space.id, taskCreatedAt: item.createdAt }
      })) : [],
      ...(journal && batch ? { status: journal.status(batch) } : {})
    }
  }
  async run(input: Exclude<MigrationRequest, { action: 'choose' }>): Promise<MigrationView> {
    await this.check()
    if (input.previewId !== this.preview.previewId) changed()
    if (input.action === 'refresh') return this.view()
    if (input.action === 'destination') {
      this.space = this.spaces.find(space => space.id === input.spaceId) ?? changed()
      this.sourceId = undefined
      this.aliases = undefined
      return this.view()
    }
    if (input.action === 'read' && !input.importId) {
      const document = this.discovery.previewText(input.previewId, input.itemKey)
      return { ...await this.view(), document }
    }
    const space = this.space, pin = this.pin
    if (!space || !this.context.actorId) changed()
    const journal = this.journal(space)
    let batch = journal.load()
    if (input.action === 'source') {
      if (!pin || batch?.namespaceId) changed()
      this.sourceId = input.namespaceId
      this.aliases = undefined
      return this.view()
    }
    if (input.action === 'import') {
      const { selection } = input
      if (selection.spaceId !== space.id || selection.selections.some(item => item.includeOpaqueTaskFields || item.purpose === 'unresolved')) changed()
      if (selection.authors.some(item => item.accountId && !space.memberIds.includes(item.accountId))) changed()
      if (this.preview.blockers.some(item => item.code === 'TASK_IDENTITY_AMBIGUOUS')) {
        throw new ProjectImportError('IMPORT_IDENTITY_CONFLICT', '多个目录共用同一个原任务编号，请先核对来源。')
      }
      const capture = await this.discovery.capture(input.previewId, selection.selections, selection.authors)
      await this.check()
      if (selection.namespaceId !== (batch?.namespaceId ?? this.sourceId)) changed()
      const selectedTasks = new Set(capture.manifest.tasks.map(task => task.sourceTaskKey))
      const aliases = this.aliases?.filter(alias => selectedTasks.has(alias.sourceTaskKey)) ?? []
      if (aliases.some(alias => !selection.links.some(link => link.sourceTaskKey === alias.sourceTaskKey && link.aliasFrom === alias.from)) ||
        selection.links.some(link => link.aliasFrom && !aliases.some(alias => link.sourceTaskKey === alias.sourceTaskKey && link.aliasFrom === alias.from))) {
        throw new ProjectImportError('IMPORT_ALIAS_REVIEW_REQUIRED', '请先逐项确认原任务的新位置。')
      }
      if (selection.namespaceId && (!pin || !(await this.team(pin, request => sourceNamespaces(request, pin.projectId, space))).some(item => item.id === selection.namespaceId))) changed()
      if (selection.links.some(link => link.task && (!pin || link.task.spaceId !== space.id || link.task.projectId !== pin.projectId ||
        link.task.instanceId !== pin.instanceId || !this.snapshot.tasks.some(item => item.id === link.task?.taskId && item.createdAt === link.task.taskCreatedAt)))) changed()
      batch = journal.start(capture, selection, Boolean(pin))
    }
    if (!batch || ('importId' in input && input.importId !== batch.importId)) changed()
    const original = batch
    if (input.action === 'read') {
      const document = await this.readDocument(journal, original, input.itemKey)
      return { ...await this.view(), document }
    }
    if (input.action === 'import' || input.action === 'resume') {
      if (original.phase !== 'importing') changed()
      await this.check()
      if (pin) await this.team(pin, request => importToTeam(request, pin, space, journal, original, this.check))
      else importToPersonal(space, this.context.actorId, journal, original)
    } else if (!pin) {
      throw new ProjectImportError('CUTOVER_DEVICE_REQUIRED', '整份工程切换需要团队工作区和已授权设备。')
    } else if (input.action === 'review') {
      await this.team(pin, request => reviewCutover(this.identity.root, request, pin, journal, original, this.review, this.invoke))
    } else {
      await controlCutover(this.identity.root, journal, original, input, this.invoke)
    }
    return this.view()
  }
}

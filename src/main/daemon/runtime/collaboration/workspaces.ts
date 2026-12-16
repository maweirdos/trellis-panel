import { lstatSync, mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { workcopyIdentitySchema, type WorkcopyIdentity } from '../../../../shared/workcopy-use'
import { DaemonError } from '../../../platform/errors'
import { readBounded, writeExclusiveAtomic } from '../../../platform/files'
import {
  delegatedWorktreeBindingSchema, prepareDelegatedWorktree, type DelegatedWorktreeBinding,
} from '../../../services/conversation/orchestration/DelegatedWorktree'
import { GIT_DIFF_CAP } from '../../../services/git-readonly-reader'
import {
  recoverDaemonWorkcopyCommand, runFreshDaemonWorkcopyCommand, type NativeWorkcopyCommandResult,
} from '../../../services/workcopy-use/native-command'
import { sameWorkcopy, WorkcopyUseConflict, type WorkcopyUseRegistry } from '../../../services/workcopy-use/registry'
import { apiChanges, apiInputs, apiPaths, apiReceiptSchema, apiWriteSchema, preservedContents, verifyApiOutput } from './workspaces-api'
import {
  apiIndex, applyCommand, checkPatch, conflict, contentsDigest, digest, directoryId, inspectCheckout,
  MAX_FILES, mergeSnapshots, observe, oid, samePath, statusDigest, verifyCheckout, verifyPhysicalCheckout, withScratch, type GitPatch, type GitSnapshot,
} from './workspaces-git'

const operationId = z.string().min(1).max(200)
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const parentSchema = z.strictObject({ operationId, snapshot: sha256 })
const preparedSchema = z.strictObject({
  version: z.literal(1), operationId,
  cwd: z.string().min(1).max(4096), head: z.string().regex(oid),
  project: workcopyIdentitySchema, identity: workcopyIdentitySchema,
  parents: z.array(parentSchema).max(16), initialTree: z.string().regex(oid),
})
const receiptSchema = z.strictObject({ workspace: preparedSchema, binding: delegatedWorktreeBindingSchema, initial: sha256.optional() })
const workspaceSchema = preparedSchema.extend({ snapshot: sha256.optional() })
const proofSchema = z.strictObject({
  prepared: sha256, tree: z.string().regex(oid), index: sha256, diff: sha256, contents: sha256, status: sha256,
  changes: z.array(z.strictObject({ path: z.string().min(1).max(4096), kind: z.enum(['A', 'M', 'D']) })).max(MAX_FILES),
})
export type CollaborationWorkspace = z.infer<typeof workspaceSchema>
type Parent = z.infer<typeof parentSchema>
type Inputs = { directory: string; registry: WorkcopyUseRegistry }
type Apply = { root: string; workspace: CollaborationWorkspace; assertCurrent(): void }
type Prepare = {
  root: string; head: string; operationId: string; parents: CollaborationWorkspace[]
  signal: AbortSignal; assertCurrent(): void
}

const queues = new Map<string, Promise<void>>()
const activeApi = new Set<string>()
type ApiResult = { outcome: 'written' | 'not-written'; observed: GitSnapshot }
type ApiVerification = { evidence: string; verify(result: NativeWorkcopyCommandResult): Promise<ApiResult> }
export class IntegrationNotStarted extends DaemonError {
  constructor() { super('E_UNAVAILABLE', '原合流命令未启动，请重新尝试该步骤。') }
}
async function serialize<Result>(identity: WorkcopyIdentity, action: () => Promise<Result>): Promise<Result> {
  const key = identity.commonId
  if (!key) conflict('缺少协作仓库身份。')
  const work = (queues.get(key) ?? Promise.resolve()).then(action)
  const settled = work.then(() => {}, () => {})
  queues.set(key, settled)
  try { return await work }
  finally { if (queues.get(key) === settled) queues.delete(key) }
}

function fence(signal: AbortSignal, assertCurrent: () => void): () => void {
  return () => {
    if (signal.aborted) throw new DaemonError('E_DENIED', '本次协作操作已取消。')
    assertCurrent()
  }
}

function reference(workspace: CollaborationWorkspace): Parent {
  if (!workspace.snapshot) conflict('依赖步骤尚未固定成果。')
  return { operationId: workspace.operationId, snapshot: workspace.snapshot }
}

function proof(workspace: CollaborationWorkspace, observed: GitSnapshot): string {
  const { tree, index, diff, contents, status, changes } = observed
  const { snapshot: _snapshot, ...prepared } = workspace
  return JSON.stringify(proofSchema.parse({ prepared: digest(JSON.stringify(prepared)), tree, index, diff: digest(diff), contents, status, changes }))
}

export class CollaborationWorkspaces {
  private readonly directory: string
  private readonly state: string
  private readonly storageId: string
  private readonly registry: WorkcopyUseRegistry
  private pinned?: WorkcopyIdentity

  constructor(input: Inputs) {
    this.directory = input.directory
    this.registry = input.registry
    directoryId(this.directory)
    this.state = join(this.directory, 'collaboration-workspaces')
    if (!lstatSync(this.state, { throwIfNoEntry: false })) mkdirSync(this.state, { mode: 0o700 })
    this.storageId = directoryId(this.state)
  }

  private path(id: string, suffix: 'json' | 'intent' | 'snapshot' | 'patch' | 'api-input' | 'api-write'): string {
    if (directoryId(this.state) !== this.storageId) conflict('协作快照目录已变化。')
    return join(this.state, `${digest(id)}.${suffix}`)
  }

  private receipt(id: string): z.infer<typeof receiptSchema> {
    return receiptSchema.parse(JSON.parse(readBounded(this.path(id, 'json'), 128 * 1024)))
  }

  private snapshot(id: string): string | undefined {
    const file = this.path(id, 'snapshot')
    return lstatSync(file, { throwIfNoEntry: false }) ? readBounded(file, 2 * 1024 * 1024) : undefined
  }

  async pin(root: string): Promise<string> {
    const project = inspectCheckout(root)
    if (!project.head) conflict('工程尚无可用的提交。')
    await withScratch(scratch => observe(project, scratch, () => {}, { clean: true }))
    await verifyCheckout(project, () => {}, undefined, digest(''))
    this.pinned = project
    return project.head
  }

  private assertManaged(binding: DelegatedWorktreeBinding, id: string): void {
    const container = join(this.directory, 'conversation-delegated-worktrees')
    if (binding.operationId !== `collaboration:${digest(id)}` || binding.daemonDirectory !== this.directory ||
      directoryId(this.directory) !== binding.daemonPhysicalId || directoryId(container) !== binding.containerPhysicalId ||
      !samePath(binding.identity.canonicalRoot, join(container, digest(binding.operationId)))) conflict('协作工作树的受管目录已变化。')
  }

  private binding(prepared: z.infer<typeof preparedSchema>): DelegatedWorktreeBinding {
    const original = this.receipt(prepared.operationId)
    const { binding } = original
    this.assertManaged(binding, prepared.operationId)
    if (JSON.stringify(original.workspace) !== JSON.stringify(prepared) ||
      prepared.cwd !== binding.identity.canonicalRoot || JSON.stringify(prepared.identity) !== JSON.stringify(binding.identity) ||
      prepared.project.commonId !== prepared.identity.commonId || prepared.project.head !== prepared.head ||
      prepared.identity.head !== prepared.head || prepared.identity.branch !== null ||
      sameWorkcopy(prepared.project, prepared.identity)) conflict('协作工作树或工程与原操作不一致。')
    verifyPhysicalCheckout(prepared.project)
    return binding
  }

  verifyIdentity(workspace: CollaborationWorkspace): void {
    const { snapshot: _snapshot, ...prepared } = workspaceSchema.parse(workspace)
    const binding = this.binding(prepared)
    verifyPhysicalCheckout(binding.identity)
  }

  verify(workspace: CollaborationWorkspace): void {
    const { snapshot, ...prepared } = workspaceSchema.parse(workspace)
    this.binding(prepared)
    const saved = this.snapshot(prepared.operationId)
    if (snapshot !== (saved === undefined ? undefined : digest(saved))) conflict('协作快照与原操作不一致。')
    const actual = inspectCheckout(prepared.cwd, prepared.identity)
    if (actual.head !== prepared.head || actual.branch !== null) conflict('协作工作树的固定提交或分支已变化。')
    if (saved !== undefined) {
      const evidence = proofSchema.parse(JSON.parse(saved))
      if (evidence.prepared !== digest(JSON.stringify(prepared)) || evidence.status !== statusDigest(prepared.identity) ||
        evidence.contents !== contentsDigest(prepared.cwd, evidence.changes)) conflict('协作成果在固定后发生了变化，请使用新的步骤尝试。')
    }
  }

  private assertIdle(workspace: CollaborationWorkspace): void {
    if (this.registry.facts(workspace.identity).some(use =>
      sameWorkcopy(use.identity, workspace.identity) && (use.kind !== 'consumer' || use.state === 'unknown'))) {
      throw new DaemonError('E_BUSY', '协作工作树仍有写入或清理未确认，请先核对原进程。')
    }
  }

  private async read(workspace: CollaborationWorkspace, scratch: string, guard: () => void,
    signal?: AbortSignal, check = false): Promise<GitSnapshot> {
    guard()
    const saved = this.snapshot(workspace.operationId)
    if (workspace.snapshot && (saved === undefined || digest(saved) !== workspace.snapshot)) conflict('协作快照与原操作不一致。')
    this.verifyIdentity(workspace)
    this.assertIdle(workspace)
    const observed = await observe(workspace.identity, scratch, guard, { check, signal })
    this.verifyIdentity(workspace)
    this.assertIdle(workspace)
    if (saved !== this.snapshot(workspace.operationId) || saved !== undefined && saved !== proof(workspace, observed)) {
      conflict('协作成果在固定后发生了变化，请使用新的步骤尝试。')
    }
    guard()
    return observed
  }

  private async apiBefore(current: CollaborationWorkspace, paths: string[], scratch: string, signal: AbortSignal, guard: () => void) {
    guard()
    if (current.snapshot || this.snapshot(current.operationId) !== undefined) conflict('协作成果已经固定，不能重新生成文件。')
    this.verifyIdentity(current)
    this.assertIdle(current)
    const before = await observe(current.identity, scratch, guard, { signal, unchangedIndex: true })
    const initial = digest(proof(current, before))
    if (before.tree !== current.initialTree || this.receipt(current.operationId).initial !== initial) {
      conflict('API 开发的初始工作树已变化或缺少原始凭据。')
    }
    const input = apiInputs(current.cwd, paths)
    const build = await apiIndex(current.identity, scratch, guard, signal, before, input.files)
    const receipt = JSON.stringify({ paths, revision: digest(JSON.stringify([initial, input.revision])) })
    const verifyInput = (): void => {
      this.verifyIdentity(current)
      if (this.receipt(current.operationId).initial !== initial || this.snapshot(current.operationId) !== undefined ||
        apiInputs(current.cwd, paths).revision !== input.revision ||
        contentsDigest(current.cwd, before.changes) !== before.contents) conflict('API 开发的原文件或上游改动已变化。')
    }
    guard()
    await verifyCheckout(current.identity, guard, signal, before.status)
    this.assertIdle(current)
    verifyInput()
    return { before, files: input.files, receipt, build, verifyInput }
  }

  async readApiFiles(workspace: CollaborationWorkspace, paths: string[], signal: AbortSignal,
    assertCurrent: () => void): Promise<{ path: string; content: string | null }[]> {
    const guard = fence(signal, assertCurrent)
    guard()
    const current = workspaceSchema.parse(workspace)
    const selected = apiPaths(paths)
    const original = this.path(current.operationId, 'api-input')
    if (lstatSync(original, { throwIfNoEntry: false })) {
      const saved = apiReceiptSchema.parse(JSON.parse(readBounded(original, 32768)))
      if (JSON.stringify(saved.paths) !== JSON.stringify(selected)) conflict('本次 API 开发的文件清单已变化。')
    }
    const files = await withScratch(async scratch => {
      const input = await this.apiBefore(current, selected, scratch, signal, guard)
      const file = this.path(current.operationId, 'api-input')
      if (!lstatSync(file, { throwIfNoEntry: false })) writeExclusiveAtomic(file, input.receipt)
      else if (readBounded(file, 32768) !== input.receipt) conflict('本次 API 开发的文件清单或输入版本已变化。')
      return input.files
    })
    guard()
    return files
  }

  async writeApiFiles(workspace: CollaborationWorkspace, files: { path: string; content: string }[], signal: AbortSignal,
    assertCurrent: () => void): Promise<void> {
    const guard = fence(signal, assertCurrent)
    guard()
    const current = workspaceSchema.parse(workspace)
    const file = this.path(current.operationId, 'api-input')
    if (!lstatSync(file, { throwIfNoEntry: false })) conflict('尚未核实本次 API 开发的文件输入。')
    const saved = readBounded(file, 32768)
    const paths = apiPaths(apiReceiptSchema.parse(JSON.parse(saved)).paths)
    const changes = apiChanges(files, paths)
    const intent = this.path(current.operationId, 'api-write')
    if (activeApi.has(intent) || lstatSync(intent, { throwIfNoEntry: false })) {
      throw new DaemonError('E_UNKNOWN', 'API 写入已有记录，请核对原结果，未重复写入。', 'unknown')
    }
    activeApi.add(intent)
    try {
      await withScratch(async scratch => {
        const input = await this.apiBefore(current, paths, scratch, signal, guard)
        if (saved !== input.receipt) conflict('API 开发输入与原文件版本不符。')
        const { delta, expected, output } = await input.build(changes)
        guard()
        input.verifyInput()
        const plan = JSON.stringify(apiWriteSchema.parse({
          version: 1, initial: digest(proof(current, input.before)), input: digest(saved), index: input.before.index,
          patch: digest(delta.diff), tree: expected.tree, diff: digest(expected.diff), output,
          preserved: preservedContents(current.cwd, paths, input.before),
        }))
        writeExclusiveAtomic(this.path(current.operationId, 'api-write'), plan)
        const verifyInput = (): void => {
          input.verifyInput()
          if (readBounded(this.path(current.operationId, 'api-input'), 32768) !== saved ||
            readBounded(this.path(current.operationId, 'api-write'), 32768) !== plan) conflict('API 开发的输入或写入凭据已变化。')
        }
        await this.write(current.identity, input.before, delta, scratch, `api:${digest(current.operationId)}`, guard, signal, verifyInput, {
          evidence: digest(plan), verify: result => this.apiResult(current, saved, plan, result, guard, signal),
        })
        this.assertIdle(current)
      })
      guard()
    } finally { activeApi.delete(intent) }
  }

  private async apiResult(current: CollaborationWorkspace, saved: string, plan: string | undefined,
    result: NativeWorkcopyCommandResult | null, guard: () => void, signal?: AbortSignal): Promise<ApiResult> {
    const { operationId: id, identity, cwd } = current
    const command = `collaboration-api:${digest(id)}`
    const input = apiReceiptSchema.parse(JSON.parse(saved))
    const paths = apiPaths(input.paths)
    const expected = plan === undefined ? undefined : apiWriteSchema.parse(JSON.parse(plan))
    const initial = this.receipt(id).initial
    if (!initial || expected && (expected.initial !== initial || expected.input !== digest(saved))) conflict('API 写入与原输入不一致。')
    if (result && (!expected || result.operationId !== command || !result.cleanupConfirmed || result.aborted ||
      result.failedToStart !== (result.code === null))) conflict('原 Git 命令没有可确认的结果。')
    const check = (): void => {
      guard()
      this.verifyIdentity(current)
      const target = this.path(id, 'api-write')
      const patch = this.path(command, 'patch')
      if (this.receipt(id).initial !== initial || readBounded(this.path(id, 'api-input'), 32768) !== saved ||
        (lstatSync(target, { throwIfNoEntry: false }) ? readBounded(target, 32768) : undefined) !== plan ||
        (result || lstatSync(patch, { throwIfNoEntry: false })) && digest(readBounded(patch, GIT_DIFF_CAP)) !== expected?.patch) {
        conflict('API 写入凭据已变化。')
      }
      if (this.registry.facts(identity).some(use => !result || use.kind !== 'tree-change' || use.owner.kind !== 'git' ||
        use.owner.id !== command || use.identity.id !== identity.id || use.identity.revision !== identity.revision)) {
        conflict('存在其他未确认的工作树登记。')
      }
    }
    check()
    const observed = await withScratch(scratch => observe(identity, scratch, guard, { signal, unchangedIndex: true }))
    await verifyCheckout(identity, guard, signal, observed.status)
    check()
    const snapshot = this.snapshot(id)
    const evidence = proof(current, observed)
    if (result?.code === 0 && expected) {
      verifyApiOutput(cwd, paths, expected, observed)
      if (snapshot !== undefined && snapshot !== evidence || current.snapshot && current.snapshot !== digest(evidence)) {
        conflict('原 API 成果快照与工作树不一致。')
      }
      if (snapshot === undefined) writeExclusiveAtomic(this.path(id, 'snapshot'), evidence)
      return { outcome: 'written', observed }
    }
    if (snapshot !== undefined || current.snapshot || digest(evidence) !== initial || contentsDigest(cwd, observed.changes) !== observed.contents ||
      digest(JSON.stringify([initial, apiInputs(cwd, paths).revision])) !== input.revision) {
      conflict('无法确认工作树保持了写入前的原始内容。')
    }
    return { outcome: 'not-written', observed }
  }

  async reconcileApiFiles(workspace: CollaborationWorkspace): Promise<'written' | 'not-written'> {
    try {
      const current = workspaceSchema.parse(workspace)
      this.verifyIdentity(current)
      const intent = this.path(current.operationId, 'api-write')
      if (activeApi.has(intent)) conflict('API 写入仍在结算。')
      activeApi.add(intent)
      try {
        return await serialize(current.identity, async () => {
          const saved = readBounded(this.path(current.operationId, 'api-input'), 32768)
          const plan = lstatSync(intent, { throwIfNoEntry: false }) ? readBounded(intent, 32768) : undefined
          const verify = (result: NativeWorkcopyCommandResult | null) => this.apiResult(current, saved, plan, result, () => {})
          let verified: ApiResult | undefined
          const result = await recoverDaemonWorkcopyCommand(current.cwd, `collaboration-api:${digest(current.operationId)}`, {
            ...this.admission(current.identity),
            verification: { evidence: digest(plan ?? ''), beforeRelease: async original => { verified = await verify(original) } },
          })
          if (!result) verified = await verify(null)
          if (!verified) conflict('原 API 写入进程尚未确认清理。')
          this.assertIdle(current)
          return verified.outcome
        })
      } finally { activeApi.delete(intent) }
    } catch {
      throw new DaemonError('E_UNKNOWN', '无法核对原 API 写入和清理结果，请保留原工作副本，未重新写入。', 'unknown')
    }
  }

  async capture(workspace: CollaborationWorkspace, options: { check?: boolean; readOnly?: boolean } = {}):
    Promise<{ workspace: CollaborationWorkspace; files: string[]; diff: string }> {
    const current = workspaceSchema.parse(workspace)
    return withScratch(async scratch => {
      const observed = await this.read(current, scratch, () => {}, undefined, options.check)
      if (options.readOnly && observed.tree !== current.initialTree) conflict('只读检查的工作副本发生了变化，请核对来源后重试该项。')
      if (observed.report) conflict(`Git 差异检查未通过。${observed.report}`)
      const evidence = proof(current, observed)
      const snapshot = digest(evidence)
      const existing = this.snapshot(current.operationId)
      if (existing === undefined && lstatSync(this.path(current.operationId, 'api-input'), { throwIfNoEntry: false })) {
        conflict('尚未核实本次 API 开发的写入结果。')
      }
      if (existing === undefined) writeExclusiveAtomic(this.path(current.operationId, 'snapshot'), evidence)
      else if (existing !== evidence) conflict('本次改动与已固定的协作成果不一致。')
      return { workspace: { ...current, snapshot }, files: observed.changes.map(change => change.path), diff: observed.diff }
    })
  }

  async checks(workspace: CollaborationWorkspace, signal: AbortSignal, assertCurrent: () => void): Promise<{ passed: boolean; report: string }> {
    const guard = fence(signal, assertCurrent)
    const current = workspaceSchema.parse(workspace)
    const observed = await withScratch(scratch => this.read(current, scratch, guard, signal, true))
    guard()
    return observed.report ? { passed: false, report: observed.report } : { passed: true, report: 'git diff --check 通过。' }
  }

  hasIntegration(operationId: string): boolean {
    const command = `collaboration-integrate:${digest(operationId)}`
    return Boolean(lstatSync(this.path(command, 'patch'), { throwIfNoEntry: false })) ||
      this.registry.facts().some(use => use.owner.kind === 'git' && use.owner.id === command)
  }

  async prepare(input: Prepare & { existingOnly?: boolean }): Promise<CollaborationWorkspace> {
    const { root, head, signal } = input
    const guard = fence(signal, () => input.assertCurrent())
    guard()
    const project = this.pinned?.canonicalRoot === root && this.pinned.head === head ? this.pinned : inspectCheckout(root)
    if (project.head !== head) conflict('工程已不在协作开始时的提交。')
    const verifyProject = () => verifyCheckout(project, guard, signal, digest(''))
    const id = operationId.parse(input.operationId)
    const operation = `integrate:${digest(id)}`
    const dependencies = z.array(workspaceSchema).max(16).parse(input.parents)
    const parents = dependencies.map(reference).sort((left, right) => left.snapshot < right.snapshot ? -1 : left.snapshot > right.snapshot ? 1 : 0)
    const intent = this.path(id, 'intent')
    const requested = digest(JSON.stringify([project, parents]))
    for (const parent of dependencies) {
      if (parent.operationId === id || parent.project.revision !== project.revision || parent.head !== head) {
        conflict('依赖步骤不属于原工程、尝试或固定基线。')
      }
      this.verifyIdentity(parent)
      const saved = this.snapshot(parent.operationId)
      if (!saved || digest(saved) !== parent.snapshot) conflict('依赖步骤已不匹配原快照。')
      const evidence = proofSchema.parse(JSON.parse(saved))
      await verifyCheckout(parent.identity, guard, signal, evidence.status)
      if (contentsDigest(parent.cwd, evidence.changes) !== evidence.contents) conflict('依赖步骤的原文件已变化。')
      this.assertIdle(parent)
    }
    return withScratch(async scratch => {
      const baseline = await observe(project, scratch, guard, { clean: true, signal })
      const binding = await serialize(project, async () => {
        await verifyProject()
        if (!lstatSync(intent, { throwIfNoEntry: false })) {
          if (input.existingOnly || this.hasIntegration(id)) conflict('缺少原合流的工程和依赖凭据。')
          writeExclusiveAtomic(intent, requested)
        } else if (readBounded(intent, 64) !== requested) conflict('原协作操作绑定了不同的工程、基线或依赖成果。')
        return prepareDelegatedWorktree({
          directory: this.directory, registry: this.registry, parentRoot: project.canonicalRoot, pinnedParent: project,
          operationId: `collaboration:${digest(id)}`, signal, assertCurrent: guard, existingOnly: input.existingOnly,
        })
      })
      const identity = binding.identity, cwd = identity.canonicalRoot
      guard()
      this.assertManaged(binding, id)
      const receipt = this.path(id, 'json')
      const original = lstatSync(receipt, { throwIfNoEntry: false }) ? this.receipt(id) : undefined
      if (original && JSON.stringify(original.workspace.parents) !== JSON.stringify(parents)) conflict('原协作操作绑定了不同的依赖成果。')
      const merge = () => this.integrate(project, identity, parents, scratch, guard, signal)
      const restored = !original && parents.length
        ? await this.recoverIntegration(identity, operation, baseline.index, merge, scratch, guard, signal)
        : undefined
      if (input.existingOnly && !original && !restored) {
        throw new DaemonError('E_UNKNOWN', '缺少原合流命令的写入凭据，请核对原工作副本。', 'unknown')
      }
      const before = restored ?? await observe(identity, scratch, guard, { clean: !original, signal })
      const merged = parents.length && !restored ? await merge() : before
      const workspace = preparedSchema.parse({ version: 1, operationId: id, project, identity, head, cwd, parents, initialTree: merged.tree })
      await verifyProject()
      if (original) {
        if (JSON.stringify(original.workspace) !== JSON.stringify(workspace) || JSON.stringify(original.binding) !== JSON.stringify(binding) ||
          before.tree !== original.workspace.initialTree || original.initial && original.initial !== digest(proof(workspace, before))) {
          conflict('原协作工作树已变化，不能按旧操作重新准备。')
        }
        const saved = this.snapshot(id)
        const recovered = saved === undefined ? workspace : { ...workspace, snapshot: digest(saved) }
        this.verify(recovered)
        this.assertIdle(workspace)
        guard()
        return recovered
      }
      let initial = before
      if (merged.diff && !restored) {
        initial = await this.write(identity, before, merged, scratch, operation, guard, signal)
        await verifyProject()
      }
      await verifyCheckout(identity, guard, signal, initial.status)
      this.assertManaged(binding, id)
      if (readBounded(intent, 64) !== requested) conflict('原合流的工程或依赖已变化。')
      if (contentsDigest(cwd, initial.changes) !== initial.contents) conflict('协作工作树在准备期间发生了变化。')
      const record = receiptSchema.parse({ workspace, binding, initial: digest(proof(workspace, initial)) })
      writeExclusiveAtomic(this.path(id, 'json'), JSON.stringify(record))
      guard()
      return workspace
    })
  }

  private async recoverIntegration(target: WorkcopyIdentity, operation: string, index: string, merge: () => Promise<GitPatch>,
    scratch: string, guard: () => void, signal: AbortSignal): Promise<GitSnapshot | undefined> {
    const id = `collaboration-${operation}`
    const root = target.canonicalRoot
    return serialize(target, async () => {
      guard()
      let verified: GitSnapshot | undefined
      const result = await recoverDaemonWorkcopyCommand(root, id, {
        ...this.admission(target),
        verification: { beforeRelease: async original => {
          guard()
          if (original.failedToStart && original.cleanupConfirmed) {
            await observe(target, scratch, guard, { clean: true, signal })
            return
          }
          if (original.operationId !== id || !original.cleanupConfirmed || original.aborted || original.code !== 0) {
            conflict('Git 未确认原合流命令成功，请保留工作副本并核对。')
          }
          const expected = await merge()
          const actual = await observe(target, scratch, guard, { unchangedIndex: true, signal })
          if (!expected.diff || actual.index !== index || actual.tree !== expected.tree || actual.diff !== expected.diff ||
            readBounded(this.path(id, 'patch'), GIT_DIFF_CAP) !== expected.diff) {
            conflict('原合流结果与依赖快照、索引或补丁不一致，请核对原工作副本。')
          }
          verified = actual
        } },
      })
      if (!result) return
      if (result.failedToStart && result.cleanupConfirmed) throw new IntegrationNotStarted()
      if (!verified) throw new DaemonError('E_UNKNOWN', '原合流命令的进程和写入结果待核对。', 'unknown')
      const blockers = this.registry.facts(target)
      if (blockers.length) throw new WorkcopyUseConflict(blockers)
      guard()
      return verified
    })
  }

  private async integrate(project: WorkcopyIdentity, target: WorkcopyIdentity, parents: Parent[],
    scratch: string, guard: () => void, signal: AbortSignal): Promise<GitPatch> {
    const nodes = new Map<string, { workspace: CollaborationWorkspace; ancestors: Set<string> }>()
    const visiting = new Set<string>()
    const visit = (ref: Parent): Set<string> => {
      const known = nodes.get(ref.snapshot)
      if (known) return known.ancestors
      if (visiting.has(ref.snapshot) || visiting.size + nodes.size >= 128) conflict('协作依赖有循环或超出范围。')
      visiting.add(ref.snapshot)
      const { workspace } = this.receipt(ref.operationId)
      const saved = this.snapshot(ref.operationId)
      if (workspace.operationId !== ref.operationId || workspace.project.revision !== project.revision ||
        saved === undefined || digest(saved) !== ref.snapshot) conflict('依赖步骤已不匹配原快照。')
      const ancestors = new Set([ref.snapshot])
      for (const parent of workspace.parents) for (const key of visit(parent)) ancestors.add(key)
      visiting.delete(ref.snapshot)
      nodes.set(ref.snapshot, { workspace: { ...workspace, snapshot: ref.snapshot }, ancestors })
      return ancestors
    }
    const all = new Set<string>()
    for (const parent of parents) for (const key of visit(parent)) all.add(key)
    const trees = new Map<string, string>()
    const tree = async (key: string): Promise<string> => {
      const known = trees.get(key)
      if (known) return known
      const node = nodes.get(key)
      if (!node) conflict('缺少依赖步骤的原工作树。')
      const observed = await this.read(node.workspace, scratch, guard, signal)
      trees.set(key, observed.tree)
      return observed.tree
    }
    for (const parent of parents) await tree(parent.snapshot)
    return mergeSnapshots(target, scratch, guard, signal, async (base, merge) => {
      const resolved = new Map<string, string>()
      const combine = async (keys: Set<string>): Promise<string> => {
        const tips = [...keys].filter(key => ![...keys].some(other =>
          key !== other && nodes.get(other)?.ancestors.has(key))).sort()
        const cacheKey = tips.join(',')
        const cached = resolved.get(cacheKey)
        if (cached) return cached
        let result = base
        const included = new Set<string>()
        for (const key of tips) {
          const node = nodes.get(key)
          if (!node) conflict('缺少协作依赖关系。')
          const common = new Set([...node.ancestors].filter(ancestor => included.has(ancestor)))
          const next = await tree(key)
          result = included.size ? await merge(await combine(common), result, next) : next
          for (const ancestor of node.ancestors) included.add(ancestor)
        }
        resolved.set(cacheKey, result)
        return result
      }
      return combine(all)
    })
  }

  async apply(input: Apply): Promise<void> {
    const current = workspaceSchema.parse(input.workspace)
    const selected = reference(current)
    const guard = (): void => input.assertCurrent()
    guard()
    const project = current.project
    if (!isAbsolute(input.root) || !samePath(input.root, project.canonicalRoot)) conflict('只能写回原工程，工程目录已变化。')
    await withScratch(async scratch => {
      const patch = await this.read(current, scratch, guard, undefined, true)
      if (patch.report) conflict('协作改动未通过 Git 差异检查。')
      if (patch.changes.some(change => change.kind === 'D')) conflict('补丁会删除原工程文件，请单独核对这些改动。')
      const before = await observe(project, scratch, guard, { clean: true })
      if (!patch.diff) return
      const verifySource = (): void => {
        this.verify(current)
        this.assertIdle(current)
      }
      await this.write(project, before, patch, scratch, `apply:${selected.snapshot}`, guard, undefined, verifySource)
    })
  }

  private admission(target: WorkcopyIdentity) {
    const { id, revision, physicalId, commonId } = target
    const expected = { id, revision }
    return { directory: this.directory, registry: this.registry, expected, pinnedParent: { ...expected, physicalId, commonId } }
  }

  async reconcileApply(input: Apply): Promise<'applied' | 'not-started'> {
    const guard = (): void => input.assertCurrent()
    guard()
    try {
      const current = workspaceSchema.parse(input.workspace)
      const selected = reference(current)
      this.verifyIdentity(current)
      const project = current.project
      if (!isAbsolute(input.root) || !samePath(input.root, project.canonicalRoot)) conflict('只能核对原工程。')
      const root = project.canonicalRoot
      const id = `collaboration-apply:${selected.snapshot}`
      const saved = this.snapshot(current.operationId)
      if (!saved || digest(saved) !== selected.snapshot) conflict('原协作成果的快照已变化。')
      const proof = proofSchema.parse(JSON.parse(saved))
      if (proof.prepared !== digest(JSON.stringify(this.receipt(current.operationId).workspace))) conflict('原协作成果不属于此工作树。')
      return await serialize(project, async () => {
        guard()
        await verifyCheckout(project, guard)
        const result = await recoverDaemonWorkcopyCommand(root, id, this.admission(project))
        guard()
        if (this.registry.facts(project).some(use => use.kind !== 'consumer' || use.state === 'unknown')) {
          conflict('原工程仍有未确认的写入。')
        }
        const notStarted = !result || result.failedToStart && result.cleanupConfirmed
        if (!notStarted && (!result.cleanupConfirmed || result.aborted || result.code !== 0 || result.operationId !== id)) {
          conflict('Git 未确认原补丁命令成功。')
        }
        const actual = await withScratch(scratch => observe(project, scratch, guard, { clean: notStarted, unchangedIndex: true }))
        guard()
        await verifyCheckout(project, guard, undefined, actual.status)
        if (actual.contents !== contentsDigest(root, actual.changes)) {
          conflict('原工程在核对期间发生变化。')
        }
        if (notStarted) return 'not-started'
        if (actual.tree !== proof.tree || digest(actual.diff) !== proof.diff ||
          readBounded(this.path(id, 'patch'), GIT_DIFF_CAP) !== actual.diff) conflict('原补丁与工程改动不一致。')
        return 'applied'
      })
    } catch {
      guard()
      throw new DaemonError('E_UNKNOWN', '无法确认原补丁的写入结果，请核对原工程和工作副本，未重新应用。', 'unknown')
    }
  }

  private async write(target: WorkcopyIdentity, before: GitSnapshot, patch: GitPatch, scratch: string,
    operation: string, guard: () => void, signal?: AbortSignal, verifySource?: () => void, api?: ApiVerification): Promise<GitSnapshot> {
    const root = target.canonicalRoot
    const id = `collaboration-${operation}`
    const admission = this.admission(target)
    const baseline = contentsDigest(root, patch.changes, true)
    return serialize(target, async () => {
      guard()
      const previous = api ? null : await recoverDaemonWorkcopyCommand(root, id, admission)
      if (previous) throw new DaemonError('E_UNKNOWN', '原补丁命令已有记录，请核对原结果，未重复写入。', 'unknown')
      const blockers = this.registry.facts(target)
      if (blockers.length) throw new WorkcopyUseConflict(blockers)
      await checkPatch(target, scratch, patch.diff, guard, signal)
      const file = this.path(id, 'patch')
      if (!lstatSync(file, { throwIfNoEntry: false })) writeExclusiveAtomic(file, patch.diff)
      const assertCurrent = (): void => {
        guard()
        verifySource?.()
        inspectCheckout(root, target)
        if (readBounded(this.path(id, 'patch'), GIT_DIFF_CAP) !== patch.diff || statusDigest(target) !== before.status ||
          contentsDigest(root, patch.changes, true) !== baseline) {
          conflict('补丁或目标文件已变化，未写入。')
        }
      }
      let verified: ApiResult | undefined
      const result = await runFreshDaemonWorkcopyCommand(root, {
        operationId: id, executable: 'git', ...applyCommand(target, file), redactOutput: () => '',
      }, {
        ...admission, signal, assertCurrent,
        verification: api && { evidence: api.evidence, beforeRelease: async original => { verified = await api.verify(original) } },
      })
      if (result.failedToStart && result.cleanupConfirmed) throw new DaemonError('E_UNAVAILABLE', 'Git 补丁命令未启动。')
      if (verified?.outcome === 'not-written') conflict('Git 未写入本次 API 改动。')
      try {
        if (!result.cleanupConfirmed || result.aborted || result.code !== 0) conflict('Git 未确认补丁写入。')
        if (api) {
          if (!verified) conflict('API 写入结果尚未核对。')
          return verified.observed
        }
        const after = await observe(target, scratch, guard, { signal })
        if (after.index !== before.index || after.tree !== patch.tree || after.diff !== patch.diff) conflict('写入结果与快照不符。')
        return after
      } catch {
        throw new DaemonError('E_UNKNOWN', '补丁命令已派发，结果或清理尚未核实，请检查原工作树。', 'unknown')
      }
    })
  }
}

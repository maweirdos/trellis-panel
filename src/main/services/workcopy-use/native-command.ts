import { spawn, execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { processOwnerSchema, type ProcessOwner } from '../../../shared/daemon/identity'
import {
  workcopyIdentitySchema, workcopyLeaseSchema, workcopyObservationSchema, workcopyOwnerSchema,
  type WorkcopyLease, type WorkcopyObservation, type WorkcopyRelease,
} from '../../../shared/workcopy-use'
import { DaemonError } from '../../platform/errors'
import { fileVersion, readBounded, writeExclusive, writeExclusiveAtomic } from '../../platform/files'
import { powershellPath, processIdentity, sameOwner } from '../../platform/windows-native'
import { resolveWorkcopy } from './identity'
import { workcopyJobLauncher } from './job-launcher'
import type { WorkcopyUseRegistry } from './registry'

const resultSchema = z.object({
  code: z.number().int().nullable(), stdout: z.string().max(4 * 1024 * 1024), stderr: z.string().max(4 * 1024 * 1024),
  aborted: z.boolean(), failedToStart: z.boolean(), cleanupConfirmed: z.boolean(), operationId: z.string().min(1).max(200)
}).strict()
export type NativeWorkcopyCommandResult = z.infer<typeof resultSchema>
const receiptSchema = z.object({
  version: z.literal(1), id: z.string().min(1).max(200), root: z.string().min(1).max(4096), digest: z.string().length(64),
  host: processOwnerSchema, lease: workcopyLeaseSchema, ownsLease: z.boolean(),
  launchDigest: z.string().length(64).optional(), admissionDigest: z.string().length(64).optional(),
  state: z.enum(['prepared', 'dispatched', 'completed', 'unknown']), result: resultSchema.optional()
}).strict()
type CommandReceipt = z.infer<typeof receiptSchema>
const pinnedParentSchema = workcopyIdentitySchema.pick({ id: true, revision: true, physicalId: true, commonId: true })
type PinnedParent = z.infer<typeof pinnedParentSchema>
const admissionReceiptSchema = z.strictObject({
  version: z.literal(1), id: receiptSchema.shape.id, root: receiptSchema.shape.root, digest: receiptSchema.shape.digest,
  directoryId: z.string().min(1), daemonDirectoryId: z.string().min(1), host: processOwnerSchema,
  owner: workcopyOwnerSchema, token: z.string().uuid(), pinnedParent: pinnedParentSchema, expected: workcopyObservationSchema,
  launchDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  pendingVersion: z.string().min(1).optional(),
  evidence: z.string().regex(/^[a-f0-9]{64}$/).optional(),
})
export type NativeWorkcopyCommand = {
  /** Native operation identity retained by the caller, never a new ID on retry. */
  operationId: string
  executable: string
  args: string[]
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  /** An enclosing native preparation already holds writer/tree-change admission. */
  lease?: WorkcopyLease
  redactOutput?: (value: string) => string
  maxOutputBytes?: number
  maxErrorBytes?: number
}
const pending = new Map<string, Promise<NativeWorkcopyCommandResult>>()
const pendingDigests = new Map<string, string>()
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const settlementSchema = z.strictObject({ digest: z.string().length(64), result: resultSchema })
function readReceipt(file: string): CommandReceipt {
  const record = receiptSchema.parse(JSON.parse(readBounded(file, Math.min(statSync(file).size + 1, 32 * 1024 * 1024))))
  const settlement = join(dirname(file), 'settlement.json')
  if (!record.admissionDigest || !lstatSync(settlement, { throwIfNoEntry: false })) return record
  const saved = settlementSchema.parse(JSON.parse(readBounded(settlement, 32 * 1024 * 1024)))
  if (record.state === 'completed' || saved.digest !== hash([fileVersion(file), record, saved.result]) || !saved.result.cleanupConfirmed ||
    saved.result.operationId !== record.id || !matchesNativeResult(dirname(file), saved.result)) {
    throw new DaemonError('E_UNKNOWN', '原派发记录与进程结算凭据不一致。', 'unknown')
  }
  return { ...record, state: 'completed', result: saved.result }
}
const publicationWaits = [10, 25, 50, 100, 200, 400, 800, ...Array<number>(8).fill(1000)]

function publicationDelay(error: unknown, attempt: number): number {
  if (process.platform !== 'win32' ||
    !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  const wait = publicationWaits[attempt]
  if (wait === undefined) throw new DaemonError('E_BUSY', '工作副本的命令记录仍被占用，请稍后核对原操作。')
  return wait
}

function assertPending(path: string, intent: z.infer<typeof admissionReceiptSchema>): void {
  if (!intent.launchDigest || !intent.pendingVersion || fileVersion(path) !== intent.pendingVersion ||
    readBounded(path, 64) !== hash({ ...intent, pendingVersion: undefined })) {
    throw new DaemonError('E_UNKNOWN', '原命令的未派发凭据已变化。', 'unknown')
  }
}

function* receiptUpdate(file: string, previous: CommandReceipt, value: CommandReceipt, verify?: () => void): Generator<number> {
  const text = JSON.stringify(receiptSchema.parse(value))
  const original = JSON.stringify(receiptSchema.parse(previous))
  const directory = commandDirectoryIdentity(dirname(file))
  // A new receipt can be open without delete sharing for several seconds on Windows.
  // Only retry publication. The lease, authority and both files are checked on every attempt.
  const temporary = `${file}.${randomUUID()}.tmp`
  const prior = fileVersion(file)
  if (!prior || JSON.stringify(readReceipt(file)) !== original) throw new DaemonError('E_UNKNOWN', '原命令回执已变化。', 'unknown')
  writeExclusive(temporary, text)
  const staged = fileVersion(temporary)
  let published = false
  try {
    for (let attempt = 0; ; attempt++) {
      verify?.()
      if (!staged || directory !== commandDirectoryIdentity(dirname(file)) ||
        fileVersion(file) !== prior || fileVersion(temporary) !== staged) {
        throw new DaemonError('E_UNKNOWN', '原生命令回执已变化，未覆盖原记录。', 'unknown')
      }
      try {
        renameSync(temporary, file)
        published = true
        return
      } catch (error) {
        yield publicationDelay(error, attempt)
      }
    }
  } finally {
    if (!published && staged && directory === commandDirectoryIdentity(dirname(file)) && fileVersion(temporary) === staged) unlinkSync(temporary)
  }
}

async function saveReceipt(file: string, previous: CommandReceipt, next: CommandReceipt, verify?: () => void): Promise<void> {
  const version = fileVersion(file)
  try {
    for (const wait of receiptUpdate(file, previous, next, verify)) await delay(wait)
  } catch (error) {
    // A long-lived Windows handle may keep the original readable but deny replacement.
    // Only a confirmed native result can be published alongside that exact dispatch.
    if (!(error instanceof DaemonError) || error.code !== 'E_BUSY' || !previous.admissionDigest ||
      previous.state === 'prepared' || next.state !== 'completed' || !next.result?.cleanupConfirmed) throw error
    verify?.()
    const directory = dirname(file)
    if (!version || fileVersion(file) !== version || hash(readReceipt(file)) !== hash(previous) ||
      !matchesNativeResult(directory, next.result)) throw error
    const result = resultSchema.parse(next.result)
    writeExclusiveAtomic(join(directory, 'settlement.json'), JSON.stringify({ digest: hash([version, previous, result]), result }))
    verify?.()
    assertResult(directory, next, next.result)
  }
}

type ResultVerification = {
  evidence: string
  beforeRelease(result: NativeWorkcopyCommandResult): Promise<void>
}

type DaemonCommandAdmission = {
  directory: string
  registry: WorkcopyUseRegistry
  pinnedParent: PinnedParent
  expected: WorkcopyObservation
  signal?: AbortSignal
  assertCurrent(): void
  verification?: ResultVerification
}
function location(stateDirectory: string, root: string, id: string): { directory: string; file: string } {
  z.string().min(1).max(200).parse(id)
  // Keep the original lexical root in the key: cleanup also works if it moves.
  const directory = join(stateDirectory, 'workcopy-commands', hash([root.toLowerCase(), id]))
  return { directory, file: join(directory, 'operation.json') }
}
function unknown(id: string, stdout = '', stderr = ''): NativeWorkcopyCommandResult {
  return { code: null, stdout, stderr, aborted: true, failedToStart: false, cleanupConfirmed: false, operationId: id }
}
async function originalHostIsLiveElsewhere(host: ProcessOwner): Promise<boolean> {
  if (host.pid === process.pid) return false
  const current = await processIdentity(host.pid)
  return current !== null && sameOwner(current, host)
}
async function cleanup(directory: string, record: CommandReceipt, assertCommandFiles?: () => void): Promise<boolean> {
  if (await originalHostIsLiveElsewhere(record.host)) return false
  assertCommandFiles?.()
  const file = workcopyJobLauncher(dirname(dirname(directory)))
  return new Promise((accept) => {
    execFile(powershellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, '-Mode', 'cleanup', '-SpecPath', join(directory, 'launch.json')], {
      windowsHide: true, timeout: 15_000, maxBuffer: 32 * 1024, encoding: 'utf8'
    }, (error, stdout) => {
      if (error) { accept(false); return }
      try { accept(z.object({ cleaned: z.boolean() }).strict().parse(JSON.parse(stdout.replace(/^\uFEFF/, '').trim())).cleaned) }
      catch { accept(false) }
    })
  })
}
function nativeResult(directory: string, id: string, stdout: string, stderr: string): NativeWorkcopyCommandResult | undefined {
  const file = join(directory, 'result.json')
  if (!existsSync(file)) return undefined
  const value = z.object({ code: z.number().int().nullable(), aborted: z.boolean(), failedToStart: z.boolean(), cleanupConfirmed: z.literal(true) }).strict().parse(JSON.parse(readBounded(file, 4096)))
  return { ...value, stdout, stderr, operationId: id }
}

function matchesNativeResult(directory: string, result: NativeWorkcopyCommandResult): boolean {
  const native = nativeResult(directory, result.operationId, result.stdout, result.stderr)
  return Boolean(native && native.code === result.code && native.aborted === result.aborted &&
    native.failedToStart === result.failedToStart && native.cleanupConfirmed === result.cleanupConfirmed)
}

function assertResult(directory: string, completed: CommandReceipt, result: NativeWorkcopyCommandResult): void {
  if (result.operationId !== completed.id || JSON.stringify(readReceipt(join(directory, 'operation.json'))) !== JSON.stringify(completed) ||
    ((!result.failedToStart || existsSync(join(directory, 'result.json'))) && !matchesNativeResult(directory, result))) {
    throw new DaemonError('E_UNKNOWN', '原命令的进程结果与回执不一致。', 'unknown')
  }
}
/** Never replays the command. Reconciles and stops only its original named job. */
export async function recoverNativeWorkcopyCommand(root: string, operationId: string): Promise<NativeWorkcopyCommandResult> {
  const { releaseWorkcopyUse, workcopyUseClientContext } = await import('./client')
  const { directory, file } = location((await workcopyUseClientContext()).directory, root, operationId)
  if (!existsSync(file)) throw new DaemonError('E_CONFLICT', '未找到原生命令回执；不能重建命令身份。')
  const running = pending.get(file)
  if (running) return running
  const record = readReceipt(file)
  if (record.admissionDigest) {
    const text = readBounded(join(directory, 'admission.json'), 32 * 1024)
    if (record.admissionDigest !== hash(text) || admissionReceiptSchema.parse(JSON.parse(text)).evidence) {
      throw new DaemonError('E_DENIED', '请由原后台操作核对该工作树命令。')
    }
  }
  let result = record.result
  if (record.state !== 'completed') {
    if (!await cleanup(directory, record)) return unknown(operationId, result?.stdout, result?.stderr)
    try { result = nativeResult(directory, operationId, result?.stdout ?? '', result?.stderr ?? '') }
    catch { /* A torn result is not replayed; verified job cleanup remains valid. */ }
    result ??= { ...unknown(operationId, record.result?.stdout, record.result?.stderr), cleanupConfirmed: true }
  }
  if (!result) throw new DaemonError('E_IO', '原生命令回执不完整，原文件已保留。')
  if (record.state !== 'completed') await saveReceipt(file, record, { ...record, state: 'completed', result })
  if (record.ownsLease) await releaseWorkcopyUse(record.root, record.lease, 'cleanup-confirmed')
  return result
}
/** The enclosing native preparation owns these receipts and their lease token. */
export async function cleanupNativeWorkcopyCommands(lease: WorkcopyLease): Promise<boolean> {
  const { workcopyUseClientContext } = await import('./client')
  const context = await workcopyUseClientContext(), directory = join(context.directory, 'workcopy-commands')
  if (!existsSync(directory)) return true
  const { readdirSync } = await import('node:fs')
  for (const name of readdirSync(directory)) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue
    const file = join(directory, name, 'operation.json')
    if (!existsSync(file)) continue
    const record = readReceipt(file)
    if (record.lease.token !== lease.token) continue
    if (!(await recoverNativeWorkcopyCommand(record.root, record.id)).cleanupConfirmed) return false
  }
  return true
}
/** Windows Job containment, durable original-command receipt and common admission. */
export async function runNativeWorkcopyCommand(root: string, input: NativeWorkcopyCommand): Promise<NativeWorkcopyCommandResult> {
  return run(root, input)
}
export async function runFreshDaemonWorkcopyCommand(
  root: string, input: NativeWorkcopyCommand & { lease?: never; env: NodeJS.ProcessEnv }, admission: DaemonCommandAdmission
): Promise<NativeWorkcopyCommandResult> {
  return run(root, input, admission)
}
export async function recoverDaemonWorkcopyCommand(
  root: string, operationId: string, input: Pick<DaemonCommandAdmission, 'directory' | 'registry' | 'pinnedParent'> & {
    verification?: Pick<ResultVerification, 'beforeRelease'> & { evidence?: string }
  }
): Promise<NativeWorkcopyCommandResult | null> {
  const { file, directory } = location(input.directory, root, operationId)
  if (pending.has(file)) throw new DaemonError('E_BUSY', '原工作树准备命令仍在结算。')
  if (!lstatSync(directory, { throwIfNoEntry: false })) return null
  if (process.platform !== 'win32') throw new DaemonError('E_UNAVAILABLE', '原生命令清理需要 Windows Job。')
  const commandIdentity = commandDirectoryIdentity(directory)
  const admissionPath = join(directory, 'admission.json')
  const admissionText = lstatSync(admissionPath, { throwIfNoEntry: false }) ? readBounded(admissionPath, 32 * 1024) : undefined
  const intent = admissionText === undefined ? undefined : admissionReceiptSchema.parse(JSON.parse(admissionText))
  if (intent?.evidence !== input.verification?.evidence) {
    throw new DaemonError('E_UNKNOWN', '原生命令与预期写入凭据不一致。', 'unknown')
  }
  const launchPath = join(directory, 'launch.json')
  const resultPath = join(directory, 'result.json')
  const stagedPath = join(directory, 'dispatch.pending')
  const assertAdmission = (): void => {
    if (!intent || intent.root !== root || intent.id !== operationId || intent.owner.kind !== 'git' ||
      intent.owner.id !== operationId || intent.expected.id !== input.pinnedParent.id || intent.expected.revision !== input.pinnedParent.revision ||
      intent.pinnedParent.id !== input.pinnedParent.id || intent.pinnedParent.revision !== input.pinnedParent.revision ||
      intent.pinnedParent.physicalId !== input.pinnedParent.physicalId || intent.pinnedParent.commonId !== input.pinnedParent.commonId ||
      intent.directoryId !== commandDirectoryIdentity(directory) || intent.daemonDirectoryId !== commandDirectoryIdentity(input.directory) ||
      readBounded(admissionPath, 32 * 1024) !== admissionText) {
      throw new DaemonError('E_UNKNOWN', '原工作树准备的预写准入回执无法核对。', 'unknown')
    }
  }
  const release = (token: string, owner: WorkcopyLease['owner']): void => {
    if (!input.registry.release({ token, owner, outcome: 'cleanup-confirmed' }).released ||
      input.verification && !input.registry.hasReleaseReceipt(token, owner)) {
      throw new DaemonError('E_UNKNOWN', '原工作树准备登记尚未确认释放。', 'unknown')
    }
  }
  const notStarted = { ...unknown(operationId), aborted: false, failedToStart: true, cleanupConfirmed: true }
  const staged = lstatSync(stagedPath, { throwIfNoEntry: false })
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    if (!intent) throw new DaemonError('E_UNKNOWN', '缺少原工作树准备的预写准入回执。', 'unknown')
    const launch = lstatSync(launchPath, { throwIfNoEntry: false }) ? readBounded(launchPath, 64 * 1024) : undefined
    const assertNoDispatch = (): void => {
      assertAdmission()
      if (staged || intent.launchDigest || intent.pendingVersion) assertPending(stagedPath, intent)
      if (lstatSync(file, { throwIfNoEntry: false }) || lstatSync(resultPath, { throwIfNoEntry: false }) ||
        lstatSync(join(directory, 'settlement.json'), { throwIfNoEntry: false }) ||
        (launch === undefined ? lstatSync(launchPath, { throwIfNoEntry: false }) :
          hash(launch) !== intent.launchDigest || readBounded(launchPath, 64 * 1024) !== launch)) {
        throw new DaemonError('E_UNKNOWN', '原工作树准备的启动证据不完整，不能确认未启动。', 'unknown')
      }
      const lease = input.registry.leaseByDigest(createHash('sha256').update(intent.token).digest('hex'), intent.owner)
      if (lease ? lease.kind !== 'tree-change' || lease.identity.id !== intent.expected.id || lease.identity.revision !== intent.expected.revision ||
        lease.identity.physicalId !== intent.pinnedParent.physicalId || lease.identity.commonId !== intent.pinnedParent.commonId
        : launch !== undefined && !input.registry.hasReleaseReceipt(intent.token, intent.owner)) {
        throw new DaemonError('E_UNKNOWN', '预写令牌对应的原工作树登记无法核对。', 'unknown')
      }
    }
    assertNoDispatch()
    if (await originalHostIsLiveElsewhere(intent.host).catch(() => true)) return unknown(operationId)
    assertNoDispatch()
    if (input.verification) {
      await input.verification.beforeRelease(notStarted)
      assertNoDispatch()
    }
    release(intent.token, intent.owner)
    return notStarted
  }
  const original = readReceipt(file)
  const assertOriginalLease = (): void => {
    if (!input.verification && !intent?.launchDigest) return
    const { token, owner, identity } = original.lease
    const lease = input.registry.leaseByDigest(createHash('sha256').update(token).digest('hex'), owner)
    if (lease ? lease.kind !== 'tree-change' || lease.acquiredAt !== original.lease.acquiredAt ||
      JSON.stringify(lease.identity) !== JSON.stringify(identity) : !input.registry.hasReleaseReceipt(token, owner)) {
      throw new DaemonError('E_UNKNOWN', '原命令的工作副本登记或释放凭据无法核对。', 'unknown')
    }
  }
  const assertCommandFiles = (): void => {
    if (commandDirectoryIdentity(directory) !== commandIdentity ||
      hash(readBounded(launchPath, 64 * 1024)) !== original.launchDigest ||
      intent?.launchDigest && original.launchDigest !== intent.launchDigest) {
      throw new DaemonError('E_UNKNOWN', '原工作树命令启动凭据已变化，清理待核对。', 'unknown')
    }
    if (original.admissionDigest || intent) assertAdmission()
    assertOriginalLease()
  }
  if (!original.launchDigest || original.root !== root || original.id !== operationId || !original.ownsLease ||
    original.lease.identity.id !== input.pinnedParent.id || original.lease.kind !== 'tree-change' ||
    original.lease.owner.kind !== 'git' || original.lease.owner.id !== operationId ||
    intent?.launchDigest && original.state === 'prepared') {
    throw new DaemonError('E_CONFLICT', '工作树清理回执与原操作不一致。')
  }
  if (original.admissionDigest || intent) {
    assertAdmission()
    if (!intent || admissionText === undefined || original.admissionDigest !== hash(admissionText) || original.digest !== intent.digest ||
      !sameOwner(original.host, intent.host) || original.lease.token !== intent.token ||
      original.lease.owner.generation !== intent.owner.generation || original.lease.owner.taskKey !== intent.owner.taskKey ||
      original.lease.identity.revision !== intent.expected.revision ||
      original.lease.identity.physicalId !== intent.pinnedParent.physicalId || original.lease.identity.commonId !== intent.pinnedParent.commonId) {
      throw new DaemonError('E_UNKNOWN', '原工作树命令与预写准入回执不一致，清理待核对。', 'unknown')
    }
  }
  assertOriginalLease()
  if (staged) {
    if (!intent) throw new DaemonError('E_UNKNOWN', '原命令缺少预写准入凭据。', 'unknown')
    const assertStaged = (): void => {
      assertCommandFiles()
      assertPending(stagedPath, intent)
      if (original.state !== 'dispatched' || original.result || lstatSync(resultPath, { throwIfNoEntry: false }) ||
        JSON.stringify(readReceipt(file)) !== JSON.stringify(original)) {
        throw new DaemonError('E_UNKNOWN', '原命令的未派发凭据已变化。', 'unknown')
      }
    }
    assertStaged()
    if (await originalHostIsLiveElsewhere(original.host).catch(() => true)) return unknown(operationId)
    assertStaged()
    if (input.verification) {
      await input.verification.beforeRelease(notStarted)
      assertStaged()
    }
    release(original.lease.token, original.lease.owner)
    return notStarted
  }
  let result = original.result
  if (original.state === 'prepared') {
    if (await originalHostIsLiveElsewhere(original.host).catch(() => true)) return unknown(operationId)
    if (lstatSync(resultPath, { throwIfNoEntry: false }) || readReceipt(file).state !== 'prepared') {
      throw new DaemonError('E_UNKNOWN', '原工作树命令已越过未派发边界。', 'unknown')
    }
    if (!intent || lstatSync(launchPath, { throwIfNoEntry: false })) assertCommandFiles()
    else assertAdmission()
    if (!lstatSync(launchPath, { throwIfNoEntry: false })) {
      if (input.verification) {
        await input.verification.beforeRelease(notStarted)
        assertAdmission()
        assertOriginalLease()
        if (lstatSync(launchPath, { throwIfNoEntry: false }) || lstatSync(resultPath, { throwIfNoEntry: false }) ||
          JSON.stringify(readReceipt(file)) !== JSON.stringify(original)) {
          throw new DaemonError('E_UNKNOWN', '原命令的未派发凭据已变化。', 'unknown')
        }
      }
      release(original.lease.token, original.lease.owner)
      return notStarted
    }
    result = notStarted
  } else {
    assertCommandFiles()
  }
  if (original.state === 'dispatched' || original.state === 'unknown') {
    if (!await cleanup(directory, original, assertCommandFiles).catch(() => false)) return unknown(operationId, result?.stdout, result?.stderr)
    assertCommandFiles()
    try { result = nativeResult(directory, operationId, result?.stdout ?? '', result?.stderr ?? '') }
    catch { result = undefined }
    if (!result && input.verification) throw new DaemonError('E_UNKNOWN', '原命令缺少可核对的进程结果。', 'unknown')
    result ??= { ...unknown(operationId), cleanupConfirmed: true }
  }
  if (!result?.cleanupConfirmed) throw new DaemonError('E_UNKNOWN', '原工作树命令清理回执待核对。', 'unknown')
  const completed = receiptSchema.parse({ ...original, state: 'completed', result })
  if (original.state !== 'completed') await saveReceipt(file, original, completed, assertCommandFiles)
  if (input.verification || intent?.launchDigest && result.code !== null) {
    assertCommandFiles()
    assertResult(directory, completed, result)
  }
  if (input.verification) {
    await input.verification.beforeRelease(result)
    assertCommandFiles()
    assertResult(directory, completed, result)
  }
  release(original.lease.token, original.lease.owner)
  return result
}
async function run(root: string, input: NativeWorkcopyCommand, admission?: DaemonCommandAdmission): Promise<NativeWorkcopyCommandResult> {
  if (process.platform !== 'win32') throw new DaemonError('E_UNAVAILABLE', '此命令入口尚无可恢复的原生进程容器，未接纳写入。')
  admission?.assertCurrent()
  const stateDirectory = admission ? admission.directory : (await (await import('./client')).workcopyUseClientContext()).directory
  const { file, directory } = location(stateDirectory, root, input.operationId)
  const digest = hash([root, input.executable, input.args, input.env ?? null, input.timeoutMs ?? 30_000, input.maxOutputBytes ?? 64 * 1024, input.maxErrorBytes ?? 64 * 1024])
  const current = pending.get(file)
  if (admission && (current || lstatSync(directory, { throwIfNoEntry: false }))) {
    throw new DaemonError('E_UNKNOWN', '原工作树准备命令已有记录，需核对原回执。', 'unknown')
  }
  if (current) {
    if (pendingDigests.get(file) !== digest) throw new DaemonError('E_CONFLICT', '原命令身份对应不同输入。')
    return current
  }
  if (existsSync(file)) {
    if (readReceipt(file).digest !== digest) throw new DaemonError('E_CONFLICT', '原命令身份对应不同输入，未重复执行。')
    return recoverNativeWorkcopyCommand(root, input.operationId)
  }
  const work = execute(root, input, digest, directory, file, admission)
  pending.set(file, work)
  pendingDigests.set(file, digest)
  try { return await work }
  finally { if (pending.get(file) === work) { pending.delete(file); pendingDigests.delete(file) } }
}
function commandDirectoryIdentity(directory: string): string {
  const stat = lstatSync(directory, { bigint: true })
  if (!stat.isDirectory() || realpathSync.native(directory).toLowerCase() !== resolve(directory).toLowerCase()) {
    throw new DaemonError('E_DENIED', '原生命令回执目录发生重定向。')
  }
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}
async function execute(root: string, input: NativeWorkcopyCommand, digest: string, directory: string, file: string, admission?: DaemonCommandAdmission): Promise<NativeWorkcopyCommandResult> {
  const outputCap = z.number().int().min(1).max(4 * 1024 * 1024).parse(input.maxOutputBytes ?? 64 * 1024)
  const errorCap = z.number().int().min(1).max(4 * 1024 * 1024).parse(input.maxErrorBytes ?? 64 * 1024)
  const timeoutMs = z.number().int().min(1).max(10 * 60_000).parse(input.timeoutMs ?? 30_000)
  if (input.lease && !['writer', 'tree-change', 'git-mutation'].includes(input.lease.kind)) throw new DaemonError('E_DENIED', '原生命令需要写入登记。')
  const owner = { kind: 'git' as const, id: input.operationId, generation: randomUUID(), label: admission ? '委派工作树准备' : '项目任务命令' }
  const commandRoot = dirname(directory)
  const admissionPath = join(directory, 'admission.json')
  const stagedPath = join(directory, 'dispatch.pending')
  const launchSpec = (host: ProcessOwner) => JSON.stringify({
    executable: input.executable, args: input.args, root: realpathSync.native(root),
    jobName: `Local\\CruxWorkcopy-${randomUUID()}`, resultPath: join(directory, 'result.json'),
    timeoutMs, hostPid: host.pid, hostStart: host.startedAt
  })
  let spec: string
  let commandIdentity: string | undefined, admissionText: string | undefined
  let host: ProcessOwner, lease: WorkcopyLease, release: (outcome: WorkcopyRelease['outcome'], reason?: string) => void | Promise<void>
  if (admission) {
    const actual = await processIdentity(process.pid)
    if (!actual) throw new DaemonError('E_UNAVAILABLE', '当前 daemon 原生进程身份不可用。')
    host = actual
    admission.assertCurrent()
    if (!lstatSync(commandRoot, { throwIfNoEntry: false })) mkdirSync(commandRoot)
    commandDirectoryIdentity(commandRoot)
    mkdirSync(directory)
    commandIdentity = commandDirectoryIdentity(directory)
    spec = launchSpec(host)
    const token = randomUUID()
    const intent = admissionReceiptSchema.parse({
      version: 1, id: input.operationId, root, digest, host, owner, token, directoryId: commandIdentity,
      launchDigest: hash(spec), evidence: admission.verification?.evidence,
      daemonDirectoryId: commandDirectoryIdentity(admission.directory), pinnedParent: admission.pinnedParent, expected: admission.expected,
    })
    // Only this physical file proves the original host has not crossed the spawn boundary.
    writeExclusiveAtomic(stagedPath, hash(intent))
    const pendingVersion = fileVersion(stagedPath)
    if (!pendingVersion) throw new DaemonError('E_UNKNOWN', '未能固定原命令的派发凭据。', 'unknown')
    admissionText = JSON.stringify({ ...intent, pendingVersion })
    writeExclusiveAtomic(admissionPath, admissionText)
    lease = admission.registry.acquire(root, { kind: 'tree-change', owner, expected: admission.expected, token })
    release = (outcome, reason) => {
      const result = admission.registry.release({ token: lease.token, owner, outcome, reason })
      if (outcome === 'cleanup-confirmed' && (!result.released ||
        admission.verification && !admission.registry.hasReleaseReceipt(lease.token, owner))) {
        throw new DaemonError('E_UNKNOWN', '原工作树准备登记尚未确认释放。', 'unknown')
      }
    }
  } else {
    const { acquireWorkcopyUse, assertWorkcopyUse, releaseWorkcopyUse, workcopyUseClientContext } = await import('./client')
    const identity = resolveWorkcopy(root)
    host = (await workcopyUseClientContext()).owner
    spec = launchSpec(host)
    if (input.lease) await assertWorkcopyUse(root, input.lease)
    lease = input.lease ?? await acquireWorkcopyUse(root, { kind: 'writer', owner, expected: identity })
    release = (outcome, reason) => releaseWorkcopyUse(root, lease, outcome, reason)
  }
  let record: CommandReceipt = { version: 1, id: input.operationId, root, digest, host, lease, ownsLease: !input.lease, state: 'prepared' }
  let started = false
  try {
    if (!admission) mkdirSync(directory, { recursive: true })
    const runner = workcopyJobLauncher(dirname(commandRoot))
    const launchPath = join(directory, 'launch.json')
    const assertCommandFiles = (): void => {
      if (commandIdentity !== undefined && (commandDirectoryIdentity(directory) !== commandIdentity ||
        readBounded(admissionPath, 32 * 1024) !== admissionText || readBounded(launchPath, 64 * 1024) !== spec)) {
        throw new DaemonError('E_UNKNOWN', '原生命令回执目录已变化，清理待核对。', 'unknown')
      }
    }
    if (admission && admissionText !== undefined) {
      const intent = admissionReceiptSchema.parse(JSON.parse(admissionText))
      admission.registry.assertLeaseHeld(lease.token, lease.owner)
      admission.assertCurrent()
      record = receiptSchema.parse({ ...record, state: 'dispatched', launchDigest: hash(spec), admissionDigest: hash(admissionText) })
      const dispatch = JSON.stringify(record)
      writeExclusiveAtomic(launchPath, spec)
      assertCommandFiles()
      writeExclusiveAtomic(file, dispatch)
      const version = fileVersion(file)
      for (let attempt = 0; ; attempt++) {
        admission.registry.assertLeaseHeld(lease.token, lease.owner)
        admission.assertCurrent()
        assertCommandFiles()
        assertPending(stagedPath, intent)
        if (!version || fileVersion(file) !== version || readBounded(file, 128 * 1024) !== dispatch ||
          lstatSync(join(directory, 'result.json'), { throwIfNoEntry: false }) ||
          lstatSync(join(directory, 'settlement.json'), { throwIfNoEntry: false })) {
          throw new DaemonError('E_UNKNOWN', '原命令的派发记录已变化，未启动工作副本操作。', 'unknown')
        }
        try {
          unlinkSync(stagedPath)
          break
        } catch (error) {
          await delay(publicationDelay(error, attempt))
        }
      }
    } else {
      writeExclusiveAtomic(launchPath, spec)
      writeExclusiveAtomic(file, JSON.stringify(receiptSchema.parse(record)))
      const dispatched = { ...record, state: 'dispatched' as const }
      for (const wait of receiptUpdate(file, record, dispatched)) {
        await delay(wait)
        await (await import('./client')).assertWorkcopyUse(root, lease)
      }
      record = dispatched
    }
    started = true
    const result = await new Promise<NativeWorkcopyCommandResult>((accept) => {
      const child = spawn(powershellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner, '-Mode', 'run', '-SpecPath', join(directory, 'launch.json')], {
        cwd: root, env: admission ? input.env : { ...process.env, ...input.env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
      })
      const out: Buffer[] = [], err: Buffer[] = []
      let outBytes = 0, errBytes = 0, overflow = false
      const output = (buffers: Buffer[]): string => (input.redactOutput ?? (value => value))(Buffer.concat(buffers).toString('utf8'))
      let cleanupPending: Promise<boolean> | undefined
      const cleanupOnce = (): Promise<boolean> => cleanupPending ??= cleanup(directory, record, assertCommandFiles).catch(() => false)
      const stopOverflow = (): void => { if (!overflow) { overflow = true; void cleanupOnce() } }
      child.stdout.on('data', (chunk: Buffer) => { if (outBytes < outputCap) out.push(chunk.subarray(0, outputCap - outBytes)); outBytes += chunk.length; if (outBytes > outputCap) stopOverflow() })
      child.stderr.on('data', (chunk: Buffer) => { if (errBytes < errorCap) err.push(chunk.subarray(0, errorCap - errBytes)); errBytes += chunk.length; if (errBytes > errorCap) stopOverflow() })
      let stopping = false
      let settled = false
      const stop = (): void => {
        if (stopping || settled) return
        stopping = true
        void cleanupOnce().then(cleaned => {
          child.stdout.destroy(); child.stderr.destroy(); child.unref()
          const stdout = output(out), stderr = output(err)
          let result: NativeWorkcopyCommandResult | undefined
          if (cleaned && admission && !overflow) {
            try {
              assertCommandFiles()
              result = nativeResult(directory, input.operationId, stdout, stderr)
            } catch {}
          }
          finish(result ?? { ...unknown(input.operationId, stdout, stderr), cleanupConfirmed: cleaned })
        }).catch(() => finish(unknown(input.operationId)))
      }
      const timer = setTimeout(stop, timeoutMs + 12_000)
      const finish = (result: NativeWorkcopyCommandResult): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        admission?.signal?.removeEventListener('abort', stop)
        accept(result)
      }
      child.once('error', () => {
        if (!stopping) finish({ ...unknown(input.operationId), aborted: false, failedToStart: true, cleanupConfirmed: true })
      })
      child.once('close', () => {
        if (stopping || settled) return
        try {
          const stdout = output(out), stderr = output(err)
          assertCommandFiles()
          const result = nativeResult(directory, input.operationId, stdout, stderr) ?? unknown(input.operationId, stdout, stderr)
          finish(overflow ? { ...result, code: null, aborted: true } : result)
        }
        catch { finish(unknown(input.operationId)) }
      })
      admission?.signal?.addEventListener('abort', stop, { once: true })
      if (admission?.signal?.aborted) stop()
    })
    const completed = receiptSchema.parse({ ...record, state: result.cleanupConfirmed ? 'completed' : 'unknown', result })
    await saveReceipt(file, record, completed, assertCommandFiles)
    if (admission?.verification && result.cleanupConfirmed) {
      admission.registry.assertLeaseHeld(lease.token, lease.owner)
      assertResult(directory, completed, result)
      await admission.verification.beforeRelease(result)
      admission.registry.assertLeaseHeld(lease.token, lease.owner)
      assertCommandFiles()
      assertResult(directory, completed, result)
    }
    if (record.ownsLease) await release(result.cleanupConfirmed ? 'cleanup-confirmed' : 'unknown', '原 crux 命令子进程清理待核对。')
    return result
  } catch (error) {
    if (record.ownsLease) {
      try { await release(started ? 'unknown' : 'cleanup-confirmed') } catch {}
    }
    if (admission && started) throw new DaemonError('E_UNKNOWN', '原工作树准备命令或清理回执待核对。', 'unknown')
    throw error
  }
}

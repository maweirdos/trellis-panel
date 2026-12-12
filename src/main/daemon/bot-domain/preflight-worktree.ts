import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import {
  computeEffectiveCapabilities,
  type BotCapability,
  type BotEngineCapabilityReport,
  type BotEngineKind,
  type BotNetworkBoundary,
  type BotPreflightAdoptResult,
  type BotPreflightGateResult,
  type BotPreflightView,
  type PreflightPermissionContext,
} from '../../../shared/bot-domain'
import { DaemonError } from '../../platform/errors'
import { resolveWorkcopy } from '../../services/workcopy-use/identity'
import type { WorkcopyUseRegistry } from '../../services/workcopy-use/registry'
import type { BotStorage } from './storage'

const execFileAsync = promisify(execFile)

export const BOT_PREFLIGHT_MAX_REPAIRS = 2
export const BOT_PREFLIGHT_DEFAULT_TIMEOUT_MS = 10 * 60_000
export const BOT_PREFLIGHT_SINGLE_RUN_TOKEN_CAP = 200_000

const SAFE_GIT_OPTIONS = [
  '--no-optional-locks',
  '-c', 'core.attributesFile=/dev/null',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.sparseCheckout=false',
  '-c', 'submodule.recurse=false',
  '-c', 'protocol.allow=never',
  '-c', 'protocol.ext.allow=never',
  '-c', 'maintenance.auto=false',
  '-c', 'gc.auto=0',
] as const

const BASE_PREFLIGHT_CAPS: readonly BotCapability[] = [
  'read_workspace',
  'owner_dm_worktree_preflight',
  'run_verification_gate',
]

export const FORBIDDEN_PREFLIGHT_CMD_RE = /(?:git\s+push|--force(?:-with-lease)?|reset\s+--hard|branch\s+-[dD]\s+main|gh\s+pr\s+merge|curl\s+.*(?:-X\s*POST|-d\s)|更新正式工单|修改正式单)/iu

function safeGitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  return Object.assign(env, {
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
  })
}

function pathKey(value: string): string {
  const normalized = resolve(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function inside(parent: string, target: string): boolean {
  const rel = relative(pathKey(parent), pathKey(target))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function shortBranchName(rawBranch: string | null): string | null {
  if (!rawBranch) return null
  return rawBranch.startsWith('refs/heads/') ? rawBranch.slice('refs/heads/'.length) : rawBranch
}

function runGitText(cwd: string, args: readonly string[], stdinText?: string): string {
  return execFileSync('git', [...SAFE_GIT_OPTIONS, ...args], {
    cwd,
    env: safeGitEnv(),
    input: stdinText,
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    encoding: 'utf8',
  })
}

function assertSafeRepoConfig(repoRoot: string): void {
  try {
    runGitText(repoRoot, ['config', '--includes', '--name-only', '--get-regexp', '^(filter\\.|core\\.worktree$|includeif\\.)'])
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return
    throw new DaemonError('E_CONFLICT', '无法核验目标 Git 仓库的安全配置。')
  }
  throw new DaemonError('E_DENIED', '该仓库包含 Git 内容过滤器或自定义工作树配置，为防污染暂不允许隔离预做。')
}

export function evaluateEnginePreflightCapability(engine: BotEngineKind): BotEngineCapabilityReport {
  if (engine === 'codex') {
    return {
      engine,
      supportsNativeReadOnlyProbe: true,
      supportsManagedWorktreeWrite: true,
    }
  }
  return {
    engine,
    supportsNativeReadOnlyProbe: true,
    supportsManagedWorktreeWrite: false,
  }
}

export function buildNetworkBoundaryNotice(engine: BotEngineKind): BotNetworkBoundary {
  const engineSandbox = engine === 'codex'
    ? 'Codex 受管写入模式启用 workspaceWrite 沙箱：仅允许修改当前隔离副本目录，且子命令禁止联网（networkAccess = false）。'
    : `当前选择引擎（${engine}）不支持受管离线写沙箱，默认拦截写操作以保护本机环境。`
  return {
    workcopyIsolation: '代码修改仅发生在独立 Git Worktree 副本中，严禁触碰当前工作分支，禁用 Git Hooks 与 git push。',
    engineSandbox,
    hostVerification: '编译与类型检查脚本由本机宿主在隔离副本内直接拉起并采集真实系统退出码。',
    remoteModelAccess: '对话指令、代码上下文和报错输出仍会按所选模型接口发往远端/托管模型服务，并非整机彻底断网。',
  }
}

export interface PreflightAgentExecuteInput {
  readonly preflightId: string
  readonly worktreePath: string
  readonly instruction: string
  readonly engine: BotEngineKind
  readonly attempt: number
  readonly previousGateError?: string
  readonly signal: AbortSignal
}

export interface PreflightAgentExecuteResult {
  readonly summary?: string
  readonly weightedTokensUsed?: number
}

export type PreflightAgentExecutor = (input: PreflightAgentExecuteInput) => Promise<PreflightAgentExecuteResult>

export interface PreflightGateVerifyInput {
  readonly preflightId: string
  readonly worktreePath: string
  readonly repoRoot: string
  readonly command: string
  readonly attempt: number
  readonly signal: AbortSignal
}

export interface PreflightGateVerifyOutput {
  readonly exitCode: number | null
  readonly output: string
}

export type PreflightHostVerifier = (input: PreflightGateVerifyInput) => Promise<PreflightGateVerifyOutput>

export interface PreflightNotifyEvent {
  readonly kind: 'preflight_ready' | 'preflight_failed'
  readonly preflightId: string
  readonly title: string
  readonly body: string
}

export interface PreflightCoordinatorOptions {
  readonly daemonDirectory: string
  readonly workcopies?: WorkcopyUseRegistry
  readonly executor?: PreflightAgentExecutor
  readonly verifier?: PreflightHostVerifier
  readonly timeoutMs?: number
  readonly onNotify?: (event: PreflightNotifyEvent) => void
}

function defaultHostVerifier(): PreflightHostVerifier {
  return async ({ worktreePath, command, signal }) => {
    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command]
    try {
      const { stdout, stderr } = await execFileAsync(shell, args, {
        cwd: worktreePath,
        signal,
        windowsHide: true,
        timeout: 180_000,
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8',
      })
      return {
        exitCode: 0,
        output: `${stdout}\n${stderr}`.trim().slice(-4000),
      }
    } catch (error) {
      const err = error as { code?: unknown; stdout?: string; stderr?: string; message?: string }
      const code = typeof err.code === 'number' && Number.isInteger(err.code) ? err.code : 1
      const combined = `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`.trim()
      return {
        exitCode: code,
        output: combined.slice(-4000),
      }
    }
  }
}

function defaultPreflightExecutor(): PreflightAgentExecutor {
  return async () => {
    throw new DaemonError(
      'E_UNAVAILABLE',
      '尚未接入可写入受管隔离副本的离线代码生成执行器，请回到桌面端直接发起本地对话或切换只读分析。',
    )
  }
}

function resolveDefaultVerifyCommand(repoRoot: string): string {
  const pkgPath = join(repoRoot, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> }
      if (parsed.scripts && typeof parsed.scripts.typecheck === 'string') {
        return 'npm run typecheck'
      }
      if (parsed.scripts && typeof parsed.scripts.build === 'string') {
        return 'npm run build'
      }
    } catch { /* ignore malformed package.json */ }
  }
  return 'git status --short'
}

/**
 * 仅当主工作区目标文本文件实际采用 `\r\n`（Windows CRLF）而隔离副本按无全局配置以 `\n`（LF）输出补丁时，
 * 精确对对应文件 hunk 内的内容行（` ` / `-` / `+`）补齐 `\r\n`；绝不改写元数据头、二进制块或新建空白行习惯。
 */
export function adaptPatchLineEndingsForTargetRepo(repoRoot: string, patchText: string): string | null {
  if (!patchText) return null
  const normalizedLines = patchText.replace(/\r\n/g, '\n').split('\n')
  const trailingEmpty = normalizedLines.length > 0 && normalizedLines.at(-1) === ''
  const lines = trailingEmpty ? normalizedLines.slice(0, -1) : normalizedLines

  let targetUsesCrlf = false
  let inBinaryPatch = false
  let oldRemaining = 0
  let newRemaining = 0
  let modifiedAny = false
  const out: string[] = []

  const detectFileCrlf = (rawPath: string): boolean => {
    const cleanRel = rawPath.replace(/^(?:a|b)\//, '').trim()
    if (!cleanRel || cleanRel === '/dev/null') return false
    const absPath = resolve(repoRoot, cleanRel)
    if (!inside(repoRoot, absPath) || !existsSync(absPath)) return false
    try {
      const buf = readFileSync(absPath)
      if (buf.includes(0)) return false
      return buf.includes(Buffer.from('\r\n'))
    } catch {
      return false
    }
  }

  for (const line of lines) {
    if (oldRemaining > 0 || newRemaining > 0) {
      if (line.startsWith(' ')) {
        oldRemaining = Math.max(0, oldRemaining - 1)
        newRemaining = Math.max(0, newRemaining - 1)
        out.push(targetUsesCrlf ? `${line}\r\n` : `${line}\n`)
        if (targetUsesCrlf) modifiedAny = true
        continue
      }
      if (line.startsWith('-')) {
        oldRemaining = Math.max(0, oldRemaining - 1)
        out.push(targetUsesCrlf ? `${line}\r\n` : `${line}\n`)
        if (targetUsesCrlf) modifiedAny = true
        continue
      }
      if (line.startsWith('+')) {
        newRemaining = Math.max(0, newRemaining - 1)
        out.push(targetUsesCrlf ? `${line}\r\n` : `${line}\n`)
        if (targetUsesCrlf) modifiedAny = true
        continue
      }
      if (line.startsWith('\\')) {
        out.push(`${line}\n`)
        continue
      }
      oldRemaining = 0
      newRemaining = 0
    }

    if (line.startsWith('diff --git ')) {
      targetUsesCrlf = false
      inBinaryPatch = false
      out.push(`${line}\n`)
      continue
    }
    if (line === 'GIT binary patch') {
      inBinaryPatch = true
      targetUsesCrlf = false
      out.push(`${line}\n`)
      continue
    }
    if (!inBinaryPatch && line.startsWith('+++ ')) {
      targetUsesCrlf = detectFileCrlf(line.slice(4))
      out.push(`${line}\n`)
      continue
    }
    if (!inBinaryPatch) {
      const hunkMatch = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line)
      if (hunkMatch) {
        oldRemaining = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2])
        newRemaining = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4])
        out.push(`${line}\n`)
        continue
      }
    }
    out.push(`${line}\n`)
  }

  return modifiedAny ? out.join('') : null
}

function captureWorktreePatch(worktreePath: string): {
  patchText: string
  patchDigest: string
  changedFiles: string[]
} {
  if (!existsSync(worktreePath)) {
    throw new DaemonError('E_CONFLICT', '隔离工作副本目录已不存在。')
  }
  runGitText(worktreePath, ['add', '-N', '--', '.'])
  const patchText = runGitText(worktreePath, ['diff', '--binary', '--no-ext-diff', 'HEAD'])
  if (Buffer.byteLength(patchText, 'utf8') > 512 * 1024) {
    throw new DaemonError('E_INVALID_ARG', '隔离副本生成的补丁超过 512 KiB 安全审阅上限，请在桌面端拆分后处理。')
  }
  const namesRaw = runGitText(worktreePath, ['diff', '--name-only', '--no-ext-diff', 'HEAD'])
  const changedFiles = namesRaw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .slice(0, 200)
  return {
    patchText,
    patchDigest: sha256(patchText),
    changedFiles,
  }
}

/**
 * 手机私聊受管隔离 Worktree 预做 + 四重锁安全采纳协调器：
 * 1) 仅已核验本人私聊（或明确授权的桌面端）且能力支持写沙箱时才放行，严禁群聊与 git push；
 * 2) 在 daemon 受控目录下的独立 detached Worktree 中修改，宿主机直接执行校验脚本并取真实退出码（最多自动重修 2 次）；
 * 3) 桌面端「确认采纳」执行「assertNativeGuiGrant + 操作人 + 目标仓库 + 分支 HEAD + 补丁摘要」四重锁，任一变化立即拦截并刷新最新差异。
 */
export class PreflightWorktreeCoordinator {
  private readonly containerDir: string
  private readonly workcopies?: WorkcopyUseRegistry
  private readonly executor: PreflightAgentExecutor
  private readonly verifier: PreflightHostVerifier
  private readonly timeoutMs: number
  private readonly onNotify?: (event: PreflightNotifyEvent) => void
  private readonly activeControllers = new Map<string, AbortController>()
  private closed = false

  constructor(
    private readonly storage: BotStorage,
    options: PreflightCoordinatorOptions,
  ) {
    this.containerDir = resolve(options.daemonDirectory, 'bot-preflight-worktrees')
    this.workcopies = options.workcopies
    this.executor = options.executor ?? defaultPreflightExecutor()
    this.verifier = options.verifier ?? defaultHostVerifier()
    this.timeoutMs = Math.max(5_000, options.timeoutMs ?? BOT_PREFLIGHT_DEFAULT_TIMEOUT_MS)
    this.onNotify = options.onNotify
  }

  private ensureSafeContainer(): string {
    if (!existsSync(this.containerDir)) {
      mkdirSync(this.containerDir, { recursive: true })
    }
    const stat = lstatSync(this.containerDir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new DaemonError('E_DENIED', '预做副本根容器不能是符号链接。')
    }
    return realpathSync.native(this.containerDir)
  }

  private allocateDestination(preflightId: string, repoRoot: string, gitCommonDir: string): string {
    const safeContainer = this.ensureSafeContainer()
    const folder = sha256(preflightId).slice(0, 24)
    const destination = resolve(safeContainer, folder)
    if (!inside(safeContainer, destination) || pathKey(destination) === pathKey(safeContainer)) {
      throw new DaemonError('E_DENIED', '预做副本路径越界。')
    }
    if (inside(repoRoot, safeContainer) || inside(gitCommonDir, safeContainer) || inside(destination, repoRoot)) {
      throw new DaemonError('E_CONFLICT', '预做副本目录不能与目标 Git 仓库重叠。')
    }
    return destination
  }

  private releaseLeaseSafe(token: string | null): void {
    if (!token || !this.workcopies) return
    const lease = this.workcopies.agentLeases().find(item => item.token === token)
    if (!lease) return
    try {
      this.workcopies.release({
        token,
        owner: lease.owner,
        outcome: 'settled',
      })
    } catch { /* best-effort cleanup */ }
  }

  private cleanupWorktreeDirectory(repoRoot: string, worktreePath: string | null, leaseToken: string | null): void {
    this.releaseLeaseSafe(leaseToken)
    if (!worktreePath) return
    const safeContainer = this.ensureSafeContainer()
    const resolvedWorktree = resolve(worktreePath)
    if (!inside(safeContainer, resolvedWorktree) || pathKey(resolvedWorktree) === pathKey(safeContainer)) {
      return
    }
    if (existsSync(repoRoot)) {
      try {
        runGitText(repoRoot, ['worktree', 'remove', '--force', '--', resolvedWorktree])
      } catch { /* fall back to direct guarded removal */ }
    }
    if (existsSync(resolvedWorktree)) {
      rmSync(resolvedWorktree, { recursive: true, force: true })
    }
    if (existsSync(repoRoot)) {
      try {
        runGitText(repoRoot, ['worktree', 'prune'])
      } catch { /* ignore prune errors */ }
    }
  }

  listPreflights(filter?: { botId?: string; activeOnly?: boolean }): BotPreflightView[] {
    return this.storage.listPreflightRuns(filter)
  }

  async startPreflight(input: {
    botId?: string
    actorId: string
    repoRoot: string
    instruction: string
    verifyCommand?: string
    engine?: BotEngineKind
    sourceChannel: BotPreflightView['sourceChannel']
    sourceMessageId?: string | null
    context: PreflightPermissionContext
  }): Promise<BotPreflightView> {
    if (this.closed) {
      throw new DaemonError('E_UNAVAILABLE', '预做服务正在关闭，暂停接纳新任务。')
    }
    const profile = input.botId
      ? (this.storage.getProfile(input.botId) ?? this.storage.ensureDefaultPersonalAssistant())
      : this.storage.ensureDefaultPersonalAssistant()
    const engine = input.engine ?? profile.engineBinding.engine
    const engineReport = evaluateEnginePreflightCapability(engine)

    const effective = computeEffectiveCapabilities(
      BASE_PREFLIGHT_CAPS,
      BASE_PREFLIGHT_CAPS,
      BASE_PREFLIGHT_CAPS,
      input.context,
      engineReport,
    )

    if ((input.context.chatScope !== 'owner_dm' && input.context.chatScope !== 'desktop') || !input.context.isVerifiedOwnerBinding) {
      throw new DaemonError('E_DENIED', '仅已绑定核验的本人私聊（或本人桌面操作）可以触发独立副本预做，群聊严禁改写代码。')
    }
    if (!engineReport.supportsManagedWorktreeWrite || !effective.includes('owner_dm_worktree_preflight')) {
      throw new DaemonError(
        'E_DENIED',
        `当前引擎（${engine}）暂不支持受管离线写沙箱。建议二选一：1）切回 Codex 沙箱执行隔离预做；2）改发只读排查指令，不修改任何文件。`,
      )
    }
    if (FORBIDDEN_PREFLIGHT_CMD_RE.test(input.instruction) || (input.verifyCommand && FORBIDDEN_PREFLIGHT_CMD_RE.test(input.verifyCommand))) {
      throw new DaemonError('E_DENIED', '安全红线拦截：预做流程严禁执行 git push、强推、hard reset 或改写正式工单。')
    }
    if (profile.paused100At || profile.spentWeightedTokens >= profile.monthlyWeightedTokensLimit) {
      throw new DaemonError('E_BUSY', '本月 CruxBot 自动用量已达上限，无法发起新的隔离预做。')
    }

    const identity = resolveWorkcopy(input.repoRoot)
    if (!identity.repoRoot || !identity.commonId || !identity.head || !identity.gitCommonDir) {
      throw new DaemonError('E_CONFLICT', '所选目录不是包含有效提交基线的 Git 仓库，无法建立隔离副本。')
    }
    assertSafeRepoConfig(identity.repoRoot)

    const preflightId = randomUUID()
    const destination = this.allocateDestination(preflightId, identity.repoRoot, identity.gitCommonDir)
    const verifyCommand = input.verifyCommand?.trim() || resolveDefaultVerifyCommand(identity.repoRoot)
    const networkBoundary = buildNetworkBoundaryNotice(engine)

    let parentLeaseToken: string | null = null
    let worktreeLeaseToken: string | null = null

    if (this.workcopies) {
      const parentLease = this.workcopies.acquire(identity.repoRoot, {
        kind: 'git-mutation',
        owner: {
          kind: 'agent',
          id: preflightId,
          generation: '1',
          label: 'Bot 隔离预做初始化',
        },
        expected: { id: identity.id, revision: identity.revision },
      })
      parentLeaseToken = parentLease.token
    }

    try {
      runGitText(identity.repoRoot, ['worktree', 'add', '--detach', '--', destination, identity.head])
    } finally {
      this.releaseLeaseSafe(parentLeaseToken)
    }

    try {
      if (this.workcopies) {
        const wtLease = this.workcopies.acquire(destination, {
          kind: 'writer',
          owner: {
            kind: 'agent',
            id: preflightId,
            generation: '2',
            label: 'Bot 隔离预做副本锁定',
          },
        })
        worktreeLeaseToken = wtLease.token
      }
    } catch (error) {
      this.cleanupWorktreeDirectory(identity.repoRoot, destination, null)
      throw error
    }

    this.storage.createPreflightRun({
      preflightId,
      botId: profile.botId,
      actorId: input.actorId,
      sourceChannel: input.sourceChannel,
      sourceMessageId: input.sourceMessageId ?? null,
      engine,
      instruction: input.instruction,
      repoRoot: identity.repoRoot,
      repoCommonId: identity.commonId,
      targetBranch: shortBranchName(identity.branch),
      baseCommit: identity.head,
      worktreePath: destination,
      worktreeLeaseToken,
      status: 'running',
      verifyCommand,
      networkBoundary,
      summary: '正在独立隔离副本中按要求修改并自检…',
    })

    const startPayloadDigest = sha256(JSON.stringify({ preflightId, repoRoot: identity.repoRoot, baseCommit: identity.head }))
    this.storage.recordAuditReceipt({
      commandId: `preflight:${preflightId}`,
      botId: profile.botId,
      effectKind: 'preflight_worktree',
      payloadDigest: startPayloadDigest,
      phase: 'dispatching',
      actorAttribution: input.actorId,
    })

    const controller = new AbortController()
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs)
    const combinedSignal = AbortSignal.any([controller.signal, timeoutSignal])
    this.activeControllers.set(preflightId, controller)

    let totalRunTokens = 0
    const gateAttempts: BotPreflightGateResult[] = []
    let repairAttempts = 0
    let lastErrorText: string | undefined

    try {
      for (let attempt = 1; attempt <= BOT_PREFLIGHT_MAX_REPAIRS + 1; attempt += 1) {
        if (combinedSignal.aborted || this.closed) {
          throw new DaemonError('E_CONFLICT', '预做任务已由用户主动取消或中断。')
        }
        if (attempt > 1) {
          repairAttempts = attempt - 1
          this.storage.updatePreflightRun(preflightId, { status: 'running', repairAttempts })
        }

        const execResult = await this.executor({
          preflightId,
          worktreePath: destination,
          instruction: input.instruction,
          engine,
          attempt,
          previousGateError: lastErrorText,
          signal: combinedSignal,
        })
        if (execResult.weightedTokensUsed && execResult.weightedTokensUsed > 0) {
          this.storage.chargeWeightedTokens(profile.botId, execResult.weightedTokensUsed)
          totalRunTokens += execResult.weightedTokensUsed
          if (totalRunTokens >= BOT_PREFLIGHT_SINGLE_RUN_TOKEN_CAP) {
            throw new DaemonError('E_BUSY', '单次隔离预做用量触发安全熔断上限，已停止继续修复。')
          }
        }

        if (combinedSignal.aborted || this.closed) {
          throw new DaemonError('E_CONFLICT', '预做任务已取消。')
        }

        this.storage.updatePreflightRun(preflightId, { status: 'verifying' })
        const gateOut = await this.verifier({
          preflightId,
          worktreePath: destination,
          repoRoot: identity.repoRoot,
          command: verifyCommand,
          attempt,
          signal: combinedSignal,
        })

        const passed = gateOut.exitCode === 0
        gateAttempts.push({
          attempt,
          command: verifyCommand,
          exitCode: gateOut.exitCode,
          passed,
          outputTail: gateOut.output.slice(-4000),
          ranAt: new Date().toISOString(),
        })

        if (passed) {
          const captured = captureWorktreePatch(destination)
          if (!captured.patchText.trim() || captured.changedFiles.length === 0) {
            const emptyFail = this.storage.updatePreflightRun(preflightId, {
              status: 'gate_failed',
              patchText: '',
              patchDigest: captured.patchDigest,
              changedFiles: [],
              gateAttempts,
              repairAttempts,
              summary: '预做没有在隔离副本里产生文件修改，未生成可采纳补丁。',
            })
            this.storage.recordAuditReceipt({
              commandId: `preflight:${preflightId}`,
              botId: profile.botId,
              effectKind: 'preflight_worktree',
              payloadDigest: startPayloadDigest,
              phase: 'failed',
              resultJson: JSON.stringify({ preflightId, patchDigest: captured.patchDigest, empty: true }),
              actorAttribution: input.actorId,
            })
            return emptyFail
          }

          const ready = this.storage.updatePreflightRun(preflightId, {
            status: 'ready_to_adopt',
            patchText: captured.patchText,
            patchDigest: captured.patchDigest,
            changedFiles: captured.changedFiles,
            gateAttempts,
            repairAttempts,
            summary: `已在隔离副本改动 ${captured.changedFiles.length} 个文件，检查通过（退出码 0），回电脑后可核对差异并 1 键安全采纳。`,
          })
          this.storage.recordAuditReceipt({
            commandId: `preflight:${preflightId}`,
            botId: profile.botId,
            effectKind: 'preflight_worktree',
            payloadDigest: startPayloadDigest,
            phase: 'completed',
            resultJson: JSON.stringify({ preflightId, files: captured.changedFiles.length, patchDigest: captured.patchDigest, exitCode: 0 }),
            actorAttribution: input.actorId,
          })
          this.onNotify?.({
            kind: 'preflight_ready',
            preflightId,
            title: '手机预做补丁已通过检查，等你回电脑核对采纳',
            body: `改动 ${captured.changedFiles.length} 个文件（${shortBranchName(identity.branch) ?? identity.head.slice(0, 8)}），原工作区完好未动。`,
          })
          return ready
        }

        lastErrorText = gateOut.output.slice(-2000) || `验证脚本退出码 ${gateOut.exitCode ?? 'unknown'}`
      }

      const failedView = this.storage.updatePreflightRun(preflightId, {
        status: 'gate_failed',
        gateAttempts,
        repairAttempts,
        summary: `连续尝试 ${gateAttempts.length} 次后验证门禁仍未通过（最后退出码 ${gateAttempts.at(-1)?.exitCode ?? 'null'}），已拦截进入可采纳队列。`,
      })
      this.storage.recordAuditReceipt({
        commandId: `preflight:${preflightId}`,
        botId: profile.botId,
        effectKind: 'preflight_worktree',
        payloadDigest: startPayloadDigest,
        phase: 'failed',
        resultJson: JSON.stringify({ gateAttempts: gateAttempts.length }),
        actorAttribution: input.actorId,
      })
      this.onNotify?.({
        kind: 'preflight_failed',
        preflightId,
        title: '手机隔离预做检查未通过',
        body: failedView.summary ?? '检查门禁失败，原分支毫无改动，可查看报错或丢弃副本。',
      })
      return failedView
    } catch (error) {
      const current = this.storage.getPreflightRun(preflightId)?.view
      if (controller.signal.aborted || current?.status === 'cancelled') {
        this.cleanupWorktreeDirectory(identity.repoRoot, destination, worktreeLeaseToken)
        const cancelled = this.storage.updatePreflightRun(preflightId, {
          status: 'cancelled',
          worktreePath: null,
          worktreeLeaseToken: null,
          summary: '预做已中止，隔离副本已清理，原工作区未受影响。',
        })
        return cancelled
      }
      const message = error instanceof Error ? error.message : '隔离预做运行中断。'
      const failed = this.storage.updatePreflightRun(preflightId, {
        status: 'gate_failed',
        gateAttempts,
        repairAttempts,
        summary: message.slice(0, 1000),
      })
      this.storage.recordAuditReceipt({
        commandId: `preflight:${preflightId}`,
        botId: profile.botId,
        effectKind: 'preflight_worktree',
        payloadDigest: startPayloadDigest,
        phase: 'failed',
        errorCode: error instanceof DaemonError ? error.code : 'E_UNKNOWN',
        actorAttribution: input.actorId,
      })
      return failed
    } finally {
      this.activeControllers.delete(preflightId)
      if (worktreeLeaseToken) {
        this.releaseLeaseSafe(worktreeLeaseToken)
        try {
          this.storage.updatePreflightRun(preflightId, { worktreeLeaseToken: null })
        } catch { /* ignore cleanup update when db closes */ }
      }
    }
  }

  refreshPreflight(preflightId: string): BotPreflightView {
    const record = this.storage.getPreflightRun(preflightId)
    if (!record) throw new DaemonError('E_CONFLICT', '预做记录不存在。')
    const { view } = record
    if (['adopted', 'discarded', 'cancelled'].includes(view.status)) {
      return view
    }
    const repoIdentity = resolveWorkcopy(view.repoRoot)
    if (repoIdentity.commonId !== view.repoCommonId || !repoIdentity.head) {
      return this.storage.updatePreflightRun(preflightId, {
        status: 'conflict_stale',
        currentHeadCommit: repoIdentity.head,
        driftReason: '目标工程仓库身份已变化，不能再自动采纳；请丢弃后重新发起。',
      })
    }

    const headMoved = repoIdentity.head !== view.baseCommit
    let nextPatchText = view.patchText
    let nextPatchDigest = view.patchDigest
    let nextFiles = view.changedFiles
    let patchMoved = false

    if (view.worktreePath && existsSync(view.worktreePath)) {
      const live = captureWorktreePatch(view.worktreePath)
      if (view.patchDigest && live.patchDigest !== view.patchDigest) {
        patchMoved = true
      }
      nextPatchText = live.patchText
      nextPatchDigest = live.patchDigest
      nextFiles = live.changedFiles
    }

    if (headMoved) {
      return this.storage.updatePreflightRun(preflightId, {
        status: 'conflict_stale',
        currentHeadCommit: repoIdentity.head,
        patchText: nextPatchText,
        patchDigest: nextPatchDigest,
        changedFiles: nextFiles,
        driftReason: `目标分支已前移（原基线 ${view.baseCommit.slice(0, 8)} → 当前 ${repoIdentity.head.slice(0, 8)}），已刷新最新上下文，无法直接合入。`,
      })
    }

    if (patchMoved) {
      return this.storage.updatePreflightRun(preflightId, {
        status: 'conflict_stale',
        currentHeadCommit: repoIdentity.head,
        patchText: nextPatchText,
        patchDigest: nextPatchDigest,
        changedFiles: nextFiles,
        driftReason: '隔离副本里的改动内容刚才发生变化，已刷新最新差异（Diff），请重新查看后再决定是否采纳。',
      })
    }

    return this.storage.updatePreflightRun(preflightId, {
      currentHeadCommit: repoIdentity.head,
      patchText: nextPatchText,
      patchDigest: nextPatchDigest,
      changedFiles: nextFiles,
    })
  }

  /**
   * 桌面端采纳四重锁校验（前置已在 dispatcher 层执行 assertNativeGuiGrant）：
   * 1) 操作人 actorId 一致；
   * 2) 原工程根路径与 Git 仓库 commonId 一致；
   * 3) 目标分支当前 HEAD 等于用户预览时的 expectedBaseCommit；
   * 4) 隔离副本当前补丁摘要等于用户刚刚审阅的 expectedPatchDigest。
   */
  adoptPreflight(input: {
    preflightId: string
    actorId: string
    expectedRepoRoot: string
    expectedBaseCommit: string
    expectedPatchDigest: string
  }): BotPreflightAdoptResult {
    const record = this.storage.getPreflightRun(input.preflightId)
    if (!record) {
      throw new DaemonError('E_CONFLICT', '未找到对应的预做记录。')
    }
    const { view, leaseToken } = record

    if (input.actorId !== view.actorId) {
      return {
        adopted: false,
        conflict: 'actor_mismatch',
        message: '当前操作人不是该预做补丁的发起人，已拒绝采纳。',
        preflight: view,
      }
    }

    if (view.status !== 'ready_to_adopt' && view.status !== 'conflict_stale') {
      return {
        adopted: false,
        conflict: 'not_ready',
        message: `当前状态为「${view.status}」，只有通过检查且有效的补丁才允许采纳。`,
        preflight: view,
      }
    }

    const repoActual = resolveWorkcopy(view.repoRoot)
    const expectedRepoActual = existsSync(input.expectedRepoRoot) ? resolveWorkcopy(input.expectedRepoRoot) : null
    if (
      !expectedRepoActual ||
      pathKey(repoActual.canonicalRoot) !== pathKey(expectedRepoActual.canonicalRoot) ||
      repoActual.commonId !== view.repoCommonId
    ) {
      const updated = this.storage.updatePreflightRun(view.preflightId, {
        status: 'conflict_stale',
        currentHeadCommit: repoActual.head,
        driftReason: '目标工程路径或 Git 仓库身份与预期不符，已拦截采纳。',
      })
      return {
        adopted: false,
        conflict: 'repo_mismatch',
        message: updated.driftReason!,
        preflight: updated,
      }
    }

    if (repoActual.head !== input.expectedBaseCommit || repoActual.head !== view.baseCommit) {
      const livePatch = view.worktreePath && existsSync(view.worktreePath)
        ? captureWorktreePatch(view.worktreePath)
        : null
      const updated = this.storage.updatePreflightRun(view.preflightId, {
        status: 'conflict_stale',
        currentHeadCommit: repoActual.head,
        ...(livePatch ? {
          patchText: livePatch.patchText,
          patchDigest: livePatch.patchDigest,
          changedFiles: livePatch.changedFiles,
        } : {}),
        driftReason: `你看过的基准提交 ${input.expectedBaseCommit.slice(0, 8)} 已经落后，目标分支当前为 ${repoActual.head?.slice(0, 8) ?? 'unknown'}；已拦截采纳并刷新最新差异。`,
      })
      return {
        adopted: false,
        conflict: 'base_commit_moved',
        message: updated.driftReason!,
        preflight: updated,
      }
    }

    if (!view.worktreePath || !existsSync(view.worktreePath)) {
      const updated = this.storage.updatePreflightRun(view.preflightId, {
        status: 'conflict_stale',
        driftReason: '隔离副本目录已不在磁盘上，无法校验实时补丁内容。',
      })
      return {
        adopted: false,
        conflict: 'not_ready',
        message: updated.driftReason!,
        preflight: updated,
      }
    }

    const livePatch = captureWorktreePatch(view.worktreePath)
    if (livePatch.patchDigest !== input.expectedPatchDigest || livePatch.patchDigest !== view.patchDigest) {
      const updated = this.storage.updatePreflightRun(view.preflightId, {
        status: 'conflict_stale',
        currentHeadCommit: repoActual.head,
        patchText: livePatch.patchText,
        patchDigest: livePatch.patchDigest,
        changedFiles: livePatch.changedFiles,
        driftReason: '在你确认前的瞬间，隔离副本里的补丁内容已变动；已拦截采纳并刷新最新差异，请重新确认后点采纳。',
      })
      return {
        adopted: false,
        conflict: 'patch_changed',
        message: updated.driftReason!,
        preflight: updated,
      }
    }

    let targetLeaseToken: string | null = null
    if (this.workcopies) {
      const lease = this.workcopies.acquire(repoActual.repoRoot!, {
        kind: 'writer',
        owner: {
          kind: 'agent',
          id: `adopt:${view.preflightId}`,
          generation: '1',
          label: 'Bot 采纳补丁合入工作区',
        },
        expected: { id: repoActual.id, revision: repoActual.revision },
      })
      targetLeaseToken = lease.token
    }

    try {
      let applyPatchText = livePatch.patchText
      let checkPassed = false
      try {
        runGitText(repoActual.repoRoot!, ['apply', '--check', '--whitespace=nowarn'], applyPatchText)
        checkPassed = true
      } catch {
        const crlfAdapted = adaptPatchLineEndingsForTargetRepo(repoActual.repoRoot!, livePatch.patchText)
        if (crlfAdapted && crlfAdapted !== livePatch.patchText) {
          try {
            runGitText(repoActual.repoRoot!, ['apply', '--check', '--whitespace=nowarn'], crlfAdapted)
            applyPatchText = crlfAdapted
            checkPassed = true
          } catch {
            checkPassed = false
          }
        }
      }
      if (!checkPassed) {
        const updated = this.storage.updatePreflightRun(view.preflightId, {
          status: 'conflict_stale',
          currentHeadCommit: repoActual.head,
          driftReason: '主工作区已有冲突的未提交改动，补丁预检未通过，未写入任何文件。',
        })
        return {
          adopted: false,
          conflict: 'apply_conflict',
          message: updated.driftReason!,
          preflight: updated,
        }
      }

      runGitText(repoActual.repoRoot!, ['apply', '--whitespace=nowarn'], applyPatchText)
    } finally {
      this.releaseLeaseSafe(targetLeaseToken)
    }

    this.cleanupWorktreeDirectory(repoActual.repoRoot!, view.worktreePath, leaseToken)
    const adopted = this.storage.updatePreflightRun(view.preflightId, {
      status: 'adopted',
      worktreePath: null,
      worktreeLeaseToken: null,
      driftReason: null,
      summary: `已通过四重锁校验并将 ${livePatch.changedFiles.length} 个文件的改动安全写入当前分支。`,
    })
    this.storage.recordAuditReceipt({
      commandId: `preflight-adopt:${view.preflightId}`,
      botId: view.botId,
      effectKind: 'preflight_worktree',
      payloadDigest: livePatch.patchDigest,
      phase: 'completed',
      resultJson: JSON.stringify({ preflightId: view.preflightId, baseCommit: repoActual.head }),
      actorAttribution: input.actorId,
    })

    return {
      adopted: true,
      conflict: null,
      message: '已安全采纳到本地工作区，隔离副本已清理。',
      preflight: adopted,
    }
  }

  discardPreflight(preflightId: string): BotPreflightView {
    const record = this.storage.getPreflightRun(preflightId)
    if (!record) throw new DaemonError('E_CONFLICT', '预做记录不存在。')
    const { view, leaseToken } = record
    const controller = this.activeControllers.get(preflightId)
    if (controller && !controller.signal.aborted) {
      controller.abort()
    }
    this.cleanupWorktreeDirectory(view.repoRoot, view.worktreePath, leaseToken)
    return this.storage.updatePreflightRun(preflightId, {
      status: 'discarded',
      worktreePath: null,
      worktreeLeaseToken: null,
      driftReason: null,
      summary: '已彻底丢弃隔离副本草稿，原分支与工作区毫发无损。',
    })
  }

  cancelPreflight(preflightId: string): BotPreflightView {
    const record = this.storage.getPreflightRun(preflightId)
    if (!record) throw new DaemonError('E_CONFLICT', '预做记录不存在。')
    const { view, leaseToken } = record
    const controller = this.activeControllers.get(preflightId)
    if (controller && !controller.signal.aborted) {
      controller.abort()
    }
    this.cleanupWorktreeDirectory(view.repoRoot, view.worktreePath, leaseToken)
    return this.storage.updatePreflightRun(preflightId, {
      status: 'cancelled',
      worktreePath: null,
      worktreeLeaseToken: null,
      driftReason: null,
      summary: '预做已中止并清理隔离副本，原分支与工作区未受影响。',
    })
  }

  close(): void {
    this.closed = true
    for (const controller of this.activeControllers.values()) {
      if (!controller.signal.aborted) controller.abort()
    }
    this.activeControllers.clear()
  }
}

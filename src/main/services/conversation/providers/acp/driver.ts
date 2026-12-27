import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { ContentBlock } from '@agentclientprotocol/sdk/experimental/v2'
import * as Effect from 'effect/Effect'
import { DaemonError } from '@main/platform/errors'
import {
  antigravityStartup,
  assertAntigravityVersionSupported,
  isAntigravitySignInError,
} from '@main/services/acp/antigravity-startup'
import { resolveBuiltinAcpLaunch, validateBuiltinAcpLaunch, type BuiltinAcpLaunch } from '@main/services/acp/builtin-launch'
import { sessionUpdateIsReplay } from '@main/services/acp/core/runtime-model'
import { discoverLocalProviders, resolveAdmittedLocalProvider } from '@main/services/acp/local-providers'
import { ACP_PRESETS, type AcpPresetId } from '@main/services/acp/runtime-catalog'
import {
  AcpProtocolError,
  AcpV2Client,
  ACP_V2_METHODS,
  applySessionUpdate,
  createSessionState,
  incompatibleVersionError,
  type AcpClientNotification,
  type AcpClientRequest,
  type AcpVersionedInitialize,
  type NormalizedSessionState,
} from '@main/services/acp/v2'
import { nativeConfigOptions } from '@main/services/acp/v2/client'
import { type CodexOwnedProcess, spawnCodexOwnedProcess } from '@main/services/conversation/providers/codex/process-owner'
import { ACP_ATTACHMENTS, assertPromptAttachments, nativeImageAttachment, nativeTextAttachment, TEXT_ATTACHMENTS } from '@main/services/conversation/providers/core/attachment-input'
import { driverActionEvidence, driverConfigurationKey, hostUnsupported, type MutableDriverActions } from '@main/services/conversation/providers/core/catalog'
import { ConversationTurnOutcomeUnknownError, ConversationTurnRejectedError } from '@main/services/conversation/providers/core/turn-errors'
import type {
  ConversationDriverDescriptor, ConversationDriverEventListener, ConversationDriverOpenInput, ConversationDriverRegistration,
  ConversationDriverSession, ConversationInterruptTurnInput, ConversationRespondToRuntimeRequestInput,
  ConversationResumeThreadInput, ConversationStartTurnContext,
} from '@main/services/conversation/providers/registry'
import { directoryIdentity, pathKey } from '@main/services/private-conversations/files'
import type { ChatAttachment } from '@shared/conversation/chatAttachment'
import { classifyConversationFailure } from '@shared/conversation/failure-taxonomy'
import { ProviderDriverKind, ProviderInstanceId } from '@shared/conversation/providerInstance'
import { DSH_THOUGHT_LEVEL_CODEC, PerModelEffortCatalog } from './effort-catalog'
import { AcpSessionConfig, type SessionResult } from './session-config'
import { AcpTurn } from './turn'

const TURN_TIMEOUT_MS = 30 * 60_000
const CANCEL_GRACE_MS = 10_000
const supportsThoughtLevel = (instanceId: string): boolean =>
  instanceId === 'antigravity' || instanceId === 'dsh' || instanceId === 'pi-acp' || instanceId === 'zcode'

const MISSING_ACP_CREDENTIALS_PATTERN =
  /auth_required|authentication required|not authenticated|no authentication is configured|set an auth method|api[ _-]?key (?:is )?(?:missing|not configured|required)/i

function isMissingAcpCredentials(error: AcpProtocolError, instanceId?: string): boolean {
  return MISSING_ACP_CREDENTIALS_PATTERN.test(error.message)
    || error.details.code === 401
    || (instanceId === 'antigravity' && isAntigravitySignInError(error))
}

function protocolMessage(error: AcpProtocolError, instanceId?: string): string {
  const { failureClass } = classifyConversationFailure({ error })
  if (failureClass === 'usage_limit' || error.details.code === 429) return '引擎请求已限流或额度不足，请核对该账号的用量。'
  if (instanceId === 'antigravity' && /SUBSCRIPTION_REQUIRED/i.test(error.message)) {
    return '当前 Google 账号缺少可用的 Antigravity 订阅权限。'
  }
  if (failureClass === 'auth_required' || isMissingAcpCredentials(error, instanceId)) {
    return instanceId === 'antigravity'
      ? 'Antigravity CLI 未登录，请在本机终端运行 agy login 登录后重试。'
      : '引擎未登录或凭据不可用，请在对应的本机客户端登录或配置 API 密钥。'
  }
  switch (error.type) {
    case 'E_INCOMPATIBLE': return instanceId === 'antigravity' && error.message.trim()
      ? error.message
      : '引擎返回的 ACP 协议版本与所选实例不兼容。'
    case 'E_TIMEOUT': return '等待 ACP 引擎确认超时。'
    case 'E_DISCONNECTED': return 'ACP 引擎连接已断开。'
    case 'E_REMOTE': return 'ACP 引擎拒绝了请求，请检查本机引擎的账号和配置。'
    default: return 'ACP 引擎未返回有效的协议响应。'
  }
}

function selectAntigravityAuthMethod(
  methods: readonly { readonly methodId: string }[] | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const ids = new Set((methods ?? []).map(method => method.methodId))
  if (!ids.size) return undefined
  if (env.GEMINI_API_KEY?.trim() && ids.has('gemini-api-key')) return 'gemini-api-key'
  if ((env.GOOGLE_API_KEY?.trim() || env.GOOGLE_APPLICATION_CREDENTIALS?.trim()) && ids.has('agent-platform')) return 'agent-platform'
  if (ids.has('oauth-personal')) return 'oauth-personal'
  return methods?.[0]?.methodId
}

function isRecoverableAcpResumeFailure(cause: unknown, instanceId?: string): boolean {
  if (cause instanceof DaemonError) return false
  const classification = classifyConversationFailure({ error: cause })
  if (
    classification.failureClass === 'session_in_use'
    || classification.failureClass === 'auth_required'
    || classification.failureClass === 'usage_limit'
    || classification.failureClass === 'transient_network'
    || classification.failureClass === 'cancelled'
    || classification.failureClass === 'context_window_exceeded'
  ) {
    return false
  }
  if (cause instanceof AcpProtocolError) {
    if (cause.details.code === 429 || isMissingAcpCredentials(cause, instanceId)) return false
    return cause.type === 'E_REMOTE'
  }
  return classification.canAutoRecoverResume
}

function classifyAcpResumeFailure(cause: unknown, instanceId?: string): Error {
  if (cause instanceof DaemonError) return cause
  const classification = classifyConversationFailure({ error: cause })
  if (classification.failureClass === 'session_in_use') {
    return Object.assign(new DaemonError('E_BUSY', '原 ACP 会话正在运行或被占用，请稍后重试。'), { cause })
  }
  if (classification.failureClass === 'auth_required' || (cause instanceof AcpProtocolError && isMissingAcpCredentials(cause, instanceId))) {
    const message = cause instanceof AcpProtocolError
      ? protocolMessage(cause, instanceId)
      : '引擎未登录或凭据不可用，请在对应的本机客户端登录或配置 API 密钥。'
    return Object.assign(new DaemonError('E_DENIED', message), { cause })
  }
  if (classification.failureClass === 'usage_limit' || (cause instanceof AcpProtocolError && cause.details.code === 429)) {
    const message = cause instanceof AcpProtocolError
      ? protocolMessage(cause, instanceId)
      : '引擎请求已限流或额度不足，请核对该账号的用量。'
    return Object.assign(new DaemonError('E_UNAVAILABLE', message), { cause })
  }
  if (
    classification.failureClass === 'transient_network'
    || classification.failureClass === 'cancelled'
    || classification.failureClass === 'context_window_exceeded'
  ) {
    return Object.assign(new DaemonError('E_UNAVAILABLE', cause instanceof Error ? cause.message : String(cause)), { cause })
  }
  if (cause instanceof AcpProtocolError) {
    if (cause.type === 'E_TIMEOUT') {
      return Object.assign(new DaemonError('E_BUSY', protocolMessage(cause, instanceId)), { cause })
    }
    if (cause.type === 'E_INCOMPATIBLE' || cause.type === 'E_DISCONNECTED' || cause.type === 'E_PROTOCOL') {
      return Object.assign(new DaemonError('E_CONFLICT', protocolMessage(cause, instanceId)), { cause })
    }
    if (isRecoverableAcpResumeFailure(cause, instanceId)) {
      return Object.assign(new Error(`ACP 无法恢复原会话：${cause.message}`), { cause })
    }
  }
  if (isRecoverableAcpResumeFailure(cause, instanceId)) {
    return cause instanceof Error ? cause : new Error(String(cause))
  }
  const detail = cause instanceof AcpProtocolError ? protocolMessage(cause, instanceId) : '原会话或所选模型未能通过核对。'
  return Object.assign(new DaemonError('E_CONFLICT', `ACP 无法恢复原会话。${detail}历史已保留。`), { cause })
}

function presetContinuationDomain(instanceId: AcpPresetId, env: NodeJS.ProcessEnv = process.env): readonly unknown[] {
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
  if (instanceId === 'antigravity') {
    return ['acp:preset', instanceId, pathKey(env.GEMINI_HOME?.trim() || join(home, '.gemini'))]
  }
  if (instanceId === 'pi-acp') {
    return ['acp:preset', instanceId, pathKey(env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent'))]
  }
  if (instanceId === 'dsh') {
    return ['acp:preset', instanceId, pathKey(env.DSH_HOME?.trim() || join(home, '.dsh'))]
  }
  const nativeHome = env.USERPROFILE || env.HOME || homedir()
  let root = env.ZCODE_DATA_BASE_DIR || (env.ZCODE_HOME ? dirname(env.ZCODE_HOME) : undefined)
  if (!root) {
    const bootstrap = join(nativeHome, '.zcode', 'v2', 'setting.json')
    if (existsSync(bootstrap)) {
      try {
        const parsed = JSON.parse(readFileSync(bootstrap, 'utf8').replace(/^\uFEFF/, '')) as { dataBaseDir?: unknown }
        if (typeof parsed.dataBaseDir === 'string' && parsed.dataBaseDir.trim()) root = parsed.dataBaseDir.trim()
      } catch { /* 回退到用户主目录 */ }
    }
  }
  return ['acp:preset', instanceId, pathKey(root ?? nativeHome)]
}

const toEffect = <Value>(run: (signal: AbortSignal) => Promise<Value>): Effect.Effect<Value, Error> =>
  Effect.tryPromise({
    try: run,
    catch: error => error instanceof AcpProtocolError
      ? Object.assign(new DaemonError('E_UNAVAILABLE', protocolMessage(error)), { cause: error })
      : error instanceof Error ? error : new Error(String(error)),
  })

type Session = {
  readonly config: AcpSessionConfig
  readonly state: NormalizedSessionState
  verifiedModel?: string
  turn?: AcpTurn
  cancelling?: Promise<void>
  cancelDeadline?: NodeJS.Timeout
}

type LaunchSource = {
  readonly instanceId: string
  readonly displayName: string
  readonly allowedVersions: readonly (1 | 2)[]
  readonly continuationIdentity?: (env?: NodeJS.ProcessEnv, cwd?: string) => unknown
  readonly resolve: (env?: NodeJS.ProcessEnv, model?: string, cwd?: string) => BuiltinAcpLaunch | {
    readonly command: string
    readonly args: readonly string[]
    readonly env: NodeJS.ProcessEnv
    readonly identity: unknown
  }
}

class RegisteredAcpDriver implements ConversationDriverSession {
  private client?: AcpV2Client
  private handshake?: AcpVersionedInitialize
  private stopped = false
  private closing?: Promise<void>
  private preview?: Promise<Session>
  private recent?: Session
  private effortCatalog?: PerModelEffortCatalog
  private readonly sessions = new Map<string, Session>()
  private readonly creating = new Set<Promise<Session>>()
  private readonly restoring = new Set<string>()
  private readonly startupOptions = new Map<string, ReturnType<typeof nativeConfigOptions>>()
  private startupOverflow = false
  private readonly observedAction: MutableDriverActions = {}

  constructor(
    private readonly owned: CodexOwnedProcess,
    private readonly input: ConversationDriverOpenInput,
    private readonly configurationKey: string,
    private readonly allowedVersions: readonly (1 | 2)[],
    private readonly guardedZcode: boolean,
    private readonly launchEnv: NodeJS.ProcessEnv,
  ) {}

  get protocolVersion(): 1 | 2 | undefined {
    const version = this.handshake?.returnedVersion
    return version === 1 || version === 2 ? version : undefined
  }

  async initialize(): Promise<void> {
    const { child } = this.owned
    const stream = {
      input: child.stdout, output: child.stdin,
      startup: this.input.instanceId === 'antigravity' ? antigravityStartup(child.stderr) : undefined,
    }
    child.stderr.resume()
    child.on('error', this.disconnect)
    child.once('exit', this.disconnect)
    child.stdin.on('error', this.disconnect)
    child.stderr.on('error', this.disconnect)
    this.input.onSpawn(this)
    await this.owned.ready
    this.input.assertCanSpawn()
    const client = await AcpV2Client.connect(stream, {
      onNotification: notification => this.notify(notification),
      onRequest: request => this.respond(request),
      onProtocolError: this.disconnect,
    })
    if (this.stopped) {
      await client.close()
      throw new DaemonError('E_UNAVAILABLE', 'ACP 引擎在握手前已断开。')
    }
    this.client = client
    const handshake = await client.initialize({ name: 'crux', version: '0.1.0' }, { elicitation: { form: {} } }, this.allowedVersions)
    if (!this.allowedVersions.some(version => version === handshake.returnedVersion)) {
      throw incompatibleVersionError(handshake.requestedVersion, handshake.returnedVersion)
    }
    if (!handshake.capabilities.session) throw new DaemonError('E_UNAVAILABLE', '该 ACP 实例未声明会话能力。')
    if (this.input.instanceId === 'antigravity') {
      assertAntigravityVersionSupported(handshake.response.info.version)
      const methodId = selectAntigravityAuthMethod(handshake.response.authMethods, this.launchEnv)
      if (methodId) {
        await client.login({ methodId }).catch(error => {
          if (!(error instanceof AcpProtocolError)) throw error
          const code = isMissingAcpCredentials(error, 'antigravity') ? 'E_DENIED' : 'E_UNAVAILABLE'
          throw Object.assign(new DaemonError(code, protocolMessage(error, 'antigravity')), { cause: error })
        })
      }
    }
    this.input.assertCanSpawn()
    this.handshake = handshake
    if (handshake.returnedVersion === 1) {
      if (this.input.instanceId === 'dsh') this.effortCatalog = new PerModelEffortCatalog('DSH', DSH_THOUGHT_LEVEL_CODEC)
      else if (this.input.instanceId === 'antigravity') this.effortCatalog = new PerModelEffortCatalog('Antigravity')
    }
    this.connection()
  }

  private readonly disconnect = (): void => {
    this.stopped = true
    for (const session of this.sessions.values()) session.turn?.requests.close()
  }

  isAvailable(): boolean { return !this.stopped && this.protocolVersion !== undefined }

  private connection(): AcpV2Client {
    if (!this.client || !this.isAvailable()) throw new DaemonError('E_UNAVAILABLE', 'ACP 实例尚未完成握手或已经断开。')
    return this.client
  }

  private directory(cwd: string): string {
    this.input.assertCanSpawn()
    const actual = realpathSync.native(cwd)
    if (pathKey(actual) !== pathKey(this.input.cwd)) throw new DaemonError('E_DENIED', 'ACP 会话目录不属于原工程绑定。')
    return actual
  }

  canUseLaunchModel(_model: string): boolean {
    return true
  }

  canUseThread(nativeThreadId?: string): boolean {
    if (this.input.instanceId !== 'zcode') return true
    const empty = !this.sessions.size && !this.creating.size && !this.restoring.size
    if (nativeThreadId === undefined) return Boolean(this.preview) || empty
    return this.sessions.has(nativeThreadId) || empty
  }

  assertBoundModel(nativeThreadId: string, model: string): void {
    const session = this.sessions.get(nativeThreadId)
    if (!session) throw new DaemonError('E_CONFLICT', 'ACP 原会话已经断开，请重新连接。')
    session.config.assertBoundModel(model)
  }

  private async register(sessionId: string, result: SessionResult): Promise<Session> {
    this.connection()
    if (this.startupOverflow) throw new DaemonError('E_CONFLICT', 'ACP 启动期间收到过多未知会话的配置，请重新连接。')
    if (this.sessions.has(sessionId) || this.effortCatalog?.probeFor(sessionId)) throw new DaemonError('E_CONFLICT', 'ACP 返回了已在使用的会话标识。')
    const config = new AcpSessionConfig(sessionId, result, supportsThoughtLevel(this.input.instanceId), this.protocolVersion === 1,
      !this.input.model && !this.restoring.has(sessionId), this.effortCatalog?.codec)
    const pending = this.startupOptions.get(sessionId)
    if (pending) config.update(pending)
    this.startupOptions.delete(sessionId)
    const session = { config, state: createSessionState() }
    this.sessions.set(sessionId, session)
    await setImmediate()
    this.connection()
    this.recent = session
    return session
  }

  private create(cwd: string): Promise<Session> {
    const creation = this.createSession(cwd).finally(() => {
      this.creating.delete(creation)
      this.clearStartupOptions()
    })
    this.creating.add(creation)
    return creation
  }

  private clearStartupOptions(): void {
    if (this.creating.size || this.restoring.size) return
    this.startupOptions.clear()
    this.startupOverflow = false
  }

  private async createSession(cwd: string): Promise<Session> {
    if (!this.canUseThread()) throw new DaemonError('E_BUSY', '该 ZCode 进程已绑定其他会话，需先重新连接。')
    const result = await this.connection().newSession({ cwd: this.directory(cwd), mcpServers: [] }).catch(error => {
      if (!(error instanceof AcpProtocolError)) throw error
      throw Object.assign(new DaemonError('E_UNAVAILABLE', protocolMessage(error, this.input.instanceId)), { cause: error })
    })
    this.directory(cwd)
    if (this.restoring.has(result.sessionId)) throw new DaemonError('E_CONFLICT', 'ACP 返回了正在恢复的会话标识。')
    return this.register(result.sessionId, result)
  }

  private async catalogSession(): Promise<Session> {
    if (this.recent) return this.recent
    const creating = this.creating.values().next().value
    if (creating) return creating
    if (this.restoring.size) throw new DaemonError('E_BUSY', 'ACP 正在恢复原会话，请稍后刷新模型。')
    return this.preview ??= this.create(this.input.cwd).catch(error => {
      this.preview = undefined
      throw error
    })
  }

  readonly describe = (includePerModelEfforts = true) => toEffect(async (): Promise<ConversationDriverDescriptor> => {
    this.connection()
    this.directory(this.input.cwd)
    const session = await this.catalogSession()
    this.directory(this.input.cwd)
    const original = session.config.description(this.input.instanceId)
    const { configId, ...catalog } = includePerModelEfforts && this.effortCatalog && this.handshake?.v1Capabilities?.sessionCapabilities?.close != null
      ? await this.effortCatalog.describe(original, this.connection(), () => this.directory(this.input.cwd),
          id => this.sessions.has(id) || this.restoring.has(id))
      : original
    if (this.effortCatalog) {
      this.connection()
      this.directory(this.input.cwd)
      if (session.config.catalog() !== original) throw new DaemonError('E_CONFLICT', '查询期间模型配置已变化，请刷新目录。')
    }
    const source = configId ? '模型选择器' : '原生模型列表'
    const verified = session.verifiedModel !== undefined && session.verifiedModel === catalog.selectedModel
    return {
      source: 'native-session', configurationKey: this.configurationKey, observedAt: session.config.observedAt,
      version: this.handshake?.response.info.version, protocolVersion: this.protocolVersion, ...structuredClone(catalog),
      actions: driverActionEvidence({
        chat: {
          state: verified ? 'verified' : 'unknown', source: 'native-session',
          detail: verified ? '当前模型已在原生会话中完成回复。' : `已从 ACP v${this.protocolVersion} 会话的${source}读取模型，尚未确认实际回复。`,
        },
        planning: hostUnsupported('该 ACP 实例无法强制执行任务规划的只读限制。'),
        readOnly: hostUnsupported('该 ACP 实例未提供可核对的只读或禁工具环境。'),
        execution: hostUnsupported('该 ACP 实例无法强制限制任务的写入范围和工具权限。'),
        ...this.observedAction,
      }),
    }
  })

  readonly listModels = () => this.describe(false).pipe(Effect.map(descriptor => descriptor.models))

  private async bind(session: Session, model: string, cwd: string): Promise<string> {
    if (session.turn) throw new DaemonError('E_BUSY', 'ACP 原会话已有运行。')
    const check = (): void => { this.directory(cwd) }
    check()
    const requireReceipt = this.guardedZcode || this.input.instanceId === 'antigravity'
    const changed = await session.config.select(this.connection(), model, [], check, requireReceipt)
    check()
    session.config.assertReady(model)
    this.assertSessionMode(session)
    if (changed) this.recordModelSwitch()
    this.recent = session
    return session.config.sessionId
  }

  private assertSessionMode(session: Session): void {
    if (this.guardedZcode && !session.config.catalog().options.some(option => option.id === 'mode' && option.current === 'guarded')) {
      throw new DaemonError('E_DENIED', 'ZCode 社区适配器未确认受保护模式，请重新连接。')
    }
  }

  private recordModelSwitch(): void {
    this.observedAction.modelSwitch = { state: 'verified', source: 'native-session', detail: '原生配置回执确认了所选模型。' }
  }

  readonly startThread = (model: string, cwd: string) => toEffect(async () => {
    this.directory(cwd)
    const prepared = this.preview
    this.preview = undefined
    const session = await (prepared ?? this.create(cwd))
    return this.bind(session, model, cwd)
  })

  readonly resumeThread = ({ nativeThreadId: id, model, cwd }: ConversationResumeThreadInput) => toEffect(async () => {
    if (!id.trim() || this.restoring.has(id) || this.effortCatalog?.probeFor(id) || !this.canUseThread(id)) {
      throw new DaemonError('E_CONFLICT', 'ACP 原会话身份冲突，请先重新连接。')
    }
    const client = this.connection()
    const params = { sessionId: id, cwd: this.directory(cwd), mcpServers: [] }
    const previous = this.sessions.get(id)
    if (previous) return this.bind(previous, model, cwd)
    this.restoring.add(id)
    try {
      const capabilities = this.handshake?.v1Capabilities
      const resume = this.protocolVersion === 2 || capabilities?.sessionCapabilities?.resume != null
      if (!resume && !capabilities?.loadSession) {
        throw new Error('此 ACP 引擎不支持恢复原会话，将自动带入历史上下文继续。')
      }
      let result: SessionResult
      try {
        result = resume ? await client.resumeSession(params) : await client.loadSession(params)
      } catch (cause) {
        throw classifyAcpResumeFailure(cause, this.input.instanceId)
      }
      this.directory(cwd)
      const session = await this.register(id, result)
      const resumed = await this.bind(session, model, cwd)
      this.observedAction.resume = { state: 'verified', source: 'native-session', detail: '原生 ACP 会话已恢复并确认模型。' }
      return resumed
    } finally {
      this.restoring.delete(id)
      this.clearStartupOptions()
    }
  })

  readonly validatePromptAttachments = (attachments: readonly ChatAttachment[]): void => {
    assertPromptAttachments(attachments, this.handshake?.capabilities.session?.prompt?.image ? ACP_ATTACHMENTS : TEXT_ATTACHMENTS)
  }

  readonly startTurn = (
    id: string, cwd: string, text: string, model: string, publish: ConversationDriverEventListener, context?: ConversationStartTurnContext,
  ) => toEffect(async signal => {
    if (context?.interactionMode === 'plan') {
      throw new ConversationTurnRejectedError('该 ACP 引擎无法保证只读规划。请切换到普通对话，或选择支持只读规划的引擎。')
    }
    if (this.guardedZcode && /^(?:\/?engine:[\w.:-]+$|\/(?:mode|model|thought)(?:\s|$))/i.test(text.trim())) {
      throw new ConversationTurnRejectedError('请在 Crux 中选择引擎、模型和思考档位。ZCode 社区适配器使用受保护模式。')
    }
    const session = this.sessions.get(id)
    const version = this.protocolVersion
    if (!session || !version || !this.isAvailable()) throw new ConversationTurnRejectedError('ACP 原会话不可用。')
    if (session.turn) throw new ConversationTurnRejectedError('ACP 原会话已有运行。')
    const turn = new AcpTurn(id, version, session.state, publish)
    session.turn = turn
    const check = (): void => {
      signal.throwIfAborted()
      context?.assertCurrent()
      this.directory(cwd)
      if (!this.isAvailable() || session.turn !== turn || turn.cancelRequested) throw new ConversationTurnRejectedError('ACP 回合在派发前已经停止。')
    }
    let deadline: NodeJS.Timeout | undefined
    try {
      const client = this.connection()
      const prompt: ContentBlock[] = [{ type: 'text', text }]
      this.validatePromptAttachments((context?.attachments ?? []).map(content => content.attachment))
      for (const content of context?.attachments ?? []) {
        prompt.push(content.attachment.type === 'image'
          ? { type: 'image', ...nativeImageAttachment(content) }
          : { type: 'text', text: nativeTextAttachment(content) })
      }
      await session.cancelling
      await context?.assertAuthorized?.()
      check()
      if (await session.config.select(client, model, context?.modelOptions, check)) this.recordModelSwitch()
      await setImmediate()
      check()
      session.config.assertReady(model, context?.modelOptions)
      this.assertSessionMode(session)
      this.recent = session
      deadline = setTimeout(() => {
        if (session.turn === turn) void this.cancel(session, turn).catch(this.disconnect)
      }, TURN_TIMEOUT_MS)
      deadline.unref()
      const result = await client.prompt({ sessionId: id, prompt }, {
        onDispatch: () => {
          check()
          session.config.assertReady(model, context?.modelOptions)
          this.assertSessionMode(session)
          turn.onDispatch()
        },
        onInsertion: turn.onInsertion, acceptIdle: turn.acceptIdle,
      })
      if (session.turn !== turn || !this.isAvailable()) throw new ConversationTurnOutcomeUnknownError('')
      turn.complete(result)
      if (turn.hasOutput && result.stopReason === 'end_turn' && !result.error && !turn.cancelRequested) session.verifiedModel = model
      if (turn.cancelRequested && result.stopReason === 'cancelled' && !result.error) {
        this.observedAction.cancel = { state: 'verified', source: 'native-session', detail: '原生回合明确返回已取消。' }
      }
      return turn.turnId
    } catch (cause) {
      if (!turn.dispatched) {
        throw new ConversationTurnRejectedError(cause instanceof Error ? cause.message : 'ACP 派发前核对失败。', { cause })
      }
      if (cause instanceof AcpProtocolError && cause.type === 'E_REMOTE' && (version === 1 || cause.details.promptRejected)) {
        publish({ type: 'turn-completed', ...turn.identity, status: 'failed', error: protocolMessage(cause) })
        return turn.turnId
      }
      throw new ConversationTurnOutcomeUnknownError('', { cause })
    } finally {
      clearTimeout(deadline)
      clearTimeout(session.cancelDeadline)
      turn.close()
      session.turn = undefined
    }
  })

  private async respond(request: AcpClientRequest): Promise<unknown> {
    const cancelled = request.method === ACP_V2_METHODS.clientCreateElicitation ? { action: 'cancel' } : { outcome: { outcome: 'cancelled' } }
    if (!('requestId' in request) || !('sessionId' in request.params) || typeof request.params.sessionId !== 'string') return cancelled
    const turn = this.sessions.get(request.params.sessionId)?.turn
    if (!this.isAvailable() || !turn?.dispatched || turn.cancelRequested || turn.idle.terminal) return cancelled
    const response = await turn.request(request)
    return this.isAvailable() && this.sessions.get(turn.sessionId)?.turn === turn && !turn.cancelRequested && !turn.idle.terminal
      ? response : cancelled
  }

  private notify(notification: AcpClientNotification): void {
    if (this.stopped || notification.method !== ACP_V2_METHODS.clientSessionUpdate) return
    const { sessionId, update } = notification.params
    const session = this.sessions.get(sessionId)
    if (update.sessionUpdate === 'config_option_update' && !sessionUpdateIsReplay(notification.params)) {
      const normalizedOptions = nativeConfigOptions(update.configOptions)
      if (session) {
        if (session.config.update(normalizedOptions)) this.effortCatalog?.invalidate()
      } else {
        const probe = this.effortCatalog?.probeFor(sessionId)
        if (probe) {
          probe.update(normalizedOptions)
        } else if (this.creating.size || this.restoring.has(sessionId)) {
          if (!this.startupOptions.has(sessionId) && this.startupOptions.size >= this.creating.size + this.restoring.size) this.startupOverflow = true
          else this.startupOptions.set(sessionId, normalizedOptions)
        }
      }
      return
    }
    if (!session) return
    if (update.sessionUpdate === 'state_update') {
      applySessionUpdate(session.state, notification.params)
      if (session.turn?.idle.terminal) session.turn.requests.close()
    } else session.turn?.notify(notification.params)
  }

  private cancel(session: Session, turn: AcpTurn): Promise<void> {
    if (turn.cancelRequested) return session.cancelling ?? Promise.resolve()
    turn.cancelRequested = true
    turn.requests.close()
    if (!turn.dispatched || turn.idle.terminal) return Promise.resolve()
    session.cancelDeadline = setTimeout(() => {
      if (session.turn !== turn || [...this.sessions.values()].some(other => other !== session && other.turn)) return
      void Effect.runPromise(this.close()).catch(this.disconnect)
    }, CANCEL_GRACE_MS)
    session.cancelDeadline.unref()
    const operation = Promise.resolve().then(async () => {
      if (session.turn === turn && !turn.idle.terminal) await this.connection().cancelSession({ sessionId: turn.sessionId })
    })
    session.cancelling = operation.catch(() => undefined)
    return operation
  }

  readonly interruptTurn = ({ nativeThreadId, turnId }: ConversationInterruptTurnInput) => toEffect(async () => {
    const session = this.sessions.get(nativeThreadId)
    if (!session?.turn || session.turn.turnId !== turnId) throw new DaemonError('E_CONFLICT', 'ACP 控制请求与当前活动回合不一致。')
    await this.cancel(session, session.turn)
  })

  readonly respondToRuntimeRequest = ({ nativeThreadId, turnId, nativeRequestId, response }: ConversationRespondToRuntimeRequestInput) => toEffect(async () => {
    const turn = this.sessions.get(nativeThreadId)?.turn
    if (!this.isAvailable() || !turn || turn.turnId !== turnId || turn.cancelRequested || turn.idle.terminal) {
      throw new DaemonError('E_CONFLICT', 'ACP 运行请求与当前活动回合不一致。')
    }
    if (response.kind !== 'approval' || response.decision !== 'cancel') this.input.assertCanSpawn()
    turn.requests.answer(nativeRequestId, response)
    if (response.kind === 'approval' && response.decision !== 'cancel') {
      this.observedAction.toolApproval = { state: 'verified', source: 'native-session', detail: '已按原请求和选项标识答复工具审批。' }
    }
  })

  readonly canConfirmWindowsJobClose = (nativeThreadId: string): boolean =>
    process.platform === 'win32' && this.sessions.has(nativeThreadId)

  readonly close = () => toEffect(async () => {
    this.disconnect()
    return this.closing ??= this.shutdown().catch(error => { this.closing = undefined; throw error })
  })

  private async shutdown(): Promise<void> {
    try { await this.client?.close() }
    finally { await this.owned.close() }
  }
}

function registration(source: LaunchSource): ConversationDriverRegistration {
  const { instanceId, displayName, allowedVersions } = source
  const configurationKey = (env?: NodeJS.ProcessEnv, fingerprintKey?: Buffer, cwd?: string): string =>
    driverConfigurationKey(source.resolve(env, undefined, cwd).identity, fingerprintKey)
  const continuationKey = source.continuationIdentity
    ? (env?: NodeJS.ProcessEnv, fingerprintKey?: Buffer, cwd?: string): string =>
      driverConfigurationKey(source.continuationIdentity!(env, cwd), fingerprintKey)
    : undefined
  return {
    instanceId: ProviderInstanceId.make(instanceId), displayName, driverKind: ProviderDriverKind.make('acp'),
    promptAttachments: ACP_ATTACHMENTS, configurationKey,
    ...(continuationKey && { continuationKey }),
    catalogKey: (fingerprintKey, cwd) => {
      const launch = source.resolve(undefined, undefined, cwd)
      const identity = 'catalogIdentity' in launch ? launch.catalogIdentity : launch.identity
      const keyed = instanceId === 'dsh'
        ? ['dsh-model-effort-v2', identity]
        : instanceId === 'antigravity'
          ? ['antigravity-model-effort-v1', identity]
          : identity
      return driverConfigurationKey(keyed, fingerprintKey)
    },
    ...(supportsThoughtLevel(instanceId) && { turnModelOptions: true }),
    capabilities: {
      modelSwitch: 'hot-call',
      reasoningEffort: supportsThoughtLevel(instanceId),
      nativeResume: true,
      steer: false,
      nativeThinkingStream: true,
      structuredFileDiff: true,
    },
    open: input => toEffect(async signal => {
      if (input.instanceId !== instanceId || input.ordinaryTask || input.managedExecution || input.worktreeWriter || input.ownerScope === 'planning-catalog') {
        throw new DaemonError('E_DENIED', '所选 ACP 实例未获准在此任务范围启动。')
      }
      input.assertCanSpawn()
      const cwd = realpathSync.native(input.cwd)
      const rootIdentity = directoryIdentity(cwd)
      const launch = source.resolve(input.env, undefined, cwd)
      const expected = driverConfigurationKey(launch.identity, input.fingerprintKey)
      const catalogKey = expected
      const assertCanSpawn = (): void => {
        input.assertCanSpawn()
        if (pathKey(realpathSync.native(input.cwd)) !== pathKey(cwd) || directoryIdentity(cwd) !== rootIdentity
          || driverConfigurationKey(source.resolve(input.env, undefined, cwd).identity, input.fingerprintKey) !== expected) {
          throw new DaemonError('E_CONFLICT', 'ACP 启动来源或工程目录已变化，请重新连接。')
        }
      }
      if ('cli' in launch) await validateBuiltinAcpLaunch(launch)
      const owned = await spawnCodexOwnedProcess({
        ...input, cwd, ownerKind: 'acp-v2', command: launch.command, args: launch.args, env: launch.env,
        assertCanSpawn: () => { signal.throwIfAborted(); assertCanSpawn() },
      })
      const session = new RegisteredAcpDriver(owned, { ...input, cwd, assertCanSpawn }, catalogKey, allowedVersions,
        instanceId === 'zcode' && launch.env.ZCODE_ACP_BACKEND === 'zcode', launch.env)
      try {
        await session.initialize()
        signal.throwIfAborted()
        return session
      } catch (error) {
        await Effect.runPromise(session.close())
        throw error
      }
    }),
  }
}

export function listRegisteredAcpDrivers(userData: string): readonly ConversationDriverRegistration[] {
  const presets = (Object.keys(ACP_PRESETS) as AcpPresetId[]).map(instanceId => {
    const preset = ACP_PRESETS[instanceId]
    return registration({
      instanceId, displayName: preset.name, allowedVersions: preset.allowedVersions,
      continuationIdentity: env => presetContinuationDomain(instanceId, env),
      resolve: (env, model, cwd) => resolveBuiltinAcpLaunch(userData, instanceId, env, model, cwd),
    })
  })
  const local = discoverLocalProviders(userData).filter(provider => provider.enabled).map(provider => registration({
    instanceId: provider.id, displayName: provider.name, allowedVersions: [2],
    continuationIdentity: () => ['acp:local', provider.id, provider.agentId, pathKey(provider.executable)],
    resolve: env => {
      const record = resolveAdmittedLocalProvider(userData, provider.id)
      if (process.platform === 'win32' && extname(record.executable).toLowerCase() !== '.exe') {
        throw new DaemonError('E_UNAVAILABLE', 'ACP v2 扩展需要已登记的本地原生可执行文件。')
      }
      return {
        command: record.executable, args: record.argv, identity: [record.provenance, record.argv, record.env],
        env: { ...(env ?? process.env), ...Object.fromEntries(record.env.map(entry => [entry.key, entry.value])) },
      }
    },
  }))
  return [...presets, ...local]
}

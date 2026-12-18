import type {
  AgentCapabilities,
  CancelSessionNotification,
  CloseSessionRequest,
  CloseSessionResponse,
  DisableProviderRequest,
  DisableProviderResponse,
  ForkSessionRequest,
  ForkSessionResponse,
  InitializeRequest,
  InitializeResponse,
  ListProvidersRequest,
  ListProvidersResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoginAuthRequest,
  LoginAuthResponse,
  LogoutAuthRequest,
  LogoutAuthResponse,
  MessageMcpRequest,
  MessageMcpResponse,
  NewSessionRequest,
  PromptRequest,
  ResumeSessionRequest,
  SessionConfigOption,
  SessionId,
  SetProviderRequest,
  SetProviderResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
} from '@agentclientprotocol/sdk/experimental/v2'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as PlatformError from 'effect/PlatformError'
import * as Scope from 'effect/Scope'
import * as Sink from 'effect/Sink'
import * as Stdio from 'effect/Stdio'
import * as Stream from 'effect/Stream'
import type { AcpClient as CoreAcpClient, AcpPromptOptions } from '@main/services/acp/core/client'
import type * as CoreSchema from '@main/services/acp/core/compat'
import type { AcpError as CoreAcpError, AcpTransportError as CoreAcpTransportError } from '@main/services/acp/core/errors'
import type { AcpStdio } from '@main/services/acp/core/protocol'
import {
  ACP_V2_METHODS,
  type AcpClientNotification,
  type AcpClientRequest,
  type AcpNewSessionResponse,
  type AcpResumeSessionResponse,
  type AcpVersionedInitialize,
} from './contract'
import { AcpProtocolError, incompatibleVersionError, invalidInitializeError } from './errors'

type CoreService = CoreAcpClient['Service']

type AcpCoreRuntime = typeof import('@main/services/acp/core/runtime')
let acpCoreCache: AcpCoreRuntime | undefined
let acpCorePromise: Promise<AcpCoreRuntime> | undefined
function loadAcpCoreRuntime(): Promise<AcpCoreRuntime> {
  if (!acpCorePromise) {
    acpCorePromise = import('@main/services/acp/core/runtime')
      .then((mod) => { acpCoreCache = mod; return mod })
      .catch((error) => { acpCorePromise = undefined; throw error })
  }
  return acpCorePromise
}

type AcpProtocolVersion = typeof import('@agentclientprotocol/sdk/experimental/v2').PROTOCOL_VERSION
let acpProtocolVersionPromise: Promise<AcpProtocolVersion> | undefined
function loadAcpProtocolVersion(): Promise<AcpProtocolVersion> {
  if (!acpProtocolVersionPromise) {
    acpProtocolVersionPromise = import('@agentclientprotocol/sdk/experimental/v2')
      .then((mod): AcpProtocolVersion => mod.PROTOCOL_VERSION)
      .catch((error) => { acpProtocolVersionPromise = undefined; throw error })
  }
  return acpProtocolVersionPromise
}

const MAX_INBOUND_FRAME_BYTES = 1024 * 1024
const MAX_PENDING_REQUESTS = 64

/**
 * Per-method request budgets applied at this adapter boundary, following the
 * `AcpSessionRuntime` policy rather than the vendored RPC core. Session
 * setup and lifecycle use the 90s load budget; control calls keep the 30s
 * the previous hand-written wire used; cancel keeps the 15s budget. `session/prompt`
 * deliberately has no entry: it legitimately waits for idle completion and is
 * bounded by the turn-level guard in the runtime instead.
 */
export interface AcpV2TimeoutPolicy {
  readonly initializeMs: number
  readonly sessionMs: number
  readonly controlMs: number
  readonly cancelMs: number
}

export const ACP_V2_DEFAULT_TIMEOUTS: AcpV2TimeoutPolicy = {
  initializeMs: 30_000,
  sessionMs: 90_000,
  controlMs: 30_000,
  cancelMs: 15_000,
}

const SESSION_METHODS: ReadonlySet<string> = new Set([
  ACP_V2_METHODS.sessionNew,
  ACP_V2_METHODS.sessionLoad,
  ACP_V2_METHODS.sessionResume,
  ACP_V2_METHODS.sessionList,
  ACP_V2_METHODS.sessionDelete,
  ACP_V2_METHODS.sessionFork,
  ACP_V2_METHODS.sessionClose,
])

const CONTROL_METHODS: ReadonlySet<string> = new Set([
  ACP_V2_METHODS.sessionSetConfigOption,
  ACP_V2_METHODS.providersList,
  ACP_V2_METHODS.providersSet,
  ACP_V2_METHODS.providersDisable,
  ACP_V2_METHODS.authLogin,
  ACP_V2_METHODS.authLogout,
  ACP_V2_METHODS.mcpMessage,
])

const timeoutMsFor = (method: string, policy: AcpV2TimeoutPolicy): number | undefined =>
  SESSION_METHODS.has(method) ? policy.sessionMs
    : CONTROL_METHODS.has(method) ? policy.controlMs
      : method === ACP_V2_METHODS.sessionCancel ? policy.cancelMs
        : undefined

export interface AcpV2ClientHandlers {
  readonly onNotification?: (notification: AcpClientNotification) => void
  readonly onRequest?: (request: AcpClientRequest) => Promise<unknown>
  readonly onProtocolError?: (error: AcpProtocolError) => void
}

export type AcpStartup = {
  readonly inspectLine: NonNullable<AcpStdio['inspectStartupLine']>
  readonly failure: Promise<{ code: number; message: string }>
  readonly sanitizeError: (error: AcpProtocolError) => AcpProtocolError
  readonly dispose: () => void
}

/**
 * Promise facade over the vendored `effect-acp` client. The core client owns framing,
 * schema validation, RPC correlation, prompt-insertion acknowledgement and
 * idle completion; this adapter only maps the app's SDK types and errors.
 */
export class AcpV2Client {
  private initialization: AcpVersionedInitialize | undefined
  private initializeStarted = false
  private closed = false
  private startupError?: AcpProtocolError
  private readonly scope = Scope.makeUnsafe()
  private acp: CoreService | undefined
  private readonly timeouts: AcpV2TimeoutPolicy
  private pendingRequests = 0

  private constructor(
    timeouts: AcpV2TimeoutPolicy,
    private readonly sanitizeStartupError?: AcpStartup['sanitizeError'],
  ) {
    this.timeouts = timeouts
  }

  static async connect(
    stream: { readonly input: NodeJS.ReadableStream; readonly output: NodeJS.WritableStream; readonly startup?: AcpStartup },
    handlers: AcpV2ClientHandlers = {},
    timeouts: Partial<AcpV2TimeoutPolicy> = {},
  ): Promise<AcpV2Client> {
    const { startup } = stream
    const core = await loadAcpCoreRuntime().catch(error => { startup?.dispose(); throw error })
    const client = new AcpV2Client({ ...ACP_V2_DEFAULT_TIMEOUTS, ...timeouts }, startup?.sanitizeError)
    let frameBytes = 0
    const stdio = Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.fromAsyncIterable(
        stream.input as AsyncIterable<Uint8Array>,
        cause => PlatformError.systemError({
          _tag: 'PermissionDenied',
          module: 'ACP',
          method: 'read-stdout',
          cause,
        }),
      ),
      stdout: () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.promise(() => writeOutput(stream.output, chunk)),
        ),
      stderr: () => Sink.drain,
    })
    const input = startup ? stdio.stdin.pipe(
      Stream.interruptWhen(Effect.promise(() => startup.failure).pipe(
        Effect.flatMap(({ code, message }) => Effect.fail(new core.CoreAcpRequestError({
          method: ACP_V2_METHODS.initialize, code, errorMessage: message,
        }))),
      )),
      Stream.ensuring(Effect.sync(startup.dispose)),
    ) : stdio.stdin
    const acp = await Effect.runPromise(
      core.makeCoreAcpClient({ ...stdio, inspectStartupLine: startup?.inspectLine, stdin: input.pipe(Stream.mapEffect(chunk => {
        let offset = 0
        for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, offset)) {
          if (frameBytes + newline - offset > MAX_INBOUND_FRAME_BYTES) return Effect.fail(oversizeFrame(core.CoreAcpTransportError))
          frameBytes = 0
          offset = newline + 1
        }
        frameBytes += chunk.byteLength - offset
        return frameBytes > MAX_INBOUND_FRAME_BYTES ? Effect.fail(oversizeFrame(core.CoreAcpTransportError)) : Effect.succeed(chunk)
      })) }, {
        onTermination: (error: CoreAcpError) => {
          client.closed = true
          const failure = client.initialization ? toProtocolError(error) : client.initializationError(error)
          if (!client.initialization) client.startupError = failure
          handlers.onProtocolError?.(failure)
          return Effect.void
        },
      }).pipe(Effect.provideService(Scope.Scope, client.scope)),
    )
    client.acp = acp
    await Effect.runPromise(acp.handleSessionUpdate(notification => {
      handlers.onNotification?.({
        method: ACP_V2_METHODS.clientSessionUpdate,
        params: notification,
      })
      return Effect.void
    }))
    await Effect.runPromise(acp.handleRequestPermission((request, context) =>
      Effect.tryPromise({
        try: async () => {
          const optionIds = new Set(request.options.map(option => option.optionId))
          const response = await handlers.onRequest?.({
            method: ACP_V2_METHODS.clientRequestPermission,
            requestId: context.requestId,
            params: request as unknown as Extract<AcpClientRequest, { method: 'session/request_permission' }>['params'],
          })
          if (!client.closed && response && typeof response === 'object' && 'outcome' in response) {
            const selected = response.outcome
            if (selected && typeof selected === 'object' && 'outcome' in selected && selected.outcome === 'selected'
              && 'optionId' in selected && typeof selected.optionId === 'string' && optionIds.has(selected.optionId)) {
              return { outcome: { outcome: 'selected' as const, optionId: selected.optionId } }
            }
          }
          return { outcome: { outcome: 'cancelled' as const } }
        },
        catch: error =>
          new core.CoreAcpRequestError({
            code: -32603,
            errorMessage: error instanceof Error ? error.message : String(error),
            operation: 'handle-request',
            cause: error,
          }),
      }),
    ))
    await Effect.runPromise(acp.handleElicitation((request, context) =>
      Effect.tryPromise({
        try: async () => {
          const response = await handlers.onRequest?.({
            method: ACP_V2_METHODS.clientCreateElicitation,
            requestId: context.requestId,
            params: request as unknown as Extract<AcpClientRequest, { method: 'elicitation/create' }>['params'],
          })
          return (response ?? { action: 'cancel' }) as never
        },
        catch: error =>
          new core.CoreAcpRequestError({
            code: -32603,
            errorMessage: error instanceof Error ? error.message : String(error),
            operation: 'handle-request',
            cause: error,
          }),
      }),
    ))
    if (client.startupError) {
      await client.close()
      throw client.startupError
    }
    return client
  }

  async initialize(
    clientInfo: InitializeRequest['info'],
    clientCapabilities: InitializeRequest['capabilities'],
    allowedVersions: readonly CoreSchema.ProtocolVersion[] = [2],
  ): Promise<AcpVersionedInitialize> {
    if (this.closed) throw this.startupError ?? new AcpProtocolError('E_CLOSED', 'ACP connection is closed')
    if (this.initializeStarted) throw new AcpProtocolError('E_PROTOCOL', 'ACP connection has already started initialization')
    const versions = [...allowedVersions]
    if (versions.length === 0 || versions.some(version => version !== 1 && version !== 2)) {
      throw new AcpProtocolError('E_PROTOCOL', 'Invalid ACP protocol version policy')
    }
    this.initializeStarted = true
    const requestedVersion = versions.includes(2) ? await loadAcpProtocolVersion() : 1
    const request: InitializeRequest = {
      protocolVersion: requestedVersion,
      info: clientInfo,
      capabilities: clientCapabilities,
    }
    let result: CoreSchema.InitializeResponse
    try {
      result = await this.bounded(ACP_V2_METHODS.initialize, this.timeouts.initializeMs, this.requireCore().agent.initialize({
        protocolVersion: requestedVersion,
        clientInfo: clientInfo as never,
        clientCapabilities: clientCapabilities as never,
      }, versions))
    } catch (error) {
      await this.close().catch(() => undefined)
      throw this.initializationError(error)
    }
    const { v1Capabilities, ...response } = result
    const capabilities = (response.capabilities ?? {}) as AgentCapabilities
    this.initialization = {
      request,
      response: response as unknown as InitializeResponse,
      requestedVersion,
      returnedVersion: response.protocolVersion,
      capabilities,
      ...(v1Capabilities === undefined ? {} : { v1Capabilities }),
    }
    return this.initialization
  }

  private initializationError(error: unknown): AcpProtocolError {
    const failure = toProtocolError(error)
    return this.sanitizeStartupError?.(failure) ?? failure
  }

  get initialized(): AcpVersionedInitialize {
    if (this.initialization === undefined) throw new AcpProtocolError('E_PROTOCOL', 'ACP connection is not initialized')
    return this.initialization
  }

  async login(params: LoginAuthRequest): Promise<LoginAuthResponse | undefined> {
    if (this.initialization && !this.initialized.response.authMethods?.some(method => method.methodId === params.methodId)) {
      throw unsupported(ACP_V2_METHODS.authLogin)
    }
    return this.operation(ACP_V2_METHODS.authLogin, () =>
      Effect.map(this.requireCore().agent.authenticate(params as never), response => response as unknown as LoginAuthResponse | undefined))
  }

  logout(params: LogoutAuthRequest): Promise<LogoutAuthResponse | undefined> {
    return this.operation(ACP_V2_METHODS.authLogout, () =>
      Effect.map(this.requireCore().agent.logout(params as never), response => response as unknown as LogoutAuthResponse | undefined))
  }

  listProviders(params: ListProvidersRequest = {}): Promise<ListProvidersResponse> {
    return this.operation(ACP_V2_METHODS.providersList, () =>
      Effect.map(this.requireCore().agent.listProviders(params as never), response => response as unknown as ListProvidersResponse))
  }

  setProvider(params: SetProviderRequest): Promise<SetProviderResponse | undefined> {
    return this.operation(ACP_V2_METHODS.providersSet, () =>
      Effect.map(this.requireCore().agent.setProvider(params as never), response => response as unknown as SetProviderResponse | undefined))
  }

  disableProvider(params: DisableProviderRequest): Promise<DisableProviderResponse | undefined> {
    return this.operation(ACP_V2_METHODS.providersDisable, () =>
      Effect.map(this.requireCore().agent.disableProvider(params as never), response => response as unknown as DisableProviderResponse | undefined))
  }

  newSession(params: NewSessionRequest): Promise<AcpNewSessionResponse> {
    return this.operation(ACP_V2_METHODS.sessionNew, () =>
      Effect.map(this.requireCore().agent.createSession({
        cwd: params.cwd,
        ...(params.additionalDirectories === undefined ? {} : { additionalDirectories: params.additionalDirectories }),
        mcpServers: (params.mcpServers ?? []) as never,
      }), response =>
        ({ sessionId: response.sessionId, ...nativeSessionOptions(response) })))
  }

  listSessions(params: ListSessionsRequest = {}): Promise<ListSessionsResponse> {
    return this.operation(ACP_V2_METHODS.sessionList, () =>
      Effect.map(this.requireCore().agent.listSessions(params as never), response => response as unknown as ListSessionsResponse))
  }

  deleteSession(params: { readonly sessionId: SessionId }): Promise<void> {
    return this.operation(ACP_V2_METHODS.sessionDelete, () =>
      Effect.asVoid(this.requireCore().agent.deleteSession(params as never)))
  }

  forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
    return this.operation(ACP_V2_METHODS.sessionFork, () =>
      Effect.map(this.requireCore().agent.forkSession(params as never), response =>
        ({ sessionId: response.sessionId, configOptions: nativeConfigOptions(response.configOptions) }) as unknown as ForkSessionResponse))
  }

  resumeSession(params: ResumeSessionRequest): Promise<AcpResumeSessionResponse> {
    return this.operation(ACP_V2_METHODS.sessionResume, () =>
      Effect.map(this.requireCore().agent.resumeSession(params as never), nativeSessionOptions))
  }

  loadSession(params: import('@agentclientprotocol/sdk').LoadSessionRequest): Promise<AcpResumeSessionResponse> {
    return this.operation(ACP_V2_METHODS.sessionLoad, () =>
      Effect.map(this.requireCore().agent.loadSession(params as never), nativeSessionOptions))
  }

  closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse | undefined> {
    return this.operation(ACP_V2_METHODS.sessionClose, () =>
      Effect.map(this.requireCore().agent.closeSession(params as never), response => response as unknown as CloseSessionResponse | undefined))
  }

  setConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
    return this.operation(ACP_V2_METHODS.sessionSetConfigOption, () =>
      Effect.map(this.requireCore().agent.setSessionConfigOption({
        sessionId: params.sessionId,
        configId: params.configId,
        value: params.value,
        ...(params.type === 'boolean' ? { type: 'boolean' as const } : {}),
      } as never), response => ({
        ...(response.sessionId === undefined ? {} : { sessionId: response.sessionId }),
        configOptions: nativeConfigOptions(response.configOptions),
      })))
  }

  prompt(params: PromptRequest, options: AcpPromptOptions = {}): Promise<CoreSchema.PromptResponse> {
    return this.operation(ACP_V2_METHODS.sessionPrompt, () => {
      const client = this.requireCore()
      const capabilities = this.initialized.capabilities.session?.prompt
      for (const block of params.prompt) {
        if ((block.type === 'image' && capabilities?.image == null)
          || (block.type === 'audio' && capabilities?.audio == null)
          || (block.type === 'resource' && capabilities?.embeddedContext == null)) {
          throw unsupported(ACP_V2_METHODS.sessionPrompt)
        }
      }
      return client.agent.prompt(params as never, options)
    })
  }

  mcpMessage(params: MessageMcpRequest): Promise<MessageMcpResponse> {
    return this.operation(ACP_V2_METHODS.mcpMessage, () =>
      Effect.map(this.requireCore().raw.request(ACP_V2_METHODS.mcpMessage, params as never), response => response as unknown as MessageMcpResponse))
  }

  cancelSession(params: CancelSessionNotification): Promise<void> {
    return this.operation(ACP_V2_METHODS.sessionCancel, () =>
      Effect.asVoid(this.requireCore().agent.cancel(params as never)))
  }

  cancel(): void {
    // Core client binds prompt completion to session idle and fails it when the scope closes.
  }

  async close(): Promise<void> {
    this.closed = true
    await Effect.runPromise(Scope.close(this.scope, Exit.void))
  }

  private requireCore(): CoreService {
    if (this.closed) throw this.startupError ?? new AcpProtocolError('E_CLOSED', 'ACP connection is closed')
    if (this.acp === undefined) throw new AcpProtocolError('E_PROTOCOL', 'ACP client is not connected')
    return this.acp
  }

  private supports(method: string): boolean {
    const { returnedVersion, capabilities, v1Capabilities, response } = this.initialized
    const legacy = v1Capabilities?.sessionCapabilities
    switch (method) {
      case ACP_V2_METHODS.providersList:
      case ACP_V2_METHODS.providersSet:
      case ACP_V2_METHODS.providersDisable:
        return capabilities.providers != null
      case ACP_V2_METHODS.authLogin:
        return (response.authMethods?.length ?? 0) > 0
      case ACP_V2_METHODS.authLogout:
        return returnedVersion === 1 ? v1Capabilities?.auth?.logout != null : (response.authMethods?.length ?? 0) > 0
      case ACP_V2_METHODS.sessionLoad:
        return returnedVersion === 1 && v1Capabilities?.loadSession === true
      case ACP_V2_METHODS.sessionDelete:
        return capabilities.session?.delete != null
      case ACP_V2_METHODS.sessionFork:
        return capabilities.session?.fork != null
      case ACP_V2_METHODS.sessionResume:
        return returnedVersion === 1 ? legacy?.resume != null : capabilities.session != null
      case ACP_V2_METHODS.sessionList:
        return returnedVersion === 1 ? legacy?.list != null : capabilities.session != null
      case ACP_V2_METHODS.sessionClose:
        return returnedVersion === 1 ? legacy?.close != null : capabilities.session != null
      case ACP_V2_METHODS.mcpMessage:
        return capabilities.session?.mcp?.acp != null
      default:
        return capabilities.session != null
    }
  }

  /**
   * The single request choke point: capability fences, then one per-method
   * deadline. Methods return the core Effect itself so the timeout interrupts the
   * RPC fiber and a late reply is discarded. Prompt has no deadline here; see
   * ACP_V2_DEFAULT_TIMEOUTS.
   */
  private async operation<T>(method: string, run: () => Effect.Effect<T, CoreAcpError>): Promise<T> {
    if (this.initialization === undefined) throw new AcpProtocolError('E_PROTOCOL', `ACP ${method} call before initialization`, { method })
    try {
      if (!this.supports(method)) throw unsupported(method)
      const request = method !== ACP_V2_METHODS.sessionCancel
      if (request && this.pendingRequests >= MAX_PENDING_REQUESTS) throw new AcpProtocolError('E_PROTOCOL', 'ACP request capacity exceeded', { method })
      if (request) this.pendingRequests++
      try {
        const timeoutMs = timeoutMsFor(method, this.timeouts)
        const effect = Effect.suspend(run)
        if (timeoutMs === undefined) return await Effect.runPromise(effect)
        return await this.bounded(method, timeoutMs, effect)
      } finally {
        if (request) this.pendingRequests--
      }
    } catch (error) {
      throw toProtocolError(error)
    }
  }

  private async bounded<T>(method: string, timeoutMs: number, effect: Effect.Effect<T, CoreAcpError>): Promise<T> {
    const outcome = await Effect.runPromise(Effect.timeoutOption(effect, timeoutMs))
    if (Option.isNone(outcome)) throw timeoutError(method, timeoutMs)
    return outcome.value
  }
}

const timeoutError = (method: string, timeoutMs: number): AcpProtocolError =>
  new AcpProtocolError('E_TIMEOUT', `ACP request timed out after ${timeoutMs}ms: ${method}`, { method })

const oversizeFrame = (TransportError: AcpCoreRuntime['CoreAcpTransportError']): CoreAcpTransportError => new TransportError({
  operation: 'read-input-stream',
  cause: new AcpProtocolError('E_MESSAGE_TOO_LARGE', `ACP frame exceeds ${MAX_INBOUND_FRAME_BYTES} bytes`, { maxMessageBytes: MAX_INBOUND_FRAME_BYTES }),
})

const writeOutput = async (output: NodeJS.WritableStream, chunk: string | Uint8Array): Promise<void> => {
  await new Promise<void>((resolve, reject) => output.write(chunk, error => error == null ? resolve() : reject(error)))
}

const unsupported = (method: string): AcpProtocolError =>
  new AcpProtocolError('E_UNSUPPORTED_CAPABILITY', `ACP capability is unavailable: ${method}`, { method })

const PROMPT_REJECTION_CODES = new Set([-32600, -32601, -32602, -32000, -32002])

/**
 * The compat model names the option key `id`; the app, its projection and its
 * persisted v2 records use the SDK-native `configId`. Convert once here so the
 * runtime and persistence never see two shapes.
 */
export const nativeConfigOptions = (
  options: ReadonlyArray<CoreSchema.SessionConfigOption> | null | undefined,
): SessionConfigOption[] =>
  (options ?? []).map(({ id, ...option }) => ({ ...option, configId: id }) as SessionConfigOption)

const nativeSessionOptions = (response: CoreSchema.LoadSessionResponse): AcpResumeSessionResponse => ({
  ...(response.sessionId === undefined ? {} : { sessionId: response.sessionId }),
  ...(response.models == null ? {} : { models: response.models }),
  ...(response.configOptions == null ? {} : { configOptions: nativeConfigOptions(response.configOptions) }),
})

const toProtocolError = (error: unknown): AcpProtocolError => {
  if (error instanceof AcpProtocolError) return error
  const TransportError = acpCoreCache?.CoreAcpTransportError
  const RequestError = acpCoreCache?.CoreAcpRequestError
  if (TransportError && error instanceof TransportError && error.cause instanceof AcpProtocolError) return error.cause
  const message = error instanceof Error ? error.message : String(error)
  const tag = (error as { readonly _tag?: unknown } | null)?._tag
  if (tag === 'AcpInitializeError') {
    const { incompatible, requestedVersion, returnedVersion } = error as Extract<CoreAcpError, { _tag: 'AcpInitializeError' }>
    return incompatible && returnedVersion !== null
      ? incompatibleVersionError(requestedVersion, returnedVersion)
      : invalidInitializeError(returnedVersion, error)
  }
  const code = (error as { readonly code?: unknown } | null)?.code
  const method = (error as { readonly method?: unknown } | null)?.method
  const type: AcpProtocolError['type'] =
    tag === 'AcpTransportError' || tag === 'AcpInputStreamEndedError' ? 'E_DISCONNECTED'
      : tag === 'AcpProcessExitedError' ? 'E_DISCONNECTED'
        : tag === 'AcpProtocolParseError' ? (typeof method === 'string' ? 'E_PROTOCOL' : 'E_MALFORMED_FRAME')
          : typeof code === 'number' ? 'E_REMOTE'
            : 'E_PROTOCOL'
  return new AcpProtocolError(type, message, {
    ...(typeof code === 'number' ? { code } : {}),
    ...(typeof method === 'string' ? { method } : {}),
    ...(RequestError && error instanceof RequestError && error.method === ACP_V2_METHODS.sessionPrompt
      && error.operation === 'receive-response' && PROMPT_REJECTION_CODES.has(error.code) ? { promptRejected: true } : {}),
    cause: error,
  })
}

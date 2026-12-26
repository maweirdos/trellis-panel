import * as Effect from 'effect/Effect'
import { DaemonError } from '@main/platform/errors'
import { BUILTINS } from '@main/services/acp/runtime-catalog'
import type { ConversationAttachmentContent } from '@shared/conversation/attachments'
import type { ChatAttachment } from '@shared/conversation/chatAttachment'
import type { ConversationRuntimeQuestion } from '@shared/conversation/command-runtime'
import type { ConversationDriverDescriptor, ConversationDriverModel, ConversationDriverSummary } from '@shared/conversation/driverCatalog'
import type { ProviderOptionSelections } from '@shared/conversation/model'
import type { ConversationUsageUpdate } from '@shared/conversation/model-requests'
import { ProviderDriverKind, ProviderInstanceId } from '@shared/conversation/providerInstance'
import type {
  ProviderApprovalDecision, ProviderInteractionMode, ProviderRequestKind, ProviderUserInputAnswers, RuntimeMode,
} from '@shared/conversation/providerPolicy'
import type { ConversationDelegationCall, ConversationDelegationReply, ConversationNativeSubagentEvent } from '@shared/conversation/thread-relations'
import type { OpenArtifactMcpGrant } from '@shared/open-artifact'
import type { WorkcopyOwner } from '@shared/workcopy-use'
import { listRegisteredAcpDrivers } from './acp/driver'
import { claudeBindingKey, claudeConfigurationKey, claudeContinuationKey } from './claude/config'
import { codexBindingKey, codexConfigurationKey, codexContinuationKey } from './codex/config'
import { reconcileCodexProcessClosed } from './codex/process-owner'
import type { ProviderAdapterV2, ProviderAdapterV2Event } from './core/ProviderAdapter'
import { RASTER_ATTACHMENTS, type ConversationPromptAttachmentSupport } from './core/attachment-input'
import { driverConfigurationKey } from './core/catalog'
import { catalogIdentity } from './core/model-provenance'
import type { DriverCapabilityContract, NormalizedTurnConfig } from './core/turn-config'
import { openCodeBindingKey, openCodeConfigurationKey } from './opencode/config'

export type { ConversationDriverDescriptor, ConversationDriverModel } from '@shared/conversation/driverCatalog'
export type { CanonicalReasoningEffort, DriverCapabilityContract, NormalizedTurnConfig } from './core/turn-config'
export { normalizeTurnConfig } from './core/turn-config'
export { ConversationTurnOutcomeUnknownError, ConversationTurnRejectedError } from './core/turn-errors'

type AdapterIdentity = Pick<ProviderAdapterV2['Service'], 'instanceId' | 'driver'>
type ProviderTurnStatus = Extract<ProviderAdapterV2Event, { type: 'provider_turn.updated' }>['providerTurn']['status']

export interface ConversationResumeThreadInput {
  readonly nativeThreadId: string
  readonly cwd: string
  readonly model: string
  readonly runtimeMode?: RuntimeMode
  readonly artifactMcp?: OpenArtifactMcpGrant
  readonly developerInstructions?: string
}

export interface ConversationForkThreadInput {
  readonly sourceNativeThreadId: string
  readonly sourceCwd?: string
  readonly cwd: string
  readonly model: string
  readonly runtimeMode?: RuntimeMode
  readonly artifactMcp?: OpenArtifactMcpGrant
  readonly developerInstructions?: string
  readonly lastTurnId?: string
  readonly upToMessageId?: string
  readonly beforeMessageId?: string
  readonly keepTurnCount?: number
  readonly isLatestParentRun?: boolean
}

export interface ConversationInterruptTurnInput {
  readonly nativeThreadId: string
  readonly turnId: string
}

export interface ConversationSteerTurnInput extends ConversationInterruptTurnInput {
  readonly text: string
}

export type ConversationRuntimeResponse =
  | { readonly kind: 'approval'; readonly decision: ProviderApprovalDecision; readonly optionId?: string; readonly feedback?: string }
  | { readonly kind: 'user-input'; readonly answers: ProviderUserInputAnswers; readonly attachments?: {
      readonly questionId: string; readonly contents: readonly ConversationAttachmentContent[]
    } }

export interface ConversationRespondToRuntimeRequestInput extends ConversationInterruptTurnInput {
  readonly nativeRequestId: string
  readonly response: ConversationRuntimeResponse
}

export type ConversationDriverRuntimeRequest =
  | {
      readonly kind: 'approval'
      readonly requestKind?: ProviderRequestKind
      readonly approvalScopeKey?: string
      readonly title: string
      readonly details?: string
      readonly options: readonly { readonly decision: ProviderApprovalDecision; readonly label: string; readonly optionId?: string }[]
    }
  | {
      readonly kind: 'user-input'
      readonly title: string
      readonly questions: readonly ConversationRuntimeQuestion[]
      readonly responseMode?: 'live' | 'message'
    }

export type ConversationDriverWorkItem =
  | {
      readonly kind: 'command-execution'
      readonly nativeItemId: string
      readonly command: string
      readonly output?: string
      readonly exitCode?: number
      readonly status: 'running' | 'completed' | 'failed' | 'cancelled'
    }
  | {
      readonly kind: 'file-search'
      readonly nativeItemId: string
      readonly pattern?: string
      readonly status: 'running' | 'completed' | 'failed' | 'cancelled'
    }
  | {
      readonly kind: 'web-search'
      readonly nativeItemId: string
      readonly query?: string
      readonly status: 'running' | 'completed' | 'failed' | 'cancelled'
    }
  | {
      readonly kind: 'tool'
      readonly nativeItemId: string
      readonly label: string
      readonly detail?: string
      readonly mono?: boolean
      readonly status: 'running' | 'completed' | 'failed' | 'cancelled'
      readonly fileChanges?: readonly {
        readonly path: string
        readonly operation: 'add' | 'delete' | 'update'
        readonly diff?: string
      }[]
    }
  | {
      readonly kind: 'proposed-plan'
      readonly nativeItemId: string
      readonly markdown: string
    }
  | {
      readonly kind: 'plan-steps'
      readonly steps: ReadonlyArray<{ readonly text: string; readonly status: 'pending' | 'running' | 'completed' }>
      readonly explanation?: string
    }
  | {
      readonly kind: 'reasoning'
      readonly nativeItemId: string
      readonly text: string
      readonly streaming: boolean
      readonly startedAt?: string
    }

/** The callback is scoped to its native thread. Its first nonempty text event is the first response evidence. */
export type ConversationDriverTurnEvent = { readonly turnId: string; readonly turnIdSource?: 'native' | 'host' } & (
  | { readonly type: 'turn-receipt' }
  | { readonly type: 'turn-accepted'; readonly nativeStartedAt?: string; readonly turnStartAnchorId?: string }
  | { readonly type: 'text-delta' | 'text-final'; readonly itemId: string; readonly text: string }
  | { readonly type: 'turn-completed'; readonly status: ProviderTurnStatus; readonly error?: string; readonly forkAnchorId?: string }
  | { readonly type: 'runtime-request'; readonly nativeRequestId: string; readonly request: ConversationDriverRuntimeRequest }
  | { readonly type: 'background-work'; readonly pending: boolean; readonly nativeWorkId?: string }
  | { readonly type: 'work-item'; readonly item: ConversationDriverWorkItem }
  | ConversationNativeSubagentEvent
  | ({ readonly type: 'usage' } & Pick<ConversationUsageUpdate, 'request' | 'context'>)
  /** 正文之外的输出进度（思考、工具参数），只用于实时速度。 */
  | { readonly type: 'output-progress'; readonly text?: string; readonly tokens?: number }
)

export type ConversationDriverEventListener = (event: ConversationDriverTurnEvent) => void

export interface ConversationStartTurnContext {
  readonly requestId: string
  readonly recordTaskWrites?: true
  readonly runtimeMode?: RuntimeMode
  readonly interactionMode?: ProviderInteractionMode
  readonly modelOptions?: ProviderOptionSelections
  readonly turnConfig?: NormalizedTurnConfig
  readonly attachments?: readonly ConversationAttachmentContent[]
  readonly artifactMcp?: OpenArtifactMcpGrant
  readonly delegation?: (call: ConversationDelegationCall) => Promise<ConversationDelegationReply>
  assertAuthorized?(): Promise<void>
  assertCurrent(): void
}

export interface ConversationCompactThreadInput {
  readonly nativeThreadId: string
  readonly cwd: string
  readonly model: string
  readonly instructions?: string
  readonly onEvent: ConversationDriverEventListener
  readonly context: ConversationStartTurnContext
}

export type ConversationThreadDetachConfirmation = 'unsubscribed' | 'notSubscribed' | 'notLoaded'

export interface ConversationThreadSelection {
  readonly modelId: string
  readonly providerId?: string
  readonly effort?: string
}

export interface ConversationInjectHistoryInput {
  readonly nativeThreadId: string
  readonly framing: string
  readonly messages: readonly {
    readonly role: 'user' | 'assistant'
    readonly text: string
  }[]
}

export interface ConversationDriverSession {
  readonly protocolVersion?: 1 | 2
  readonly processOwner?: WorkcopyOwner
  canUseLaunchModel?(model: string): boolean
  canUseThread?(nativeThreadId?: string): boolean
  assertBoundModel?(nativeThreadId: string, model: string): void
  readonly supportsDeveloperInstructions?: true
  isAvailable(): boolean
  close(): Effect.Effect<void, Error>
  listModels(): Effect.Effect<readonly ConversationDriverModel[], Error>
  describe?(): Effect.Effect<ConversationDriverDescriptor, Error>
  validatePromptAttachments?(attachments: readonly ChatAttachment[]): void
  startThread(model: string, cwd: string, artifactMcp?: OpenArtifactMcpGrant, runtimeMode?: RuntimeMode, developerInstructions?: string,
    onStarted?: (nativeThreadId: string, selection: ConversationThreadSelection) => void): Effect.Effect<string, Error>
  resumeThread?(input: ConversationResumeThreadInput): Effect.Effect<string, Error>
  forkThread?(input: ConversationForkThreadInput): Effect.Effect<string, Error>
  /** 向新建原生线程注入结构化历史上下文；返回 false 表示当前引擎协议不支持该能力，可安全回退到文本交接。 */
  injectHistory?(input: ConversationInjectHistoryInput): Effect.Effect<boolean, Error>
  detachThread?(input: { readonly nativeThreadId: string; assertCurrent(): void }): Effect.Effect<ConversationThreadDetachConfirmation, Error>
  canConfirmWindowsJobClose?(nativeThreadId: string): boolean
  interruptTurn?(input: ConversationInterruptTurnInput): Effect.Effect<void, Error>
  steerTurn?(input: ConversationSteerTurnInput): Effect.Effect<void, Error>
  respondToRuntimeRequest?(input: ConversationRespondToRuntimeRequestInput): Effect.Effect<void, Error>
  compactThread?(input: ConversationCompactThreadInput): Effect.Effect<string, Error>
  startTurn(nativeThreadId: string, cwd: string, text: string, model: string, onEvent: ConversationDriverEventListener, context?: ConversationStartTurnContext): Effect.Effect<string, Error>
}

export interface ConversationDriverOpenInput {
  readonly instanceId: string
  readonly model?: string
  readonly ownerScope?: string
  readonly fingerprintKey?: Buffer
  readonly managedExecution?: true
  readonly worktreeWriter?: import('./codex/process-owner').CodexWorktreeWriter
  readonly directory: string
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
  readonly ordinaryTask?: true
  /** 原生会话只存在于内存，不写入引擎自己的历史。 */
  readonly ephemeral?: true
  assertCanSpawn(): void
  onSpawn(session: ConversationDriverSession): void
}

export interface ConversationDriverRegistration {
  readonly instanceId: AdapterIdentity['instanceId']
  readonly driverKind: AdapterIdentity['driver']
  readonly displayName?: string
  readonly modelAtLaunch?: true
  readonly configurationKey?: (env?: NodeJS.ProcessEnv, fingerprintKey?: Buffer, cwd?: string) => string
  readonly bindingKey?: (env?: NodeJS.ProcessEnv, fingerprintKey?: Buffer, cwd?: string) => string
  /** 同存储续接域标识：用于在安全边界内判断不同账号/配置是否允许优先尝试原生 thread/resume。 */
  readonly continuationKey?: (env?: NodeJS.ProcessEnv, fingerprintKey?: Buffer, cwd?: string) => string
  readonly catalogKey?: (fingerprintKey?: Buffer, cwd?: string) => string | undefined
  /** Drivers with a local catalog can describe it without opening a session. */
  readonly localCatalog?: () => ConversationDriverDescriptor
  readonly turnModelOptions?: true
  readonly capabilities?: DriverCapabilityContract
  readonly ordinaryTaskAccess?: 'native-read-only' | 'tools-disabled'
  /** 可在禁用工具、不保存会话的进程中完成单次文字任务。 */
  readonly textTasks?: true
  readonly planningAccess?: 'native-read-only'
  readonly executionAccess?: 'native-workspace-write'
  readonly executionAdapterVersion?: string
  readonly delegatedWorktreeAccess?: 'native-workspace-write'
  readonly reconcileOwnerClosure?: (input: {
    readonly directory: string; readonly cwd: string; readonly instanceId: string; readonly ownerScope: string
    readonly expected?: { owner: WorkcopyOwner; identityId: string }
    assertCurrent(): void
  }) => Promise<boolean>
  readonly promptAttachments?: ConversationPromptAttachmentSupport
  readonly open: (input: ConversationDriverOpenInput) => Effect.Effect<ConversationDriverSession, Error>
}

export interface ConversationDriverRegistry {
  get(instanceId: string): ConversationDriverRegistration | undefined
  require(instanceId: string): ConversationDriverRegistration
  list(): readonly ConversationDriverRegistration[]
}

export function summarizeConversationDriver(driver: ConversationDriverRegistration): ConversationDriverSummary {
  return {
    instanceId: driver.instanceId,
    driverKind: driver.driverKind,
    ...(driver.displayName && { displayName: driver.displayName }),
    taskAccess: {
      discussion: Boolean(driver.ordinaryTaskAccess),
      planning: Boolean(driver.planningAccess),
      execution: Boolean(driver.executionAccess && driver.executionAdapterVersion),
    },
  }
}

function nativeCatalogKey(app: 'codex' | 'claude'): ConversationDriverRegistration['catalogKey'] {
  return fingerprintKey => {
    const identity = catalogIdentity(app, process.env)
    return identity && driverConfigurationKey([app, identity], fingerprintKey)
  }
}

const codex: ConversationDriverRegistration = {
  instanceId: ProviderInstanceId.make('codex'),
  driverKind: ProviderDriverKind.make('codex'),
  displayName: 'Codex',
  configurationKey: codexConfigurationKey,
  catalogKey: nativeCatalogKey('codex'),
  bindingKey: codexBindingKey,
  continuationKey: codexContinuationKey,
  turnModelOptions: true,
  capabilities: {
    modelSwitch: 'per-turn',
    reasoningEffort: true,
    nativeResume: true,
    steer: true,
    nativeThinkingStream: true,
    structuredFileDiff: true,
    personalToolApproval: true,
  },
  ordinaryTaskAccess: 'native-read-only',
  textTasks: true,
  planningAccess: 'native-read-only',
  executionAccess: 'native-workspace-write',
  executionAdapterVersion: BUILTINS.codex.version,
  delegatedWorktreeAccess: 'native-workspace-write',
  reconcileOwnerClosure: reconcileCodexProcessClosed,
  promptAttachments: RASTER_ATTACHMENTS,
  open: input => Effect.tryPromise({
    try: () => import('./codex/driver'),
    catch: cause => Object.assign(new DaemonError('E_UNAVAILABLE', '无法载入 Codex 对话驱动。'), { cause }),
  }).pipe(Effect.flatMap(({ CodexDriver }) => CodexDriver.open(input))),
}

const claude: ConversationDriverRegistration = {
  instanceId: ProviderInstanceId.make('claude'),
  driverKind: ProviderDriverKind.make('claudeCode'),
  displayName: 'Claude Code',
  configurationKey: claudeConfigurationKey,
  catalogKey: nativeCatalogKey('claude'),
  bindingKey: claudeBindingKey,
  continuationKey: claudeContinuationKey,
  turnModelOptions: true,
  capabilities: {
    modelSwitch: 'hot-call',
    reasoningEffort: true,
    nativeResume: true,
    steer: false,
    nativeThinkingStream: true,
    structuredFileDiff: true,
    personalToolApproval: true,
  },
  textTasks: true,
  promptAttachments: RASTER_ATTACHMENTS,
  open: input => Effect.tryPromise({
    try: () => import('./claude/ClaudeAdapterV2'),
    catch: cause => Object.assign(new DaemonError('E_UNAVAILABLE', '无法载入 Claude SDK 对话驱动。'), { cause }),
  }).pipe(Effect.flatMap(({ ClaudeDriver }) => ClaudeDriver.open(input))),
}

const opencode: ConversationDriverRegistration = {
  instanceId: ProviderInstanceId.make('opencode'),
  driverKind: ProviderDriverKind.make('opencode'),
  displayName: 'OpenCode',
  configurationKey: openCodeConfigurationKey,
  bindingKey: openCodeBindingKey,
  turnModelOptions: true,
  capabilities: {
    modelSwitch: 'hot-call',
    reasoningEffort: true,
    nativeResume: true,
    steer: false,
    nativeThinkingStream: true,
    structuredFileDiff: true,
    personalToolApproval: true,
  },
  ordinaryTaskAccess: 'tools-disabled',
  promptAttachments: RASTER_ATTACHMENTS,
  open: input => Effect.tryPromise({
    try: () => import('./opencode/adapter'),
    catch: cause => Object.assign(new DaemonError('E_UNAVAILABLE', '无法载入 OpenCode v2 对话驱动。'), { cause }),
  }).pipe(Effect.flatMap(({ OpenCodeDriver }) => OpenCodeDriver.open(input))),
}

export function createConversationDriverRegistry(
  additionalRegistrations: readonly ConversationDriverRegistration[] = [],
  dynamicRegistrations: () => readonly ConversationDriverRegistration[] = () => [],
  fingerprintKey?: Buffer,
): ConversationDriverRegistry {
  const bind = (registration: ConversationDriverRegistration): ConversationDriverRegistration => {
    if (!fingerprintKey) return registration
    const configuration = registration.configurationKey
    const binding = registration.bindingKey
    const continuation = registration.continuationKey
    const catalog = registration.catalogKey
    return {
      ...registration,
      ...(catalog && { catalogKey: (_key, cwd) => catalog(fingerprintKey, cwd) }),
      ...(configuration && { configurationKey: (env, _key, cwd) => configuration(env, fingerprintKey, cwd) }),
      ...(binding && { bindingKey: (env, _key, cwd) => binding(env, fingerprintKey, cwd) }),
      ...(continuation && { continuationKey: (env, _key, cwd) => continuation(env, fingerprintKey, cwd) }),
      open: input => registration.open({ ...input, fingerprintKey }),
    }
  }
  const registrations = new Map<string, ConversationDriverRegistration>()
  for (const registration of [codex, ...additionalRegistrations]) {
    if (registrations.has(registration.instanceId)) {
      throw new DaemonError('E_CONFLICT', `对话引擎实例 ${registration.instanceId} 重复注册。`)
    }
    registrations.set(registration.instanceId, bind(registration))
  }
  const list = (): ConversationDriverRegistration[] => {
    const result = new Map(registrations)
    for (const registration of dynamicRegistrations()) {
      if (result.has(registration.instanceId)) throw new DaemonError('E_CONFLICT', `对话引擎实例 ${registration.instanceId} 重复注册。`)
      result.set(registration.instanceId, bind(registration))
    }
    return [...result.values()]
  }
  const get = (instanceId: string): ConversationDriverRegistration | undefined =>
    registrations.get(instanceId) ?? list().find(registration => registration.instanceId === instanceId)
  return {
    get,
    require(instanceId) {
      const registration = get(instanceId)
      if (!registration) throw new DaemonError('E_UNAVAILABLE', `对话引擎实例 ${instanceId} 尚未接入。`)
      return registration
    },
    list,
  }
}

export function createNativeConversationDriverRegistry(
  userData?: string,
  additionalRegistrations: readonly ConversationDriverRegistration[] = [],
  fingerprintKey?: Buffer,
): ConversationDriverRegistry {
  return createConversationDriverRegistry([claude, opencode, ...additionalRegistrations],
    () => userData ? listRegisteredAcpDrivers(userData) : [], fingerprintKey)
}

export const conversationDriverRegistry = createConversationDriverRegistry()

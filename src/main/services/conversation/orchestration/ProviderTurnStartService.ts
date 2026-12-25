import { DaemonError } from '@main/platform/errors'
import type { ConversationProjectionStore } from '@main/services/conversation/persistence/ProjectionStore'
import { ConversationTurnRejectedError } from '@main/services/conversation/providers/core/turn-errors'
import type {
  ConversationDriverRegistration,
  ConversationDriverRegistry,
  ConversationDriverSession,
  ConversationThreadSelection,
} from '@main/services/conversation/providers/registry'
import { classifyConversationFailure } from '@shared/conversation/failure-taxonomy'
import type { RuntimeMode } from '@shared/conversation/providerPolicy'
import type { OpenArtifactMcpGrant } from '@shared/open-artifact'
import { ConversationDeadlineError, runBounded } from './EffectWorker'
import { driverSlotKey, type ProviderSessionManager } from './ProviderSessionManager'
import { decideProviderSessionTransition } from './ProviderSessionTransitionPolicy'

export interface ProviderTurnStartPorts {
  readonly projections: ConversationProjectionStore
  readonly sessions: ProviderSessionManager
  readonly driverRegistry: ConversationDriverRegistry
  readonly deadlines: { readonly thread: number; readonly control: number }
  readonly shutdownSignal: AbortSignal
  isClosing(): boolean
  hasActiveThread(threadId: string): boolean
  hasActiveDriver(driver: ConversationDriverSession): boolean
  bindingFingerprint(registration: ConversationDriverRegistration, cwd: string): string
  bindingFingerprintMatches(stored: string | null | undefined, expected: string): boolean
  continuationKey(registration: ConversationDriverRegistration, cwd: string): string | undefined
}

export interface OpenedNativeThreadResult {
  readonly nativeThreadId: string
  readonly driver?: ConversationDriverSession
  readonly threadSelection?: ConversationThreadSelection
  readonly usedNativeFork?: boolean
  readonly recoveredFrom?: {
    readonly instance_id: string
    readonly native_thread_id: string
    readonly configuration_fingerprint: string | null
    readonly previous_run_id: string | null
    readonly reason?: 'auto_handoff' | 'resume_failed'
  }
}

export interface NativeForkCandidate {
  readonly sourceNativeThreadId: string
  readonly sourceInstanceId: string
  readonly sourceCwd?: string
  readonly sourceNativeTurnId?: string
  readonly sourceForkAnchorId?: string
  readonly nextTurnStartAnchorId?: string
  readonly keepTurnCount?: number
  readonly isLatestParentRun?: boolean
  readonly configurationFingerprint?: string | null
}

const failureMessage = (error: unknown): string => error instanceof Error ? error.message : String(error)

/**
 * 引擎会话启动与恢复策略执行器：
 * 统一封装 `ProviderSessionTransitionPolicy` 裁决、原生 Fork 尝试、同账号自动恢复建链与跨账号/跨配置拦截。
 */
export class ProviderTurnStartService {
  constructor(private readonly ports: ProviderTurnStartPorts) {}

  async prepareHandoffSource(
    threadId: string, cwd: string, ownerScope: string | undefined, fence: () => void, target: ConversationDriverSession,
  ) {
    const { projections, sessions } = this.ports
    const binding = projections.readHandoffSourceBinding(threadId)
    if (!binding?.previous_run_id) throw new ConversationTurnRejectedError('找不到接力来源的已结算原生回合。')
    const source = { ...binding, previous_run_id: binding.previous_run_id }
    const loaded = sessions.loadedThreads.get(threadId)
    if (!loaded) return source
    const key = driverSlotKey(binding.instance_id, cwd, ownerScope)
    const owned = sessions.processes.get(key)
    const { driver, nativeThreadId } = loaded
    const matches = () => {
      const ready = sessions.ready.get(key)
      return owned?.driver === driver && sessions.processes.get(key) === owned && ready?.driver === driver &&
        nativeThreadId === binding.native_thread_id && this.ports.bindingFingerprintMatches(binding.configuration_fingerprint, ready.bindingFingerprint)
    }
    fence()
    if (!owned || !matches()) {
      sessions.loadedThreads.delete(threadId)
      return source
    }
    const otherThreads = () => [...sessions.loadedThreads].filter(([id, peer]) => id !== threadId && peer.driver === driver)
    const verify = (): void => {
      fence()
      if (sessions.loadedThreads.get(threadId) !== loaded || !matches() ||
          otherThreads().some(([, peer]) => peer.nativeThreadId === nativeThreadId)) {
        throw new DaemonError('E_CONFLICT', '接力来源的原生会话归属已变化。')
      }
      if (this.ports.hasActiveThread(threadId)) throw new DaemonError('E_BUSY', '当前会话仍有运行中的回合，接力尚未发送。')
    }
    verify()
    if (driver.detachThread) {
      const unpin = sessions.pinPreparation(driver)
      try {
        await runBounded(driver.detachThread({ nativeThreadId, assertCurrent: verify }),
          this.ports.deadlines.control, '解除接力来源订阅', this.ports.shutdownSignal)
      } catch (error) {
        if (!this.canFallbackFromResumeFailure(error)) throw error
      } finally { unpin() }
      verify()
      sessions.loadedThreads.delete(threadId)
    } else if (driver === target) {
      sessions.loadedThreads.delete(threadId)
    } else {
      if (!driver.canConfirmWindowsJobClose?.(nativeThreadId) || sessions.driverOpenings.has(key) ||
          sessions.preparingDrivers.has(driver) || sessions.closingDrivers.has(driver) ||
          this.ports.hasActiveDriver(driver) || otherThreads().length) {
        throw new DaemonError('E_BUSY', '原引擎仍有共享会话或无法确认解绑，接力尚未发送。')
      }
      await sessions.closeOwned(key, owned)
      fence()
    }
    return source
  }

  canFallbackFromResumeFailure(error: unknown): boolean {
    if (this.ports.isClosing() || this.ports.shutdownSignal.aborted) return false
    return classifyConversationFailure({
      error,
      isDeadlineError: error instanceof ConversationDeadlineError,
    }).canAutoRecoverResume
  }

  async openOrForkNativeThread(input: {
    readonly threadId: string
    readonly instanceId: string
    readonly model: string
    readonly cwd: string
    readonly driver: ConversationDriverSession
    readonly fresh?: boolean
    readonly artifactMcp?: OpenArtifactMcpGrant
    readonly allowResumeFallback?: boolean
    readonly expectedBindingFingerprint?: string
    readonly expectedContinuationKey?: string
    readonly runtimeMode?: RuntimeMode
    readonly developerInstructions?: string
    readonly nativeFork?: NativeForkCandidate
    readonly reopenDriver?: () => Promise<ConversationDriverSession>
  }): Promise<OpenedNativeThreadResult> {
    const {
      threadId, instanceId, model, cwd, driver, artifactMcp, runtimeMode,
      developerInstructions, expectedBindingFingerprint, expectedContinuationKey, reopenDriver,
    } = input
    const registration = this.ports.driverRegistry.get(instanceId)
    const sourceExpectedFingerprint = input.nativeFork?.sourceCwd && registration
      ? this.ports.bindingFingerprint(registration, input.nativeFork.sourceCwd)
      : expectedBindingFingerprint
    if (
      input.nativeFork
      && driver.forkThread
      && input.nativeFork.sourceInstanceId === instanceId
      && (!input.nativeFork.configurationFingerprint
        || !sourceExpectedFingerprint
        || this.ports.bindingFingerprintMatches(input.nativeFork.configurationFingerprint, sourceExpectedFingerprint))
    ) {
      try {
        const forkedId = await runBounded(
          driver.forkThread({
            sourceNativeThreadId: input.nativeFork.sourceNativeThreadId,
            ...(input.nativeFork.sourceCwd ? { sourceCwd: input.nativeFork.sourceCwd } : {}),
            cwd,
            model,
            runtimeMode,
            ...(artifactMcp ? { artifactMcp } : {}),
            ...(developerInstructions ? { developerInstructions } : {}),
            isLatestParentRun: Boolean(input.nativeFork.isLatestParentRun),
            ...(!input.nativeFork.isLatestParentRun && input.nativeFork.sourceNativeTurnId
              ? { lastTurnId: input.nativeFork.sourceNativeTurnId }
              : {}),
            ...(!input.nativeFork.isLatestParentRun && input.nativeFork.sourceForkAnchorId
              ? { upToMessageId: input.nativeFork.sourceForkAnchorId }
              : {}),
            ...(!input.nativeFork.isLatestParentRun && input.nativeFork.nextTurnStartAnchorId
              ? { beforeMessageId: input.nativeFork.nextTurnStartAnchorId }
              : {}),
            ...(typeof input.nativeFork.keepTurnCount === 'number'
              ? { keepTurnCount: input.nativeFork.keepTurnCount }
              : {}),
          }),
          this.ports.deadlines.thread,
          '派生原生会话',
          this.ports.shutdownSignal,
        )
        if (forkedId && forkedId !== input.nativeFork.sourceNativeThreadId) {
          return { nativeThreadId: forkedId, usedNativeFork: true }
        }
      } catch (error) {
        if (this.ports.isClosing() || this.ports.shutdownSignal.aborted) throw error
        process.emitWarning(
          `Native thread fork failed for ${threadId}; falling back to portable fork context: ${failureMessage(error)}`,
          { code: 'CRUX_CONVERSATION_RECOVERY' },
        )
      }
    }

    return this.openNativeThread(
      threadId,
      instanceId,
      model,
      cwd,
      driver,
      Boolean(input.fresh),
      artifactMcp,
      Boolean(input.allowResumeFallback),
      expectedBindingFingerprint,
      runtimeMode,
      developerInstructions,
      expectedContinuationKey,
      reopenDriver,
    )
  }

  async openNativeThread(
    threadId: string,
    instanceId: string,
    model: string,
    cwd: string,
    driver: ConversationDriverSession,
    fresh = false,
    artifactMcp?: OpenArtifactMcpGrant,
    allowResumeFallback = false,
    expectedBindingFingerprint?: string,
    runtimeMode?: RuntimeMode,
    developerInstructions?: string,
    expectedContinuationKey?: string,
    reopenDriver?: () => Promise<ConversationDriverSession>,
  ): Promise<OpenedNativeThreadResult> {
    const loaded = this.ports.sessions.loadedThreads.get(threadId)
    const existing = fresh ? undefined : this.ports.projections.readNativeBindingOrRunFallback(threadId)
    const registration = this.ports.driverRegistry.get(instanceId)
    const targetFingerprint = expectedBindingFingerprint ?? (registration ? this.ports.bindingFingerprint(registration, cwd) : '')
    const targetContinuationKey = expectedContinuationKey ?? (registration ? this.ports.continuationKey(registration, cwd) : undefined)
    let acpProtocolMismatch = false
    if (existing && existing.instance_id === instanceId && registration?.driverKind === 'acp') {
      const previousVersion = existing.acp_protocol_version ?? (existing.instance_id.startsWith('local-') ? 2 : undefined)
      if (!previousVersion || previousVersion !== driver.protocolVersion) {
        if (!allowResumeFallback) {
          throw new DaemonError(
            'E_CONFLICT',
            '无法核对原 ACP 会话的协议版本或启动来源。请恢复原配置或新建对话。',
            'not-admitted',
          )
        }
        acpProtocolMismatch = true
      }
    }
    const modelSwitchMode = registration?.capabilities?.modelSwitch
    const storedModel = existing && existing.instance_id === instanceId && modelSwitchMode === 'handoff-only'
      ? this.ports.projections.latestNativeBoundModel(threadId, existing.native_thread_id, existing.instance_id)
      : undefined
    const decision = decideProviderSessionTransition({
      driverAvailable: driver.isAvailable(),
      isHandoffCommand: fresh,
      targetInstanceId: instanceId,
      targetDriverKind: registration?.driverKind,
      targetModel: model,
      modelSwitchMode,
      targetBindingFingerprint: targetFingerprint,
      targetContinuationKey,
      driverSupportsResume: Boolean(driver.resumeThread),
      allowHandoff: allowResumeFallback,
      ...(existing ? {
        storedBinding: {
          instanceId: existing.instance_id,
          nativeThreadId: existing.native_thread_id,
          configurationFingerprint: existing.configuration_fingerprint,
          continuationKey: existing.continuation_key,
          ...(storedModel ? { model: storedModel } : {}),
        },
      } : {}),
      ...(loaded ? {
        loadedHandle: {
          matchesTargetDriver: loaded.driver === driver,
          nativeThreadId: loaded.nativeThreadId,
        },
      } : {}),
      fingerprintMatches: (stored, expected) => this.ports.bindingFingerprintMatches(stored, expected),
    })

    if (decision.type === 'reject') {
      throw new DaemonError(decision.code, decision.reason, 'not-admitted')
    }
    if (decision.type === 'reuse' && !acpProtocolMismatch) {
      driver.assertBoundModel?.(decision.nativeThreadId, model)
      return { nativeThreadId: decision.nativeThreadId }
    }

    const startRecoveredThread = async (
      reason: unknown,
      recoveryReason: 'auto_handoff' | 'resume_failed',
    ): Promise<OpenedNativeThreadResult> => {
      if (recoveryReason !== 'auto_handoff') {
        process.emitWarning(
          `Recovering thread ${threadId} in a fresh native session after resume failure: ${failureMessage(reason)}`,
          { code: 'CRUX_CONVERSATION_RECOVERY' },
        )
      }
      if (loaded?.driver.detachThread && !this.ports.hasActiveThread(threadId)) {
        await runBounded(
          loaded.driver.detachThread({
            nativeThreadId: loaded.nativeThreadId,
            assertCurrent: () => undefined,
          }),
          Math.min(this.ports.deadlines.control, 3_000),
          '解除旧原生会话订阅',
          this.ports.shutdownSignal,
        ).catch(() => undefined)
      }
      this.ports.sessions.loadedThreads.delete(threadId)
      let activeDriver = driver
      if (activeDriver.canUseThread?.() === false) {
        if (!reopenDriver) {
          throw new DaemonError('E_BUSY', '该单会话引擎已绑定其他会话，需先重新连接。')
        }
        activeDriver = await reopenDriver()
      }
      const replacementId = await runBounded(
        activeDriver.startThread(model, cwd, artifactMcp, runtimeMode, developerInstructions),
        this.ports.deadlines.thread,
        '建立接力原生会话',
        this.ports.shutdownSignal,
      )
      if (!replacementId || (existing && existing.instance_id === instanceId && replacementId === existing.native_thread_id)) {
        this.ports.sessions.uncertainDrivers.add(activeDriver)
        throw new DaemonError('E_CONFLICT', '引擎未能为上下文恢复创建新的原生会话。')
      }
      const previousRunId = existing
        ? this.ports.projections.latestSettledNativeRunId(threadId, existing.native_thread_id, existing.instance_id)
        : null
      return {
        nativeThreadId: replacementId,
        ...(activeDriver !== driver ? { driver: activeDriver } : {}),
        recoveredFrom: existing ? {
          instance_id: existing.instance_id,
          native_thread_id: existing.native_thread_id,
          configuration_fingerprint: existing.configuration_fingerprint,
          previous_run_id: previousRunId,
          reason: recoveryReason,
        } : undefined,
      }
    }

    if (acpProtocolMismatch) {
      return startRecoveredThread('ACP 协议版本已变化，已在新原生会话中带入历史上下文继续。', 'auto_handoff')
    }

    if (decision.type === 'create_with_handoff' && decision.mode === 'auto_handoff') {
      return startRecoveredThread('Auto-handoff for provider or configuration transition.', 'auto_handoff')
    }

    if (decision.type === 'create_with_handoff' && decision.mode === 'resume_unsupported_fallback') {
      return startRecoveredThread(new Error('Driver does not support native resumeThread.'), 'resume_failed')
    }

    try {
      let started: OpenedNativeThreadResult | undefined
      const onStarted = (nativeThreadId: string, threadSelection: ConversationThreadSelection): void => {
        started = { nativeThreadId, threadSelection }
      }
      const nativeThreadId = decision.type === 'resume_existing' && driver.resumeThread
        ? await runBounded(
          driver.resumeThread({
            nativeThreadId: decision.nativeThreadId,
            cwd,
            model,
            ...(runtimeMode ? { runtimeMode } : {}),
            ...(artifactMcp ? { artifactMcp } : {}),
            ...(developerInstructions ? { developerInstructions } : {}),
          }),
          this.ports.deadlines.thread,
          '恢复原生会话',
          this.ports.shutdownSignal,
        )
        : await runBounded(driver.startThread(model, cwd, artifactMcp, runtimeMode, developerInstructions, onStarted),
          this.ports.deadlines.thread, '建立原生会话', this.ports.shutdownSignal)
      if (!nativeThreadId || (decision.type === 'resume_existing' && nativeThreadId !== decision.nativeThreadId) ||
        (started && started.nativeThreadId !== nativeThreadId)) {
        this.ports.sessions.uncertainDrivers.add(driver)
        throw new DaemonError('E_CONFLICT', '引擎没有确认原生会话身份。')
      }
      return started ?? { nativeThreadId }
    } catch (error) {
      if (decision.type === 'resume_existing' && decision.allowDeterministicFallback && this.canFallbackFromResumeFailure(error)) {
        return startRecoveredThread(error, decision.fallbackReason ?? 'resume_failed')
      }
      if (error instanceof ConversationDeadlineError) this.ports.sessions.uncertainDrivers.add(driver)
      throw error
    }
  }
}

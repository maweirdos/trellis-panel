/**
 * 纯函数会话切换策略决策器：
 * 线程与底层原生会话解耦，由本函数唯一裁决复用、断点恢复、静默带历史建链或明确拒绝，
 * 不存在人工确认接力态，也不在多处散落指纹或实例硬锁。
 */
export type ProviderSessionTransitionDecision =
  | { readonly type: 'reuse'; readonly nativeThreadId: string }
  | {
      readonly type: 'resume_existing'
      readonly nativeThreadId: string
      readonly allowDeterministicFallback: boolean
      readonly fallbackReason?: 'auto_handoff' | 'resume_failed'
    }
  | { readonly type: 'create_fresh' }
  | { readonly type: 'create_with_handoff'; readonly mode: 'explicit_handoff' | 'resume_unsupported_fallback' | 'auto_handoff' }
  | { readonly type: 'reject'; readonly code: 'E_UNAVAILABLE' | 'E_CONFLICT'; readonly reason: string }

export interface ProviderSessionTransitionInput {
  readonly driverAvailable: boolean
  readonly isHandoffCommand: boolean
  readonly targetInstanceId: string
  readonly targetDriverKind?: string
  readonly targetModel?: string
  readonly modelSwitchMode?: 'per-turn' | 'hot-call' | 'resume-rebind' | 'handoff-only'
  readonly targetBindingFingerprint: string
  readonly targetContinuationKey?: string
  readonly driverSupportsResume: boolean
  readonly allowHandoff: boolean
  readonly storedBinding?: {
    readonly instanceId: string
    readonly nativeThreadId: string
    readonly configurationFingerprint: string | null
    readonly continuationKey?: string | null
    readonly model?: string | null
  }
  readonly loadedHandle?: {
    readonly matchesTargetDriver: boolean
    readonly nativeThreadId: string
  }
  readonly fingerprintMatches: (stored: string | null | undefined, expected: string) => boolean
}

export function decideProviderSessionTransition(input: ProviderSessionTransitionInput): ProviderSessionTransitionDecision {
  if (!input.driverAvailable) {
    return { type: 'reject', code: 'E_UNAVAILABLE', reason: '目标引擎实例当前不可用。' }
  }
  if (input.isHandoffCommand) {
    return { type: 'create_with_handoff', mode: 'explicit_handoff' }
  }
  if (input.storedBinding) {
    const isAcpTarget = input.targetDriverKind === 'acp'
    const canAutoHandoff = input.allowHandoff
    if (input.storedBinding.instanceId !== input.targetInstanceId) {
      if (canAutoHandoff) {
        return { type: 'create_with_handoff', mode: 'auto_handoff' }
      }
      return {
        type: 'reject',
        code: isAcpTarget ? 'E_CONFLICT' : 'E_UNAVAILABLE',
        reason: isAcpTarget
          ? '无法核对原 ACP 会话的协议版本或启动来源。请恢复原配置或新建对话。'
          : '当前引擎无法按原身份接回此对话。',
      }
    }
    if (
      input.modelSwitchMode === 'handoff-only'
      && input.targetModel
      && input.storedBinding.model
      && input.storedBinding.model !== input.targetModel
    ) {
      if (canAutoHandoff) {
        return { type: 'create_with_handoff', mode: 'auto_handoff' }
      }
      return {
        type: 'reject',
        code: 'E_CONFLICT',
        reason: '当前引擎切换模型需要新建原生会话，当前操作不支持切换上下文。',
      }
    }
    if (
      input.storedBinding.configurationFingerprint
      && !input.fingerprintMatches(input.storedBinding.configurationFingerprint, input.targetBindingFingerprint)
    ) {
      const sameContinuationDomain = input.driverSupportsResume
        && Boolean(input.targetContinuationKey)
        && input.storedBinding.continuationKey === input.targetContinuationKey
      if (sameContinuationDomain) {
        return {
          type: 'resume_existing',
          nativeThreadId: input.storedBinding.nativeThreadId,
          allowDeterministicFallback: canAutoHandoff,
          fallbackReason: 'auto_handoff',
        }
      }
      if (canAutoHandoff) {
        return { type: 'create_with_handoff', mode: 'auto_handoff' }
      }
      return {
        type: 'reject',
        code: 'E_CONFLICT',
        reason: isAcpTarget
          ? '无法核对原 ACP 会话的协议版本或启动来源。请恢复原配置或新建对话。'
          : '原原生会话的账号或配置已变化，当前操作不支持切换上下文。',
      }
    }
    if (input.loadedHandle?.matchesTargetDriver && input.loadedHandle.nativeThreadId === input.storedBinding.nativeThreadId) {
      return { type: 'reuse', nativeThreadId: input.loadedHandle.nativeThreadId }
    }
    if (!input.driverSupportsResume) {
      if (canAutoHandoff) {
        return { type: 'create_with_handoff', mode: 'resume_unsupported_fallback' }
      }
      return { type: 'reject', code: 'E_UNAVAILABLE', reason: '当前引擎无法按原身份接回此对话。' }
    }
    return {
      type: 'resume_existing',
      nativeThreadId: input.storedBinding.nativeThreadId,
      allowDeterministicFallback: canAutoHandoff,
      fallbackReason: 'resume_failed',
    }
  }
  if (input.loadedHandle?.matchesTargetDriver) {
    return { type: 'reuse', nativeThreadId: input.loadedHandle.nativeThreadId }
  }
  return { type: 'create_fresh' }
}

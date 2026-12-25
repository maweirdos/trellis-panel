export interface ConversationDriverSummary {
  readonly instanceId: string
  readonly driverKind: string
  readonly displayName?: string
  readonly taskAccess?: {
    readonly discussion: boolean
    readonly planning: boolean
    readonly execution: boolean
  }
}

export interface ConversationDriverModel {
  readonly id: string
  readonly displayName: string
  readonly isDefault: boolean
  readonly providerId?: string
  readonly group?: string
}

export interface ConversationDriverOption {
  readonly id: string
  readonly label: string
  readonly modelId?: string
  readonly turnSelectable?: true
  readonly category?: string
  readonly current?: string | boolean
  readonly choices: readonly { readonly value: string; readonly label: string; readonly group?: string }[]
}

export type ConversationDriverSkillSource = 'app' | 'repo' | 'personal' | 'system' | 'other'

export interface ConversationDriverSkill {
  readonly name: string
  readonly displayName?: string
  readonly description?: string
  readonly source?: ConversationDriverSkillSource
}

export type ConversationDriverAction =
  | 'chat' | 'planning' | 'execution' | 'cancel' | 'steer' | 'resume' | 'goal' | 'goalPause' | 'compact' | 'nativeSubthreads' | 'modelSwitch' | 'readOnly' | 'toolApproval'

export interface ConversationDriverEvidence {
  readonly state: 'verified' | 'unsupported' | 'unknown'
  readonly source: 'native-handshake' | 'native-catalog' | 'native-session' | 'host-policy'
  readonly detail: string
}

export interface ConversationDriverDescriptor {
  readonly version?: string
  readonly protocolVersion?: 1 | 2
  readonly configurationKey: string
  readonly observedAt: string
  readonly source: 'native-catalog' | 'native-session'
  readonly catalogWarning?: string
  /** 本地预览，仅用于选模展示。主动刷新或已有驱动返回真实目录后替换。 */
  readonly provisional?: true
  readonly models: readonly ConversationDriverModel[]
  readonly options: readonly ConversationDriverOption[]
  readonly skills?: readonly ConversationDriverSkill[]
  readonly selectedModel?: string
  readonly actions: Readonly<Record<ConversationDriverAction, ConversationDriverEvidence>>
}

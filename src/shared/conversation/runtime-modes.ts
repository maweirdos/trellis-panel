export const RUNTIME_MODES = ['approval-required', 'auto-accept-edits', 'auto', 'full-access'] as const
export const DEFAULT_RUNTIME_MODE: (typeof RUNTIME_MODES)[number] = 'full-access'
export const INTERACTION_MODES = ['default', 'plan'] as const
export const DEFAULT_PROVIDER_INTERACTION_MODE: (typeof INTERACTION_MODES)[number] = 'default'

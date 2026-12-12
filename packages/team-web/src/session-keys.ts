function sessionKey(suffix: string): string {
  const current = `crux-${suffix}`
  const previous = `trellis-${suffix}`
  try {
    if (sessionStorage.getItem(current) === null && sessionStorage.getItem(previous) !== null) return previous
  } catch { return current }
  return current
}

export const accountChangeChannel = 'trellis-team-session-signal-v1'

export const sessionKeys = {
  account: sessionKey('team-last-account-v1'),
  commands: sessionKey('team-command-refs-v1'),
  history: sessionKey('team-command-history-v1'),
  governance: sessionKey('team-governance-command-refs-v1'),
  invitation: sessionKey('team-invitation-v1'),
  materials: sessionKey('task-material-command-refs-v1')
} as const

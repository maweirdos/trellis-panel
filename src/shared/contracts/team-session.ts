export const sessionProofHeader = 'x-crux-session-proof'
export const legacySessionProofHeader = 'x-trellis-session-proof'
export const sessionVerifiedHeader = 'x-crux-session-verified'
export const legacySessionVerifiedHeader = 'x-trellis-session-verified'

export function sessionProofHeaders(token: string): Record<string, string> {
  return { [sessionProofHeader]: token, [legacySessionProofHeader]: token }
}

export function sessionVerified(headers: { get(name: string): string | null }): boolean {
  const primary = headers.get(sessionVerifiedHeader)
  const previous = headers.get(legacySessionVerifiedHeader)
  return (primary ?? previous) === '1' && (previous === null || previous === '1')
}

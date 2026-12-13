export * from '@workspace/collaboration/local-execution-slot'

export function isAgentLocalPath(value: string): boolean {
  return /^(?:[a-z]:[\\/]|[\\/]|file:|~[\\/])/i.test(value.trim())
}

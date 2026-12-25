export const foreignWorktreeDirectories = ['.cindy-worktrees', '.orca-preparing'] as const

export function isOwnedJobName(jobName: string, nonce: string): boolean {
  return jobName === `Global\\CruxAcp-${nonce}` || jobName === `Global\\TrellisAcp-${nonce}`
}

export function isWorkcopyJobName(jobName: string): boolean {
  return /^Local\\(?:Crux|Trellis)Workcopy-[a-f0-9-]{36}$/.test(jobName)
}

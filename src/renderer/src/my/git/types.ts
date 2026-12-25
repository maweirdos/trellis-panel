export interface GitRepoChoice {
  path: string
  name: string
  kind: 'worktree' | 'space-repo' | 'agent-repo' | 'pinned' | 'recent'
  sourceLabel: string
  branchHint?: string
  taskId?: string
  taskTitle?: string
  removable?: boolean
}

export interface GitTaskLink {
  id: string
  title: string
}

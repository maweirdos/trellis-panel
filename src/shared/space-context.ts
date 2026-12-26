import type { IpcFail } from './ipc-errors'

export type NormalizedAgentRuntimeKind = 'codex' | 'claudeCode' | 'pi' | 'opencode'

export type SpaceKnowledgeScope = 'none' | 'space' | 'collections'

export interface SpaceRepoBinding {
  id: string
  path: string
  name: string
  defaultBranch?: string
  codeResourceId?: string
  addedAt: string
}

export interface SpaceRepoState {
  scopeKey: string
  spaceId: string
  repos: SpaceRepoBinding[]
  defaultRepoPath: string | null
  selectedRepoPath: string | null
  updatedAt: string
}

export interface LocalAgentExecutionSlotRecord {
  agentId: string
  runtimeKind?: NormalizedAgentRuntimeKind
  engineInstanceId?: string
  model?: string
  approvalMode?: 'suggest' | 'auto-edit' | 'full-auto'
  isolationMode?: 'worktree' | 'direct' | 'managed'
  workingDirectory?: 'managed' | 'repo'
  localWorkdirPath?: string
  updatedAt: string
}

export interface LocalSkillCandidate {
  id: string
  name: string
  description: string
  content: string
  source: 'repo' | 'user'
  sourceLabel: string
  filePath: string
}

export interface SpaceActiveContext {
  scopeKey: string
  spaceId: string | null
  updatedAt: string
}

export type SpaceWorkingDirectorySource =
  | 'explicit'
  | 'agent-slot'
  | 'space-default'
  | 'space-selected'
  | 'space-first'
  | 'managed'

export interface SpaceWorkingDirectoryResolution {
  mode: 'directory' | 'managed'
  repoPath: string | null
  source: SpaceWorkingDirectorySource
}

export function normalizeAgentRuntimeKind(kind?: string | null): NormalizedAgentRuntimeKind | null {
  if (typeof kind !== 'string') return null
  switch (kind.trim()) {
    case 'codex':
      return 'codex'
    case 'claudeCode':
    case 'claude-code':
      return 'claudeCode'
    case 'pi':
      return 'pi'
    case 'opencode':
      return 'opencode'
    default:
      return null
  }
}

function cleanPath(value?: string | null): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * 统一空间工作目录解析策略：
 * 显式路径 > Agent 本机执行槽 > 空间默认仓库 > 空间当前选中仓库 > 空间首个仓库 > 托管目录。
 * 严禁静默回退到无关的全局应用根目录。
 */
export function resolveSpaceWorkingDirectory(input: {
  explicitRepoPath?: string | null
  agentSlot?: Pick<LocalAgentExecutionSlotRecord, 'workingDirectory' | 'localWorkdirPath'> | null
  spaceRepos?: Pick<SpaceRepoState, 'defaultRepoPath' | 'selectedRepoPath' | 'repos'> | null
  preferRepo?: boolean
}): SpaceWorkingDirectoryResolution {
  const explicit = cleanPath(input.explicitRepoPath)
  if (explicit) {
    return { mode: 'directory', repoPath: explicit, source: 'explicit' }
  }

  if (input.agentSlot?.workingDirectory === 'managed' && !input.preferRepo) {
    return { mode: 'managed', repoPath: null, source: 'managed' }
  }

  const slotPath = cleanPath(input.agentSlot?.localWorkdirPath)
  if (slotPath) {
    return { mode: 'directory', repoPath: slotPath, source: 'agent-slot' }
  }

  const defaultPath = cleanPath(input.spaceRepos?.defaultRepoPath)
  if (defaultPath) {
    return { mode: 'directory', repoPath: defaultPath, source: 'space-default' }
  }

  const selectedPath = cleanPath(input.spaceRepos?.selectedRepoPath)
  if (selectedPath) {
    return { mode: 'directory', repoPath: selectedPath, source: 'space-selected' }
  }

  const firstPath = cleanPath(input.spaceRepos?.repos?.[0]?.path)
  if (firstPath) {
    return { mode: 'directory', repoPath: firstPath, source: 'space-first' }
  }

  return { mode: 'managed', repoPath: null, source: 'managed' }
}

export type SpaceContextResult<T> = { ok: true; data: T } | IpcFail

export interface BindSpaceRepoInput {
  scopeKey: string
  spaceId: string
  path: string
  name?: string
  defaultBranch?: string
  codeResourceId?: string
  setAsDefault?: boolean
}

export interface UnbindSpaceRepoInput {
  scopeKey: string
  spaceId: string
  repoPath: string
}

export interface SetSpaceRepoSelectionInput {
  scopeKey: string
  spaceId: string
  repoPath: string | null
}

export interface MapCodeResourceInput {
  scopeKey: string
  spaceId: string
  codeResourceId: string
  localPath: string
  name?: string
  defaultBranch?: string
}

export interface PickAndBindRepoInput {
  scopeKey: string
  spaceId: string
  codeResourceId?: string
  setAsDefault?: boolean
}

export interface PickAndBindRepoResult {
  canceled: boolean
  repoPath?: string
  state?: SpaceRepoState
}

export interface CruxSpaceContextApi {
  getRepos: (input: { scopeKey: string; spaceId: string }) => Promise<SpaceContextResult<SpaceRepoState>>
  listAllRepos: (input: { scopeKey: string }) => Promise<SpaceContextResult<SpaceRepoState[]>>
  bindRepo: (input: BindSpaceRepoInput) => Promise<SpaceContextResult<SpaceRepoState>>
  unbindRepo: (input: UnbindSpaceRepoInput) => Promise<SpaceContextResult<SpaceRepoState>>
  setDefaultRepo: (input: SetSpaceRepoSelectionInput) => Promise<SpaceContextResult<SpaceRepoState>>
  setSelectedRepo: (input: SetSpaceRepoSelectionInput) => Promise<SpaceContextResult<SpaceRepoState>>
  mapCodeResource: (input: MapCodeResourceInput) => Promise<SpaceContextResult<SpaceRepoState>>
  pickAndBindRepo: (input: PickAndBindRepoInput) => Promise<SpaceContextResult<PickAndBindRepoResult>>
  getAgentSlot: (input: { agentId: string }) => Promise<SpaceContextResult<LocalAgentExecutionSlotRecord | null>>
  listAgentSlots: () => Promise<SpaceContextResult<Record<string, LocalAgentExecutionSlotRecord>>>
  saveAgentSlot: (input: Omit<LocalAgentExecutionSlotRecord, 'updatedAt'>) => Promise<SpaceContextResult<LocalAgentExecutionSlotRecord>>
  removeAgentSlot: (input: { agentId: string }) => Promise<SpaceContextResult<{ removed: boolean }>>
  getActiveSpace: () => Promise<SpaceContextResult<SpaceActiveContext>>
  setActiveSpace: (input: { scopeKey: string; spaceId: string | null }) => Promise<SpaceContextResult<SpaceActiveContext>>
  discoverLocalSkills: (input: { scopeKey: string; spaceId: string }) => Promise<SpaceContextResult<LocalSkillCandidate[]>>
}

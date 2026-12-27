import type { RuntimeMode } from '@shared/conversation/providerPolicy'
import type { CruxAgent, CruxWorkingDirectoryMode } from '@shared/crux'
import type { TaskExecutionRuntimeMode } from '@shared/task-execution-session'
import type { AgentExtendedMeta } from '@workspace/collaboration/collaboration-platform-store'
import type { LocalExecutionSlot } from '@workspace/collaboration/local-execution-slot'
import type { TaskLaunchSubject } from './subjects'

const ABSOLUTE_PATH_PATTERN = /^(?:[A-Za-z]:[\\/]|\/)/

export function resolveAgentBoundRepo(
  agent: Pick<CruxAgent, 'repositories' | 'workingDirectory'> | undefined,
  slot: Pick<LocalExecutionSlot, 'localWorkdirPath' | 'workingDirectory'> | undefined,
): string {
  if (slot?.workingDirectory === 'temp' || (!slot && agent?.workingDirectory === 'temp')) {
    return ''
  }
  const slotPath = slot?.localWorkdirPath.trim() ?? ''
  if (slotPath) return slotPath
  if (agent) {
    for (const repo of agent.repositories) {
      const candidate = repo.name.trim()
      if (ABSOLUTE_PATH_PATTERN.test(candidate)) {
        return candidate
      }
      const urlCandidate = repo.url?.trim() ?? ''
      if (ABSOLUTE_PATH_PATTERN.test(urlCandidate)) {
        return urlCandidate
      }
    }
  }
  return ''
}

export function resolveAgentRuntimeMode(
  meta: Pick<AgentExtendedMeta, 'approvalMode'>,
  slot: Pick<LocalExecutionSlot, 'approvalPolicy'>,
): TaskExecutionRuntimeMode {
  if (meta.approvalMode === 'auto') {
    return 'full-access'
  }
  if (meta.approvalMode === 'ask') {
    return slot.approvalPolicy === 'on-request' ? 'approval-required' : 'auto-accept-edits'
  }
  if (slot.approvalPolicy === 'on-request') {
    return 'approval-required'
  }
  if (slot.approvalPolicy === 'unless-trusted' || slot.approvalPolicy === 'auto-edit') {
    return 'auto-accept-edits'
  }
  return 'full-access'
}

export function formatApprovalModeShort(mode: RuntimeMode | TaskExecutionRuntimeMode): string {
  if (mode === 'full-access') return '自动执行'
  if (mode === 'auto-accept-edits' || mode === 'auto') return '自动改文件'
  return '需确认'
}

export function resolveAgentWorkingDirectoryMode(
  agent: Pick<CruxAgent, 'workingDirectory'>,
  slot: Pick<LocalExecutionSlot, 'workingDirectory'>,
): CruxWorkingDirectoryMode {
  return slot.workingDirectory || agent.workingDirectory || 'repo'
}

export function projectRepoMemoryKey(subject: Pick<TaskLaunchSubject, 'spaceId' | 'externalRef' | 'projectScopeKey'>): string {
  if (subject.externalRef) {
    const ref = subject.externalRef
    if (ref.providerId === 'jira') {
      return JSON.stringify(['jira', ref.connectionId, ref.instanceId, ref.projectId || `issue:${ref.remoteId}`])
    }
    const scopeToken =
      subject.projectScopeKey?.trim() ||
      subject.externalRef.instanceId ||
      subject.externalRef.connectionId
    return `ext:${subject.externalRef.providerId}:${scopeToken}`
  }
  return `space:${subject.spaceId}`
}

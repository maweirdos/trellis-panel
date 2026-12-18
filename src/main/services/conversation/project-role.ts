import { createHash } from 'node:crypto'
import { DaemonError } from '@main/platform/errors'
import { readProfiles } from '@main/services/acp/metadata'
import { getSettings } from '@main/services/store'
import { resolveAcpLaunchOptions } from '@shared/acp-launch-options'
import { conversationRoleRevisionText, type ConversationProjectRoleSelection } from '@shared/conversation/project-role'

export interface ProjectRoleSnapshot {
  readonly instructions: string
  readonly automaticModel: boolean
}

export function resolveProjectRole(
  root: string,
  selection: ConversationProjectRoleSelection,
  target: { readonly instanceId: string; readonly model: string },
): ProjectRoleSnapshot {
  let profile: ReturnType<typeof readProfiles>[number] | undefined
  try {
    profile = readProfiles(root).find(item => item.id === selection.id)
  } catch {
    throw new DaemonError('E_IO', '无法读取当前工程的角色配置。')
  }
  if (!profile) throw new DaemonError('E_DENIED', '当前工程没有这个角色，请重新选择。')
  const revision = createHash('sha256').update(conversationRoleRevisionText(profile)).digest('hex')
  if (revision !== selection.revision) throw new DaemonError('E_CONFLICT', '角色已更新，请重新选择角色。原输入已保留。')
  const defaults = getSettings().acp?.runtimeDefaults?.[profile.runtimeId]
  const { modelId } = resolveAcpLaunchOptions(defaults, profile, process.platform)
  if (profile.runtimeId !== target.instanceId || (modelId !== undefined && modelId !== target.model)) {
    throw new DaemonError('E_CONFLICT', '所选引擎或模型与工程角色不一致，请重新选择角色。')
  }
  return { instructions: profile.instructions, automaticModel: modelId === undefined }
}

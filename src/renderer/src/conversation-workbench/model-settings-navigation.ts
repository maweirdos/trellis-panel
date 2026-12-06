import { useCrux } from '../crux/store'
import { projectRootKey } from '../my/navigation'
import { useMy } from '../my/store'
import { useApp } from '../store'

export function modelSettingsOwner(code: boolean): string {
  const { workspaceContext, currentSpaceId } = useCrux.getState()
  return JSON.stringify([
    workspaceContext.key, workspaceContext.actorId, workspaceContext.instanceId, workspaceContext.epoch, currentSpaceId,
    useMy.getState().chatWorkdirMode, code ? projectRootKey(useApp.getState().snapshot?.meta.root) : null,
  ])
}

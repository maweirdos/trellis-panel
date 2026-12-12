import { useCrux as store } from '../../crux/store'

type WorkspaceState = Pick<ReturnType<typeof store.getState>,
  'snapshot' | 'workspaceContext' | 'module' | 'currentSpaceId' | 'openTaskId' | 'busy' | 'loadError' |
  'bootstrap' | 'run' | 'setCurrentSpace' | 'setModule' | 'openTask'>

export const useCrux: {
  <Value>(select: (state: WorkspaceState) => Value): Value
  getState(): WorkspaceState
  subscribe(listener: () => void): () => void
} = store

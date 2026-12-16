import { lazy, useEffect, type JSX } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import { resolveSpaceModules } from '@shared/crux-space-presets'
import { api } from '../api'
import { useCrux } from '../crux/store'
import { useApp } from '../store'
import { Button } from '../my/ui'
import { LazyStage } from '@workspace/controls/PageLoading'
import './space-knowledge.css'

const CreationWorkspace = lazy(() =>
  import('../creations/CreationWorkspace').then((module) => ({ default: module.CreationWorkspace }))
)

export function SpaceKnowledgeHub({
  host: _host = 'desktop',
  showSpaceSwitcher = true
}: {
  host?: 'desktop' | 'web'
  showSpaceSwitcher?: boolean
}): JSX.Element {
  const snapshot = useCrux((state) => state.snapshot)
  const bootstrap = useCrux((state) => state.bootstrap)
  const currentSpaceId = useCrux((state) => state.currentSpaceId)
  const setCurrentSpace = useCrux((state) => state.setCurrentSpace)
  const setModule = useCrux((state) => state.setModule)
  const run = useCrux((state) => state.run)
  const busy = useCrux((state) => state.busy)
  const workspaceContext = useCrux((state) => state.workspaceContext)
  const setPage = useApp((state) => state.setPage)

  useEffect(() => {
    if (!snapshot) void bootstrap()
  }, [snapshot, bootstrap])

  const actorId =
    workspaceContext.actorId ??
    (workspaceContext.state === 'local'
      ? snapshot?.members.find((member) => member.role === 'owner')?.id ?? null
      : null)

  const accessibleSpaces =
    snapshot?.spaces.filter(
      (space) => !space.archived && (!actorId || space.memberIds.includes(actorId))
    ) ?? []

  const activeSpace =
    accessibleSpaces.find((space) => space.id === currentSpaceId) ?? accessibleSpaces[0] ?? null

  useEffect(() => {
    if (activeSpace && activeSpace.id !== currentSpaceId) {
      setCurrentSpace(activeSpace.id)
    }
  }, [activeSpace, currentSpaceId, setCurrentSpace])

  const enabledModules = resolveSpaceModules(activeSpace ?? undefined)
  const docsDisabled = Boolean(activeSpace && !enabledModules.docs)

  const enableDocsModule = (): void => {
    if (!activeSpace) return
    void run('开启文档库', () =>
      api.crux.updateSpace({
        id: activeSpace.id,
        enabledModules: { ...enabledModules, docs: true }
      })
    )
  }

  return (
    <div className="space-kb-shell">
      {docsDisabled && activeSpace && (
        <div className="space-kb-disabled-banner" role="status">
          <span className="truncate">{activeSpace.name} · 文档库未开启</span>
          <div className="space-kb-disabled-actions">
            {workspaceContext.canManage && workspaceContext.state !== 'access-revoked' && (
              <Button size="sm" variant="soft" disabled={busy} onClick={enableDocsModule}>
                开启
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setCurrentSpace(activeSpace.id)
                setModule('spaces')
                setPage('crux')
              }}
            >
              <SlidersHorizontal size={13} />
              设置
            </Button>
          </div>
        </div>
      )}

      <div className="space-kb-body">
        <LazyStage variant="subview">
          <CreationWorkspace scope="team" showSpacePicker={showSpaceSwitcher} />
        </LazyStage>
      </div>
    </div>
  )
}

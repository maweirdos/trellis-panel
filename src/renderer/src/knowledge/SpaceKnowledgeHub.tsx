import './space-knowledge.css'
import { ArrowUpRight, BookOpen, SlidersHorizontal } from 'lucide-react'
import { lazy, useEffect, useState, type JSX } from 'react'
import { api } from '@/api'
import { useCreationList } from '@/creations/hooks'
import { useCreationNavigation } from '@/creations/navigation'
import { useCrux } from '@/crux/store'
import { Button, EmptyState, Segmented } from '@/my/ui'
import { useApp } from '@/store'
import { resolveSpaceModules } from '@shared/crux-space-presets'
import { LazyStage } from '@workspace/controls/PageLoading'

const KnowledgeWorkspace = lazy(() =>
  import('./v2/KnowledgeWorkspace').then((module) => ({ default: module.KnowledgeWorkspace }))
)
const CreationWorkspace = lazy(() =>
  import('@/creations/CreationWorkspace').then((module) => ({ default: module.CreationWorkspace }))
)

type SpaceHubMode = 'kb' | 'creations'

export function SpaceKnowledgeHub({
  host = 'desktop',
  showSpaceSwitcher = false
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
  const creationTarget = useCreationNavigation((state) => state.target)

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

  const hasMatchingCreationTarget = Boolean(
    creationTarget &&
    creationTarget.scope === 'team' &&
    (!creationTarget.spaceId || creationTarget.spaceId === activeSpace?.id)
  )

  const creationList = useCreationList({
    scope: 'team',
    spaceId: activeSpace?.id,
    enabled: host === 'desktop' && Boolean(activeSpace?.id)
  })
  const creationsCount = creationList.data?.items.length ?? 0

  const [hubMode, setHubMode] = useState<SpaceHubMode>('kb')

  useEffect(() => {
    if (hasMatchingCreationTarget) {
      setHubMode('creations')
      return
    }
    setHubMode('kb')
  }, [activeSpace?.id, hasMatchingCreationTarget])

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

  const showCreationsSwitch =
    host === 'desktop' && (creationsCount > 0 || hubMode === 'creations' || hasMatchingCreationTarget)

  if (!activeSpace) {
    return (
      <div className="space-kb-shell">
        <div className="space-kb-body grid place-items-center p-6">
          <EmptyState icon={<BookOpen size={18} />} title={snapshot ? '暂无可用空间' : '正在加载…'} />
        </div>
      </div>
    )
  }

  return (
    <div className="space-kb-shell">
      {docsDisabled && (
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

      {host === 'web' && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-my-line bg-my-canvas px-4 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <BookOpen size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
            <span className="my-item-title truncate">{activeSpace.name}</span>
            <span className="my-chip bg-my-layer-3 text-my-tertiary">协作稿件</span>
          </div>
          <Button
            size="sm"
            variant="soft"
            onClick={() => {
              window.location.hash = '#documents'
            }}
          >
            <span>团队知识库</span>
            <ArrowUpRight size={13} />
          </Button>
        </div>
      )}

      {showCreationsSwitch && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-my-line bg-my-canvas px-4 py-1.5">
          <Segmented size="sm" value={hubMode} ariaLabel="空间文档视图">
            <button
              type="button"
              className="my-segment my-segment-label"
              aria-pressed={hubMode === 'kb'}
              onClick={() => setHubMode('kb')}
            >
              知识文档
            </button>
            <button
              type="button"
              className="my-segment my-segment-label"
              aria-pressed={hubMode === 'creations'}
              onClick={() => setHubMode('creations')}
            >
              <span>协作稿件</span>
              {creationsCount > 0 && (
                <span className="ml-1 tabular-nums text-my-tertiary">{creationsCount}</span>
              )}
            </button>
          </Segmented>
        </div>
      )}

      <div className="space-kb-body">
        {host === 'web' ? (
          <LazyStage variant="subview">
            <CreationWorkspace scope="team" showSpacePicker={showSpaceSwitcher} />
          </LazyStage>
        ) : (
          <LazyStage variant="subview" revealKey={`${activeSpace.id}:${hubMode}`}>
            {hubMode === 'creations' ? (
              <CreationWorkspace key={`creations:${activeSpace.id}`} scope="team" showSpacePicker={false} />
            ) : (
              <KnowledgeWorkspace
                key={`kb:${activeSpace.id}`}
                lockedSpaceId={activeSpace.id}
                lockedSpaceName={activeSpace.name}
                embeddedInSpace
              />
            )}
          </LazyStage>
        )}
      </div>
    </div>
  )
}

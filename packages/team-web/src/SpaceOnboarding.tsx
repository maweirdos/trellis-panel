import { ArrowRight, LogIn } from 'lucide-react'
import { Button } from '@workspace/controls/ui'
import { useCrux } from '@/hosts/web/state'
import { api } from './crux-browser-api'

export function SpaceOnboarding({ projectId, accountId }: { projectId: string; accountId: string }) {
  const snapshot = useCrux((state) => state.snapshot)
  const context = useCrux((state) => state.workspaceContext)
  const module = useCrux((state) => state.module)
  const busy = useCrux((state) => state.busy)
  const loadError = useCrux((state) => state.loadError)
  if (!snapshot || loadError || module !== 'overview' || context.state !== 'connected' || context.projectId !== projectId || context.actorId !== accountId) return null
  const joined = snapshot.spaces.some((space) => !space.archived && space.memberIds.includes(accountId))
  if (joined && !context.canManage) return null
  const publicSpaces = snapshot.spaces.filter((space) => space.visibility !== 'private' && !space.archived)
  const join = async (spaceId: string): Promise<void> => {
    const origin = context.key
    const reply = await useCrux.getState().run('加入空间', () => api.crux.joinSpace({ spaceId }))
    const state = useCrux.getState()
    if (!reply?.ok || state.workspaceContext.key !== origin || state.workspaceContext.actorId !== accountId || state.workspaceContext.projectId !== projectId || state.workspaceContext.state !== 'connected' || state.workspaceContext.instanceId !== context.instanceId || state.workspaceContext.epoch !== context.epoch || !state.snapshot?.spaces.some((space) => space.id === spaceId && !space.archived && space.memberIds.includes(accountId))) return
    state.setCurrentSpace(spaceId)
    state.setModule('overview')
  }
  return <section className="team-space-onboarding" aria-label="加入协作空间">
    <h2>{joined ? '空间与成员' : publicSpaces.length ? '加入协作空间' : '暂无可加入的公开空间'}</h2>
    <div className="team-workspace-actions">
      {!joined && publicSpaces.slice(0, 3).map((space) => (
        <Button variant="outline" size="sm" disabled={busy} key={space.id} onClick={() => void join(space.id)}>
          <LogIn size={15} />加入 {space.name}
        </Button>
      ))}
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => useCrux.getState().setModule('spaces')}>
        {context.canManage ? '打开空间设置' : '浏览空间'}<ArrowRight size={15} />
      </Button>
    </div>
  </section>
}

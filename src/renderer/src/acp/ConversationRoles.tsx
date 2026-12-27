import './workspace.css'
import { Bot, ChevronDown, ChevronRight, Plus, Settings2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { api, hasIpc } from '@/api'
import { useConversationModelCatalog } from '@/conversation-workbench/useConversationModelCatalog'
import { useKnowledgeOwner } from '@/knowledge/bridge'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { ModuleLinks } from '@/my/layout/ModuleLinks'
import { PageContent } from '@/my/layout/PageLayout'
import { Button, DisclosureGrid, Dropdown, LazyStage, ModalPresence, SearchInput } from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionActive, useInteractionGuard } from '@/utils/interaction-scope'
import { conversationRoleRevisionText, type ConversationProjectRole } from '@shared/conversation/project-role'
import type { AcpAgentProfile, AcpAgentStatus } from '@shared/types'
import { ProfileEditor } from './ProfileEditor'
import { RuntimePanel } from './RuntimePanel'
import { isStarterRole, rolesForDisplay } from './role-presentation'

export function ConversationRoles({ root, onStart }: {
  root: string
  onStart: (role: ConversationProjectRole) => void
}): JSX.Element {
  const active = useInteractionActive()
  const canInteract = useInteractionGuard()
  const { current: isCurrent } = useKnowledgeOwner(root)
  const startGeneration = useRef(0)
  const [agents, setAgents] = useState<AcpAgentStatus[]>([])
  const [profiles, setProfiles] = useState<AcpAgentProfile[]>([])
  const [editor, setEditor] = useState<AcpAgentProfile>()
  const [query, setQuery] = useState('')
  const [showEngines, setShowEngines] = useState(false)
  const [loading, setLoading] = useState(hasIpc)
  const [error, setError] = useState('')
  const refresh = useCallback(async (signal: AbortSignal): Promise<void> => {
    setLoading(true)
    setError('')
    const [engines, roles] = await Promise.allSettled([api.acpAgents(), api.acpProfiles()])
    if (signal.aborted || !isCurrent()) return
    if (engines.status === 'fulfilled' && engines.value.ok && engines.value.agents) setAgents(engines.value.agents)
    if (roles.status === 'fulfilled' && roles.value.ok && roles.value.profiles) setProfiles(roles.value.profiles)
    if (engines.status === 'rejected' || roles.status === 'rejected' || !engines.value.ok || !roles.value.ok) {
      setError('无法读取角色或执行引擎。')
    }
    setLoading(false)
  }, [isCurrent])
  const [revision, setRevision] = useState(0)
  const settingsRevision = useApp(state => state.settingsRevision)
  const catalog = useConversationModelCatalog(root, active && hasIpc, `roles:${revision}:${settingsRevision}`)
  const refreshCatalog = catalog.refresh
  useEffect(() => {
    if (!active || !hasIpc) return
    const controller = new AbortController()
    void refresh(controller.signal)
    void refreshCatalog()
    return () => controller.abort()
  }, [active, refresh, refreshCatalog, revision])

  const filter = query.trim().toLowerCase()
  const visible = rolesForDisplay(profiles.filter(role =>
    `${role.name} ${role.description} ${role.runtimeId}`.toLowerCase().includes(filter)))
  const custom = visible.filter(role => !isStarterRole(role))
  const starter = visible.filter(isStarterRole)
  async function startRole(role: AcpAgentProfile): Promise<void> {
    if (!canInteract() || !isCurrent()) return
    const generation = ++startGeneration.current
    const current = () => isCurrent() && canInteract() && generation === startGeneration.current
    try {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(conversationRoleRevisionText(role)))
      const revision = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
      if (current()) onStart({ id: role.id, name: role.name, revision, instanceId: role.runtimeId, modelId: role.modelId })
    } catch {
      if (current()) setError('无法确认角色版本，请重新选择。')
    }
  }
  const renderRole = (role: AcpAgentProfile): JSX.Element => (
    <article key={role.id} className="acp-agent-card">
      <button type="button" className="my-nav-item flex min-w-0 flex-1 items-start gap-2 text-left"
        aria-label={`编辑角色 ${role.name}`} onClick={() => setEditor(role)}>
        <Bot size={18} className="shrink-0" aria-hidden="true" />
        <div><span className="my-item-title">{role.name}</span>
          {role.description && <p className="my-item-description">{role.description}</p>}</div>
      </button>
      <Button type="button" variant="ghost" size="sm" className="shrink-0"
        aria-label={`与 ${role.name} 开始对话`} onClick={() => void startRole(role)}>开始对话</Button>
    </article>
  )
  const createRole = (): void => {
    const engines = agents.filter(agent => agent.enabled && catalog.instances.some(driver => driver.instanceId === (agent.runtimeId ?? agent.id)))
    const engine = engines.find(agent => agent.available && agent.health === 'ready') ?? engines.find(agent => agent.available)
    setEditor({ id: crypto.randomUUID(), name: '', description: '', instructions: '',
      runtimeId: engine?.runtimeId ?? engine?.id ?? catalog.instances[0]?.instanceId ?? '', maxTurnMinutes: 30 })
  }

  return <section className="acp-catalogue my-scrollbar h-full" aria-label="角色管理">
    <PageContent variant="centered">
      <div className="acp-catalogue-heading">
        <div><Dropdown trigger={({ open, toggle }) => <button type="button" className="acp-module-switch"
          aria-label="切换对话模块" aria-expanded={open} onClick={toggle}><strong>角色</strong><ChevronDown size={13} aria-hidden="true" /></button>}>
          {close => <div onClick={close}><ModuleLinks domain="agents" agentView="roles" /></div>}
        </Dropdown></div>
        <Button variant="ghost" size="sm" aria-expanded={showEngines} onClick={() => setShowEngines(open => !open)}>
          <Settings2 size={15} aria-hidden="true" />执行引擎
        </Button>
        <Button variant="primary" size="sm" disabled={!hasIpc || loading} onClick={createRole}>
          <Plus size={15} aria-hidden="true" />创建角色
        </Button>
      </div>
      <DisclosureGrid open={showEngines} animated={agents.length <= 40}>
        <section className="acp-library-engines">
          <RuntimePanel agents={agents} onChange={setAgents} isCurrent={isCurrent} />
          <Button size="sm" variant="ghost" className="mt-3" onClick={() => {
            useApp.getState().setPage('machines')
          }}>管理自定义执行命令</Button>
        </section>
      </DisclosureGrid>
      <div className="acp-catalogue-tools">
        <SearchInput value={query} onChange={setQuery} size="sm" placeholder="搜索角色" />
      </div>
      {(error || catalog.error) && <FeedbackNotice variant="bar" title="无法读取角色或引擎" description={error || catalog.error}
        actions={<Button size="sm" variant="outline" onClick={() => setRevision(value => value + 1)}>重试</Button>} />}
      <LazyStage layout="flow" loading={loading && !profiles.length} label="正在读取角色" animateOnlyAfterLoad>
        <div className="acp-agent-grid">{custom.map(renderRole)}</div>
        {!visible.length && !error && !catalog.error && <p className="my-item-description" role="status">
          {filter ? '没有符合条件的角色' : '暂无角色'}
        </p>}
        {starter.length > 0 && <StarterRolesDisclosure defaultOpen={!custom.length} count={starter.length}>
          <div className="acp-agent-grid">{starter.map(renderRole)}</div>
        </StarterRolesDisclosure>}
      </LazyStage>
      <ModalPresence value={editor}>{(activeEditor) => <ProfileEditor key={activeEditor.id} initial={activeEditor} isNew={!profiles.some(role => role.id === activeEditor.id)}
        agents={agents} catalog={catalog} root={root} isCurrent={isCurrent}
        onAgentsChange={next => { setAgents(next); void catalog.refresh(true) }} onClose={() => setEditor(undefined)}
        onSaved={saved => {
          setProfiles(current => [...current.filter(role => role.id !== saved.id), saved])
          setEditor(undefined)
          useApp.getState().pushToast({ kind: 'success', title: '角色已保存' })
        }}
        onDeleted={id => {
          setProfiles(current => current.filter(role => role.id !== id))
          setEditor(undefined)
        }} />}</ModalPresence>
    </PageContent>
  </section>
}

function StarterRolesDisclosure({ defaultOpen, count, children }: { defaultOpen: boolean; count: number; children: ReactNode }): JSX.Element {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className="acp-starter-roles">
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="inline-flex cursor-pointer items-center gap-1 text-left transition-colors hover:text-my-primary">
        <ChevronRight size={12} className="my-disclosure-chevron" data-open={open} />
        <span>预置角色</span>
      </button>
      <DisclosureGrid open={open} animated={count <= 40}>{children}</DisclosureGrid>
    </div>
  )
}

import { useEffect, useState, type JSX } from 'react'
import { Select } from '@/components/Select'
import { useIntegrationAction } from '@/my/pages/integrations/hooks'
import { IntegrationError } from '@/my/pages/integrations/IntegrationSections'
import { Button, Checkbox, DisclosureGrid, LoadingState, Modal } from '@/my/ui'
import type { IntegrationSource } from '@shared/integration-work'
import type { IntegrationBinding, IntegrationConnection } from '@shared/integrations'
import type { JiraData, JiraIntegrationApi } from '@shared/jira-integration'
import { useJiraReads } from './use-jira-reads'

export type JiraPreparedSource = { source: IntegrationSource; metadata: JiraData<'discover'> }
type Scope = { expectedRoot: string; workspaceId: string }

/** Mounted only by an explicit account, sync or import action. */
export function JiraSourceDialog({ api, scope, connection, bindings, initial, title, onAssociate, onClose, onPrepared, embedded = false }: {
  api: JiraIntegrationApi
  scope: Scope
  connection: IntegrationConnection
  bindings: readonly IntegrationBinding[]
  initial?: IntegrationSource
  title: string
  onAssociate: (binding?: IntegrationBinding) => void
  onClose: () => void
  onPrepared: (prepared: JiraPreparedSource) => void
  embedded?: boolean
}): JSX.Element {
  const enabled = bindings.filter((binding) => binding.enabled)
  const [bindingId, setBindingId] = useState(initial?.bindingId ?? enabled[0]?.id ?? '')
  const binding = enabled.find((item) => item.id === bindingId) ?? enabled[0]
  const content = <>
    <div className="border-b border-my-line px-5 py-4">
      <h2 className="text-my-lg font-medium">{title}</h2>
      <p className="my-item-description mt-1 break-words">{connection.name}</p>
    </div>
    {!binding ? <div className="flex flex-wrap gap-2 p-5">
      <Button variant="primary" onClick={() => onAssociate(bindings.find((item) => !item.enabled))}>关联当前项目</Button>
      <Button variant="ghost" onClick={onClose}>取消</Button>
    </div> : <>
      {enabled.length > 1 && <div className="px-5 pt-4"><label className="block space-y-2"><span className="my-item-title">项目关联</span><Select ariaLabel="项目关联" value={binding.id} options={enabled.map((item) => ({ value: item.id, label: item.label }))} onChange={setBindingId} /></label></div>}
      <JiraProjectSelection key={`${binding.id}:${binding.revision}`} api={api} scope={scope} connection={connection} binding={binding} initial={initial?.bindingId === binding.id ? initial : undefined} onClose={onClose} onPrepared={onPrepared} />
    </>}
  </>
  return embedded ? <div className="overflow-hidden rounded-my-base border border-my-line">{content}</div> : <Modal open placement="center" ariaLabel={title} onClose={onClose}>{content}</Modal>
}

function JiraProjectSelection({ api, scope, connection, binding, initial, onClose, onPrepared }: {
  api: JiraIntegrationApi; scope: Scope; connection: IntegrationConnection; binding: IntegrationBinding; initial?: IntegrationSource
  onClose: () => void; onPrepared: (prepared: JiraPreparedSource) => void
}): JSX.Element {
  const [projects, setProjects] = useState<JiraData<'projects'> | null>(null)
  const [projectId, setProjectId] = useState(initial?.remoteProjectId ?? '')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [rebindAccepted, setRebindAccepted] = useState(false)
  const changingProject = Boolean(initial && initial.remoteProjectId !== projectId)
  const action = useIntegrationAction(`${scope.expectedRoot}:${connection.id}:${connection.revision}:${binding.id}:${binding.revision}`)
  const read = useJiraReads(api, scope)
  useEffect(() => {
    let live = true
    setProjects(null); setError('')
    void read((requestId) => api.projects({ ...scope, requestId, connectionId: connection.id, connectionRevision: connection.revision, bindingId: binding.id, bindingRevision: binding.revision })).then((result) => {
      if (!live || !action.current()) return
      if (result.ok) setProjects(result.data)
      else setError(result.error)
    }).catch(() => { if (live && action.current()) setError('无法读取 Jira 项目，请重试。') })
    return () => { live = false }
  }, [api, scope, connection.id, connection.revision, binding.id, binding.revision, action.current, read, attempt])
  const prepare = (): void => {
    void action.run(async () => {
      const selected = await api.selectProject({ ...scope, connectionId: connection.id, connectionRevision: connection.revision, bindingId: binding.id, bindingRevision: binding.revision, projectId })
      if (!selected.ok) return selected
      if (!action.current()) return { ok: false as const, code: 'E_CONFLICT' as const, error: '项目来源已变化，请重新选择。' }
      const discovered = await read((requestId) => api.discover({ ...scope, source: selected.data, requestId, memberQuery: '' }))
      return discovered.ok ? { ok: true as const, data: { source: selected.data, metadata: discovered.data } } : discovered
    }).then((prepared) => { if (prepared && action.current()) onPrepared(prepared) })
  }
  return <>
    <div className="space-y-4 p-5" aria-busy={action.busy}>
      {projects === null && !error ? (
        <LoadingState layout="inline" size="sm" delayed label="正在读取可访问的项目…" />
      ) : projects && projects.length > 0 ? (
        <label className="my-subview-stage block space-y-2">
          <span className="my-item-title">Jira 项目</span>
          <Select
            ariaLabel="Jira 项目"
            value={projectId}
            disabled={action.busy}
            options={[{ value: '', label: '请选择项目' }, ...projects.map((project) => ({ value: project.id, label: `${project.key} · ${project.name}` }))]}
            onChange={(id) => { setProjectId(id); setRebindAccepted(false) }}
          />
        </label>
      ) : projects && (
        <p role="status" className="text-my-sm text-my-warning-text">
          {/* craft-ok: error 项目列表为空时给出账号权限排查路径 */}
          此账号没有可访问的 Jira 项目，请检查账号的项目权限。
        </p>
      )}
      <DisclosureGrid open={Boolean(changingProject && projectId)}>
        {/* craft-ok: risk 更换 Jira 来源会阻止既有同步，需要显式同意 */}
        <label className="flex items-start gap-2 text-my-sm text-my-warning-text"><Checkbox checked={rebindAccepted} onChange={setRebindAccepted} />确认更换此关联的 Jira 项目；已有同步将被阻止，需重新核对映射后启用。</label>
      </DisclosureGrid>
      <IntegrationError message={error || action.error} />
      {(error || projects?.length === 0) && <Button size="sm" disabled={action.busy} onClick={() => setAttempt((value) => value + 1)}>重新读取项目</Button>}
    </div>
    <div className="flex justify-end gap-2 border-t border-my-line px-5 py-3"><Button disabled={action.busy} onClick={onClose}>取消</Button><Button variant="primary" disabled={action.busy || !projects?.some((project) => project.id === projectId) || changingProject && !rebindAccepted} onClick={prepare}>{action.busy ? '正在验证…' : '下一步'}</Button></div>
  </>
}

import { useCallback, useEffect, useState, type JSX } from 'react'
import { ChevronRight, CircleAlert, ExternalLink, FolderPlus, Link2, RefreshCw, Search, X } from 'lucide-react'
import { api } from '../api'
import { Select } from '../components/Select'
import { Button, EmptyState } from '../my/ui'
import type { JiraIssueDetail, ProjectSnapshot, Settings } from '../../../shared/types'
import './jira.css'

type JiraBrowseConnection = { id: string; revision: number; name: string; instanceId?: string; baseUrl?: string; enabled?: boolean; check?: string }
type JiraBrowseProject = { id: string; key: string; name: string }
type JiraBrowseIssue = JiraIssueDetail & { references?: Record<string, unknown>; extensions?: Record<string, unknown>; coverage?: Record<string, unknown>; fields?: Record<string, unknown> }
type JiraCapabilities = Record<string, unknown>
type JiraBrowseApi = {
  browseProjects?: (input: { connectionId: string; connectionRevision: number; instanceId: string; requestId: string }) => Promise<unknown>
  browseIssues?: (input: { connectionId: string; connectionRevision: number; instanceId: string; projectId: string; jql: string; requestId: string; maxItems: number; cursor: string | null }) => Promise<unknown>
  browseIssue?: (input: { connectionId: string; connectionRevision: number; instanceId: string; issueId: string; requestId: string; includeHistory: boolean }) => Promise<unknown>
  browseCapabilities?: (input: { connectionId: string; connectionRevision: number; instanceId: string }) => Promise<unknown>
}

type Result<T> = { ok: true; data: T } | { ok: false; error?: string }

function browseApi(): JiraBrowseApi {
  return (api.jiraIntegration ?? {}) as unknown as JiraBrowseApi
}
function unwrap<T>(value: unknown): Result<T> {
  if (!value || typeof value !== 'object') return { ok: false, error: 'Jira 返回为空' }
  const record = value as Record<string, unknown>
  if (record.ok === false) return { ok: false, error: typeof record.error === 'string' ? record.error : 'Jira 请求失败' }
  const data = record.ok === true && 'data' in record ? record.data : value
  return { ok: true, data: data as T }
}
function text(value: unknown, fallback = '暂未提供'): string {
  return typeof value === 'string' && value.trim() ? value : fallback
}
function statusLabel(value: unknown): string {
  if (typeof value !== 'string') return '未知'
  if (/write|edit|create|update|delete|transition/i.test(value)) return '可写'
  if (/read|view|fetch/i.test(value)) return '只读'
  if (/deny|forbid|permission/i.test(value)) return '权限不足'
  if (/unsupported|unavailable/i.test(value)) return '不支持'
  return value
}
function coverageLabel(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const coverage = value as Record<string, unknown>
  if (coverage.write === 'supported') return '可写'
  if (coverage.write === 'permission-denied' || coverage.status === 'permission-denied') return '权限不足'
  if (coverage.status === 'unsupported' || coverage.write === 'unsupported') return '不支持'
  if (coverage.read === true) return '只读'
  return typeof coverage.status === 'string' ? coverage.status : undefined
}
export function JiraBrowseWorkspace({ settings, snapshot }: { settings: Settings; snapshot: ProjectSnapshot | null }): JSX.Element {
  const [connections, setConnections] = useState<JiraBrowseConnection[]>([])
  const [connectionId, setConnectionId] = useState('')
  const [projects, setProjects] = useState<JiraBrowseProject[]>([])
  const [projectId, setProjectId] = useState('')
  const [issues, setIssues] = useState<JiraBrowseIssue[]>([])
  const [total, setTotal] = useState<number | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<JiraBrowseIssue | null>(null)
  const [capabilities, setCapabilities] = useState<JiraCapabilities | undefined>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [capabilityError, setCapabilityError] = useState<string | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const native = browseApi()
  const available = Boolean(native.browseProjects && native.browseIssues && native.browseIssue)

  const loadConnections = useCallback(async (): Promise<void> => {
    const result = await api.integrations.list()
    if (!result.ok) {
      setConnections([])
      setError(result.error)
      return
    }
    const configured = result.data.connections.filter((item) => item.providerId === 'jira').map((item) => ({ id: item.id, revision: item.revision, name: item.name, instanceId: (item as unknown as { instanceId?: string }).instanceId, baseUrl: item.config.baseUrl, enabled: item.enabled, check: item.check }))
    setConnections(configured)
    setConnectionId((current) => configured.some((item) => item.id === current) ? current : configured[0]?.id ?? '')
  }, [settings.jira.baseUrl, settings.jira.enabled])
  useEffect(() => { void loadConnections() }, [loadConnections])
  const connection = connections.find((item) => item.id === connectionId)
  const loadProjects = useCallback(async (): Promise<void> => {
    if (!connection?.instanceId || !native.browseProjects) return
    setError(null); setProjects([]); setProjectId(''); setIssues([])
    const result = unwrap<{ projects?: JiraBrowseProject[] }>(await native.browseProjects({ connectionId: connection.id, connectionRevision: connection.revision, instanceId: connection.instanceId, requestId: crypto.randomUUID() }))
    if (!result.ok) { setError(result.error ?? '无法读取 Jira 项目'); return }
    const list = Array.isArray(result.data?.projects) ? result.data.projects : []
    setProjects(list)
    setProjectId(list[0]?.id ?? '')
  }, [connection, native.browseProjects])
  useEffect(() => { void loadProjects() }, [loadProjects])
  const loadCapabilities = useCallback(async (): Promise<void> => {
    if (!connection?.instanceId || !native.browseCapabilities) { setCapabilities(undefined); return }
    const result = unwrap<JiraCapabilities>(await native.browseCapabilities({ connectionId: connection.id, connectionRevision: connection.revision, instanceId: connection.instanceId }))
    if (result.ok && result.data && typeof result.data === 'object') setCapabilities(result.data)
    else setCapabilityError(result.ok ? null : result.error ?? '无法读取能力状态')
  }, [connection, native.browseCapabilities])
  useEffect(() => { setCapabilityError(null); void loadCapabilities() }, [loadCapabilities])
  const search = useCallback(async (cursor: string | null = null): Promise<void> => {
    if (!connection?.instanceId || !projectId || !native.browseIssues) return
    setLoading(true); setError(null)
    const result = unwrap<{ issues?: JiraBrowseIssue[]; next?: string | null; total?: number | null; complete?: boolean; warnings?: string[] }>(await native.browseIssues({ connectionId: connection.id, connectionRevision: connection.revision, instanceId: connection.instanceId, projectId, jql: query.trim(), requestId: crypto.randomUUID(), maxItems: 50, cursor }))
    setLoading(false)
    if (!result.ok) { setError(result.error ?? '无法读取 Jira Issue'); return }
    setIssues(Array.isArray(result.data?.issues) ? result.data.issues : [])
    setWarnings(Array.isArray(result.data?.warnings) ? result.data.warnings.filter((item): item is string => typeof item === 'string') : [])
    setTotal(typeof result.data?.total === 'number' ? result.data.total : null)
    setNextCursor(typeof result.data?.next === 'string' ? result.data.next : null)
  }, [connection, native.browseIssues, projectId, query])
  useEffect(() => { if (projectId) void search() }, [projectId, connectionId])
  const openIssue = async (issue: JiraBrowseIssue): Promise<void> => {
    if (!connection?.instanceId || !native.browseIssue || !issue.issueId) return
    const result = unwrap<{ issue?: JiraBrowseIssue; capabilities?: JiraCapabilities; warnings?: string[] }>(await native.browseIssue({ connectionId: connection.id, connectionRevision: connection.revision, instanceId: connection.instanceId, issueId: String(issue.issueId), requestId: crypto.randomUUID(), includeHistory: true }))
    if (!result.ok) { setError(result.error ?? `无法读取 ${issue.key}`); return }
    const payload = result.data
    setWarnings(Array.isArray(payload?.warnings) ? payload.warnings.filter((item): item is string => typeof item === 'string') : [])
    setSelected(payload?.issue && typeof payload.issue === 'object' ? payload.issue : issue)
    if (payload?.capabilities && typeof payload.capabilities === 'object') setCapabilities(payload.capabilities)
  }
  const selectedReferences = selected?.references && typeof selected.references === 'object' ? selected.references : {}
  const selectedExtensions = selected?.extensions && typeof selected.extensions === 'object' ? selected.extensions as Record<string, unknown> : {}
  const extensionCoverage = selectedExtensions.coverage && typeof selectedExtensions.coverage === 'object' ? selectedExtensions.coverage as Record<string, unknown> : {}
  const capability = (key: string): string => {
    const read = capabilities?.read && typeof capabilities.read === 'object' ? capabilities.read as Record<string, unknown> : {}
    const write = capabilities?.write && typeof capabilities.write === 'object' ? capabilities.write as Record<string, unknown> : {}
    const writeKey = key === 'parent' ? 'parentChildren' : key === 'links' ? 'issueLinks' : key
    return coverageLabel(extensionCoverage[key]) ?? coverageLabel({ read: read[writeKey], write: write[writeKey], status: read[writeKey] === true ? 'complete' : 'unsupported' }) ?? '未知'
  }
  const localAvailable = Boolean(snapshot)
  const transportText = text(capabilities?.transport, coverageLabel(capabilities?.transport) ?? '传输状态暂未提供')
  const receiver = capabilities?.receiver && typeof capabilities.receiver === 'object' ? capabilities.receiver as Record<string, unknown> : {}
  const receiverText = text(receiver.readiness ?? receiver.state ?? receiver.status, 'receiver 状态暂未提供')
  const receiverMeta = [receiver.lastVerifiedAt, receiver.lastEventAt, receiver.lastFailureAt].filter((item): item is string => typeof item === 'string' && item.length > 0)
  if (!available) return <EmptyState title="Jira 只读浏览暂不可用" description="当前版本没有连接级浏览接口。打开本机项目后仍可使用已有 Jira 查询与同步。" />
  if (!connections.length) return <EmptyState title="尚未配置 Jira 连接" description="在外部应用集成中添加并验证 Jira 实例后即可浏览项目。" />
  return <div className="jira-page jira-browse-page flex h-full min-h-0 min-w-0 flex-col">
    <div className="jira-browse-toolbar">
      <div className="jira-browse-heading"><Link2 size={15} aria-hidden="true" /><div><h1 className="my-item-title">Jira 浏览</h1><p className="my-item-description">只读查询不需要打开本机项目</p></div></div>
      <label className="jira-toolbar-field"><span className="sr-only">Jira 连接</span><Select value={connectionId} onChange={setConnectionId} ariaLabel="Jira 连接" options={connections.map((item) => ({ value: item.id, label: item.name }))} /></label>
      <Button type="button" size="sm" variant="ghost" onClick={() => void loadConnections()} aria-label="刷新 Jira 连接"><RefreshCw size={13} />刷新</Button>
    </div>
    <div className="jira-browse-status" aria-label="Jira 连接与传输状态">
      <span className="my-chip border border-my-line">{connection?.baseUrl ? connection.baseUrl.replace(/^https?:\/\//, '') : 'Jira 实例'}</span>
      <span className={`jira-status-pill jira-status-pill-${connection?.check === 'authenticated' ? 'authenticated' : connection?.enabled === false ? 'disabled' : 'unverified'}`}>{connection?.enabled === false ? '已停用' : connection?.check === 'authenticated' ? '已验证' : '待验证'}</span>
      <span className="jira-transport-badge"><span className="jira-transport-dot" aria-hidden="true" />{transportText}</span>
      <span className="my-chip border border-my-line">receiver · {receiverText}</span>
      {receiverMeta.length > 0 && <span className="text-my-xs text-my-tertiary">{receiverMeta.join(' · ')}</span>}
      <span className="text-my-xs text-my-tertiary">{capabilityError ?? 'receiver / polling 状态按连接能力返回'}</span>
    </div>
    <div className="jira-browse-layout min-h-0 flex-1">
      <section className="jira-browse-list my-scrollbar" aria-label="Jira 项目与 Issue">
        <div className="jira-project-picker"><label className="block space-y-1"><span className="my-item-title">项目</span><Select value={projectId} onChange={setProjectId} ariaLabel="Jira 项目" options={projects.map((project) => ({ value: project.id, label: `${project.key} · ${project.name}` }))} /></label><div className="relative"><Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-my-tertiary" /><input className="my-input w-full pl-7" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void search() }} placeholder="JQL 或关键词" aria-label="Jira 查询" /></div><Button size="sm" variant="primary" disabled={loading || !projectId} onClick={() => void search()}><RefreshCw size={12} className={loading ? 'animate-spin' : ''} />{loading ? '查询中…' : '查询'}</Button></div>
        <div className="jira-browse-result-meta">{issues.length} 条{total === null ? '' : ` / 共 ${total} 条`}</div>
        {warnings.length > 0 && <div className="jira-browse-warnings" role="status">{warnings.map((warning) => <span key={warning}>{warning}</span>)}</div>}
        {error && <div role="alert" className="jira-inline-alert"><CircleAlert size={14} />{error}<Button size="sm" variant="outline" onClick={() => void search()}>重试</Button></div>}
        {!loading && !issues.length && !error && <EmptyState title="没有匹配的 Jira Issue" description="选择项目或调整查询条件后重试。" />}
        <div className="space-y-2">{issues.map((issue) => <button key={issue.key} type="button" className={`jira-browse-issue ${selected?.key === issue.key ? 'is-selected' : ''}`} onClick={() => void openIssue(issue)}><span className="my-chip shrink-0 bg-my-label-indigo font-mono text-my-label-indigo-text">{issue.key}</span><span className="min-w-0 flex-1 text-left"><span className="my-item-title block truncate">{text(issue.fields?.title, issue.summary)}</span><span className="my-item-description block truncate">{text(issue.fields?.status, issue.status)} · {text(issue.fields?.assignee, issue.assignee)}</span></span><ChevronRight size={14} className="shrink-0 text-my-tertiary" /></button>)}</div>
        {nextCursor && <Button size="sm" variant="outline" onClick={() => void search(nextCursor)} disabled={loading}>加载下一页</Button>}
      </section>
      {selected && <aside className="jira-detail-drawer" aria-label={`${selected.key} Issue 详情`}><div className="jira-detail-header"><div className="min-w-0"><p className="my-item-title">{selected.key}</p><p className="my-item-description truncate">{text(selected.fields?.title, selected.summary)}</p></div><Button size="sm" variant="ghost" onClick={() => setSelected(null)} aria-label="关闭 Issue 详情"><X size={15} /></Button></div><div className="jira-detail-body my-scrollbar"><dl className="jira-detail-facts"><dt>状态</dt><dd>{text(selected.fields?.status, selected.status)}</dd><dt>类型</dt><dd>{text(selected.fields?.type, selected.issueType)}</dd><dt>优先级</dt><dd>{text(selected.fields?.priority, selected.priority)}</dd><dt>负责人</dt><dd>{text(selected.fields?.assignee, selected.assignee)}</dd><dt>覆盖度</dt><dd>{text((selected.coverage as Record<string, unknown> | undefined)?.summary, '按字段返回')}</dd></dl><JiraObjectSection title="附件" value={selectedExtensions.attachments ?? selectedReferences.attachments} capability={capability('attachments')} /><JiraObjectSection title="Epic" value={selectedExtensions.epic ?? selectedReferences.epic ?? selectedReferences.epicLink} capability={capability('epic')} /><JiraObjectSection title="父子关系" value={{ parent: selectedExtensions.parent ?? selectedReferences.parentId, children: selectedExtensions.children ?? selectedReferences.children }} capability={capability('parent')} /><JiraObjectSection title="Issue Link" value={selectedExtensions.links ?? selectedReferences.links ?? selectedReferences.issueLinks} capability={capability('links')} /><JiraObjectSection title="Sprint" value={selectedExtensions.sprints ?? selectedReferences.sprint ?? selectedReferences.sprints} capability={capability('sprints')} /><JiraObjectSection title="Versions" value={selectedExtensions.versions ?? selectedReferences.versions ?? selected.fixVersionDetails ?? selected.fixVersions} capability={capability('versions')} /><JiraObjectSection title="Custom fields" value={selectedExtensions.customFields ?? selectedReferences.custom ?? selected.fields} capability={capability('customFields')} /><div className="jira-detail-actions"><Button size="sm" variant="outline" onClick={() => void api.openExternal(selected.url)}><ExternalLink size={12} />在 Jira 打开</Button>{localAvailable ? <Button size="sm" variant="soft" disabled={!snapshot}><FolderPlus size={12} />创建或关联本地任务</Button> : <span className="my-item-description">打开本机项目后可创建或关联本地任务</span>}</div></div></aside>}
    </div>
  </div>
}

function JiraObjectSection({ title, value, capability }: { title: string; value: unknown; capability: unknown }): JSX.Element {
  const present = value !== undefined && value !== null && (!(Array.isArray(value)) || value.length > 0)
  const status = statusLabel(capability)
  return <section className="jira-object-section"><div className="jira-object-heading"><h2>{title}</h2><span className={`jira-object-status jira-object-status-${status === '可写' ? 'write' : status === '只读' ? 'read' : 'unknown'}`}>{status}</span></div>{present ? <pre className="jira-object-value">{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</pre> : <p className="my-item-description">{status === '不支持' ? '当前 Jira 能力不支持' : '暂无返回数据，不能据此判断为空'}</p>}</section>
}

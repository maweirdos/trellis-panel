import { z } from 'zod'
import { JiraWorkspaceError } from '@main/services/integrations/jira-workspace/types'
import { jiraConfig } from '@main/services/integrations/legacy'
import { jiraOptions } from '@main/services/integrations/providers/jira-auth'
import { extractJiraActor, extractJiraUserId, extractJiraUserIdentifier, isJiraCloudUrl } from '@main/services/integrations/providers/jira-identity'
import { recordOf, rowsOf, textOf } from '@main/services/integrations/transport'
import type { ResolvedConnection } from '@main/services/integrations/types'
import { jiraV2Assignable, jiraV2Comments, jiraV2Fields, jiraV2Issue, jiraV2Myself, jiraV2Permissions, jiraV2Priorities, jiraV2Projects, jiraV2ProjectStatuses, jiraV2SearchPage, jiraV2ServerInfo, type JiraFetchOptions } from '@main/services/jira'
import { JIRA_LIMITS, jiraIssueSchema, jiraMetadataSchema, jiraNumericIdSchema, jiraCapabilitiesSchema, type JiraIssueRecord, type JiraData, type JiraCapabilities } from '@shared/jira-integration'
import type { JiraConfig } from '@shared/types'

const pageSchema = z.object({ startAt: z.number().int().nonnegative(), total: z.number().int().nonnegative().optional(), issues: z.array(z.unknown()).max(50) })
function date(value: unknown): number | null { const ms = typeof value === 'string' ? Date.parse(value) : NaN; return Number.isFinite(ms) && ms >= 0 ? ms : null }
function identity(value: unknown, instanceId: string): { instanceId: string; issueId: string; key: string | null } | null {
  const item = recordOf(value); const issueId = textOf(item.id)
  return /^[1-9]\d{0,14}$/.test(issueId) ? { instanceId, issueId, key: textOf(item.key) || null } : null
}
function epicIdentity(fields: Record<string, unknown>, instanceId: string): { instanceId: string; issueId: string; key: string | null } | null {
  for (const [name, value] of Object.entries(fields)) {
    if (!/epic/i.test(name)) continue
    const resolved = identity(value, instanceId)
    if (resolved) return resolved
  }
  return null
}
function epicKey(fields: Record<string, unknown>): string | null {
  for (const [name, value] of Object.entries(fields)) {
    if (!/epic/i.test(name) && !/^customfield_\d+$/.test(name)) continue
    if (typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(value)) return value
    const text = textOf(recordOf(value).key)
    if (/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(text)) return text
  }
  for (const entry of Array.isArray(fields.customFields) ? fields.customFields : []) {
    const value = recordOf(entry).value
    const candidate = typeof value === 'string' ? value : textOf(recordOf(value).key)
    if (/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(candidate)) return candidate
  }
  return null
}
type JiraLinkRow = { id: string; type: string; direction: 'inward' | 'outward'; target: { instanceId: string; issueId: string; key: string | null }; coverage: { status: 'complete'; read: true; write: 'unknown'; reason: null } }
function issueLinks(fields: Record<string, unknown>, instanceId: string): JiraLinkRow[] {
  return rowsOf(fields.issuelinks ?? []).slice(0, 100).flatMap<JiraLinkRow>((raw): JiraLinkRow[] => {
    const item = recordOf(raw); const linkType = recordOf(item.type); const linkId = textOf(item.id)
    const inward = identity(item.inwardIssue, instanceId); const outward = identity(item.outwardIssue, instanceId)
    if (inward && linkId) return [{ id: linkId, type: textOf(linkType.inward) || textOf(linkType.name) || 'inward', direction: 'inward' as const, target: inward, coverage: { status: 'complete' as const, read: true as const, write: 'unknown' as const, reason: null } }]
    if (outward && linkId) return [{ id: linkId, type: textOf(linkType.outward) || textOf(linkType.name) || 'outward', direction: 'outward' as const, target: outward, coverage: { status: 'complete' as const, read: true as const, write: 'unknown' as const, reason: null } }]
    return []
  })
}
function sprintRows(fields: Record<string, unknown>): Array<{ id: string; boardId: string | null; name: string; state: string | null; startAt: number | null; endAt: number | null; completeAt: number | null; coverage: { status: 'complete'; read: true; write: 'unsupported'; reason: string } }> {
  const rawRows: unknown[] = Array.isArray(fields.sprint) ? fields.sprint : []
  return rawRows.slice(0, 100).flatMap((raw) => {
    const item = recordOf(raw); const text = typeof raw === 'string' ? raw : ''; const id = textOf(item.id) || text.match(/id=(\d+)/)?.[1] || ''
    const name = textOf(item.name) || text.match(/name=([^,\]]+)/)?.[1] || ''
    if (!id || !name) return []
    return [{ id, boardId: textOf(item.boardId) || null, name: name.slice(0, 256), state: textOf(item.state) || null, startAt: date(item.startDate), endAt: date(item.endDate), completeAt: date(item.completeDate), coverage: { status: 'complete' as const, read: true as const, write: 'unsupported' as const, reason: 'Sprint 写回需要 Jira Software Agile 权限。' } }]
  })
}
function bounded(value: unknown, max: number, warnings: string[], label: string): string {
  const text = textOf(value)
  if (text.length > max) warnings.push(`${label} exceeds the supported limit; a bounded source sample was retained.`)
  return text.slice(0, max)
}
export function normalizeIssue(raw: unknown, instanceId: string, baseUrl: string): JiraIssueRecord {
  const issue = recordOf(raw); const fields = recordOf(issue.fields); const warnings: string[] = []
  const comment = recordOf(fields.comment); const rawComments = rowsOf(comment.comments ?? [])
  const histories = recordOf(issue.changelog)
  const custom: Record<string, unknown> = {}
  const customFields = Object.entries(fields).filter(([key]) => /^customfield_\d+$/.test(key))
  if (customFields.length > 50) warnings.push('More than 50 custom fields exist; retained references are explicitly partial.')
  if (Array.isArray(fields.attachment) && fields.attachment.length > 100) warnings.push('Attachment references exceed 100; use the source issue for full coverage.')
  for (const [key, value] of customFields.slice(0, 50)) {
    const text = JSON.stringify(value)
    if (text && text.length <= 4000) custom[key] = value
    else warnings.push(`${key} was too large to retain; use the source issue.`)
  }
  const comments = rawComments.slice(0, 100).map((item) => ({ id: textOf(item.id), body: bounded(item.body, 16000, warnings, 'Comment'), author: extractJiraUserIdentifier(item.author) || textOf(recordOf(item.author).displayName), updatedAt: date(item.updated) }))
  const description = fields.description === null || fields.description === undefined ? null : typeof fields.description === 'string' ? bounded(fields.description, JIRA_LIMITS.recordBytes, warnings, 'Description') : null
  if (fields.description !== null && fields.description !== undefined && typeof fields.description !== 'string') warnings.push('Description is not Server 8.1 text; preserved through the source link only.')
  const history = Array.isArray(histories.histories) ? histories.histories.slice(0, 100) : []
  const historyComplete = typeof histories.total === 'number' && histories.total === history.length && Number(histories.startAt ?? 0) === 0
  const attachmentRows = rowsOf(fields.attachment ?? []).slice(0, 100)
  const parent = identity(fields.parent, instanceId)
  const children = rowsOf(fields.subtasks ?? []).slice(0, 100).flatMap((item) => { const child = identity(item, instanceId); return child ? [child] : [] })
  const links = issueLinks(fields, instanceId)
  const epic = epicIdentity(fields, instanceId)
  const sprints = sprintRows(fields)
  const customEntries = customFields.slice(0, 100).map(([fieldId, value]) => { const retained = custom[fieldId]; return { fieldId, schemaFingerprint: null, valueType: Array.isArray(value) ? 'array' : typeof value === 'number' ? 'number' : typeof value === 'string' ? 'string' : 'unknown', value: retained ?? null, coverage: { status: retained === undefined ? 'partial' as const : 'complete' as const, read: true, write: 'unknown' as const, reason: retained === undefined ? '字段值超过 evidence 限制，仅保留 field ID。' : null } } })
  const attachmentDetails = attachmentRows.map((item) => ({ id: textOf(item.id), name: textOf(item.filename).slice(0, 512), mediaType: textOf(item.mimeType) || null, size: typeof item.size === 'number' ? item.size : null, urlFingerprint: null, state: typeof item.content === 'string' ? 'downloadable' : 'read-only' as const }))
  const versionDetails = rowsOf(fields.fixVersions ?? []).slice(0, 100).map((item) => ({ id: textOf(item.id), name: textOf(item.name), released: typeof item.released === 'boolean' ? item.released : null, archived: typeof item.archived === 'boolean' ? item.archived : null }))
  const extensionFields = { attachments: attachmentDetails, epic, parent, children, links, versions: versionDetails, sprints, customFields: customEntries }
  return jiraIssueSchema.parse({
    instanceId, issueId: textOf(issue.id), key: textOf(issue.key), projectId: textOf(recordOf(fields.project).id),
    url: `${baseUrl.replace(/\/+$/, '')}/browse/${encodeURIComponent(textOf(issue.key))}`, updatedAt: date(fields.updated),
    fields: { title: textOf(fields.summary), description, priority: textOf(recordOf(fields.priority).id), status: textOf(recordOf(fields.status).id), assignee: extractJiraUserIdentifier(fields.assignee), labels: rowsOrStrings(fields.labels), type: textOf(recordOf(fields.issuetype).id), comments, ...extensionFields },
    references: { parentId: fields.parent ? textOf(recordOf(fields.parent).id) : null, attachments: attachmentRows.map((item) => ({ id: textOf(item.id), name: textOf(item.filename).slice(0, 512) })), custom },
    extensions: { ...extensionFields, coverage: { attachments: { status: attachmentRows.length < 100 ? 'complete' : 'partial', read: true, write: 'unknown', reason: null }, epic: { status: epic ? 'complete' : 'partial', read: Boolean(epic), write: 'unknown', reason: epic ? null : 'Epic Link field was not returned by Jira.' }, parent: { status: parent ? 'complete' : fields.parent ? 'partial' : 'unknown', read: Boolean(parent), write: 'unknown', reason: parent ? null : 'Parent relationship was not returned by Jira.' }, links: { status: links.length || fields.issuelinks === undefined ? 'complete' : 'partial', read: fields.issuelinks !== undefined, write: 'unknown', reason: fields.issuelinks === undefined ? 'Issue links were not returned by Jira.' : null }, versions: { status: 'complete', read: true, write: 'unknown', reason: null }, sprints: { status: sprints.length || fields.sprint === undefined ? 'complete' : 'partial', read: fields.sprint !== undefined, write: 'unsupported', reason: fields.sprint === undefined ? 'Sprint field was not returned by Jira.' : 'Sprint 写回需要 Jira Software Agile 权限。' }, customFields: { status: customFields.length <= 50 ? 'complete' : 'partial', read: customFields.length > 0, write: 'unknown', reason: customFields.length ? null : 'No custom fields returned.' } }, truncated: attachmentRows.length >= 100 || customFields.length > 100 },
    coverage: { commentsComplete: typeof comment.total === 'number' && comment.total === comments.length && Number(comment.startAt ?? 0) === 0, historyComplete, history, warnings: warnings.slice(0, 30) }
  })
}
function rowsOrStrings(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new JiraWorkspaceError('E_UPSTREAM', 'Jira labels are malformed or unavailable.')
  return value.map(String).sort()
}
export class JiraRemote {
  readonly cfg: JiraConfig
  readonly options: JiraFetchOptions
  constructor(readonly connection: ResolvedConnection, signal?: AbortSignal) {
    if (connection.public.providerId !== 'jira' || !connection.public.enabled || !(connection.public.config.authMethod === 'oauth2' ? connection.secrets.oauthTokens : connection.public.config.authMethod === 'token' ? connection.secrets.token : connection.secrets.password)) throw new JiraWorkspaceError('E_DENIED', 'An enabled Jira connection with protected credentials is required.')
    this.cfg = jiraConfig(connection)
    let base: URL
    try { base = new URL(this.cfg.baseUrl) } catch { throw new JiraWorkspaceError('E_INVALID_ARG', 'Configured Jira instance URL is invalid.') }
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new JiraWorkspaceError('E_DENIED', 'Jira instance URL must not contain embedded credentials or request parameters.')
    this.options = jiraOptions(connection, signal)
  }
  async issue(issueId: string, includeHistory = false): Promise<JiraIssueRecord> {
    jiraNumericIdSchema.parse(issueId)
    const issue = normalizeIssue(await jiraV2Issue(this.cfg, issueId, includeHistory, this.options), this.connection.instanceId, this.cfg.baseUrl)
    if (issue.issueId !== issueId) throw new JiraWorkspaceError('E_CONFLICT', 'Jira numeric issue identity changed across the read.')
    if (!issue.extensions.epic) {
      const key = epicKey(issue.fields)
      if (key) {
        try {
          const epic = normalizeIssue(await jiraV2Issue(this.cfg, key, false, this.options), this.connection.instanceId, this.cfg.baseUrl)
          issue.extensions.epic = { instanceId: epic.instanceId, issueId: epic.issueId, key: epic.key }
          issue.fields.epic = issue.extensions.epic
          issue.extensions.coverage.epic = { status: 'complete', read: true, write: 'unknown', reason: null }
        } catch { issue.coverage.warnings.push('Epic Link key was returned, but the Epic identity could not be resolved.') }
      }
    }
    if (!issue.coverage.commentsComplete) {
      const comments: JiraIssueRecord['fields']['comments'] = []
      let startAt = 0; let complete = false
      for (let page = 0; page < 2; page++) {
        const raw = recordOf(await jiraV2Comments(this.cfg, issueId, startAt, this.options))
        const items = rowsOf(raw.comments)
        if (raw.startAt !== startAt || items.length > 50) throw new JiraWorkspaceError('E_UPSTREAM', 'Jira comment pagination is inconsistent.')
        for (const item of items) comments.push({ id: textOf(item.id), body: bounded(item.body, 16000, issue.coverage.warnings, 'Comment'), author: extractJiraUserIdentifier(item.author) || textOf(recordOf(item.author).displayName), updatedAt: date(item.updated) })
        startAt += items.length
        if (typeof raw.total === 'number' && startAt >= raw.total) { complete = true; break }
        if (!items.length) break
      }
      issue.fields.comments = comments; issue.coverage.commentsComplete = complete
    }
    if (includeHistory && !issue.coverage.historyComplete) issue.coverage.warnings.push('Server 8.1 changelog expansion is partial; no complete-history claim is made.')
    issue.coverage.warnings = issue.coverage.warnings.slice(0, 30)
    return jiraIssueSchema.parse(issue)
  }
  async capabilities(): Promise<JiraCapabilities> {
    const deployment = isJiraCloudUrl(this.connection.public.config.baseUrl) ? 'cloud' : 'server'
    const capabilities = { instanceId: this.connection.instanceId, deployment, version: 'rest-v2', read: { projects: true, issues: true, comments: true, attachments: true, epic: true, parentChildren: true, issueLinks: true, versions: true, sprints: true, customFields: true }, write: { attachments: 'unknown', epic: 'unknown', parentChildren: 'unknown', issueLinks: 'unknown', sprints: 'unsupported', customFields: 'unknown' }, receiver: { register: false, verify: false, reason: 'Webhook receiver is supplied by the native daemon and has not been verified for this connection.' }, unsupportedReasons: { sprints: 'Sprint 写回需要 Jira Software Agile API 和 board permission.', receiver: 'No provider callback adapter is installed.' } } as const
    return jiraCapabilitiesSchema.parse(capabilities)
  }
  async search(jql: string, maxItems: number, startAt = 0): Promise<{ items: JiraIssueRecord[]; total: number | null; complete: boolean }> {
    const items: JiraIssueRecord[] = []; const seen = new Set<string>(); let offset = Math.max(0, Math.floor(startAt)); let total: number | null = null; let stable = true
    while (items.length < maxItems) {
      const page = pageSchema.parse(await jiraV2SearchPage(this.cfg, { jql, startAt: offset, maxResults: Math.min(JIRA_LIMITS.pageSize, maxItems - items.length) }, this.options))
      if (page.startAt !== offset) throw new JiraWorkspaceError('E_UPSTREAM', 'Jira did not return the requested page offset.')
      if (total !== null && total !== page.total) stable = false
      total = page.total ?? null
      for (const raw of page.issues) {
        const issue = normalizeIssue(raw, this.connection.instanceId, this.cfg.baseUrl)
        if (seen.has(issue.issueId)) { stable = false; continue }
        seen.add(issue.issueId); items.push(issue)
      }
      offset += page.issues.length
      if (!page.issues.length || total !== null && offset >= total) break
    }
    return { items, total, complete: stable && total !== null && offset >= total }
  }
  async page(jql: string, afterId: string | null): Promise<{ items: JiraIssueRecord[]; total: number | null; complete: boolean }> {
    const filter = jql.replace(/\s+ORDER\s+BY\s+id\s+ASC\s*$/i, '')
    if (/\bORDER\s+BY\b/i.test(filter)) throw new JiraWorkspaceError('E_INVALID_ARG', 'Retained import query has unsupported ordering.')
    const page = pageSchema.parse(await jiraV2SearchPage(this.cfg, { jql: `${filter}${afterId ? ` AND id > ${afterId}` : ''} ORDER BY id ASC`, startAt: 0, maxResults: JIRA_LIMITS.pageSize }, this.options))
    const items = page.issues.map((item) => normalizeIssue(item, this.connection.instanceId, this.cfg.baseUrl))
    if (page.startAt !== 0 || items.some((item, index) => afterId && Number(item.issueId) <= Number(afterId) || index > 0 && Number(item.issueId) <= Number(items[index - 1].issueId))) throw new JiraWorkspaceError('E_UPSTREAM', 'Jira did not return a monotonic numeric-ID page.')
    return { items, total: page.total ?? null, complete: typeof page.total === 'number' && items.length === page.total }
  }
  async permissions(projectId: string, issueId?: string): Promise<Record<string, boolean>> {
    const raw = recordOf(await jiraV2Permissions(this.cfg, { projectId, issueId }, this.options)); const permissions = recordOf(raw.permissions)
    if (!Object.keys(permissions).length) throw new JiraWorkspaceError('E_UPSTREAM', 'Jira permissions were not returned.')
    return Object.fromEntries(Object.entries(permissions).map(([key, value]) => {
      const permission = recordOf(value)
      if (typeof permission.havePermission !== 'boolean') throw new JiraWorkspaceError('E_UPSTREAM', 'Jira permission result is malformed.')
      return [key, permission.havePermission]
    }))
  }
  async discover(projectId: string, query: string): Promise<JiraData<'discover'>> {
    const actor = extractJiraActor(await jiraV2Myself(this.cfg, this.options))
    if (!actor) throw new JiraWorkspaceError('E_DENIED', 'Jira did not return an active authenticated account.')
    const projects = rowsOf(await jiraV2Projects(this.cfg, this.options))
    if (!projects.some((project) => textOf(project.id) === projectId)) throw new JiraWorkspaceError('E_DENIED', 'The configured Jira project is not visible to this account.')
    const fields = rowsOf(await jiraV2Fields(this.cfg, this.options))
    const statuses = rowsOf(await jiraV2ProjectStatuses(this.cfg, projectId, this.options))
    const members = rowsOf(await jiraV2Assignable(this.cfg, projectId, query, this.options))
    const permissions = await this.permissions(projectId)
    const priorities = rowsOf(await jiraV2Priorities(this.cfg, this.options)).map((priority) => ({ id: textOf(priority.id), name: textOf(priority.name) }))
    const server = recordOf(await jiraV2ServerInfo(this.cfg, this.options))
    const allStatuses = new Map<string, { id: string; name: string }>()
    for (const type of statuses) for (const status of rowsOf(type.statuses)) allStatuses.set(textOf(status.id), { id: textOf(status.id), name: textOf(status.name) })
    return jiraMetadataSchema.parse({ instanceId: this.connection.instanceId, authenticatedUser: { id: actor.id, name: actor.name.slice(0, 200), displayName: actor.displayName.slice(0, 256) }, version: textOf(server.version), deployment: textOf(server.deploymentType), projects: projects.map((project) => ({ id: textOf(project.id), key: textOf(project.key), name: textOf(project.name) })), fields: fields.map((field) => ({ id: textOf(field.id), name: textOf(field.name), custom: field.custom === true })), statuses: [...allStatuses.values()], issueTypes: statuses.map((type) => ({ id: textOf(type.id), name: textOf(type.name) })), priorities, members: members.map((member) => { const memberId = extractJiraUserId(member); const memberName = extractJiraUserIdentifier(member); return { id: memberId, name: memberName.slice(0, 200), displayName: (textOf(member.displayName) || memberName).slice(0, 256) } }).filter((member) => Boolean(member.id)), membersHasMore: members.length === 50, permissions, warnings: ['Project permission is not proof that every issue/screen is editable.', 'Scheduled polling is available; webhook readiness requires a separately verified reachable receiver.'] })
  }
}

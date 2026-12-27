import {
  buildExternalWorkSignals,
  cleanMarkupToText,
  extractExternalDocReferences,
  synthesizeWorkItemBrief
} from '@main/services/integrations/external-work/enrich'
import {
  EXTERNAL_WORK_LIMITS,
  type ExternalWorkAction,
  type ExternalWorkAttachment,
  type ExternalWorkComment,
  type ExternalWorkItem,
  type ExternalWorkItemDetail,
  type ExternalWorkItemKind,
  type ExternalWorkPriority,
  type ExternalWorkStatusCategory
} from '@shared/external-work'

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function rowsOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(recordOf) : []
}
function textOf(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}
function parseJiraIsoMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) && ms >= 0 ? ms : null
}

const IMAGE_MIME_SET = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp'])
const IMAGE_EXT_REGEX = /\.(?:png|jpe?g|gif|webp)$/i

export const JIRA_PRESETS = [
  { id: 'mine_open', label: '我的待办', description: '分配给我且尚未解决的工单' },
  { id: 'mine_all', label: '分配给我', description: '分配给我的全部工单（含已完成）' },
  { id: 'reported', label: '我创建的', description: '由我提交或发起的工单' },
  { id: 'recent', label: '近期活跃', description: '近 14 天内有更新的项目工单' }
] as const

export function mapJiraStatusCategory(categoryKey: string, statusName: string): ExternalWorkStatusCategory {
  const lowerName = statusName.trim().toLowerCase()
  const lowerCat = categoryKey.trim().toLowerCase()
  if (/取消|作废|拒绝|废弃|cancel|won't|wontfix|reject/.test(lowerName)) return 'cancelled'
  if (/测试|验收|评审|审核|待发布|review|qa|verify|test/.test(lowerName)) return 'review'
  if (lowerCat === 'done' || /完成|关闭|已解决|done|closed|resolved/.test(lowerName)) return 'done'
  if (lowerCat === 'indeterminate' || /开发|进行|处理|修复|progress|doing|dev/.test(lowerName)) return 'in_progress'
  if (/待规划|需求池|backlog/.test(lowerName)) return 'backlog'
  return 'todo'
}

export function mapJiraPriority(name: string): ExternalWorkPriority {
  const lower = name.trim().toLowerCase()
  if (!lower) return 'none'
  if (/highest|blocker|p0|紧急|致命|特急/.test(lower)) return 'urgent'
  if (/high|critical|major|p1|高|重要/.test(lower)) return 'high'
  if (/medium|normal|p2|中|一般/.test(lower)) return 'medium'
  if (/low|lowest|minor|trivial|p3|低/.test(lower)) return 'low'
  return 'medium'
}

export function mapJiraItemKind(typeName: string): ExternalWorkItemKind {
  const lower = typeName.trim().toLowerCase()
  if (/bug|缺陷|故障|问题/.test(lower)) return 'bug'
  if (/story|需求|故事|用户故事/.test(lower)) return 'story'
  if (/epic|史诗/.test(lower)) return 'epic'
  if (/sub-?task|子任务/.test(lower)) return 'subtask'
  if (/task|任务/.test(lower)) return 'task'
  return 'issue'
}

export function classifyActionSemantic(
  actionName: string,
  targetStatusName: string,
  targetCategory: ExternalWorkStatusCategory
): ExternalWorkAction['semantic'] {
  const combined = `${actionName} ${targetStatusName}`.toLowerCase()
  if (/重新打开|打回|退回|reopen/.test(combined)) return 'reopen'
  if (targetCategory === 'review' || /提测|待测试|送测|交付|完成开发|resolve|deliver|submit/.test(combined)) return 'deliver'
  if (targetCategory === 'done' || targetCategory === 'cancelled' || /关闭|完成|close|done/.test(combined)) return 'close'
  if (targetCategory === 'in_progress' || /开始|开工|开发中|处理中|start|begin/.test(combined)) return 'start'
  return 'custom'
}

function escapeJqlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function splitOrderBy(jql: string): { filter: string; orderBy: string } {
  const match = jql.match(/\s+(ORDER\s+BY\s+.+)$/i)
  if (!match || match.index === undefined) return { filter: jql.trim(), orderBy: '' }
  return { filter: jql.slice(0, match.index).trim(), orderBy: match[1].trim() }
}

/** 根据项目、预设、手写 JQL 与关键词安全组合最终查询语句。 */
export function buildJiraBrowseJql(input: {
  projectId?: string | null
  presetId?: string | null
  rawQuery?: string | null
  searchText?: string | null
  defaultJql?: string
}): string {
  const raw = input.rawQuery?.trim() ?? ''
  let baseJql = raw
  if (!baseJql) {
    switch (input.presetId) {
      case 'mine_all':
        baseJql = 'assignee = currentUser() ORDER BY updated DESC'
        break
      case 'reported':
        baseJql = 'reporter = currentUser() ORDER BY updated DESC'
        break
      case 'recent':
        baseJql = 'updated >= -14d ORDER BY updated DESC'
        break
      case 'mine_open':
      default:
        baseJql = input.defaultJql?.trim() || 'assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC'
        break
    }
  }
  const { filter, orderBy } = splitOrderBy(baseJql)
  const clauses: string[] = []
  if (filter) clauses.push(`(${filter})`)
  if (input.projectId && /^\d+$/.test(input.projectId)) {
    clauses.push(`project = ${input.projectId}`)
  }
  const keyword = input.searchText?.trim() ?? ''
  if (keyword) {
    const escaped = escapeJqlString(keyword)
    if (/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(keyword)) {
      clauses.push(`(key = "${escaped}" OR text ~ "${escaped}")`)
    } else {
      clauses.push(`(summary ~ "${escaped}" OR text ~ "${escaped}")`)
    }
  }
  const combinedFilter = clauses.join(' AND ')
  const finalOrder = orderBy || 'ORDER BY updated DESC'
  return combinedFilter ? `${combinedFilter} ${finalOrder}` : finalOrder
}

function extractSprintName(fields: Record<string, unknown>): string | null {
  const candidates: unknown[] = []
  if (fields.sprint !== undefined) candidates.push(fields.sprint)
  for (const [key, value] of Object.entries(fields)) {
    if (!/^customfield_\d+$/.test(key) || !Array.isArray(value)) continue
    for (const entry of value) {
      if (typeof entry === 'string' && entry.includes('com.atlassian.greenhopper.service.sprint.Sprint')) {
        candidates.push(entry)
      } else if (entry && typeof entry === 'object' && 'state' in entry && 'name' in entry) {
        candidates.push(entry)
      }
    }
  }
  for (const raw of candidates) {
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const name = parseSingleSprintName(item)
        if (name) return name
      }
    } else {
      const name = parseSingleSprintName(raw)
      if (name) return name
    }
  }
  return null
}

function parseSingleSprintName(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const matched = raw.match(/name=([^,\]]+)/)?.[1]?.trim()
    return matched ? matched.slice(0, 200) : null
  }
  const item = recordOf(raw)
  const name = textOf(item.name).trim()
  return name ? name.slice(0, 200) : null
}

function normalizeAttachments(rawList: unknown): ExternalWorkAttachment[] {
  if (!Array.isArray(rawList)) return []
  return rawList.slice(0, EXTERNAL_WORK_LIMITS.maxAttachments).flatMap((raw): ExternalWorkAttachment[] => {
    const item = recordOf(raw)
    const id = textOf(item.id)
    const filename = textOf(item.filename).slice(0, 512)
    if (!id || !filename) return []
    const mimeType = textOf(item.mimeType) || null
    const isImage = Boolean(
      (mimeType && IMAGE_MIME_SET.has(mimeType.toLowerCase())) || IMAGE_EXT_REGEX.test(filename)
    )
    const authorRecord = recordOf(item.author)
    return [{
      id,
      filename,
      mimeType,
      size: typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0 ? Math.floor(item.size) : null,
      isImage,
      createdAt: parseJiraIsoMs(item.created),
      author: textOf(authorRecord.displayName) || textOf(authorRecord.name) || textOf(authorRecord.accountId) || null,
      downloadable: typeof item.content === 'string' && item.content.length > 0
    }]
  })
}

export function normalizeJiraComments(rawList: unknown): ExternalWorkComment[] {
  if (!Array.isArray(rawList)) return []
  return rawList.slice(0, EXTERNAL_WORK_LIMITS.maxComments).flatMap((raw): ExternalWorkComment[] => {
    const item = recordOf(raw)
    const id = textOf(item.id)
    if (!id) return []
    const authorRecord = recordOf(item.author)
    const cleaned = cleanMarkupToText(textOf(item.body)).slice(0, EXTERNAL_WORK_LIMITS.maxCommentChars)
    return [{
      id,
      author: textOf(authorRecord.displayName) || textOf(authorRecord.name) || textOf(authorRecord.accountId) || '未知成员',
      authorKey: textOf(authorRecord.name) || textOf(authorRecord.key) || textOf(authorRecord.accountId) || null,
      body: cleaned,
      createdAt: parseJiraIsoMs(item.created),
      updatedAt: parseJiraIsoMs(item.updated)
    }]
  })
}

const NOISE_CUSTOM_FIELD_LABEL = /^(?:rank|等级|排序|开发|development|flagged|标记|epic\s*(?:color|status|link|name)|史诗(?:颜色|状态|链接|名称)|sprint|冲刺|迭代|story\s*points\s*internal|父级链接|parent\s*link)$/i
const LEXORANK_VALUE_REGEX = /^\d+\|[0-9a-z]+:?$/i
const JAVA_OBJECT_DUMP_REGEX = /(?:com\.atlassian\.|SummaryBean|SummaryItemBean|PullRequestOverallBean|\{[a-zA-Z0-9_]+=[a-zA-Z0-9_.]+@[0-9a-f]+|[a-z]+(?:\.[a-z0-9_]+){2,}\.[A-Z]\w*@[0-9a-f]+)/i
const EMPTY_PLACEHOLDER_VALUE = /^(?:无|暂无|未填写|none|null|undefined|n\/a|-|—|--|\{\}|\[\])$/i

function extractReadableCustomFields(
  fields: Record<string, unknown>,
  fieldNameMap: ReadonlyMap<string, string>
): Array<{ id: string; label: string; value: string }> {
  const output: Array<{ id: string; label: string; value: string }> = []
  for (const [key, raw] of Object.entries(fields)) {
    if (!/^customfield_\d+$/.test(key) || raw === null || raw === undefined) continue
    const label = (fieldNameMap.get(key) ?? key).trim()
    if (NOISE_CUSTOM_FIELD_LABEL.test(label)) continue
    const formatted = formatCustomFieldValue(raw).trim()
    if (!formatted) continue
    if (EMPTY_PLACEHOLDER_VALUE.test(formatted)) continue
    if (LEXORANK_VALUE_REGEX.test(formatted)) continue
    if (JAVA_OBJECT_DUMP_REGEX.test(formatted)) continue
    output.push({ id: key, label: label.slice(0, 80), value: formatted.slice(0, 240) })
    if (output.length >= 10) break
  }
  return output
}

function formatCustomFieldValue(raw: unknown): string {
  if (typeof raw === 'string') return cleanMarkupToText(raw)
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  if (Array.isArray(raw)) {
    return raw.map(formatCustomFieldValue).filter(Boolean).join('、')
  }
  if (raw && typeof raw === 'object') {
    const rec = recordOf(raw)
    const direct = textOf(rec.value) || textOf(rec.displayName) || textOf(rec.name) || textOf(rec.key)
    if (direct) return direct
  }
  return ''
}

function extractEpicKey(fields: Record<string, unknown>, fieldNameMap: ReadonlyMap<string, string>): string | null {
  for (const [key, value] of Object.entries(fields)) {
    const label = fieldNameMap.get(key) ?? key
    if (!/epic\s*link|史诗链接/i.test(label) && !/epic/i.test(key)) continue
    if (typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(value)) return value
    const nestedKey = textOf(recordOf(value).key)
    if (/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(nestedKey)) return nestedKey
  }
  return null
}

export function normalizeJiraWorkItem(
  raw: unknown,
  ctx: { connectionId: string; connectionRevision?: number; instanceId: string; baseUrl: string; fieldNames?: ReadonlyMap<string, string> }
): {
  item: ExternalWorkItem
  descriptionText: string
  comments: ExternalWorkComment[]
  attachments: ExternalWorkAttachment[]
  externalDocs: ReturnType<typeof extractExternalDocReferences>
  providerDetail: Record<string, unknown>
} | null {
  const issue = recordOf(raw)
  const remoteId = textOf(issue.id)
  const key = textOf(issue.key)
  if (!remoteId || !key) return null
  const fields = recordOf(issue.fields)
  const statusRec = recordOf(fields.status)
  const statusCatRec = recordOf(statusRec.statusCategory)
  const statusName = textOf(statusRec.name) || '待处理'
  const statusCategory = mapJiraStatusCategory(textOf(statusCatRec.key), statusName)
  const priorityRec = recordOf(fields.priority)
  const priorityName = textOf(priorityRec.name) || '中'
  const issueTypeRec = recordOf(fields.issuetype)
  const itemTypeName = textOf(issueTypeRec.name) || '任务'
  const assigneeRec = recordOf(fields.assignee)
  const reporterRec = recordOf(fields.reporter)
  const projectRec = recordOf(fields.project)
  const commentRec = recordOf(fields.comment)
  const comments = normalizeJiraComments(commentRec.comments)
  const commentTotal = typeof commentRec.total === 'number' && Number.isFinite(commentRec.total)
    ? Math.max(comments.length, Math.floor(commentRec.total))
    : comments.length
  const attachments = normalizeAttachments(fields.attachment)
  const descriptionText = cleanMarkupToText(typeof fields.description === 'string' ? fields.description : '')
    .slice(0, EXTERNAL_WORK_LIMITS.maxDescriptionChars)
  const externalDocs = extractExternalDocReferences(descriptionText, comments)
  const signals = buildExternalWorkSignals({ descriptionText, comments, attachments, externalDocs, statusCategory })
  const versionRows = rowsOf(fields.fixVersions)
  const fixVersionDetails = versionRows.flatMap(ver => {
    const name = textOf(ver.name).trim()
    const id = textOf(ver.id).trim()
    return name ? [{ name, ...(id && { id }), ...(ver.archived === true && { archived: true }) }] : []
  })
  const versions = fixVersionDetails.slice(0, 50).map(ver => ver.name)
  const labels = Array.isArray(fields.labels)
    ? fields.labels.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0).slice(0, 100)
    : []
  const components = rowsOf(Array.isArray(fields.components) ? fields.components : [])
    .map((comp) => textOf(comp.name).trim())
    .filter(Boolean)
    .slice(0, 50)
  const sprintName = extractSprintName(fields)
  const fieldNames = ctx.fieldNames ?? new Map<string, string>()
  const epicKey = extractEpicKey(fields, fieldNames)
  const base = ctx.baseUrl.replace(/\/+$/, '')

  const links = rowsOf(Array.isArray(fields.issuelinks) ? fields.issuelinks : []).slice(0, 30).flatMap((link) => {
    const typeRec = recordOf(link.type)
    const inward = recordOf(link.inwardIssue)
    const outward = recordOf(link.outwardIssue)
    if (textOf(inward.key)) {
      return [{
        id: textOf(link.id) || textOf(inward.key),
        relation: textOf(typeRec.inward) || textOf(typeRec.name) || '关联',
        key: textOf(inward.key),
        title: textOf(recordOf(inward.fields).summary) || textOf(inward.key)
      }]
    }
    if (textOf(outward.key)) {
      return [{
        id: textOf(link.id) || textOf(outward.key),
        relation: textOf(typeRec.outward) || textOf(typeRec.name) || '关联',
        key: textOf(outward.key),
        title: textOf(recordOf(outward.fields).summary) || textOf(outward.key)
      }]
    }
    return []
  })

  const parentRec = recordOf(fields.parent)
  const parent = textOf(parentRec.key)
    ? { key: textOf(parentRec.key), title: textOf(recordOf(parentRec.fields).summary) || textOf(parentRec.key) }
    : null
  const subtasks = rowsOf(Array.isArray(fields.subtasks) ? fields.subtasks : []).slice(0, 30).map((sub) => ({
    id: textOf(sub.id),
    key: textOf(sub.key),
    title: textOf(recordOf(sub.fields).summary) || textOf(sub.key),
    statusName: textOf(recordOf(recordOf(sub.fields).status).name) || ''
  })).filter((sub) => Boolean(sub.key))

  const customFields = extractReadableCustomFields(fields, fieldNames)

  const item: ExternalWorkItem = {
    ref: {
      providerId: 'jira',
      connectionId: ctx.connectionId,
      connectionRevision: ctx.connectionRevision,
      projectId: textOf(projectRec.id) || undefined,
      ...(Array.isArray(fields.fixVersions) && versionRows.length === fixVersionDetails.length && versionRows.length <= 50
        ? { fixVersionDetails, versionsCheckedAt: Date.now() } : {}),
      instanceId: ctx.instanceId,
      itemKind: mapJiraItemKind(itemTypeName),
      remoteId,
      displayKey: key,
      url: `${base}/browse/${encodeURIComponent(key)}`
    },
    title: (textOf(fields.summary) || '(无标题)').slice(0, 500),
    statusId: textOf(statusRec.id) || statusName,
    statusName: statusName.slice(0, 128),
    statusCategory,
    priority: mapJiraPriority(priorityName),
    priorityName: priorityName.slice(0, 128),
    itemTypeName: itemTypeName.slice(0, 128),
    assigneeName: (textOf(assigneeRec.displayName) || textOf(assigneeRec.name) || textOf(assigneeRec.accountId) || '未分配').slice(0, 200),
    reporterName: (textOf(reporterRec.displayName) || textOf(reporterRec.name) || textOf(reporterRec.accountId) || '未知').slice(0, 200),
    projectId: textOf(projectRec.id),
    projectKey: textOf(projectRec.key),
    projectName: textOf(projectRec.name) || textOf(projectRec.key),
    labels,
    versions,
    sprintName,
    updatedAt: parseJiraIsoMs(fields.updated),
    createdAt: parseJiraIsoMs(fields.created),
    descriptionExcerpt: descriptionText.replace(/\s+/g, ' ').slice(0, 240),
    commentCount: commentTotal,
    attachmentCount: attachments.length,
    imageAttachmentCount: attachments.filter((att) => att.isImage).length,
    externalDocCount: externalDocs.length,
    signals,
    providerMeta: {
      epicKey,
      components,
      linksCount: links.length,
      subtasksCount: subtasks.length
    }
  }

  return {
    item,
    descriptionText,
    comments,
    attachments,
    externalDocs,
    providerDetail: {
      epicKey,
      components,
      parent,
      subtasks,
      links,
      versions,
      sprintName,
      customFields,
      rawStatusCategory: textOf(statusCatRec.key) || null
    }
  }
}

export function normalizeJiraTransitions(raw: unknown): ExternalWorkAction[] {
  const data = recordOf(raw)
  const list = Array.isArray(data.transitions) ? data.transitions : []
  return list.slice(0, 50).flatMap((entry): ExternalWorkAction[] => {
    const item = recordOf(entry)
    const id = textOf(item.id)
    const name = textOf(item.name)
    if (!id || !name) return []
    const toRec = recordOf(item.to)
    const targetStatusName = textOf(toRec.name) || name
    const targetCatKey = textOf(recordOf(toRec.statusCategory).key)
    const targetCategory = mapJiraStatusCategory(targetCatKey, targetStatusName)
    const fieldsObj = recordOf(item.fields)
    const requiredFields: ExternalWorkAction['requiredFields'] = []
    let requiresComment = false
    for (const [fieldId, metaRaw] of Object.entries(fieldsObj)) {
      const meta = recordOf(metaRaw)
      if (fieldId === 'comment' && meta.required === true) {
        requiresComment = true
        continue
      }
      if (meta.required !== true) continue
      const allowed = Array.isArray(meta.allowedValues)
        ? meta.allowedValues.slice(0, 100).map((opt) => {
            const optRec = recordOf(opt)
            return {
              id: textOf(optRec.id) || textOf(optRec.value) || textOf(optRec.name),
              name: textOf(optRec.name) || textOf(optRec.value) || textOf(optRec.id)
            }
          }).filter((opt) => Boolean(opt.id))
        : undefined
      requiredFields.push({
        id: fieldId.slice(0, 128),
        name: (textOf(meta.name) || fieldId).slice(0, 200),
        required: true,
        fieldType: allowed && allowed.length > 0 ? 'select' : 'text',
        ...(allowed && allowed.length > 0 ? { options: allowed } : {})
      })
    }
    return [{
      id,
      name: name.slice(0, 160),
      targetStatusName: targetStatusName.slice(0, 160),
      targetCategory,
      semantic: classifyActionSemantic(name, targetStatusName, targetCategory),
      requiresComment,
      requiredFields: requiredFields.slice(0, 30)
    }]
  })
}

export function buildJiraDetail(input: {
  normalized: NonNullable<ReturnType<typeof normalizeJiraWorkItem>>
  actions: ExternalWorkAction[]
  warnings: string[]
}): ExternalWorkItemDetail {
  const { normalized, actions, warnings } = input
  const { brief, codeActivities } = synthesizeWorkItemBrief({
    title: normalized.item.title,
    descriptionText: normalized.descriptionText,
    comments: normalized.comments,
    attachments: normalized.attachments,
    externalDocs: normalized.externalDocs
  })
  return {
    item: normalized.item,
    descriptionText: normalized.descriptionText,
    comments: normalized.comments,
    attachments: normalized.attachments,
    externalDocs: normalized.externalDocs,
    codeActivities,
    brief,
    actions,
    providerDetail: normalized.providerDetail,
    warnings: warnings.slice(0, 30)
  }
}

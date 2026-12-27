import { z } from 'zod'
import { deliveryExpectationSchema } from './external-work/delivery'
import { providerIdSchema } from './integrations'
import { ipcFail, IpcErrorCode, type IpcFail } from './ipc-errors'
import { fixVersionDetailsSchema } from './task-launch-branches'

/**
 * 外部任务源通用契约（External Task Tracker Framework）。
 * 核心骨架不硬编码任何具体厂商，所有接入的任务源（Jira / 未来禅道 / GitLab Issues 等）
 * 均通过本文件的连接级（connection-level）协议提供浏览、详情、附件安全代理、流转与评论能力。
 */

export const EXTERNAL_WORK_VERSION = 1 as const

export const EXTERNAL_WORK_LIMITS = {
  pageSize: 50,
  maxProjects: 500,
  maxDescriptionChars: 64 * 1024,
  maxCommentChars: 16 * 1024,
  maxComments: 100,
  maxAttachments: 100,
  maxAttachmentPreviewBytes: 4 * 1024 * 1024
} as const

const idSchema = z.string().min(1).max(160)
const revisionSchema = z.number().int().positive().safe()
const timestampSchema = z.number().int().nonnegative().safe()

export const externalWorkStatusCategorySchema = z.enum([
  'backlog',
  'todo',
  'in_progress',
  'review',
  'done',
  'cancelled'
])
export type ExternalWorkStatusCategory = z.infer<typeof externalWorkStatusCategorySchema>

export const externalWorkPrioritySchema = z.enum(['urgent', 'high', 'medium', 'low', 'none'])
export type ExternalWorkPriority = z.infer<typeof externalWorkPrioritySchema>

export const externalWorkItemKindSchema = z.enum([
  'issue',
  'bug',
  'story',
  'task',
  'epic',
  'subtask',
  'unknown'
])
export type ExternalWorkItemKind = z.infer<typeof externalWorkItemKindSchema>

export const externalWorkScopeSchema = z.object({
  providerId: providerIdSchema,
  connectionId: idSchema,
  connectionRevision: revisionSchema,
  instanceId: z.string().min(1).max(256)
}).strict()
export type ExternalWorkScope = z.infer<typeof externalWorkScopeSchema>

export const externalWorkItemRefSchema = z.object({
  providerId: providerIdSchema,
  connectionId: idSchema,
  instanceId: z.string().min(1).max(256),
  itemKind: externalWorkItemKindSchema,
  connectionRevision: revisionSchema.optional(),
  projectId: idSchema.optional(),
  fixVersionDetails: fixVersionDetailsSchema.optional(),
  versionsCheckedAt: timestampSchema.optional(),
  remoteId: idSchema,
  displayKey: z.string().min(1).max(128),
  url: z.string().max(2048)
}).strict()
export type ExternalWorkItemRef = z.infer<typeof externalWorkItemRefSchema>

export const externalWorkSignalSchema = z.object({
  kind: z.enum(['external_doc', 'attachment_image', 'recent_comment', 'conflict_hint', 'linked_space', 'stale_warning', 'code_linked']),
  label: z.string().min(1).max(64),
  tone: z.enum(['neutral', 'info', 'warning', 'success', 'danger'])
}).strict()
export type ExternalWorkSignal = z.infer<typeof externalWorkSignalSchema>

export const externalCodeActivitySchema = z.object({
  id: idSchema,
  source: z.enum(['gitlab', 'github', 'gitee', 'generic']),
  kind: z.enum(['commit', 'mr', 'pr', 'branch']),
  author: z.string().max(200),
  repo: z.string().max(240),
  branch: z.string().max(200).nullable().optional(),
  refLabel: z.string().max(64),
  url: z.string().url().max(2048),
  message: z.string().max(400).nullable().optional(),
  summary: z.string().max(300),
  at: timestampSchema.nullable()
}).strict()
export type ExternalCodeActivity = z.infer<typeof externalCodeActivitySchema>

export const externalDocReferenceSchema = z.object({
  id: idSchema,
  provider: z.enum(['feishu', 'dingtalk', 'yuque', 'confluence', 'generic']),
  title: z.string().min(1).max(240),
  url: z.string().url().max(2048),
  source: z.enum(['description', 'comment']),
  sourceAuthor: z.string().max(200).nullable().optional(),
  sourceAt: timestampSchema.nullable().optional()
}).strict()
export type ExternalDocReference = z.infer<typeof externalDocReferenceSchema>

export const externalWorkAttachmentSchema = z.object({
  id: idSchema,
  filename: z.string().min(1).max(512),
  mimeType: z.string().max(256).nullable(),
  size: z.number().int().nonnegative().safe().nullable(),
  isImage: z.boolean(),
  createdAt: timestampSchema.nullable(),
  author: z.string().max(200).nullable(),
  downloadable: z.boolean()
}).strict()
export type ExternalWorkAttachment = z.infer<typeof externalWorkAttachmentSchema>

export const externalWorkCommentSchema = z.object({
  id: idSchema,
  author: z.string().max(200),
  authorKey: z.string().max(200).nullable(),
  body: z.string().max(EXTERNAL_WORK_LIMITS.maxCommentChars),
  createdAt: timestampSchema.nullable(),
  updatedAt: timestampSchema.nullable()
}).strict()
export type ExternalWorkComment = z.infer<typeof externalWorkCommentSchema>

export const externalWorkItemSchema = z.object({
  ref: externalWorkItemRefSchema,
  title: z.string().min(1).max(500),
  statusId: z.string().max(128),
  statusName: z.string().max(128),
  statusCategory: externalWorkStatusCategorySchema,
  priority: externalWorkPrioritySchema,
  priorityName: z.string().max(128),
  itemTypeName: z.string().max(128),
  assigneeName: z.string().max(200),
  reporterName: z.string().max(200),
  projectId: z.string().max(128),
  projectKey: z.string().max(128),
  projectName: z.string().max(256),
  labels: z.array(z.string().max(256)).max(100),
  versions: z.array(z.string().max(256)).max(50),
  sprintName: z.string().max(256).nullable(),
  updatedAt: timestampSchema.nullable(),
  createdAt: timestampSchema.nullable(),
  descriptionExcerpt: z.string().max(400),
  commentCount: z.number().int().nonnegative(),
  attachmentCount: z.number().int().nonnegative(),
  imageAttachmentCount: z.number().int().nonnegative(),
  externalDocCount: z.number().int().nonnegative(),
  signals: z.array(externalWorkSignalSchema).max(8),
  providerMeta: z.record(z.string(), z.unknown()).default({})
}).strict()
export type ExternalWorkItem = z.infer<typeof externalWorkItemSchema>

export const externalWorkBriefPointSchema = z.object({
  text: z.string().min(1).max(600),
  sourceLabel: z.string().min(1).max(64),
  sourceKind: z.enum(['description', 'comment', 'doc', 'attachment'])
}).strict()

export const externalWorkStructuredSectionSchema = z.object({
  kind: z.enum(['repro', 'actual', 'expected', 'context', 'note']),
  label: z.string().min(1).max(64),
  items: z.array(z.string().min(1).max(600)).min(1).max(8)
}).strict()
export type ExternalWorkStructuredSection = z.infer<typeof externalWorkStructuredSectionSchema>

export const externalWorkBriefSchema = z.object({
  summaryPoints: z.array(externalWorkBriefPointSchema).max(10),
  structuredSections: z.array(externalWorkStructuredSectionSchema).max(6).default([]),
  changeNotice: z.object({
    title: z.string().min(1).max(200),
    detail: z.string().min(1).max(600),
    author: z.string().max(200).nullable(),
    at: timestampSchema.nullable()
  }).strict().nullable(),
  checklist: z.array(z.object({
    id: idSchema,
    text: z.string().min(1).max(400),
    hint: z.string().max(160).optional()
  }).strict()).max(16),
  openQuestions: z.array(z.object({
    question: z.string().min(1).max(300),
    reason: z.string().min(1).max(400),
    draftReply: z.string().min(1).max(600)
  }).strict()).max(6)
}).strict()
export type ExternalWorkBrief = z.infer<typeof externalWorkBriefSchema>

export const externalWorkActionFieldSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(200),
  required: z.boolean(),
  fieldType: z.enum(['text', 'select', 'unknown']),
  options: z.array(z.object({ id: z.string().max(128), name: z.string().max(200) }).strict()).max(100).optional()
}).strict()

export const externalWorkActionSchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(160),
  targetStatusName: z.string().max(160),
  targetCategory: externalWorkStatusCategorySchema,
  semantic: z.enum(['start', 'deliver', 'close', 'reopen', 'custom']),
  requiresComment: z.boolean(),
  requiredFields: z.array(externalWorkActionFieldSchema).max(30)
}).strict()
export type ExternalWorkAction = z.infer<typeof externalWorkActionSchema>

export const externalWorkItemDetailSchema = z.object({
  item: externalWorkItemSchema,
  descriptionText: z.string().max(EXTERNAL_WORK_LIMITS.maxDescriptionChars),
  comments: z.array(externalWorkCommentSchema).max(EXTERNAL_WORK_LIMITS.maxComments),
  attachments: z.array(externalWorkAttachmentSchema).max(EXTERNAL_WORK_LIMITS.maxAttachments),
  externalDocs: z.array(externalDocReferenceSchema).max(50),
  codeActivities: z.array(externalCodeActivitySchema).max(30).default([]),
  brief: externalWorkBriefSchema,
  actions: z.array(externalWorkActionSchema).max(50),
  providerDetail: z.record(z.string(), z.unknown()).default({}),
  warnings: z.array(z.string().max(300)).max(30)
}).strict()
export type ExternalWorkItemDetail = z.infer<typeof externalWorkItemDetailSchema>

export const externalWorkProjectSchema = z.object({
  id: idSchema,
  key: z.string().min(1).max(128),
  name: z.string().min(1).max(256)
}).strict()
export type ExternalWorkProject = z.infer<typeof externalWorkProjectSchema>

export const externalWorkNativeStatusCategorySchema = z.enum(['todo', 'in_progress', 'done', 'unknown'])
export type ExternalWorkNativeStatusCategory = z.infer<typeof externalWorkNativeStatusCategorySchema>

export const externalWorkStatusOptionSchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(160),
  nativeCategory: externalWorkNativeStatusCategorySchema
}).strict()
export type ExternalWorkStatusOption = z.infer<typeof externalWorkStatusOptionSchema>

export const externalWorkComponentOptionSchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(200),
  projectKey: z.string().max(128).optional()
}).strict()
export type ExternalWorkComponentOption = z.infer<typeof externalWorkComponentOptionSchema>

export const externalWorkCapabilitiesSchema = z.object({
  providerId: providerIdSchema,
  instanceId: z.string().min(1).max(256),
  deployment: z.enum(['cloud', 'server', 'datacenter', 'unknown']),
  serverVersion: z.string().max(128),
  serverTitle: z.string().max(256),
  authenticatedUser: z.object({
    id: z.string().max(160),
    name: z.string().max(200),
    displayName: z.string().max(256)
  }).strict(),
  read: z.object({
    projects: z.boolean(),
    items: z.boolean(),
    detail: z.boolean(),
    comments: z.boolean(),
    attachments: z.boolean(),
    transitions: z.boolean()
  }).strict(),
  write: z.object({
    transition: z.boolean(),
    comment: z.boolean()
  }).strict(),
  supportedFilters: z.array(z.enum(['project', 'preset', 'query', 'status', 'search'])).max(10),
  presets: z.array(z.object({
    id: z.string().min(1).max(64),
    label: z.string().min(1).max(64),
    description: z.string().max(200).optional()
  }).strict()).max(12),
  warnings: z.array(z.string().max(300)).max(20)
}).strict()
export type ExternalWorkCapabilities = z.infer<typeof externalWorkCapabilitiesSchema>

export const externalLinkDiffFileSchema = z.object({
  oldPath: z.string().max(512),
  newPath: z.string().max(512),
  newFile: z.boolean(),
  deletedFile: z.boolean(),
  renamedFile: z.boolean(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  diff: z.string().max(24 * 1024)
}).strict()
export type ExternalLinkDiffFile = z.infer<typeof externalLinkDiffFileSchema>

export const externalLinkPreviewSchema = z.object({
  url: z.string().url().max(2048),
  source: z.enum(['feishu', 'gitlab', 'web']),
  kind: z.enum(['doc', 'commit', 'mr', 'file', 'webpage']),
  status: z.enum(['ready', 'needs_auth', 'denied', 'unavailable']),
  siteName: z.string().max(120),
  title: z.string().max(300),
  excerpt: z.string().max(600),
  author: z.string().max(200).nullable().optional(),
  updatedAt: timestampSchema.nullable().optional(),
  imageUrl: z.string().max(4 * 1024 * 1024).nullable().optional(),
  faviconUrl: z.string().max(256 * 1024).nullable().optional(),
  contentMarkdown: z.string().max(128 * 1024).nullable().optional(),
  commitMeta: z.object({
    sha: z.string().max(64),
    shortId: z.string().max(16),
    repo: z.string().max(240),
    branch: z.string().max(200).nullable().optional(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    fileCount: z.number().int().nonnegative()
  }).strict().nullable().optional(),
  diffFiles: z.array(externalLinkDiffFileSchema).max(60).optional(),
  actionHint: z.string().max(300).nullable().optional(),
  needsIntegrationProvider: z.enum(['feishu', 'gitlab']).nullable().optional()
}).strict()
export type ExternalLinkPreview = z.infer<typeof externalLinkPreviewSchema>

export const EXTERNAL_WORK_IPC = {
  capabilities: 'external-work:capabilities',
  projects: 'external-work:projects',
  metadata: 'external-work:metadata',
  listItems: 'external-work:listItems',
  getItem: 'external-work:getItem',
  listActions: 'external-work:listActions',
  readAttachment: 'external-work:readAttachment',
  resolveLink: 'external-work:resolveLink',
  executeAction: 'external-work:executeAction',
  addComment: 'external-work:addComment'
} as const

export const EXTERNAL_WORK_DAEMON = {
  capabilities: 'external.work.capabilities',
  projects: 'external.work.projects',
  metadata: 'external.work.metadata',
  listItems: 'external.work.listItems',
  getItem: 'external.work.getItem',
  listActions: 'external.work.listActions',
  readAttachment: 'external.work.readAttachment',
  resolveLink: 'external.work.resolveLink',
  executeAction: 'external.work.executeAction',
  addComment: 'external.work.addComment'
} as const

export const EXTERNAL_WORK_READ_METHODS = [
  'capabilities',
  'projects',
  'metadata',
  'listItems',
  'getItem',
  'listActions',
  'readAttachment',
  'resolveLink'
] as const

export const EXTERNAL_WORK_MUTATING_METHODS = [
  'executeAction',
  'addComment'
] as const

export const externalWorkRequests = {
  capabilities: externalWorkScopeSchema,
  projects: externalWorkScopeSchema,
  metadata: externalWorkScopeSchema.extend({
    projectKeys: z.array(z.string().min(1).max(128)).max(20).optional()
  }).strict(),
  listItems: externalWorkScopeSchema.extend({
    projectId: z.string().max(128).nullable().optional(),
    presetId: z.string().max(64).nullable().optional(),
    rawQuery: z.string().max(4000).nullable().optional(),
    searchText: z.string().max(300).nullable().optional(),
    cursor: z.string().max(64).nullable().optional(),
    maxItems: z.number().int().min(1).max(EXTERNAL_WORK_LIMITS.pageSize).default(30)
  }).strict(),
  getItem: externalWorkScopeSchema.extend({
    remoteId: idSchema,
    deliveryHistory: z.literal(true).optional(),
    displayKey: z.string().max(128).optional()
  }).strict(),
  listActions: externalWorkScopeSchema.extend({
    remoteId: idSchema
  }).strict(),
  readAttachment: externalWorkScopeSchema.extend({
    remoteId: idSchema,
    attachmentId: idSchema
  }).strict(),
  resolveLink: z.object({
    url: z.string().url().max(2048),
    mode: z.enum(['card', 'full']).default('card')
  }).strict(),
  executeAction: externalWorkScopeSchema.extend({
    remoteId: idSchema,
    displayKey: z.string().min(1).max(128),
    actionId: idSchema,
    expectedIssue: deliveryExpectationSchema.optional(),
    expectedStatusName: z.string().max(160).optional(),
    comment: z.string().max(EXTERNAL_WORK_LIMITS.maxCommentChars).optional(),
    fields: z.record(z.string().max(128), z.unknown()).optional(),
    commandId: z.string().uuid()
  }).strict(),
  addComment: externalWorkScopeSchema.extend({
    remoteId: idSchema,
    displayKey: z.string().min(1).max(128),
    body: z.string().trim().min(1).max(EXTERNAL_WORK_LIMITS.maxCommentChars),
    commandId: z.string().uuid()
  }).strict()
} as const

export const externalWorkResults = {
  capabilities: externalWorkCapabilitiesSchema,
  projects: z.object({
    projects: z.array(externalWorkProjectSchema).max(EXTERNAL_WORK_LIMITS.maxProjects)
  }).strict(),
  metadata: z.object({
    statuses: z.array(externalWorkStatusOptionSchema).max(300),
    components: z.array(externalWorkComponentOptionSchema).max(300),
    labels: z.array(z.string().min(1).max(200)).max(300)
  }).strict(),
  listItems: z.object({
    items: z.array(externalWorkItemSchema).max(EXTERNAL_WORK_LIMITS.pageSize),
    total: z.number().int().nonnegative().nullable(),
    nextCursor: z.string().max(64).nullable(),
    complete: z.boolean(),
    activeQuery: z.string().max(4000),
    warnings: z.array(z.string().max(300)).max(30)
  }).strict(),
  getItem: externalWorkItemDetailSchema,
  listActions: z.object({
    actions: z.array(externalWorkActionSchema).max(50)
  }).strict(),
  readAttachment: z.object({
    attachmentId: idSchema,
    filename: z.string().max(512),
    mimeType: z.string().max(256),
    size: z.number().int().nonnegative(),
    dataUrl: z.string().max(8 * 1024 * 1024)
  }).strict(),
  resolveLink: externalLinkPreviewSchema,
  executeAction: z.object({
    verified: z.enum(['re-read', 'service_only', 'already_applied']).nullable(),
    currentStatusName: z.string().max(160).nullable(),
    currentStatusCategory: externalWorkStatusCategorySchema.nullable(),
    commentPosted: z.boolean(),
    detail: z.string().max(400)
  }).strict(),
  addComment: z.object({
    comment: externalWorkCommentSchema
  }).strict()
} as const

export type ExternalWorkMethod = keyof typeof externalWorkRequests
export type ExternalWorkRequest<M extends ExternalWorkMethod> = z.input<(typeof externalWorkRequests)[M]>
export type ExternalWorkParsedRequest<M extends ExternalWorkMethod> = z.output<(typeof externalWorkRequests)[M]>
export type ExternalWorkData<M extends ExternalWorkMethod> = z.output<(typeof externalWorkResults)[M]>
export type ExternalWorkResult<T> = { ok: true; data: T } | IpcFail

export type ExternalWorkApi = { version: typeof EXTERNAL_WORK_VERSION } & {
  [M in ExternalWorkMethod]: (input: ExternalWorkRequest<M>) => Promise<ExternalWorkResult<ExternalWorkData<M>>>
}

const CORE_EXTERNAL_WORK_METHODS: readonly ExternalWorkMethod[] = [
  'capabilities', 'projects', 'listItems', 'getItem', 'listActions', 'readAttachment', 'executeAction', 'addComment'
]

export function hasExternalWorkApi(value: unknown): value is ExternalWorkApi {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return candidate.version === EXTERNAL_WORK_VERSION &&
    CORE_EXTERNAL_WORK_METHODS.every((method) => typeof candidate[method] === 'function')
}

export function hasExternalWorkLinkResolver(value: unknown): value is ExternalWorkApi {
  if (!hasExternalWorkApi(value)) return false
  return typeof (value as Record<string, unknown>).resolveLink === 'function'
}

export function hasExternalWorkMetadataApi(value: unknown): value is ExternalWorkApi {
  if (!hasExternalWorkApi(value)) return false
  return typeof (value as Record<string, unknown>).metadata === 'function'
}

/** Preload 专用工厂：将通道调用收口在白名单方法内并执行响应契约校验。 */
export function createExternalWorkBridge(invoke: (channel: string, input: unknown) => Promise<unknown>): ExternalWorkApi {
  async function call<M extends ExternalWorkMethod>(
    method: M,
    input: ExternalWorkRequest<M>
  ): Promise<ExternalWorkResult<ExternalWorkData<M>>> {
    const request = externalWorkRequests[method].safeParse(input)
    if (!request.success) {
      return ipcFail(IpcErrorCode.InvalidArg, request.error.issues[0]?.message ?? '外部任务源请求参数无效。')
    }
    let response: unknown
    try {
      response = await invoke(EXTERNAL_WORK_IPC[method], request.data)
    } catch {
      const mutating = EXTERNAL_WORK_MUTATING_METHODS.some((name) => name === method)
      return ipcFail(
        mutating ? IpcErrorCode.Unknown : IpcErrorCode.Unavailable,
        mutating
          ? '外部任务源写操作结果尚未确认，请刷新远端状态核实后再决定是否重试。'
          : '外部任务源后台桥接暂不可用，请重启应用后重试。'
      )
    }
    const envelope = z.object({
      ok: z.boolean(),
      data: z.unknown().optional(),
      code: z.string().optional(),
      error: z.string().max(400).optional()
    }).safeParse(response)
    if (!envelope.success) return ipcFail(IpcErrorCode.Upstream, '外部任务源响应格式不符合预期。')
    if (!envelope.data.ok) {
      const code = envelope.data.code
      if (!code || !Object.values(IpcErrorCode).some((known) => known === code)) {
        return ipcFail(IpcErrorCode.Upstream, envelope.data.error ?? '外部任务源请求失败。')
      }
      return ipcFail(code as IpcFail['code'], envelope.data.error ?? '外部任务源请求失败。')
    }
    const parsed = externalWorkResults[method].safeParse(envelope.data.data)
    if (!parsed.success) return ipcFail(IpcErrorCode.Upstream, '外部任务源返回数据未通过契约校验。')
    return { ok: true, data: parsed.data as ExternalWorkData<M> }
  }

  return {
    version: EXTERNAL_WORK_VERSION,
    capabilities: (input) => call('capabilities', input),
    projects: (input) => call('projects', input),
    metadata: (input) => call('metadata', input),
    listItems: (input) => call('listItems', input),
    getItem: (input) => call('getItem', input),
    listActions: (input) => call('listActions', input),
    readAttachment: (input) => call('readAttachment', input),
    resolveLink: (input) => call('resolveLink', input),
    executeAction: (input) => call('executeAction', input),
    addComment: (input) => call('addComment', input)
  }
}

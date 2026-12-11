import {
  EXTERNAL_WORK_LIMITS,
  externalWorkCapabilitiesSchema,
  externalWorkItemDetailSchema,
  externalWorkResults,
  type ExternalWorkData,
  type ExternalWorkParsedRequest
} from '../../../../../../shared/external-work'
import { BoundedMap } from '../../../../../../shared/collections/bounded-map'
import type { ResourceTier } from '../../../../../../shared/resource-tier'
import { IpcErrorCode } from '../../../../../../shared/ipc-errors'
import {
  JiraV2Error,
  jiraTransitionVerified,
  jiraV2AddComment,
  jiraV2Comments,
  jiraV2Fields,
  jiraV2Issue,
  jiraV2Myself,
  jiraV2Permissions,
  jiraV2Projects,
  jiraV2ServerInfo,
  jiraV2Transitions
} from '../../../../jira'
import { proxiedFetch } from '../../../../proxy'
import { jiraConfig } from '../../../legacy'
import { jiraOptions } from '../../../providers/jira-auth'
import { jiraAuthorizationHeader } from '../../../providers/jira-authorization'
import { integrationFetch, recordOf, rowsOf, textOf } from '../../../transport'
import type { ResolvedConnection } from '../../../types'
import { ExternalWorkError, type TaskTrackerPort } from '../../types'
import {
  JIRA_PRESETS,
  buildJiraBrowseJql,
  buildJiraDetail,
  mapJiraStatusCategory,
  normalizeJiraComments,
  normalizeJiraTransitions,
  normalizeJiraWorkItem
} from './normalize'

const LIST_FIELDS = [
  'summary',
  'description',
  'priority',
  'status',
  'assignee',
  'reporter',
  'labels',
  'issuetype',
  'updated',
  'created',
  'project',
  'components',
  'parent',
  'fixVersions',
  'attachment',
  'comment',
  'issuelinks'
]

const IMAGE_ALLOWLIST = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const FIELD_CACHE_TTL_MS = 5 * 60_000

const fieldNameCache = new BoundedMap<string, Map<string, string>>({
  maxEntries: 64,
  ttlMs: FIELD_CACHE_TTL_MS
})

/** 由 Daemon ResourceGovernor 在降档时调用，清理过期字段缓存并在 pressure 档激进收缩。 */
export function pruneJiraFieldNameCache(tier: ResourceTier = 'idle'): void {
  fieldNameCache.pruneExpired()
  if (tier === 'background') fieldNameCache.trimTo(0.5)
  else if (tier === 'pressure') fieldNameCache.trimTo(0.25)
}

function assertJiraConnection(connection: ResolvedConnection): ReturnType<typeof jiraConfig> {
  if (connection.public.providerId !== 'jira' || !connection.public.enabled) {
    throw new ExternalWorkError(IpcErrorCode.Denied, '当前 Jira 连接未启用或类型不匹配。')
  }
  const authMethod = connection.public.config.authMethod
  const hasCred = authMethod === 'oauth2'
    ? Boolean(connection.secrets.oauthTokens)
    : authMethod === 'token'
      ? Boolean(connection.secrets.token)
      : Boolean(connection.secrets.password)
  if (!hasCred) {
    throw new ExternalWorkError(IpcErrorCode.Denied, '当前 Jira 连接缺少受保护的认证凭据，请先在应用集成中完成认证。')
  }
  const cfg = jiraConfig(connection)
  let base: URL
  try { base = new URL(cfg.baseUrl) } catch {
    throw new ExternalWorkError(IpcErrorCode.InvalidArg, 'Jira 实例地址格式无效。')
  }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new ExternalWorkError(IpcErrorCode.Denied, 'Jira 实例地址包含不安全凭据或非法参数。')
  }
  return cfg
}

function mapJiraError(error: unknown, fallback: string): ExternalWorkError {
  if (error instanceof ExternalWorkError) return error
  if (error instanceof JiraV2Error) {
    if (error.status === 401 || error.status === 403) {
      return new ExternalWorkError(IpcErrorCode.Denied, 'Jira 认证失效或当前账号无权限访问该资源。')
    }
    if (error.status === 404) {
      return new ExternalWorkError(IpcErrorCode.NotFound, '远端 Jira 未找到目标工单或资源。')
    }
    if (error.uncertain) {
      return new ExternalWorkError(IpcErrorCode.Unknown, 'Jira 写操作响应未确认，请刷新远端状态核实后再决定是否重试。', 'unknown')
    }
    return new ExternalWorkError(IpcErrorCode.Upstream, error.message)
  }
  return new ExternalWorkError(IpcErrorCode.Upstream, error instanceof Error ? error.message : fallback)
}

async function resolveFieldNames(
  connection: ResolvedConnection,
  signal?: AbortSignal
): Promise<Map<string, string>> {
  const cached = fieldNameCache.get(connection.instanceId)
  if (cached) return cached
  fieldNameCache.pruneExpired()
  const cfg = assertJiraConnection(connection)
  const opts = jiraOptions(connection, signal)
  const names = new Map<string, string>()
  try {
    const rows = rowsOf(await jiraV2Fields(cfg, opts))
    for (const row of rows) {
      const id = textOf(row.id)
      const name = textOf(row.name)
      if (id && name) names.set(id, name)
    }
    fieldNameCache.set(connection.instanceId, names)
  } catch {
    // 字段字典读取失败不阻断工单浏览
  }
  return names
}

async function probeWritePermissions(
  cfg: ReturnType<typeof jiraConfig>,
  opts: ReturnType<typeof jiraOptions>,
  firstProjectId: string | undefined
): Promise<{ transition: boolean; comment: boolean; warning: string | null }> {
  if (!firstProjectId) {
    return { transition: false, comment: false, warning: '当前账号暂无可见 Jira 项目，无法探测写权限。' }
  }
  try {
    const raw = recordOf(await jiraV2Permissions(cfg, { projectId: firstProjectId }, opts))
    const perms = recordOf(raw.permissions)
    const transition = recordOf(perms.TRANSITION_ISSUES).havePermission === true
    const comment = recordOf(perms.ADD_COMMENTS).havePermission === true
    return { transition, comment, warning: null }
  } catch {
    return { transition: false, comment: false, warning: '未能从 mypermissions 确认写权限，实际可执行动作以单条工单返回的合法流转列表为准。' }
  }
}

async function fetchAttachmentBytes(
  contentUrl: string,
  baseUrl: string,
  connection: ResolvedConnection,
  signal?: AbortSignal
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  let target: URL
  let originUrl: URL
  try {
    target = new URL(contentUrl)
    originUrl = new URL(baseUrl)
  } catch {
    throw new ExternalWorkError(IpcErrorCode.InvalidArg, '附件地址格式无效。')
  }
  if (target.origin !== originUrl.origin) {
    throw new ExternalWorkError(IpcErrorCode.Denied, '拒绝代理跨域附件地址，请直接在 Jira 原页面查看。')
  }
  const authorization = await jiraAuthorizationHeader(connection, signal)
  const reqSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000)
  const response = await proxiedFetch(target.href, {
    method: 'GET',
    headers: {
      Authorization: authorization,
      Accept: 'image/*',
      'X-Atlassian-Token': 'no-check'
    },
    signal: reqSignal,
    redirect: 'error'
  })
  if (response.status === 401 || response.status === 403) {
    throw new ExternalWorkError(IpcErrorCode.Denied, '当前 Jira 账号无权读取该附件，或认证已过期。')
  }
  if (!response.ok) {
    throw new ExternalWorkError(IpcErrorCode.Upstream, `附件下载失败（HTTP ${response.status}）。`)
  }
  const rawMime = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime
  if (!IMAGE_ALLOWLIST.has(mimeType)) {
    throw new ExternalWorkError(IpcErrorCode.Denied, `当前附件类型（${rawMime || '未知'}）不支持内嵌图片预览。`)
  }
  const reader = response.body?.getReader()
  if (!reader) throw new ExternalWorkError(IpcErrorCode.Upstream, '远端附件响应为空。')
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > EXTERNAL_WORK_LIMITS.maxAttachmentPreviewBytes) {
        await reader.cancel()
        throw new ExternalWorkError(IpcErrorCode.InvalidArg, '附件图片超过 4 MiB 预览上限，请点击原链在 Jira 中查看。')
      }
      chunks.push(part.value)
    }
  } finally {
    reader.releaseLock()
  }
  return { bytes: new Uint8Array(Buffer.concat(chunks)), mimeType }
}

/**
 * Jira 1 号外部任务源插件（适配 Jira Server 8.1+ / Data Center REST v2）。
 */
export const jiraTaskTrackerPlugin: TaskTrackerPort = {
  providerId: 'jira',

  async capabilities(connection, signal): Promise<ExternalWorkData<'capabilities'>> {
    try {
      const cfg = assertJiraConnection(connection)
      const opts = jiraOptions(connection, signal)
      const [myselfRaw, serverRaw, projectsRaw] = await Promise.all([
        jiraV2Myself(cfg, opts),
        jiraV2ServerInfo(cfg, opts).catch(() => ({})),
        jiraV2Projects(cfg, opts).catch(() => [])
      ])
      const myself = recordOf(myselfRaw)
      const userName = textOf(myself.name) || textOf(myself.key) || textOf(myself.accountId)
      if (myself.active !== true || !userName) {
        throw new ExternalWorkError(IpcErrorCode.Denied, 'Jira 未返回有效的已认证活跃账号。')
      }
      const server = recordOf(serverRaw)
      const serverVersion = textOf(server.version) || 'REST v2'
      const majorVersion = Number(serverVersion.split('.')[0])
      const deploymentRaw = textOf(server.deploymentType).toLowerCase()
      const deployment = deploymentRaw.includes('cloud') || cfg.baseUrl.includes('atlassian.net')
        ? 'cloud'
        : deploymentRaw.includes('datacenter') || deploymentRaw.includes('data center') || (Number.isFinite(majorVersion) && majorVersion >= 10)
          ? 'datacenter'
          : deploymentRaw.includes('server') || !cfg.baseUrl.includes('atlassian.net')
            ? 'server'
            : 'unknown'
      const projectRows = Array.isArray(projectsRaw) ? rowsOf(projectsRaw) : []
      const firstProjectId = textOf(projectRows[0]?.id) || undefined
      const writeProbe = await probeWritePermissions(cfg, opts, firstProjectId)
      const warnings: string[] = []
      if (writeProbe.warning) warnings.push(writeProbe.warning)
      return externalWorkCapabilitiesSchema.parse({
        providerId: 'jira',
        instanceId: connection.instanceId,
        deployment,
        serverVersion,
        serverTitle: textOf(server.serverTitle) || new URL(cfg.baseUrl).host,
        authenticatedUser: {
          id: textOf(myself.key) || textOf(myself.accountId) || userName,
          name: userName,
          displayName: textOf(myself.displayName) || userName
        },
        read: {
          projects: true,
          items: true,
          detail: true,
          comments: true,
          attachments: true,
          transitions: true
        },
        write: {
          transition: writeProbe.transition,
          comment: writeProbe.comment
        },
        supportedFilters: ['project', 'preset', 'query', 'search'],
        presets: [...JIRA_PRESETS],
        warnings
      })
    } catch (error) {
      throw mapJiraError(error, '无法探测 Jira 实例能力。')
    }
  },

  async projects(connection, signal): Promise<ExternalWorkData<'projects'>> {
    try {
      const cfg = assertJiraConnection(connection)
      const opts = jiraOptions(connection, signal)
      const rows = rowsOf(await jiraV2Projects(cfg, opts))
      const projects = rows
        .slice(0, EXTERNAL_WORK_LIMITS.maxProjects)
        .map((row) => ({
          id: textOf(row.id),
          key: textOf(row.key),
          name: textOf(row.name) || textOf(row.key)
        }))
        .filter((project) => Boolean(project.id && project.key))
      return externalWorkResults.projects.parse({ projects })
    } catch (error) {
      throw mapJiraError(error, '无法加载 Jira 项目列表。')
    }
  },

  async listItems(connection, input, signal): Promise<ExternalWorkData<'listItems'>> {
    try {
      const cfg = assertJiraConnection(connection)
      const activeQuery = buildJiraBrowseJql({
        projectId: input.projectId,
        presetId: input.presetId,
        rawQuery: input.rawQuery,
        searchText: input.searchText,
        defaultJql: connection.public.config.jql
      })
      const startAt = input.cursor ? Number(input.cursor) : 0
      if (!Number.isSafeInteger(startAt) || startAt < 0) {
        throw new ExternalWorkError(IpcErrorCode.InvalidArg, 'Jira 分页游标无效。')
      }
      const authorization = await jiraAuthorizationHeader(connection, signal)
      const url = `${cfg.baseUrl.replace(/\/+$/, '')}/rest/api/2/search`
      const response = await integrationFetch(url, {
        method: 'POST',
        headers: {
          Authorization: authorization,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Atlassian-Token': 'no-check'
        },
        body: JSON.stringify({
          jql: activeQuery,
          startAt,
          maxResults: input.maxItems,
          fields: LIST_FIELDS
        }),
        signal
      })
      if (response.status === 401 || response.status === 403) {
        throw new ExternalWorkError(IpcErrorCode.Denied, 'Jira 认证失效或无权执行该查询。')
      }
      const body = recordOf(await response.json().catch(() => ({})))
      if (!response.ok) {
        const errs = Array.isArray(body.errorMessages) ? body.errorMessages.map(String).join('; ') : ''
        throw new ExternalWorkError(IpcErrorCode.Upstream, errs || `Jira 查询失败（HTTP ${response.status}）。`)
      }
      const rawIssues = Array.isArray(body.issues) ? body.issues : []
      const items = rawIssues
        .map((raw) => normalizeJiraWorkItem(raw, {
          connectionId: connection.public.id,
          instanceId: connection.instanceId,
          baseUrl: cfg.baseUrl
        })?.item)
        .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
      const total = typeof body.total === 'number' && Number.isFinite(body.total) && body.total >= 0
        ? Math.floor(body.total)
        : null
      const nextOffset = startAt + rawIssues.length
      const nextCursor = total !== null && nextOffset < total ? String(nextOffset) : null
      return externalWorkResults.listItems.parse({
        items,
        total,
        nextCursor,
        complete: total !== null && nextOffset >= total,
        activeQuery,
        warnings: []
      })
    } catch (error) {
      throw mapJiraError(error, 'Jira 工单列表查询失败。')
    }
  },

  async getItem(connection, input, signal): Promise<ExternalWorkData<'getItem'>> {
    try {
      const cfg = assertJiraConnection(connection)
      const opts = jiraOptions(connection, signal)
      const [issueRaw, transitionsRaw, fieldNames] = await Promise.all([
        jiraV2Issue(cfg, input.remoteId, false, opts),
        jiraV2Transitions(cfg, input.remoteId, opts).catch(() => ({ transitions: [] })),
        resolveFieldNames(connection, signal)
      ])
      const normalized = normalizeJiraWorkItem(issueRaw, {
        connectionId: connection.public.id,
        instanceId: connection.instanceId,
        baseUrl: cfg.baseUrl,
        fieldNames
      })
      if (!normalized) {
        throw new ExternalWorkError(IpcErrorCode.Upstream, 'Jira 返回的工单详情结构不完整。')
      }
      const warnings: string[] = []
      // 如果工单评论数超出默认随详情返回条数，补拉最新分页
      if (normalized.item.commentCount > normalized.comments.length) {
        try {
          const commentPage = recordOf(await jiraV2Comments(cfg, normalized.item.ref.remoteId, 0, opts))
          const fullComments = normalizeJiraComments(commentPage.comments)
          if (fullComments.length >= normalized.comments.length) {
            normalized.comments.splice(0, normalized.comments.length, ...fullComments)
          }
        } catch {
          warnings.push('部分历史评论未能补拉完成，请打开 Jira 原工单查看完整记录。')
        }
      }
      const actions = normalizeJiraTransitions(transitionsRaw)
      return externalWorkItemDetailSchema.parse(buildJiraDetail({ normalized, actions, warnings }))
    } catch (error) {
      throw mapJiraError(error, '读取 Jira 工单详情失败。')
    }
  },

  async listActions(connection, input, signal): Promise<ExternalWorkData<'listActions'>> {
    try {
      const cfg = assertJiraConnection(connection)
      const opts = jiraOptions(connection, signal)
      const raw = await jiraV2Transitions(cfg, input.remoteId, opts)
      return externalWorkResults.listActions.parse({ actions: normalizeJiraTransitions(raw) })
    } catch (error) {
      throw mapJiraError(error, '读取 Jira 合法流转动作失败。')
    }
  },

  async readAttachment(connection, input, signal): Promise<ExternalWorkData<'readAttachment'>> {
    try {
      const cfg = assertJiraConnection(connection)
      const opts = jiraOptions(connection, signal)
      const issueRaw = recordOf(await jiraV2Issue(cfg, input.remoteId, false, opts))
      const attachmentList = Array.isArray(recordOf(issueRaw.fields).attachment)
        ? rowsOf(recordOf(issueRaw.fields).attachment)
        : []
      const target = attachmentList.find((att) => textOf(att.id) === input.attachmentId)
      if (!target) {
        throw new ExternalWorkError(IpcErrorCode.NotFound, '该工单中未找到指定附件。')
      }
      const contentUrl = textOf(target.content)
      if (!contentUrl) {
        throw new ExternalWorkError(IpcErrorCode.Unavailable, '远端附件未提供可下载地址。')
      }
      const { bytes, mimeType } = await fetchAttachmentBytes(contentUrl, cfg.baseUrl, connection, signal)
      const dataUrl = `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`
      return externalWorkResults.readAttachment.parse({
        attachmentId: input.attachmentId,
        filename: textOf(target.filename).slice(0, 512) || input.attachmentId,
        mimeType,
        size: bytes.byteLength,
        dataUrl
      })
    } catch (error) {
      throw mapJiraError(error, '代理读取 Jira 附件失败。')
    }
  },

  async executeAction(connection, input, signal): Promise<ExternalWorkData<'executeAction'>> {
    try {
      const cfg = assertJiraConnection(connection)
      const opts = jiraOptions(connection, signal)
      const transitions = normalizeJiraTransitions(await jiraV2Transitions(cfg, input.remoteId, opts))
      const selected = transitions.find((item) => item.id === input.actionId)
      if (!selected) {
        throw new ExternalWorkError(IpcErrorCode.Conflict, '该工单状态已变化，目标流转动作不再可用，请刷新后重试。')
      }
      const trimmedComment = input.comment?.trim() ?? ''
      const inlineComment = Boolean(trimmedComment && selected.requiresComment)
      const apply = await jiraTransitionVerified(cfg, input.displayKey, input.actionId, {
        ...opts,
        expectedToStatus: input.expectedStatusName ?? selected.targetStatusName,
        fields: input.fields,
        comment: inlineComment ? trimmedComment : undefined
      })
      if (!apply.ok) {
        if (apply.code === 'permission') {
          throw new ExternalWorkError(IpcErrorCode.Denied, apply.error ?? '当前账号无权执行该 Jira 流转动作。')
        }
        if (apply.code === 'invalid_transition') {
          throw new ExternalWorkError(IpcErrorCode.Conflict, apply.error ?? '该流转动作已失效或缺少必填字段。')
        }
        if (apply.code === 'uncertain' || apply.code === 'offline') {
          throw new ExternalWorkError(IpcErrorCode.Unknown, apply.error ?? 'Jira 流转结果尚未确认，请核实远端当前状态后再决定是否重试。', 'unknown')
        }
        throw new ExternalWorkError(IpcErrorCode.Upstream, apply.error ?? 'Jira 流转执行失败。')
      }

      let commentPosted = inlineComment
      if (trimmedComment && !inlineComment) {
        try {
          await jiraV2AddComment(cfg, input.remoteId, trimmedComment, opts)
          commentPosted = true
        } catch {
          return externalWorkResults.executeAction.parse({
            verified: apply.verified,
            currentStatusName: apply.status ?? selected.targetStatusName,
            currentStatusCategory: mapJiraStatusCategory('', apply.status ?? selected.targetStatusName),
            commentPosted: false,
            detail: `工单状态已更新为「${apply.status ?? selected.targetStatusName}」，但附带评论写入失败，请手动补充。`
          })
        }
      }

      const finalStatus = apply.status ?? selected.targetStatusName
      const verifyNote = apply.verified === 're-read'
        ? '已重读远端核实'
        : apply.verified === 'already_applied'
          ? '远端已在目标状态'
          : '服务已接受，核实读取未完成'
      return externalWorkResults.executeAction.parse({
        verified: apply.verified,
        currentStatusName: finalStatus,
        currentStatusCategory: mapJiraStatusCategory('', finalStatus),
        commentPosted,
        detail: `已流转至「${finalStatus}」（${verifyNote}）${commentPosted ? '，并同步回写交付说明' : ''}`
      })
    } catch (error) {
      throw mapJiraError(error, '执行 Jira 流转动作失败。')
    }
  },

  async addComment(connection, input, signal): Promise<ExternalWorkData<'addComment'>> {
    try {
      const cfg = assertJiraConnection(connection)
      const opts = jiraOptions(connection, signal)
      const raw = await jiraV2AddComment(cfg, input.remoteId, input.body, opts)
      const normalized = normalizeJiraComments([raw])[0]
      if (!normalized) {
        return externalWorkResults.addComment.parse({
          comment: {
            id: `comment-${Date.now()}`,
            author: connection.public.config.user || '我',
            authorKey: connection.public.config.user || null,
            body: input.body,
            createdAt: Date.now(),
            updatedAt: Date.now()
          }
        })
      }
      return externalWorkResults.addComment.parse({ comment: normalized })
    } catch (error) {
      throw mapJiraError(error, '发送 Jira 评论失败。')
    }
  }
}

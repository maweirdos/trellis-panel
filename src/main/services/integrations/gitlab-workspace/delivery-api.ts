import { DaemonError } from '@main/platform/errors'
import { integrationFetch, recordOf, rowsOf, textOf } from '@main/services/integrations/transport'
import type { ResolvedConnection } from '@main/services/integrations/types'
import type { GitlabDeliveryInput, GitlabDeliveryResult } from '@shared/gitlab-delivery'
import { gitlabNumericId, type GitlabCredentialPort } from './adapter'

export function objectId(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) {
    throw new DaemonError('E_CONFLICT', 'GitLab 未返回完整提交标识。')
  }
  return value
}

export function requireMatch(ok: boolean): void {
  if (!ok) throw new DaemonError('E_CONFLICT', 'GitLab 返回的项目、分支或记录与所选目标不符，请重新核对。')
}

/** Only daemon-owned paths relative to this one API root can receive the credential. */
export class DeliveryApi {
  private readonly base: URL
  writeMayHaveCompleted = false
  constructor(
    private readonly connection: ResolvedConnection,
    private readonly credentials: GitlabCredentialPort,
    private readonly signal: AbortSignal,
    private readonly guard: () => void,
  ) {
    this.base = new URL(`${connection.public.config.baseUrl.replace(/\/+$/, '')}/api/v4/`)
    requireMatch(['http:', 'https:'].includes(this.base.protocol) &&
      !this.base.username && !this.base.password && !this.base.search && !this.base.hash)
  }

  async request(path: string, options: {
    query?: Record<string, string>
    allowMissing?: boolean
    write?: { method: 'POST' | 'PUT'; body: Record<string, string> }
  } = {}): Promise<unknown> {
    const { query, write, allowMissing } = options
    const url = new URL(`projects/${path}`, this.base)
    requireMatch(url.origin === this.base.origin && url.pathname.startsWith(`${this.base.pathname}projects/`) &&
      !url.search && !url.hash)
    if (write) {
      const allowed = write.method === 'POST' ? /^\d+\/merge_requests(?:\/\d+\/approve)?$/ : /^\d+\/merge_requests\/\d+\/merge$/
      requireMatch(allowed.test(path))
    }
    if (query) url.search = new URLSearchParams(query).toString()
    this.guard()
    const { token, oauth } = await this.credentials.accessToken(this.connection)
    await this.credentials.assertCurrent(this.connection)
    this.guard()
    this.signal.throwIfAborted()
    const headers: Record<string, string> = oauth ? { Authorization: `Bearer ${token}` } : { 'PRIVATE-TOKEN': token }
    if (write) headers['Content-Type'] = 'application/json'
    let response: Response
    try {
      if (write) this.writeMayHaveCompleted = true
      response = await integrationFetch(url, {
        signal: this.signal, headers, method: write?.method ?? 'GET',
        body: write ? JSON.stringify(write.body) : undefined,
      })
    } catch {
      if (write) throw new DaemonError('E_UNKNOWN', 'GitLab 写入响应中断，请回读原审核请求。', 'unknown')
      throw new DaemonError('E_IO', 'GitLab 读取中断，请检查网络或连接。')
    }
    if (write && [400, 401, 403, 404, 405, 409, 422].includes(response.status)) this.writeMayHaveCompleted = false
    this.guard()
    if (allowMissing && response.status === 404 && !write) return null
    if ([401, 403].includes(response.status)) throw new DaemonError('E_DENIED', '请核对 GitLab 令牌和项目权限。')
    if (!response.ok) {
      if (write && (response.status >= 500 || response.status === 408)) {
        throw new DaemonError('E_UNKNOWN', 'GitLab 写入结果待核对。', 'unknown')
      }
      throw new DaemonError(write ? 'E_CONFLICT' : 'E_IO', `GitLab 请求失败（HTTP ${response.status}），请核对平台记录。`)
    }
    try { return await response.json() }
    catch { throw new DaemonError('E_UNKNOWN', 'GitLab 响应无法核对，请重新读取。', 'unknown') }
  }
}

type Pipeline = NonNullable<GitlabDeliveryResult['pipeline']>

export async function readPipeline(
  api: DeliveryApi, input: GitlabDeliveryInput, result: GitlabDeliveryResult,
  projectUrl: string, expected: string, headPipeline?: string,
): Promise<Pipeline | null> {
  const { projectId, mr } = result
  const merged = mr?.state === 'merged'
  const ref = merged ? input.targetBranch : input.sourceBranch
  let id = input.pipelineId ?? (merged ? undefined : headPipeline)
  if (!id) {
    const rows = rowsOf(await api.request(`${projectId}/pipelines`, {
      query: { sha: expected, ref, order_by: 'id', sort: 'desc', per_page: '1' },
    }))
    if (!rows.length) return null
    id = gitlabNumericId(rows[0].id)
  }
  const raw = recordOf(await api.request(`${projectId}/pipelines/${id}`))
  requireMatch(gitlabNumericId(raw.project_id) === projectId && gitlabNumericId(raw.id) === id)
  requireMatch(raw.web_url === `${projectUrl}/-/pipelines/${id}` || raw.web_url === `${projectUrl}/pipelines/${id}`)
  const sha = objectId(raw.sha)
  const matches = sha === expected && (raw.ref === ref || headPipeline === id && !merged && !!mr &&
    raw.ref === `refs/merge-requests/${mr.iid}/head`)
  const jobs: Pipeline['jobs'] = []
  try {
    const rows = rowsOf(await api.request(`${projectId}/pipelines/${id}/jobs`, { query: { per_page: '100' } }))
    if (rows.length >= 100) result.warnings.push('仅列出流水线前 100 个作业，请到 GitLab 核对完整列表。')
    for (const row of rows.slice(0, 100)) {
      const pipeline = recordOf(row.pipeline)
      requireMatch(gitlabNumericId(pipeline.id) === id && gitlabNumericId(pipeline.project_id) === projectId &&
        (pipeline.sha === undefined || objectId(pipeline.sha) === sha) &&
        objectId(recordOf(row.commit).id) === sha)
      const file = recordOf(row.artifacts_file)
      jobs.push({
        id: gitlabNumericId(row.id), name: textOf(row.name), stage: textOf(row.stage), status: textOf(row.status), sha,
        artifact: typeof file.filename === 'string' && typeof file.size === 'number'
          ? { filename: file.filename, size: file.size } : null,
      })
    }
  } catch {
    jobs.length = 0
    result.warnings.push('无法核对流水线作业和产物，请在 GitLab 查看。')
  }
  if (!matches) result.warnings.push('流水线的实际提交或分支与交付版本不一致。')
  return { id, sha, ref: textOf(raw.ref), status: textOf(raw.status), url: textOf(raw.web_url), matches, jobs }
}

export async function readDeployment(
  api: DeliveryApi, result: GitlabDeliveryResult, environment: string, expected: string,
): Promise<GitlabDeliveryResult['deployment']> {
  const { projectId, pipeline } = result
  // Observe the latest attempt even if its SHA differs or the deployment failed.
  const rows = rowsOf(await api.request(`${projectId}/deployments`, {
    query: { environment, order_by: 'id', sort: 'desc', per_page: '1' },
  }))
  if (!rows.length) return null
  const deployment = rows[0]
  const env = recordOf(deployment.environment)
  requireMatch(env.name === environment)
  const envId = gitlabNumericId(env.id)
  const sha = objectId(deployment.sha)
  const build = recordOf(recordOf(deployment.deployable).pipeline)
  const pipelineId = build.id === undefined ? null : gitlabNumericId(build.id)
  if (pipelineId) requireMatch((build.project_id === undefined || gitlabNumericId(build.project_id) === projectId) &&
    objectId(build.sha) === sha)
  const matches = sha === expected && (!pipeline || pipeline.matches && pipeline.id === pipelineId)
  if (!matches) result.warnings.push('环境部署的提交或流水线与本次交付不一致。')
  let environmentState: string | null = null
  let url: string | null = null
  try {
    const detail = recordOf(await api.request(`${projectId}/environments/${envId}`))
    requireMatch(gitlabNumericId(detail.id) === envId && detail.name === environment)
    environmentState = textOf(detail.state) || null
    const link = URL.parse(textOf(detail.external_url))
    if (link && ['http:', 'https:'].includes(link.protocol) && !link.username && !link.password &&
        !link.search && !link.hash && link.href.length <= 4096) url = link.href
  } catch { result.warnings.push('无法核对环境状态。') }
  if (environmentState !== 'available' || !url) result.warnings.push('尚未确认环境可用或缺少安全的访问入口。')
  return {
    id: gitlabNumericId(deployment.id), status: textOf(deployment.status), ref: textOf(deployment.ref),
    environment, environmentState, url, pipelineId, sha, matches,
  }
}

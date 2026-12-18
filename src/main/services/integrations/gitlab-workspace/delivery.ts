import { DaemonError } from '@main/platform/errors'
import { activateBinding, integrationSnapshot, resolveBinding } from '@main/services/integrations/service'
import { recordOf, rowsOf } from '@main/services/integrations/transport'
import { IntegrationError } from '@main/services/integrations/types'
import {
  gitlabDeliveryResultSchema, type GitlabDeliveryInput, type GitlabDeliveryResult,
} from '@shared/gitlab-delivery'
import { GitlabIssueAdapter, gitlabNumericId, projectOf } from './adapter'
import { DeliveryApi, objectId, readDeployment, readPipeline, requireMatch } from './delivery-api'
import type { GitlabWorkspacePorts } from './ports'

type MergeRequest = NonNullable<GitlabDeliveryResult['mr']>
type Write = Exclude<GitlabDeliveryInput, { action: 'read' }>

async function branchHead(api: DeliveryApi, id: string, branch: string, optional = false) {
  const raw = await api.request(`${id}/repository/branches/${encodeURIComponent(branch)}`, { allowMissing: optional })
  if (raw === null && optional) return null
  const row = recordOf(raw)
  requireMatch(row.name === branch)
  return objectId(recordOf(row.commit).id)
}

async function findRequest(api: DeliveryApi, input: GitlabDeliveryInput, projectId: string) {
  if ('iid' in input && input.iid) return input.iid
  if (input.sourceBranch === input.targetBranch) return null
  const rows = rowsOf(await api.request(`${projectId}/merge_requests`, {
    query: {
      scope: 'all', state: 'all', source_branch: input.sourceBranch, target_branch: input.targetBranch,
      order_by: 'updated_at', sort: 'desc', per_page: '100',
    },
  }))
  const matches = rows.filter(row => {
    if (row.source_project_id === null || gitlabNumericId(row.source_project_id) !== projectId) return false
    requireMatch(row.source_branch === input.sourceBranch && row.target_branch === input.targetBranch &&
      gitlabNumericId(row.target_project_id) === projectId)
    if (row.state === 'opened' && row.sha !== input.sourceSha) {
      throw new DaemonError('E_CONFLICT', '现有审核请求的源提交已变化，请核对新提交。')
    }
    return row.sha === input.sourceSha
  })
  if (matches.length > 1 || rows.length >= 100) {
    throw new DaemonError('E_CONFLICT', '无法唯一确定原审核请求，请指定 GitLab 合并请求编号。')
  }
  if (!matches.length) return null
  return gitlabDeliveryResultSchema.shape.mr.unwrap().shape.iid.parse(matches[0].iid)
}

async function readRequest(
  api: DeliveryApi, input: GitlabDeliveryInput, result: GitlabDeliveryResult, projectUrl: string,
  userId: string, iid: number,
) {
  const path = `${result.projectId}/merge_requests/${iid}`
  const row = recordOf(await api.request(path))
  requireMatch(row.iid === iid && gitlabNumericId(row.project_id) === result.projectId &&
    gitlabNumericId(row.source_project_id) === result.projectId && gitlabNumericId(row.target_project_id) === result.projectId &&
    row.target_branch === input.targetBranch && row.source_branch === input.sourceBranch &&
    row.web_url === `${projectUrl}/-/merge_requests/${iid}`)
  const mr: MergeRequest = gitlabDeliveryResultSchema.shape.mr.unwrap().parse({
    id: gitlabNumericId(row.id), iid, url: row.web_url, title: row.title, state: row.state,
    sourceSha: row.sha, mergeSha: row.merge_commit_sha ?? null, squashSha: row.squash_commit_sha ?? null,
    mergeStatus: row.detailed_merge_status || row.merge_status || 'unknown',
    approved: null, approvedByMe: null, approvalsLeft: null,
  })
  try {
    const approvals = recordOf(await api.request(`${path}/approvals`))
    // Community Edition omits the MR identifiers from this scoped endpoint.
    requireMatch((approvals.id === undefined || gitlabNumericId(approvals.id) === mr.id) &&
      (approvals.iid === undefined || approvals.iid === iid) &&
      (approvals.project_id === undefined || gitlabNumericId(approvals.project_id) === result.projectId) &&
      (approvals.sha === undefined || approvals.sha === mr.sourceSha))
    const approvers = rowsOf(approvals.approved_by).map(item => gitlabNumericId(recordOf(item.user).id))
    const mine = approvers.includes(userId)
    requireMatch(approvals.user_has_approved === undefined || approvals.user_has_approved === mine)
    mr.approvedByMe = mine
    mr.approved = typeof approvals.approved === 'boolean' ? approvals.approved : null
    mr.approvalsLeft = typeof approvals.approvals_left === 'number' ? approvals.approvals_left : null
  } catch {
    result.warnings.push('当前连接无法核对审核通过情况，请在 GitLab 确认。')
  }
  result.mr = mr
  const pipeline = recordOf(row.head_pipeline)
  return pipeline.id ? gitlabNumericId(pipeline.id) : undefined
}

function confirmed(input: Write, mr: MergeRequest | null): boolean {
  if (!mr || mr.sourceSha !== input.sourceSha) return false
  if (input.action === 'create') return mr.state === 'opened' || mr.state === 'merged'
  if (input.action === 'approve') return mr.approvedByMe === true
  return mr.state === 'merged'
}

async function submit(api: DeliveryApi, input: Write, result: GitlabDeliveryResult) {
  const path = `${result.projectId}/merge_requests`
  if (input.action === 'create') {
    const created = recordOf(await api.request(path, {
      write: { method: 'POST', body: { title: input.title, source_branch: input.sourceBranch, target_branch: input.targetBranch } },
    }))
    return gitlabDeliveryResultSchema.shape.mr.unwrap().shape.iid.parse(created.iid)
  }
  await api.request(`${path}/${input.iid}/${input.action}`, {
    write: { method: input.action === 'approve' ? 'POST' : 'PUT', body: { sha: input.sourceSha } },
  })
  return input.iid
}

async function inspectDelivery(
  api: DeliveryApi, input: GitlabDeliveryInput, result: GitlabDeliveryResult, projectUrl: string, userId: string,
) {
  const { projectId } = result
  const read = async (iid: number | null) => iid ? readRequest(api, input, result, projectUrl, userId, iid) : undefined
  const observeBranches = async () => {
    result.targetSha = objectId(await branchHead(api, projectId, input.targetBranch))
    result.sourceHead = input.sourceBranch === input.targetBranch
      ? result.targetSha : await branchHead(api, projectId, input.sourceBranch, true)
  }
  let pipelineId = await read(await findRequest(api, input, projectId))
  await observeBranches()
  if (input.action !== 'read' && !confirmed(input, result.mr)) {
    if (!result.canWrite) throw new DaemonError('E_DENIED', '请核对 GitLab api 授权和项目开发者权限。')
    if (result.sourceHead !== input.sourceSha || result.targetSha !== input.targetSha) {
      throw new DaemonError('E_CONFLICT', 'GitLab 源分支或目标分支已变化，请重新同步和审阅。')
    }
    if (input.action === 'create' ? result.mr !== null : result.mr?.state !== 'opened' || result.mr.sourceSha !== input.sourceSha) {
      throw new DaemonError('E_CONFLICT', '请核对合并请求的状态和源提交。')
    }
    if (input.action === 'approve' && result.mr?.approvedByMe === null) {
      throw new DaemonError('E_DENIED', '无法核对此账号是否已审核，请到 GitLab 处理。')
    }
    const uncertain = new DaemonError('E_UNKNOWN', 'GitLab 写入结果待核对，请回读原合并请求。', 'unknown')
    let iid: number | undefined
    try {
      iid = await submit(api, input, result)
    } catch (error) {
      if (error instanceof DaemonError && error.code === 'E_DENIED') throw error
      // A concurrent creator or a lost response can both leave a valid request.
      // Reconcile from the remote object without repeating the mutation.
      if (error instanceof DaemonError && error.code === 'E_CONFLICT' && input.action !== 'create') throw error
    }
    try {
      pipelineId = await read(iid ?? await findRequest(api, input, projectId))
      await observeBranches()
      if (!confirmed(input, result.mr)) throw uncertain
    } catch { throw uncertain }
  }
  const { mr, warnings } = result
  if (mr && mr.sourceSha !== input.sourceSha || result.sourceHead !== input.sourceSha && mr?.state !== 'merged') {
    warnings.push('源提交已变化或源分支已删除，需重新核对交付内容。')
  }
  const merged = mr?.state === 'merged'
  const expected = merged ? mr.mergeSha ?? mr.squashSha : input.sourceSha
  if (!expected) warnings.push('平台尚未返回实际合入提交，构建和部署版本待核对。')
  if (merged && expected && result.targetSha !== expected) warnings.push('当前目标与合入提交不同，请核对最新内容。')
  try {
    result.pipeline = await readPipeline(api, input, result, projectUrl, expected ?? input.sourceSha, pipelineId)
    if (!result.pipeline) warnings.push('尚未找到对应版本的 GitLab 流水线。')
    else if (!expected || mr && mr.sourceSha !== input.sourceSha) result.pipeline.matches = false
  } catch { warnings.push('无法读取 GitLab 流水线，请核对项目权限和流水线编号。') }
  if (input.environment) {
    try {
      result.deployment = await readDeployment(api, result, input.environment, expected ?? input.sourceSha)
      if (!result.deployment) warnings.push('指定环境尚未找到部署记录。')
      else if (!expected || mr && mr.sourceSha !== input.sourceSha || input.pipelineId && !result.pipeline) {
        result.deployment.matches = false
      }
    } catch { warnings.push('无法核对 GitLab 部署记录，请核对环境和项目权限。') }
  }
  return result
}

/** Each installed daemon owns its in-flight locks. RuntimeCommands persists the command UUID and payload digest. */
export function createGitlabDelivery(ports: Pick<GitlabWorkspacePorts, 'workspace' | 'assertWorkspace' | 'credentials'>) {
  const writing = new Set<string>()
  const permissions = new GitlabIssueAdapter(ports.credentials)
  return async (input: GitlabDeliveryInput, signal?: AbortSignal): Promise<GitlabDeliveryResult> => {
    const workspace = await ports.workspace(input.expectedRoot)
    const active = signal ?? AbortSignal.timeout(55_000)
    const bindings = integrationSnapshot().bindings.filter(binding => binding.enabled && binding.connectionId === input.connectionId &&
      binding.scope === input.projectPath && (!input.bindingId || input.bindingId === binding.id))
    const binding = bindings[0]
    if (bindings.length !== 1 || input.bindingRevision !== undefined && binding.revision !== input.bindingRevision) {
      throw new DaemonError('E_CONFLICT', '请核对当前项目的 GitLab 仓库绑定及修订。')
    }
    const pin = {
      expectedRoot: input.expectedRoot, bindingId: binding.id, bindingRevision: binding.revision,
      connectionRevision: input.connectionRevision,
    }
    const guard = () => {
      ports.assertWorkspace(workspace)
      const current = resolveBinding(pin)
      requireMatch(current.connection.public.providerId === 'gitlab' && current.connection.public.id === input.connectionId &&
        current.connection.instanceId === input.instanceId && current.binding.scope === input.projectPath)
    }
    try {
      guard()
      const { connection } = await activateBinding(pin, 'repository.read')
      guard()
      const api = new DeliveryApi(connection, ports.credentials, active, guard)
      const project = projectOf(await api.request(encodeURIComponent(input.projectPath)))
      const base = connection.public.config.baseUrl.replace(/\/+$/, '')
      requireMatch(project.path === input.projectPath && (!input.projectId || project.id === input.projectId) &&
        project.url === `${base}/${project.path}`)
      const permission = await permissions.inspect(connection, undefined, active)
      guard()
      if (permission.read !== 'verified' || !permission.user || permission.user.state !== 'active') {
        throw new DaemonError('E_DENIED', '无法核对 GitLab 账号及读取权限。')
      }
      const result: GitlabDeliveryResult = {
        projectId: project.id, projectPath: project.path, sourceSha: input.sourceSha, sourceHead: null,
        targetSha: '', canWrite: permission.write === 'granted' && (project.accessLevel ?? 0) >= 30,
        mr: null, pipeline: null, deployment: null, warnings: [],
      }
      const key = JSON.stringify([input.instanceId, project.id, input.sourceBranch, input.targetBranch])
      const write = input.action !== 'read'
      if (write && writing.has(key)) throw new DaemonError('E_BUSY', '此分支的审核操作正在执行，请稍后回读。')
      if (write) writing.add(key)
      try {
        await inspectDelivery(api, input, result, project.url, permission.user.id)
        guard()
        return gitlabDeliveryResultSchema.parse(result)
      } catch (error) {
        if (api.writeMayHaveCompleted) {
          throw new DaemonError('E_UNKNOWN', 'GitLab 可能已接收本次操作，请回读原审核请求。', 'unknown')
        }
        throw error
      } finally {
        if (write) writing.delete(key)
      }
    } catch (error) {
      if (error instanceof DaemonError) throw error
      if (error instanceof IntegrationError && error.kind === 'denied') throw new DaemonError('E_DENIED', '请核对 GitLab 连接及权限。')
      if (error instanceof IntegrationError && error.kind === 'conflict') throw new DaemonError('E_CONFLICT', 'GitLab 绑定或连接已变化。')
      throw new DaemonError('E_UNKNOWN', '无法核对 GitLab 返回结果，请重新读取。', 'unknown')
    }
  }
}

import { DaemonError } from '@main/platform/errors'
import { integrationFetch, recordOf, rowsOf } from '@main/services/integrations/transport'
import type { ResolvedConnection } from '@main/services/integrations/types'
import { proxiedFetch } from '@main/services/proxy'
import type { JenkinsBinding, JenkinsDeliveryInput } from '@shared/jenkins-delivery'
import { jenkinsAuthorization } from './jenkins'

type Row = Record<string, unknown>
const parameterTree = 'actions[parameters[name,value]]'
const receiptTree = `number,url,queueId,building,result,actions[parameters[name,value],lastBuiltRevision[SHA1]],artifacts[relativePath]`
const definitions = 'parameterDefinitions[name,type,choices]'

export function requireJenkinsMatch(matches: boolean): asserts matches {
  if (!matches) throw new DaemonError('E_CONFLICT', 'Jenkins 作业、队列、构建或回执与本次交付不一致。')
}

function encodePath(value: string, separator = '/') {
  return value.split('/').map(encodeURIComponent).join(separator)
}

function parameterRows(row: Row) {
  return rowsOf(row.actions ?? []).flatMap(action => action.parameters ? rowsOf(action.parameters) : [])
}

export function jenkinsParameters(binding: JenkinsBinding, input: JenkinsDeliveryInput, commandId?: string) {
  const values = new Map(Object.entries(binding.parameters ?? {}))
  if (binding.branchParameter) values.set(binding.branchParameter, input.branch)
  if (binding.environmentParameter) values.set(binding.environmentParameter, input.environment)
  if (binding.shaParameter) values.set(binding.shaParameter, input.sha)
  if (binding.commandParameter && commandId) values.set(binding.commandParameter, commandId)
  return values
}

export function matchesParameters(row: Row, values: Map<string, string>) {
  const parameters = parameterRows(row)
  for (const [name, expected] of values) {
    const found = parameters.filter(item => item.name === name)
    if (found.length !== 1 || !['boolean', 'string'].includes(typeof found[0].value) ||
        String(found[0].value) !== expected) return false
  }
  return true
}

function triggerBlock(job: Row, binding: JenkinsBinding, values: Map<string, string>) {
  if (!binding.shaParameter) return '此作业仅支持回读，请先配置完整 SHA 参数。'
  if (job.buildable !== true || job.disabled === true) return '此作业当前无法构建。'
  if (job.inQueue === true) return '此作业已有排队请求，请先核对队列。'
  // Jenkins can also expose the same property as a legacy job action.
  const properties = rowsOf(job.property ?? []).filter(item => Array.isArray(item.parameterDefinitions))
  const groups = properties.length ? properties : rowsOf(job.actions ?? []).filter(item => Array.isArray(item.parameterDefinitions))
  if (groups.length !== 1) return '无法核对 Jenkins 作业的参数定义。'
  const params = rowsOf(groups[0].parameterDefinitions)
  for (const [name, value] of values) {
    const found = params.filter(item => item.name === name)
    if (found.length !== 1) return '项目绑定的参数与 Jenkins 作业定义不一致。'
    const { type, choices } = found[0]
    if (type === 'StringParameterDefinition' || type === 'TextParameterDefinition') continue
    if (name === binding.commandParameter) return '命令标识需要文本参数。'
    if (type === 'BooleanParameterDefinition' && ['true', 'false'].includes(value)) continue
    if (type === 'ChoiceParameterDefinition' && Array.isArray(choices) && choices.includes(value)) continue
    return '作业参数类型或可选值与本次交付不匹配。'
  }
  if (params.some(item => ['DEPLOY_ENV', 'TARGET_ENV', 'ENVIRONMENT'].includes(String(item.name)) &&
      values.get(String(item.name)) !== binding.environment)) return '请显式绑定作业的目标环境。'
  if (params.some(item => item.name === 'VALIDATE_ONLY')) {
    const validate = binding.mode === 'build'
    if (values.get('VALIDATE_ONLY') !== String(validate)) return '请明确设置与构建或部署模式一致的 VALIDATE_ONLY。'
    if (params.some(item => item.name === 'VALIDATION_SHA') && (validate !== (binding.shaParameter === 'VALIDATION_SHA'))) {
      return '请核对验证构建和正式发布所使用的 SHA 参数。'
    }
  }
  return null
}

/** Only the configured Jenkins origin, context path, job and numeric handles are addressable. */
export class JenkinsJob {
  readonly url: string
  private readonly base: string
  private readonly headers: { Authorization: string }

  constructor(
    connection: ResolvedConnection, readonly binding: JenkinsBinding,
    private readonly signal: AbortSignal, private readonly guard: () => void,
  ) {
    this.base = connection.public.config.baseUrl
    this.headers = { Authorization: jenkinsAuthorization(connection) }
    this.url = `${this.base}/job/${encodePath(binding.job, '/job/')}/`
  }

  private async json(url: string, tree?: string, optional = false): Promise<Row | null> {
    this.guard()
    const endpoint = tree ? `${url}api/json?tree=${encodeURIComponent(tree)}` : url
    const response = await integrationFetch(endpoint, { headers: this.headers, signal: this.signal })
    this.guard()
    if (response.status === 404 && optional) return null
    if (response.status === 401 || response.status === 403) throw new DaemonError('E_DENIED', '请核对 Jenkins 作业读取权限。')
    if (!response.ok) throw new DaemonError('E_UNAVAILABLE', `Jenkins 回读失败（HTTP ${response.status}）。`)
    return recordOf(await response.json())
  }

  async preflight(values: Map<string, string>) {
    const job = await this.json(this.url, `fullName,url,buildable,disabled,inQueue,property[${definitions}],actions[${definitions}]`)
    requireJenkinsMatch(!!job && job.fullName === this.binding.job && job.url === this.url)
    return triggerBlock(job, this.binding, values)
  }

  async submit(values: Map<string, string>) {
    this.guard()
    const endpoint = `${this.url}buildWithParameters`
    // A 303 can identify a coalesced queue item. Never follow it with credentials.
    const response = await proxiedFetch(endpoint, {
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(15_000)]), redirect: 'manual', method: 'POST',
      headers: { ...this.headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams([...values]).toString(),
    })
    await response.body?.cancel().catch(() => {})
    if ([401, 403].includes(response.status)) throw new DaemonError('E_DENIED', '请核对 Jenkins 作业的构建权限。')
    if ([400, 404, 405, 409, 422].includes(response.status)) throw new DaemonError('E_CONFLICT', 'Jenkins 拒绝了作业或参数，请重新核对。')
    const location = response.headers.get('location')
    const target = location && URL.parse(location, endpoint)
    // ParametersDefinitionProperty redirects back to the job when scheduling is refused.
    if ((response.status === 302 || response.status === 303) && target && target.href === this.url) {
      throw new DaemonError('E_CONFLICT', 'Jenkins 拒绝了本次排队，请核对作业状态。')
    }
    const id = target && Number(/\/queue\/item\/([1-9]\d*)\/?$/.exec(target.pathname)?.[1])
    if (![201, 303].includes(response.status) || !id || !Number.isSafeInteger(id) ||
        target.href.replace(/\/$/, '') !== `${this.base}/queue/item/${id}`) {
      throw new DaemonError('E_UNKNOWN', 'Jenkins 队列回执待核对。', 'unknown')
    }
    return id
  }

  async queue(id: number, values: Map<string, string>) {
    const item = await this.json(`${this.base}/queue/item/${id}/`,
      `id,cancelled,task[url],executable[number,url],${parameterTree}`, true)
    if (!item) return null
    requireJenkinsMatch(item.id === id && recordOf(item.task).url === this.url && matchesParameters(item, values))
    const executable = recordOf(item.executable)
    if (item.executable) requireJenkinsMatch(item.cancelled !== true && Number.isSafeInteger(executable.number) &&
      executable.url === `${this.url}${executable.number}/`)
    return { cancelled: item.cancelled === true, buildNumber: executable.number }
  }

  async recover(values: Map<string, string>, queueId?: number, suppliedBuild?: number) {
    const candidates = new Map<unknown, unknown>()
    // Never infer a lost trigger from a matching revision or the most recent build.
    if (!queueId) {
      if (!this.binding.commandParameter || !values.has(this.binding.commandParameter)) return null
      const queue = await this.json(`${this.base}/queue/`, `items[id,task[url],${parameterTree}]`)
      for (const row of rowsOf(queue?.items)) {
        if (recordOf(row.task).url === this.url && matchesParameters(row, values)) candidates.set(row.id, undefined)
      }
    }
    const history = await this.json(this.url, `builds[number,queueId,${parameterTree}]{0,50}`)
    for (const row of rowsOf(history?.builds)) {
      if (queueId && row.queueId !== queueId) continue
      if (!matchesParameters(row, values)) continue
      requireJenkinsMatch(Number.isSafeInteger(row.number) && candidates.get(row.queueId) === undefined)
      candidates.set(row.queueId, row.number)
    }
    // Outside the recent history window, build() must verify the original command parameter.
    if (!queueId && !candidates.size && suppliedBuild) return { queueId: undefined, buildNumber: suppliedBuild }
    if (candidates.size !== 1) return null
    const [[id, buildNumber]] = candidates
    requireJenkinsMatch(typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
    return { queueId: id, buildNumber }
  }

  async build(number: number, values: Map<string, string>, queueId?: number) {
    const url = `${this.url}${number}/`
    const build = await this.json(url, receiptTree)
    requireJenkinsMatch(!!build && build.number === number && build.url === url &&
      (!queueId || build.queueId === queueId) && matchesParameters(build, values))
    const artifact = this.binding.receiptArtifact
    const receipt = artifact && build.result === 'SUCCESS' &&
      rowsOf(build.artifacts ?? []).some(row => row.relativePath === artifact)
      ? await this.json(`${url}artifact/${encodePath(artifact)}`) : null
    return { build, receipt, url }
  }
}

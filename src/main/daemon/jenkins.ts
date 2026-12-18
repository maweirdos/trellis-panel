import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { DaemonError } from '@main/platform/errors'
import { readBounded, writeAtomic } from '@main/platform/files'
import { inspectJenkinsConnection } from '@main/services/integrations/providers/jenkins'
import { readJenkinsEvidence } from '@main/services/integrations/providers/jenkins-evidence'
import { JenkinsJob, jenkinsParameters, requireJenkinsMatch } from '@main/services/integrations/providers/jenkins-job'
import { activateBinding, resolveBinding } from '@main/services/integrations/service'
import { IntegrationError } from '@main/services/integrations/types'
import {
  JENKINS_DELIVERY_DAEMON, jenkinsDeliveryReadSchema, jenkinsDeliveryResultSchema,
  jenkinsDeliveryTriggerSchema, parseJenkinsBinding, type JenkinsDeliveryInput, type JenkinsDeliveryResult,
} from '@shared/jenkins-delivery'
import type { DaemonCapabilityKernelPorts } from './capabilities/ports'
import type { ProviderRegistration } from './provider-domain'

const positiveId = z.number().int().positive().safe()
const intentSchema = z.strictObject({
  commandId: z.string().uuid(), queueId: positiveId.optional(), buildNumber: positiveId.optional(),
  failed: z.boolean().optional(), owner: z.string().length(64).optional(),
})
type Intent = z.infer<typeof intentSchema>
type Ports = Pick<DaemonCapabilityKernelPorts, 'context' | 'scope' | 'assertOwner'>

function pending(result: JenkinsDeliveryResult) {
  result.status = 'unknown'
  result.warnings.push('原请求尚未取得唯一的 Jenkins 队列或构建回执，请核对原作业。')
}

async function observe(
  job: JenkinsJob, input: JenkinsDeliveryInput, result: JenkinsDeliveryResult,
  save: (intent: Intent) => void,
) {
  const values = jenkinsParameters(job.binding, input, result.commandId)
  if (!result.buildNumber) {
    const item = result.queueId ? await job.queue(result.queueId, values) : null
    if (item?.cancelled) {
      result.status = 'failed'
    } else if (item) {
      result.buildNumber = positiveId.optional().parse(item.buildNumber)
      result.status = 'queued'
    } else {
      const recovered = await job.recover(values, result.queueId, input.action === 'read' ? input.buildNumber : undefined)
      if (!recovered) return pending(result)
      result.queueId = recovered.queueId
      result.buildNumber = positiveId.optional().parse(recovered.buildNumber)
      result.status = 'queued'
    }
    if (result.commandId && result.queueId && result.buildNumber) {
      // The queue entry can expire before the build or its artifacts are readable.
      save({ commandId: result.commandId, queueId: result.queueId, buildNumber: result.buildNumber })
    }
  }
  if (result.buildNumber) {
    const observed = await job.build(result.buildNumber, values, result.queueId)
    result.queueId = positiveId.optional().parse(observed.build.queueId)
    readJenkinsEvidence(input, job.binding, result, observed)
  }
  const { commandId, queueId, buildNumber, status } = result
  if (commandId) save({ commandId, queueId, buildNumber, failed: status === 'failed' })
}

async function deliver(job: JenkinsJob, input: JenkinsDeliveryInput, directory: string, guard: () => void) {
  const { binding } = job
  // RuntimeCommands protects one UUID. This additional key prevents a second
  // UUID (including after restart) from replaying the same remote operation.
  const identity = [input.instanceId, binding.job, input.repository, input.sha, input.environment,
    [...jenkinsParameters(binding, input)].sort()]
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  const owner = createHash('sha256').update(JSON.stringify([
    input.expectedRoot, input.connectionId, input.connectionRevision, input.bindingId, input.bindingRevision,
    input.branch, binding.mode,
    binding.commandParameter, binding.receiptArtifact,
  ])).digest('hex')
  const file = join(directory, 'jenkins-delivery', `${key}.json`)
  const load = () => existsSync(file) ? intentSchema.parse(JSON.parse(readBounded(file, 1024))) : undefined
  const save = (intent: Intent) => {
    guard()
    writeAtomic(file, JSON.stringify(intentSchema.parse({ ...intent, owner })), { retryWindowsRename: true })
  }
  const result: JenkinsDeliveryResult = {
    job: binding.job, url: job.url, mode: binding.mode, environment: binding.environment, sha: input.sha,
    canTrigger: false, status: 'idle', warnings: [],
  }
  const block = await job.preflight(jenkinsParameters(binding, input, input.commandId ?? '00000000-0000-4000-8000-000000000000'))
  guard()
  const intent = load()
  if (input.action === 'read') {
    if (input.commandId && input.commandId !== intent?.commandId) {
      throw new DaemonError('E_CONFLICT', '未找到原 Jenkins 请求，请核对项目、作业和命令编号。')
    }
    if (intent && (!intent.failed || input.commandId)) {
      requireJenkinsMatch((!intent.owner || intent.owner === owner) &&
        (!input.queueId || input.queueId === intent.queueId) &&
        (!input.buildNumber || !intent.buildNumber || input.buildNumber === intent.buildNumber))
      result.commandId = intent.commandId
      result.queueId = intent.queueId
      // A refusal or a cancelled queue has no executable to rediscover after expiry.
      if (intent.failed && !intent.buildNumber) {
        requireJenkinsMatch(!input.buildNumber)
        result.status = 'failed'
        return result
      }
      // A supplied number outside recent history must match the original queue in job.build.
      result.buildNumber = intent.buildNumber ?? (intent.queueId ? input.buildNumber : undefined)
    } else {
      result.queueId = input.queueId
      result.buildNumber = input.buildNumber
    }
    if (!result.commandId && !result.queueId && !result.buildNumber) {
      result.canTrigger = !block
      if (block) result.warnings.push(block)
      return result
    }
    await observe(job, input, result, save)
    if (input.buildNumber) requireJenkinsMatch(result.buildNumber === input.buildNumber)
    return result
  }

  if (intent && (!intent.failed || intent.commandId === input.commandId)) {
    throw new DaemonError('E_CONFLICT', '该提交已有 Jenkins 请求，请先回读原作业。')
  }
  if (block) throw new DaemonError('E_DENIED', block)
  const { commandId } = input
  const values = jenkinsParameters(binding, input, commandId)
  save({ commandId })
  result.commandId = commandId
  try {
    result.queueId = await job.submit(values)
  } catch (error) {
    if (error instanceof DaemonError && ['E_CONFLICT', 'E_DENIED'].includes(error.code)) {
      save({ commandId, failed: true })
      throw error
    }
    // Only a unique original command marker can recover a lost Location.
  }
  try {
    if (result.queueId) save({ commandId, queueId: result.queueId })
    await observe(job, input, result, save)
    guard()
    return jenkinsDeliveryResultSchema.parse(result)
  } catch (error) {
    // A permission or binding change during readback cannot undo an accepted POST.
    const detail = error instanceof DaemonError && error.code === 'E_DENIED' ? '请核对读取权限。' : ''
    throw new DaemonError('E_UNKNOWN', `请回读原 Jenkins 请求。${detail}`, 'unknown')
  }
}

export function installJenkinsDomain(domain: ProviderRegistration, ports: Ports) {
  const active = new Set<string>()
  async function run(input: JenkinsDeliveryInput, signal?: AbortSignal) {
    const workspace = ports.scope.capture(input.expectedRoot)
    const timeout = signal ?? AbortSignal.timeout(55_000)
    try {
      const { binding, connection } = await activateBinding(input, input.action === 'trigger' ? 'ci.trigger' : 'ci.read')
      const config = parseJenkinsBinding(binding.scope)
      requireJenkinsMatch(!!config && config.repository === input.repository && config.environment === input.environment)
      const guard = () => {
        ports.assertOwner()
        ports.scope.assert(workspace)
        timeout.throwIfAborted()
        const current = resolveBinding(input)
        requireJenkinsMatch(current.binding.scope === binding.scope && current.connection.public.providerId === 'jenkins' &&
          current.connection.public.id === input.connectionId && current.connection.instanceId === input.instanceId)
      }
      guard()
      await inspectJenkinsConnection(connection, timeout)
      guard()
      const job = new JenkinsJob(connection, config, timeout, guard)
      if (active.has(job.url)) throw new DaemonError('E_BUSY', '正在核对此 Jenkins 作业，请稍后刷新。')
      active.add(job.url)
      try {
        const result = await deliver(job, input, ports.context.directory, guard)
        if (input.action === 'read') guard()
        return result
      } finally {
        active.delete(job.url)
      }
    } catch (error) {
      if (error instanceof DaemonError) throw error
      if (error instanceof IntegrationError && error.kind === 'denied') throw new DaemonError('E_DENIED', error.message)
      if (error instanceof IntegrationError && ['conflict', 'invalid'].includes(error.kind)) {
        throw new DaemonError('E_CONFLICT', 'Jenkins 连接或绑定已变化。')
      }
      if (error instanceof IntegrationError && error.kind === 'upstream') {
        throw new DaemonError('E_UNAVAILABLE', error.message)
      }
      throw new DaemonError('E_UNAVAILABLE', '无法核对 Jenkins 作业，请检查连接和作业回执。')
    }
  }
  domain.add(JENKINS_DELIVERY_DAEMON.read, jenkinsDeliveryReadSchema, jenkinsDeliveryResultSchema, run)
  domain.add(JENKINS_DELIVERY_DAEMON.trigger, jenkinsDeliveryTriggerSchema, jenkinsDeliveryResultSchema, run)
}

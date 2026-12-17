import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { teamIdSchema } from '../../../src/shared/team-platform'
import { teamTaskProgressResourceIdSchema } from '../../../src/shared/team-task-progress'
import { teamExecutionCommandSchema, teamExecutionReadQuerySchema, teamTaskIdentity } from '../../../src/shared/team-task-execution'
import { teamRemoteRuntimeInputSchema } from '../../../src/shared/team-remote-runtime'
import type { TeamAuthentication } from './auth'
import type { TeamStore } from './store-client'
import { TeamServiceError } from './errors'
import { executionInputCommandSchema, executionInputReadQuerySchema, executionInputSelectionIdSchema } from '../../../src/shared/team-execution-input'
import { teamRuleDeliveryReviewCommandSchema, teamRuleDeliverySyncCommandSchema, teamRuleDeliveryTaskQuerySchema } from '../../../src/shared/team-rule-delivery-history'

const paramsSchema = z.object({ projectId: teamIdSchema, taskId: teamTaskProgressResourceIdSchema }).strict()
const path = '/api/projects/:projectId/crux/tasks/:taskId/executions'
export async function registerTaskExecutionRoutes(api: FastifyInstance, store: TeamStore, auth: TeamAuthentication): Promise<void> {
  api.post(path + '/remote-runtime', { bodyLimit: 8192 }, async request => {
    const { actor } = auth.principal(request)
    if (actor.kind !== 'device') throw new TeamServiceError('FORBIDDEN', 'An active paired device is required', 403)
    const params = paramsSchema.parse(request.params)
    const body = teamRemoteRuntimeInputSchema.parse(request.body)
    if (body.task.projectId !== params.projectId || body.task.taskId !== params.taskId) {
      throw new TeamServiceError('EXECUTION_SCOPE_CONFLICT', 'Route and runtime task differ', 409)
    }
    return { ok: true, value: await store.call('remoteRuntime', { actor, body }) }
  })
  const version = (body: unknown): void => {
    if (body && typeof body === 'object' && 'contractVersion' in body && body.contractVersion !== 2) throw new TeamServiceError('UNSUPPORTED_EXECUTION_VERSION', 'Execution contract version 2 is required', 409)
  }
  api.get(path, async request => {
    if (!request.query || typeof request.query !== 'object' || !('contractVersion' in request.query) || request.query.contractVersion !== '2') throw new TeamServiceError('UNSUPPORTED_EXECUTION_VERSION', 'Execution contract version 2 is required', 409)
    const params = paramsSchema.parse(request.params), query = teamExecutionReadQuerySchema.parse(request.query)
    return { ok: true, value: await store.call('taskExecutionRead', { actor: auth.principal(request).actor, task: { ...params, instanceId: query.instanceId, spaceId: query.spaceId, taskCreatedAt: query.taskCreatedAt } }) }
  })
  for (const [suffix, operation] of [
    ['/commands', 'taskExecutionCommand'], ['/reconcile', 'taskExecutionReconcile'], ['/cancel-claim', 'taskExecutionCancelClaim'],
  ] as const) {
    api.post(path + suffix, async request => {
      const params = paramsSchema.parse(request.params); version(request.body)
      const command = teamExecutionCommandSchema.parse(request.body)
      if (command.task.projectId !== params.projectId || command.task.taskId !== params.taskId) throw new TeamServiceError('EXECUTION_SCOPE_CONFLICT', 'Route and original command target differ', 409)
      return { ok: true, value: await store.call(operation, { actor: auth.principal(request).actor, body: command }) }
    })
  }
  api.get(path + '/:executionId', async request => {
    if (!request.query || typeof request.query !== 'object' || !('contractVersion' in request.query) || request.query.contractVersion !== '2') throw new TeamServiceError('UNSUPPORTED_EXECUTION_VERSION', 'Execution contract version 2 is required', 409)
    const { executionId, ...params } = paramsSchema.extend({ executionId: teamIdSchema }).strict().parse(request.params), query = teamExecutionReadQuerySchema.parse(request.query)
    return { ok: true, value: await store.call('taskExecutionHistory', { actor: auth.principal(request).actor, executionId, task: { ...params, instanceId: query.instanceId, spaceId: query.spaceId, taskCreatedAt: query.taskCreatedAt } }) }
  })
  const inputParams = paramsSchema.extend({ executionId: teamIdSchema }).strict()
  api.get(path + '/:executionId/artifacts/:versionId', async request => {
    const { executionId, versionId, ...params } = inputParams.extend({ versionId: teamIdSchema }).strict().parse(request.params)
    const { contractVersion: _version, ...scope } = teamExecutionReadQuerySchema.parse(request.query)
    return { ok: true, value: await store.call('taskExecutionArtifact', { actor: auth.principal(request).actor, executionId, versionId, task: { ...params, ...scope } }) }
  })
  const inputPath = path + '/:executionId/inputs'
  for (const [suffix, operation] of [['/commands', 'executionInputCommand'], ['/reconcile', 'executionInputReconcile']] as const) {
    api.post(inputPath + suffix, async request => {
      const params = inputParams.parse(request.params); version(request.body)
      const command = executionInputCommandSchema.parse(request.body)
      if (command.task.projectId !== params.projectId || command.task.taskId !== params.taskId || command.expectedExecutionId !== params.executionId) throw new TeamServiceError('EXECUTION_SCOPE_CONFLICT', 'Route and original captured input differ', 409)
      return { ok: true, value: await store.call(operation, { actor: auth.principal(request).actor, body: command }) }
    })
  }
  api.get(inputPath, async request => {
    const { executionId, ...params } = inputParams.parse(request.params), { purpose, contractVersion: _version, ...scope } = executionInputReadQuerySchema.parse(request.query)
    return { ok: true, value: await store.call('executionInputRead', { actor: auth.principal(request).actor, executionId, task: { ...params, ...scope }, purpose }) }
  })
  api.get(inputPath + '/resources/:selectionId', async request => {
    const { executionId, selectionId, ...params } = inputParams.extend({ selectionId: executionInputSelectionIdSchema }).strict().parse(request.params)
    const { purpose, contractVersion: _version, ...scope } = executionInputReadQuerySchema.parse(request.query)
    return { ok: true, value: await store.call('executionInputResource', { actor: auth.principal(request).actor, executionId, selectionId, task: { ...params, ...scope }, purpose }) }
  })
  const ruleDeliveryPath = path + '/:executionId/rule-delivery'
  api.get(ruleDeliveryPath, async request => {
    const { executionId, ...params } = inputParams.parse(request.params)
    const query = z.object({ ...teamRuleDeliveryTaskQuerySchema.shape, contractVersion: z.coerce.number().pipe(z.literal(1)) }).strict().parse(request.query)
    const { contractVersion: _version, ...taskQuery } = query
    return { ok: true, value: await store.call('ruleDeliveryRead', { actor: auth.principal(request).actor, ...params, executionId, ...taskQuery }) }
  })
  api.post(ruleDeliveryPath + '/sync', async request => {
    const { executionId, ...params } = inputParams.parse(request.params)
    const command = teamRuleDeliverySyncCommandSchema.parse(request.body)
    if (command.task.projectId !== params.projectId || command.task.taskId !== params.taskId
      || !command.deliveries.every(item => item.executionId === executionId)) throw new TeamServiceError('RULE_DELIVERY_SCOPE_CONFLICT', 'Route and original sync command differ', 409)
    return { ok: true, value: await store.call('ruleDeliverySyncCommand', { actor: auth.principal(request).actor, ...params, executionId, body: command }) }
  })
  api.post(ruleDeliveryPath + '/reviews', async request => {
    const { executionId, ...params } = inputParams.parse(request.params)
    const command = teamRuleDeliveryReviewCommandSchema.parse(request.body)
    if (command.task.projectId !== params.projectId || command.task.taskId !== params.taskId || command.executionId !== executionId) throw new TeamServiceError('RULE_DELIVERY_SCOPE_CONFLICT', 'Route and original review command differ', 409)
    return { ok: true, value: await store.call('ruleDeliveryReviewCommand', { actor: auth.principal(request).actor, ...params, executionId, body: command }) }
  })
  api.get(ruleDeliveryPath + '/commands/:commandId', async request => {
    const { executionId, commandId, ...params } = inputParams.extend({ commandId: teamIdSchema }).strict().parse(request.params)
    const taskQuery = teamRuleDeliveryTaskQuerySchema.parse(request.query)
    return { ok: true, value: await store.call('ruleDeliveryReceipt', { actor: auth.principal(request).actor, ...params, executionId, commandId, ...taskQuery }) }
  })
}

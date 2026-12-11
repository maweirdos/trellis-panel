import { z } from 'zod'
import { taskPlanningQuerySchema } from '../../../shared/task-planning'
import { nativePreparationPinSchema } from '../../../shared/native-task-preparation'
import { teamTaskRefSchema } from '../../../shared/team-task-execution'
import { taskInputCanonical } from '../../../shared/team-canonical'
import { taskInputBundleSchema } from '../../../shared/team-task-inputs'
import { teamCodeResourceSchema } from '../../../shared/team-code-resources'
import { agentAttachment } from '../crux/post-attachments'
import { cruxWorkProjectIdentity } from '../crux/work-project'
import { hash, readRegular } from '../private-conversations/files'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const taskPlanningFileSchema = z.object({
  path: z.string().min(1).max(8192),
  body: z.string().max(200_000),
  digest,
  bytes: z.number().int().nonnegative()
}).strict()

export const taskPlanningSourceSchema = z.object({
  version: z.literal(1),
  query: taskPlanningQuerySchema,
  pin: nativePreparationPinSchema,
  task: teamTaskRefSchema,
  taskUpdatedAt: z.string(),
  title: z.string(),
  description: z.string(),
  acceptanceCriteria: z.array(z.string()),
  inputBundle: taskInputBundleSchema.nullable(),
  resource: teamCodeResourceSchema.nullable(),
  resourceSelection: z.string(),
  root: z.string().min(1).max(8192),
  directoryIdentity: digest,
  repository: z.string(),
  documents: z.array(taskPlanningFileSchema).max(80),
  observations: z.array(taskPlanningFileSchema).max(64),
  attachments: z.array(agentAttachment).optional(),
  digest
}).strict()

export type TaskPlanningSource = z.infer<typeof taskPlanningSourceSchema>

export const taskPlanningSourceDigest = (source: Omit<TaskPlanningSource, 'digest'>): string =>
  hash(taskInputCanonical(source))

export function assertTaskPlanningSource(source: TaskPlanningSource): void {
  const { digest: expected, ...body } = source
  if (taskPlanningSourceDigest(body) !== expected || cruxWorkProjectIdentity(source.root) !== source.directoryIdentity) {
    throw Error('原规划来源或物理目录身份已变化。')
  }
  for (const file of source.observations) {
    const current = readRegular(source.root, file.path, 256 * 1024)
    if (current.bytes.length !== file.bytes || hash(current.bytes) !== file.digest) {
      throw Error(`固定工程资料已变化：${file.path}`)
    }
  }
}

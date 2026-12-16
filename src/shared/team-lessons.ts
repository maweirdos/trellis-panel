import { z } from 'zod'
import { governanceApplicabilitySchema, governanceIdentityShape } from './team-governance'
import { teamCommandIdSchema, teamCommandReplySchema, teamIdSchema, teamPageInputSchema, teamPageSchema } from './team-platform'
import { teamTaskProgressResourceIdSchema } from './team-task-progress'
import { teamExecutionNodeIdSchema, teamTaskRefSchema } from './team-task-execution'
import { executionVersionRefSchema } from './team-execution-artifacts'

const counter = z.number().int().nonnegative().safe()
const serial = counter.min(1)
export const LESSON_TEXT_LIMIT = 2000
const text = z.string().trim().min(1).max(LESSON_TEXT_LIMIT)
export const lessonScopeSchema = z.object({ workspaceKey: z.string().min(1).max(2048), spaceId: teamTaskProgressResourceIdSchema }).strict()

/** A correction a developer leaves while the task is still running. Independent of governance_packages. */
export const lessonStatusSchema = z.enum(['draft', 'submitted', 'returned', 'approved', 'ignored'])
export const lessonSourceRefSchema = z.object({
  task: teamTaskRefSchema, executionId: teamIdSchema, nodeId: teamExecutionNodeIdSchema,
  attempt: serial, checkpoint: executionVersionRefSchema.optional(),
  correctionKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict()
export const lessonSuggestionSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/), title: z.string().trim().min(1).max(300), text,
  applicability: governanceApplicabilitySchema,
}).strict()
const lessonSourceSchema = lessonSourceRefSchema.extend({
  taskUpdatedAt: z.string().min(1).max(100),
  codeRevision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
  sourceRevisionDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
const lessonTargetSchema = z.object({ packageId: teamIdSchema, packageRevision: serial, preparedById: teamIdSchema,
  base: executionVersionRefSchema.optional() }).strict()
export const lessonRecordSchema = z.object({
  ...governanceIdentityShape,
  projectId: teamIdSchema, lessonId: teamIdSchema, spaceId: teamTaskProgressResourceIdSchema, revision: serial, status: lessonStatusSchema,
  title: z.string().trim().min(1).max(300), text,
  applicability: governanceApplicabilitySchema, source: lessonSourceSchema,
  submittedById: teamIdSchema, createdById: teamIdSchema, deviceId: teamIdSchema.nullable(),
  decidedById: teamIdSchema.nullable(), decidedAt: counter.nullable(), decisionReason: z.string().trim().max(2000).nullable(),
  /** Set once approved; points at the exact published governance version. */
  publishedPackageId: teamIdSchema.nullable(), publishedVersionId: teamIdSchema.nullable(),
  target: lessonTargetSchema.optional(),
  createdAt: counter, updatedAt: counter,
}).strict().refine(value => (value.status === 'approved') === (value.publishedVersionId !== null && value.publishedPackageId !== null), 'Approved lessons must point at one published version')

export const lessonListSchema = z.object({ ...governanceIdentityShape, projectId: teamIdSchema, spaceId: teamTaskProgressResourceIdSchema,
  page: teamPageSchema(lessonRecordSchema) }).strict()
export const lessonListInputSchema = lessonScopeSchema.omit({ workspaceKey: true }).extend({ status: lessonStatusSchema.optional(), taskId: teamTaskProgressResourceIdSchema.optional(),
  cursor: teamPageInputSchema.shape.cursor, limit: teamPageInputSchema.shape.limit }).strict()
export const lessonListDesktopSchema = lessonListInputSchema.extend({ workspaceKey: lessonScopeSchema.shape.workspaceKey }).strict()
export const lessonReadInputSchema = lessonScopeSchema.extend({ lessonId: teamIdSchema }).strict()

const envelope = { commandId: teamCommandIdSchema, expectedEpoch: teamIdSchema }
const packageTarget = { packageId: teamIdSchema, expectedPackageRevision: serial }
export const lessonCommandSchema = z.discriminatedUnion('action', [
  /** Ordinary members save a draft; it never enters task inputs by itself. */
  z.object({ ...envelope, action: z.literal('save'), lessonId: teamIdSchema, expectedRevision: serial.nullable(), title: z.string().trim().min(1).max(300), text,
    applicability: governanceApplicabilitySchema, source: lessonSourceRefSchema }).strict(),
  z.object({ ...envelope, action: z.literal('submit'), lessonId: teamIdSchema, expectedRevision: serial }).strict(),
  z.object({ ...envelope, action: z.literal('return'), lessonId: teamIdSchema, expectedRevision: serial, reason: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ ...envelope, action: z.literal('ignore'), lessonId: teamIdSchema, expectedRevision: serial, reason: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ ...envelope, action: z.literal('prepare'), lessonId: teamIdSchema, expectedRevision: serial, ...packageTarget }).strict(),
  /** Approver binds the exact lesson revision and target package revision; publish happens in one transaction. */
  z.object({ ...envelope, action: z.literal('approve'), lessonId: teamIdSchema, expectedRevision: serial, packageId: teamIdSchema.nullable(),
    expectedPackageRevision: serial.nullable(), maintainerIds: z.array(teamIdSchema).min(1).max(32).optional(), approverIds: z.array(teamIdSchema).min(1).max(32).optional() }).strict()
    .refine(input => input.packageId === null ? input.expectedPackageRevision === null
      : input.expectedPackageRevision !== null && input.maintainerIds === undefined && input.approverIds === undefined, 'Select one exact package revision or create a new package'),
])
export const lessonReceiptSchema = z.object({
  ...governanceIdentityShape, projectId: teamIdSchema, spaceId: teamTaskProgressResourceIdSchema, commandId: teamCommandIdSchema,
  action: z.enum(['save', 'submit', 'return', 'ignore', 'prepare', 'approve']),
  lessonId: teamIdSchema, revision: serial, actorId: teamIdSchema, deviceId: teamIdSchema.nullable(), committedAt: counter,
  packageId: teamIdSchema.nullable(), versionId: teamIdSchema.nullable(),
}).strict()
export const lessonCommandReplySchema = teamCommandReplySchema(lessonReceiptSchema)
export const lessonCommandInputSchema = lessonScopeSchema.extend({ command: lessonCommandSchema }).strict()

export type LessonRecord = z.infer<typeof lessonRecordSchema>
export type LessonCommand = z.infer<typeof lessonCommandSchema>
export type LessonReceipt = z.infer<typeof lessonReceiptSchema>
export type LessonList = z.infer<typeof lessonListSchema>
export type LessonSourceInput = z.infer<typeof lessonSourceRefSchema>
export type LessonSuggestion = z.infer<typeof lessonSuggestionSchema>

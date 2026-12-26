/** Native allowlist. Workspace authority comes from the authenticated host, never these bodies. */
import { z } from 'zod'
import { acpHandoffPreviewInputSchema, acpHandoffCreateInputSchema, acpHandoffCancelInputSchema } from './acp-handoff'
import { acpHistoryEventsInputSchema, acpHistoryUpdateInputSchema, acpHistoryDeleteInputSchema } from './acp-history'
import { requirementPredecessorSchema } from './conversation-requirements'
import {
  ConversationAttachmentDraftTargetSchema, ConversationAttachmentIdSchema, ConversationAttachmentReadSchema,
  ConversationAttachmentWireBytesSchema, ConversationAttachmentWireKnowledgeSchema, conversationAttachmentReferenceFields,
} from './conversation/attachments'
import {
  conversationInteractionModeSchema,
  conversationModelOptionsSchema,
  conversationRuntimeModeSchema,
  conversationThreadCommandSchema,
} from './conversation/command-runtime'
import { CONVERSATION_READ_PAGE_LIMIT } from './conversation/desktop'
import { personalPreferenceSendSchema } from './conversation/preferences'
import { conversationProjectRoleSelectionSchema } from './conversation/project-role'
import { nativeConversationTaskSchema } from './conversation/task-native'
import { taskPlanningRuntimeBodies } from './conversation/task-planning-runtime'
import { conversationTaskLocatorSchema } from './conversation/task-scope'
import { workTaskDraftReadSchema, workTaskDraftStartSchema, workTaskSourceTextSchema } from './conversation/work-task-action'
import { taskProgressNativeSchema } from './crux-task-progress-native'
import { knowledgeRuntimeBody } from './daemon-runtime-knowledge'
import type { RUNTIME_BODY_METHOD_NAMES } from './daemon/method-manifest'
import { runtimeCursorSchema } from './daemon/wire'
import { collaborationControlSchema, collaborationListSchema, collaborationStartSchema } from './model-collaboration'
import { modelSelectionIdSchema } from './model-selection'
import { nativeTaskExecutionRequestSchema, nativeTaskStartSchema } from './native-task-execution'
import { nativeTaskPreparationRequestSchema } from './native-task-preparation'
import { nativeWorkflowCutoverRequestSchema } from './native-workflow-cutover'
import { openArtifactMcpGrantSchema } from './open-artifact'
import { privateNativeConfigureSchema, privateNativeRecoverModelSchema } from './private-conversation-controls'
import { privateNativeReadSchema, privateNativeSendSchema, privateNativeControlSchema } from './private-conversations'
import { workcopyUseRequestSchema, workcopyCleanupRequestSchema } from './workcopy-use'
import { runRefSchema } from './workflow'
import { workflowPreviewInputSchema, workflowStartInputSchema, workflowSnapshotInputSchema, workflowEventsInputSchema, workflowStopInputSchema, workflowArtifactInputSchema } from './workflow-application'
import { workflowWorkspaceRecoveryInputSchema, workflowRecoveryArtifactInputSchema } from './workflow-recovery'
import { workflowRevisionPreviewInputSchema, workflowRevisionAcceptInputSchema, workflowRevisionStatusInputSchema } from './workflow-revisions'
export { RUNTIME_BULK, runtimeBlobSchema, runtimeCursorSchema, runtimeStatusSchema, runtimeWireSchema, type RuntimeBlob, type RuntimeCursor, type RuntimeWire } from './daemon/wire'
export { runtimeRequests, runtimeResults, type RuntimeMethod, type RuntimeRequest, type RuntimeResult, RUNTIME_MUTATING_METHODS } from './daemon/runtime-protocol'
export { CONVERSATION_METHOD_SET as CONVERSATION_RUNTIME_METHODS } from './daemon/method-manifest'

const id = z.string().min(1).max(200).regex(/^[\w.-]+$/)
const empty = z.object({}).strict()
const conversationSequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const conversationPageLimit = z.number().int().min(1).max(CONVERSATION_READ_PAGE_LIMIT).optional()
const taskConversation = z.object({ task: nativeConversationTaskSchema.optional() }).strict()
const aggregateConversationTargetSchema = z.object({
  root: z.string().min(1).max(4096).regex(/^[^\u0000-\u001f\u007f]+$/u),
  source: z.enum(['work', 'code']),
  projectName: z.string().min(1).max(512),
}).strict()
export const desktopConversationTaskFields = { task: conversationTaskLocatorSchema.optional() }
const session = z.object({ sessionId: id }).strict()
export const runtimeBodies = {
  'runtime.collaborationStart': collaborationStartSchema.extend({ ticket: z.uuid().optional() }),
  'runtime.collaborationList': collaborationListSchema.extend({ ticket: z.uuid().optional() }),
  'runtime.collaborationControl': collaborationControlSchema.extend({ ticket: z.uuid().optional() }),
  ...taskPlanningRuntimeBodies,
  'runtime.workflowCutover': nativeWorkflowCutoverRequestSchema,
  'runtime.taskPreparation': nativeTaskPreparationRequestSchema,
  'runtime.taskExecution': nativeTaskExecutionRequestSchema,
  'runtime.taskExecutionPlan': z.object({ engine: nativeTaskStartSchema.shape.engine }).strict(),
  'runtime.privateRead': privateNativeReadSchema,
  'runtime.privateSend': privateNativeSendSchema,
  'runtime.privateCancel': privateNativeControlSchema,
  'runtime.privateEnd': privateNativeControlSchema,
  'runtime.privateRespond': privateNativeControlSchema,
  'runtime.privateConfigure': privateNativeConfigureSchema,
  'runtime.privateRecoverModel': privateNativeRecoverModelSchema,
  'runtime.workcopyUse': workcopyUseRequestSchema,
  'runtime.workcopyCleanup': workcopyCleanupRequestSchema,
  'runtime.cruxProgress': taskProgressNativeSchema,
  'runtime.conversationTaskScope': nativeConversationTaskSchema,
  'runtime.conversationModels': taskConversation.extend({ instanceId: z.string().min(1).max(64).default('codex') }),
  'runtime.conversationDrivers': taskConversation,
  'runtime.conversationDescribeDriver': taskConversation.extend({
    instanceId: z.string().min(1).max(64).regex(/^[\w.-]+$/),
    refresh: z.boolean().optional()
  }),
  'runtime.conversationCreate': taskConversation.extend({
    title: z.string().max(500).optional(), text: z.string().max(120000), workTaskSourceText: workTaskSourceTextSchema.optional(),
    standingInstructions: z.string().max(120000).optional(),
    hiddenContext: z.string().max(120000).optional(),
    model: z.string().min(1).max(8192), instanceId: z.string().min(1).max(64),
    commandId: z.string().uuid(), messageId: z.string().uuid().optional(),
    runtimeMode: conversationRuntimeModeSchema.optional(),
    interactionMode: conversationInteractionModeSchema.optional(),
    options: conversationModelOptionsSchema.optional(),
    role: conversationProjectRoleSelectionSchema.optional(),
    tags: z.array(z.string().trim().min(1).max(64).refine(value => !/[\p{Cc}]/u.test(value), 'Invalid thread tag.')).max(16).optional(),
    knowledgePageId: z.uuid().optional(),
    artifactMcp: openArtifactMcpGrantSchema.optional(),
    personalPreferences: personalPreferenceSendSchema.optional(),
    ...conversationAttachmentReferenceFields,
  }),
  'runtime.conversationList': taskConversation.extend({ archived: z.boolean().optional(), query: z.string().trim().max(160).optional() }),
  'runtime.conversationListAll': z.object({
    targets: z.array(aggregateConversationTargetSchema).max(64),
    archived: z.boolean().optional(),
    query: z.string().trim().max(160).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }).strict(),
  'runtime.conversationWorkTaskDraftStart': workTaskDraftStartSchema,
  'runtime.conversationWorkTaskDraftRead': workTaskDraftReadSchema,
  'runtime.conversationSearch': taskConversation.extend({
    query: z.string().trim().min(1).max(160),
    archived: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  'runtime.conversationSearchAll': z.object({
    targets: z.array(aggregateConversationTargetSchema).max(64),
    query: z.string().trim().min(1).max(160),
    archived: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }).strict(),
  'runtime.conversationCheckpointDiff': taskConversation.extend({
    threadId: id,
    runId: id,
    fromRunId: id.optional(),
    fromPhase: z.enum(['before', 'after']).optional(),
    toPhase: z.enum(['before', 'after', 'workspace']).optional(),
    ignoreWhitespace: z.boolean().optional(),
  }),
  'runtime.conversationTranslateReasoning': taskConversation.extend({ threadId: id, itemId: z.string().min(1).max(200) }),
  'runtime.conversationDraftCommitMessage': taskConversation.extend({ threadId: id, material: z.string().min(1).max(40_000) }),
  'runtime.conversationRead': taskConversation.extend({ threadId: z.string().min(1).max(200), artifactMcp: openArtifactMcpGrantSchema.optional() }),
  'runtime.conversationCommand': taskConversation.extend({ commandId: z.string().uuid() }),
  'runtime.conversationEvents': taskConversation.extend({
    threadId: z.string().min(1).max(200),
    afterSequence: conversationSequence,
    limit: conversationPageLimit,
  }),
  'runtime.conversationApply': taskConversation.extend({ command: conversationThreadCommandSchema, knowledgePageId: z.uuid().optional(),
    artifactMcp: openArtifactMcpGrantSchema.optional(), personalPreferences: personalPreferenceSendSchema.optional() }),
  'runtime.conversationThreadCommand': taskConversation.extend({ threadId: id, commandId: z.string().uuid() }),
  'runtime.conversationEventDelta': taskConversation.extend({
    threadId: id,
    cursor: z.object({ storageId: id, threadId: id, sequence: conversationSequence }).strict(),
    limit: conversationPageLimit,
    observe: z.enum(['head', 'events']).optional(),
  }),
  'runtime.conversationHistory': taskConversation.extend({
    threadId: id,
    cursor: z.object({ storageId: id, threadId: id, beforeRunOrdinal: conversationSequence }).strict(),
    limit: conversationPageLimit,
  }),
  'runtime.conversationAttachmentStage': z.union([
    ConversationAttachmentWireBytesSchema.extend(taskConversation.shape),
    ConversationAttachmentWireKnowledgeSchema.extend(taskConversation.shape),
  ]),
  'runtime.conversationAttachmentList': ConversationAttachmentDraftTargetSchema.extend(taskConversation.shape),
  'runtime.conversationAttachmentRelease': ConversationAttachmentDraftTargetSchema.extend({ ...taskConversation.shape, attachmentId: ConversationAttachmentIdSchema }),
  'runtime.conversationAttachmentRead': ConversationAttachmentReadSchema.extend(taskConversation.shape),
  'runtime.knowledge': knowledgeRuntimeBody,
  'runtime.sessions': z.object({ limit: z.number().int().min(1).max(200).optional() }).strict(),
  'runtime.agents': z.object({ refresh: z.boolean().optional() }).strict(),
  'runtime.setup': z.object({ runtimeId: id }).strict(),
  'runtime.setupStatus': z.object({ runtimeId: id.optional() }).strict(),
  'runtime.probe': z.object({ runtimeId: id }).strict(),
  'runtime.profiles': empty,
  'runtime.profileSave': z.object({ input: z.unknown() }).strict(),
  'runtime.profileDelete': z.object({ profileId: id }).strict(),
  'runtime.historySession': session,
  'runtime.historyEvents': session.extend({ input: acpHistoryEventsInputSchema }).strict(),
  'runtime.piImage': session.extend({ imageId: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  'runtime.historyUpdate': session.extend({ input: acpHistoryUpdateInputSchema }).strict(),
  'runtime.historyDeletePreview': session,
  'runtime.historyDelete': session.extend({ input: acpHistoryDeleteInputSchema }).strict(),
  'runtime.historyRegenerateTitle': session,
  'runtime.historyRetry': session,
  'runtime.new': z.object({ input: z.unknown() }).strict(),
  'runtime.handoffPreview': session.extend({ input: acpHandoffPreviewInputSchema }).strict(),
  'runtime.handoffCreate': session.extend({ input: acpHandoffCreateInputSchema }).strict(),
  'runtime.handoffStatus': session.extend({ operationId: z.string().uuid() }).strict(),
  'runtime.handoffCancel': session.extend({ input: acpHandoffCancelInputSchema }).strict(),
  'runtime.prompt': session.extend({ text: z.string().max(2 * 1024 * 1024), options: z.unknown().optional() }).strict(),
  'runtime.cancel': session, 'runtime.end': session, 'runtime.resume': session,
  'runtime.configure': session.extend({ input: z.unknown() }).strict(),
  'runtime.recover': session.extend({ input: z.object({ modelId: modelSelectionIdSchema, expectedConnectionGeneration: id }).strict() }).strict(),
  'runtime.bind': session.extend({ input: z.object({ taskDir: z.string().max(200).nullable(), expectedConnectionGeneration: id }).strict() }).strict(),
  'runtime.permission': z.object({ requestId: id, optionId: z.string().min(1).max(1000) }).strict(),
  'runtime.watcher': z.object({ path: z.string().min(1).max(8192), event: z.enum(['add', 'change', 'unlink']) }).strict(),
  'runtime.notify': z.object({ text: z.string().max(32000) }).strict(),
  'runtime.materialChange': z.object({ material: z.unknown() }).strict(),
  'runtime.timeline': z.object({ input: z.unknown() }).strict(),
  'runtime.workflow.templates': empty,
  'runtime.workflow.preview': workflowPreviewInputSchema,
  'runtime.workflow.start': workflowStartInputSchema,
  'runtime.workflow.snapshot': workflowSnapshotInputSchema,
  'runtime.workflow.requirementPredecessor': z.object({ predecessor: requirementPredecessorSchema, expectedRun: runRefSchema.optional() }).strict(),
  'runtime.workflow.events': workflowEventsInputSchema,
  'runtime.workflow.stop': workflowStopInputSchema,
  'runtime.workflow.previewRevision': workflowRevisionPreviewInputSchema,
  'runtime.workflow.acceptRevision': workflowRevisionAcceptInputSchema,
  'runtime.workflow.cancelRevision': workflowRevisionStatusInputSchema,
  'runtime.workflow.revisionStatus': workflowRevisionStatusInputSchema,
  'runtime.workflow.inspectWorkspaceRecovery': workflowWorkspaceRecoveryInputSchema,
  'runtime.workflow.readArtifact': workflowArtifactInputSchema,
  'runtime.workflow.readRecoveryArtifact': workflowRecoveryArtifactInputSchema,
  'runtime.workflow.resolveMaterialOwner': z.object({ relativePath: z.string().min(1).max(8192) }).strict(),
  'runtime.workflow.isManagedOrigin': session.extend({ generation: id.optional(), associationOnly: z.boolean().optional() }).strict(),
  'runtime.events': z.object({ after: runtimeCursorSchema.nullable(), limit: z.number().int().min(1).max(100).default(100) }).strict()
} as const satisfies Record<(typeof RUNTIME_BODY_METHOD_NAMES)[number], z.ZodType>
export type RuntimeBodyMethod = keyof typeof runtimeBodies
export type RuntimeBody<M extends RuntimeBodyMethod> = z.input<(typeof runtimeBodies)[M]>
export type ConversationDesktopBody<M extends RuntimeBodyMethod> = Omit<RuntimeBody<M>, 'task'> & {
  task?: z.input<typeof conversationTaskLocatorSchema>
}

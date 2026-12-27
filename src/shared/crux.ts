import type { z } from 'zod'
import type { CruxWorkspaceContext } from './crux-remote'
import type {
  cruxTaskWorkKindSchema, cruxTaskStageSchema, cruxTaskActionSchema,
  cruxTaskWorkflowArtifactSchema, cruxTaskWorkflowEventSchema, cruxTaskWorkflowSchema,
  cruxTransitionTaskInputSchema, cruxVersionDeliverySchema, cruxRecordVersionDeliveryInputSchema,
  cruxMilestoneSchema, cruxSaveMilestoneInputSchema, cruxMilestoneCommandInputSchema, cruxInitialTaskTypeSchema,
  cruxSpaceTemplateSchema, cruxSpaceModulesSchema, cruxAgentAvatarIdSchema, cruxAgentAvatarPatchSchema,
  cruxTaskOutputReviewSchema, cruxTaskOutputReviewPatchSchema, cruxTaskOutputReviewOutputSchema, cruxTaskOutputReviewRecordSchema, cruxTaskOutputReviewStatusSchema
} from './crux-schema'
import type { ExternalWorkItemRef } from './external-work'
import type { SpaceKnowledgeScope } from './space-context'
import type { RecordTaskDeliveryInput } from './task-delivery'
import type { TeamRole } from './team-platform'

export type CruxInitialTaskType = z.infer<typeof cruxInitialTaskTypeSchema>
export type CruxSpaceTemplate = z.infer<typeof cruxSpaceTemplateSchema>
export type CruxSpaceModules = z.infer<typeof cruxSpaceModulesSchema>
export type CruxTaskWorkKind = z.infer<typeof cruxTaskWorkKindSchema>
export type CruxTaskStage = z.infer<typeof cruxTaskStageSchema>
export type CruxTaskAction = z.infer<typeof cruxTaskActionSchema>
export type CruxTaskWorkflowArtifact = z.infer<typeof cruxTaskWorkflowArtifactSchema>
export type CruxTaskWorkflowEvent = z.infer<typeof cruxTaskWorkflowEventSchema>
export type CruxTaskWorkflow = z.infer<typeof cruxTaskWorkflowSchema>
export type CruxTransitionTaskInput = z.infer<typeof cruxTransitionTaskInputSchema>
export type CruxVersionDelivery = z.infer<typeof cruxVersionDeliverySchema>
export type CruxRecordVersionDeliveryInput = z.infer<typeof cruxRecordVersionDeliveryInputSchema>
export type CruxMilestone = z.infer<typeof cruxMilestoneSchema>
export type CruxSaveMilestoneInput = z.infer<typeof cruxSaveMilestoneInputSchema>
export type CruxMilestoneCommandInput = z.infer<typeof cruxMilestoneCommandInputSchema>
export type {
  AdoptTaskDeliveryProtocol, RequirementBaseline, RequirementBaselineInput, TaskDelivery, TaskDeliveryInput,
  TaskDeliveryState, TaskDeliveryRoles, TaskTestRun, TaskTestRunInput, TaskMaterialReference,
  TaskDeliveryEventLinks, TaskDeliveryDependencies, RecordTaskDeliveryInput
} from './task-delivery'

/**
 * 本机与共享协作域契约；桌面、浏览器和服务端复用同一套领域规则。
 * 参考 docs/prd-crux 的任务、空间与 Agent 配置约束。
 * Agent 指派只记录排队或等待运行环境，不代表已启动实际执行。
 */

/* ---------------- 基础 ---------------- */

export type CruxID = string

export type CruxRole = 'owner' | 'admin' | 'member'

export type CruxPriority = 'urgent' | 'high' | 'medium' | 'low' | 'none'

/** 状态类别：与 PRD 3.2/4.4 的七类状态一一对应；Agent 仅在 todo / in_progress 等待 Runtime 执行 */
export type CruxStatusCategory =
  | 'backlog'
  | 'todo'
  | 'in_progress'
  | 'in_review'
  | 'done'
  | 'blocked'
  | 'cancelled'

/** 任务关联类型（PRD 4.5） */
export type CruxTaskRelationKind = 'blocks' | 'related' | 'duplicate'

/** 处理人执行槽：Agent / 小队单独占一个槽，不进入人员集合（PRD 3.2） */
export interface CruxExecutorRef {
  kind: 'agent' | 'crew'
  id: CruxID
  name: string
}

/** 任务对 Agent 的派发状态（PRD 2.2 的边界内实现：到「等待 Runtime」为止） */
export interface CruxDispatchState {
  status: 'queued' | 'waiting_runtime'
  since: string
  note?: string
}

/* ---------------- 空间与成员 ---------------- */

export interface CruxSpace {
  id: CruxID
  name: string
  /** 任务 ID 前缀，如 ENG */
  key: string
  description?: string
  /** Missing visibility preserves existing organization-public spaces. */
  visibility?: 'public' | 'private'
  ownerId?: CruxID
  archived?: boolean
  /** 空间工作模板（如软件研发、产品管理、市场营销等） */
  template?: CruxSpaceTemplate
  /** 空间启用的功能模块开关 */
  enabledModules?: CruxSpaceModules
  /** 是否已完成首次空间初始化向导（false 时自动引导两步空间设置） */
  initialized?: boolean
  /** 多人处理人开关（PRD 3.2：开启后一条任务可有多名人员处理人） */
  multiAssignee: boolean
  memberIds: CruxID[]
  /** 任务编号自增游标 */
  taskSeq: number
  createdAt: string
}

export interface CruxMember {
  id: CruxID
  name: string
  email?: string
  title?: string
  role: CruxRole
  /** Authenticated project responsibilities, projected by the team service. */
  projectRoles?: TeamRole[]
  avatarHue: number
  joinedAt: string
}

/* ---------------- 任务配置（类型/状态/标签） ---------------- */

export interface CruxTaskType {
  id: CruxID
  spaceId: CruxID
  name: string
  /** 需要补充的提示字段，如 Bug 需要复现步骤 */
  requiredHints?: string[]
  /** 类型可用状态（两层模型，PRD 4.4 规则1）：未设置时沿用空间全部状态 */
  statusIds?: CruxID[]
  isDefault?: boolean
}

export interface CruxTaskStatus {
  id: CruxID
  spaceId: CruxID
  name: string
  category: CruxStatusCategory
  order: number
}

export interface CruxTaskLabel {
  id: CruxID
  /** 空间标签归属空间；组织标签 spaceId 为空、所有空间可用（PRD 4.3 规则4） */
  spaceId?: CruxID
  name: string
  color: string
  archived?: boolean
}

/* ---------------- 任务 / 评论 / 活动 / 关联 ---------------- */

export interface CruxTaskRelation {
  kind: CruxTaskRelationKind
  taskId: CruxID
}

export interface CruxTask {
  feishuSource?: z.infer<typeof import('./crux-schema').cruxFeishuSourceSchema>
  externalRef?: ExternalWorkItemRef
  /** Team read projection only. Mappings carry no personal connection or write credentials. */
  jiraIssues?: readonly { instanceId: string; remoteId: string; projectId: string }[]
  sharedMaterials?: CruxTaskSharedMaterial[]
  outputReview?: CruxTaskOutputReview
  conversations?: { id: string; title: string; actorId: string }[]
  descriptionHistory?: { title: string; description: string; at: string }[]
  clarifications?: CruxClarification[]
  handoff?: CruxTaskHandoff
  id: CruxID
  spaceId: CruxID
  title: string
  description?: string
  typeId?: CruxID
  statusId: CruxID
  priority: CruxPriority
  /** 人员处理人集合：multiAssignee 关闭时最多 1 人 */
  assigneeIds: CruxID[]
  assigneeGeneration?: number
  /** 执行槽：Agent 或小队（单选） */
  executor?: CruxExecutorRef
  creatorId: CruxID
  labelIds: CruxID[]
  projectId?: CruxID
  iterationIds: CruxID[]
  parentTaskId?: CruxID
  relations: CruxTaskRelation[]
  followerIds: CruxID[]
  dispatch?: CruxDispatchState
  triagePending?: boolean
  workKind?: CruxTaskWorkKind
  acceptanceCriteria?: string[]
  workflow?: CruxTaskWorkflow
  lightweightSource?: 'conversation'
  lightweightRestore?: { workflow: CruxTaskWorkflow; workKind?: CruxTaskWorkKind; acceptanceCriteria?: string[]; restoredAt: string }
  createdAt: string
  updatedAt: string
  completedAt?: string
}

export interface CruxComment {
  sourceFiles?: import('./task-source-files').TaskSourceFile[]
  sourceId?: string
  id: CruxID
  taskId: CruxID
  /** 作者：成员 id 或 `agent:<id>` */
  authorId: string
  body: string
  mentions: CruxID[]
  createdAt: string
  resolved?: boolean
  parentId?: CruxID
}

export interface CruxClarification {
  commentId: string
  body: string
  authorId: string
  confirmedBy: string
  confirmedAt: string
  withdrawn?: { actorId: string; at: string; reason: string }
}

export function effectiveTaskDescription(task: Pick<CruxTask, 'description' | 'clarifications'>): string {
  const notes = task.clarifications?.filter(note => !note.withdrawn)
  if (!notes?.length) return task.description ?? ''
  return [task.description, '已确认补充', ...notes.map(note => `• ${note.body}`)].filter(Boolean).join('\n\n')
}

export function postSources(task: CruxTask, comments: readonly CruxComment[]) {
  const sources = task.handoff?.files?.length ? [{ id: task.handoff.id, files: task.handoff.files }] : []
  for (const comment of comments) {
    if (comment.taskId === task.id && comment.sourceId && comment.sourceFiles?.length) sources.push({ id: comment.sourceId, files: comment.sourceFiles })
  }
  return sources
}

export function currentPostInput(task: CruxTask, comments: readonly CruxComment[]) {
  return { title: task.title, description: effectiveTaskDescription(task), acceptanceCriteria: task.acceptanceCriteria ?? [], sources: postSources(task, comments) }
}

export function fixedPostInput(task: CruxTask) {
  return task.workflow?.history.filter(event => event.postInput).at(-1)?.postInput
}

export function canConfirmTaskClarification(snapshot: CruxSnapshot, task: CruxTask, actorId?: string): boolean {
  const actor = snapshot.members.find(member => member.id === actorId)
  const space = snapshot.spaces.find(item => item.id === task.spaceId)
  return Boolean(actor && space && !space.archived && space.memberIds.includes(actor.id) &&
    (actor.id === task.creatorId || actor.id === space.ownerId || actor.role === 'owner' || actor.role === 'admin' ||
      actor.projectRoles?.includes('product')))
}

export interface CruxActivity {
  id: CruxID
  taskId: CruxID
  /** 字段变更 / 状态流转 / 派发 / 评论 等 */
  kind: string
  text: string
  at: string
}

/* ---------------- 专项 / 迭代 / 视图 / 分拣台 ---------------- */

export interface CruxProject {
  id: CruxID
  spaceId: CruxID
  name: string
  goal?: string
  status: 'active' | 'done' | 'archived'
  ownerIds: CruxID[]
  createdAt: string
}

export interface CruxIteration {
  id: CruxID
  spaceId: CruxID
  name: string
  goal?: string
  startDate: string
  endDate: string
  status: 'pending' | 'active' | 'completed'
  taskIds: CruxID[]
  predecessorId?: CruxID
}

export interface CruxViewFilter {
  keyword?: string
  statusIds?: CruxID[]
  typeIds?: CruxID[]
  labelIds?: CruxID[]
  assigneeIds?: CruxID[]
  priorities?: CruxPriority[]
  iterationId?: CruxID
  projectId?: CruxID
}

export interface CruxView {
  id: CruxID
  spaceId: CruxID
  name: string
  filter: CruxViewFilter
  groupBy: 'status' | 'assignee' | 'type' | 'priority'
  pinned?: boolean
}

/** 分拣台处置动作（PRD 3.7：优先级判定后四种处置） */
export type CruxTriageDisposition =
  | 'assign'        // 指派处理人推进
  | 'iterate'       // 放入迭代
  | 'park'          // 暂回 Backlog 待定
  | 'close'         // 关闭不再处理

export interface CruxTriageDecision {
  taskId: CruxID
  disposition: CruxTriageDisposition
  at: string
  actorId?: CruxID
  note?: string
}

/* ---------------- 自动化（定时计划 + 任务事件 + 真实 Agent 执行） ---------------- */

export type CruxAutomationTriggerKind =
  | 'schedule'      // 定时：单次 / 间隔 / 每日 / 每周 / Cron
  | 'task_status'   // 任务进入某状态
  | 'task_created'  // 新任务创建
  | 'comment'       // 评论包含关键词

export type CruxAutomationSchedule = import('./crux-automation-schedule').CruxAutomationSchedule

export interface CruxAutomationTrigger {
  kind: CruxAutomationTriggerKind
  /** 兼容字段：schedule 可填 "09:00"；task_status 填状态 id；comment 填关键词 */
  value?: string
  /** 兼容字段：schedule 限定星期（1-7），空为每天 */
  days?: number[]
  /** 增强计划配置（schedule 触发器优先消费；缺省时按 value/days 兼容解析） */
  schedule?: CruxAutomationSchedule
}

export interface CruxAutomationTarget {
  kind: 'agent' | 'crew' | 'member' | 'none'
  id?: CruxID
  name?: string
}

export type CruxAutomationWorkspaceMode = 'managed' | 'repo'
export type CruxAutomationThreadMode = 'new_thread' | 'continue'
export type CruxAutomationPermissionMode = 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access'

export interface CruxAutomationExecutionConfig {
  /** 工作目录模式：managed（应用托管工作区）或 repo（本机项目目录） */
  workspaceMode?: CruxAutomationWorkspaceMode
  /** 当 workspaceMode 为 repo 时的项目目录绝对路径 */
  workingDirectory?: string
  /** 覆盖引擎实例 ID（留空时按目标 Agent 或本机默认引擎自动匹配） */
  engineInstanceId?: string
  /** 覆盖模型 ID（留空时使用该引擎默认模型） */
  modelId?: string
  /** 权限档位（默认按需审批，严控无人值守权限边界） */
  runtimeMode?: CruxAutomationPermissionMode
  /** 交互模式：default 执行或 plan 只读分析 */
  interactionMode?: 'default' | 'plan'
  /** 会话策略：每次新建独立会话，或复用同一会话持续跟进 */
  threadMode?: CruxAutomationThreadMode
  /** 单次运行超时时间（分钟，默认 30） */
  timeLimitMinutes?: number
  /** 0-Token 前置检查脚本（自动触发前执行，退出码 0 才唤醒模型；手动运行跳过） */
  precheckCommand?: string
  /** 前置检查超时秒数（默认 30） */
  precheckTimeoutSeconds?: number
  /** 任务事件触发执行完成后，是否将结果摘要自动写回触发任务评论（默认 true） */
  writeBackTaskComment?: boolean
  /** 执行完成后是否推送收件箱摘要（默认 true） */
  notifyInbox?: boolean
}

export type CruxAutomationRunOutcome =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'done'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'interrupted'
  | 'skipped'
  | 'skipped_precheck'
  | 'waiting_runtime'

export interface CruxAutomationPrecheckReceipt {
  command: string
  exitCode: number | null
  timedOut?: boolean
  durationMs: number
  output?: string
}

export interface CruxAutomationRun {
  id: CruxID
  at: string
  endedAt?: string
  durationMs?: number
  trigger: string
  triggerSource?: 'schedule' | 'catch_up' | 'event' | 'manual'
  outcome: CruxAutomationRunOutcome
  detail?: string
  /** Agent 回复正文摘要，完整过程可在关联会话中查看 */
  outputSummary?: string
  error?: string
  /** 关联的真实对话线程信息，用于点击直达会话 */
  threadId?: string
  threadCwd?: string
  threadSource?: 'work' | 'code'
  /** 事件触发关联的任务 ID */
  taskId?: CruxID
  precheck?: CruxAutomationPrecheckReceipt
  /** 是否已被用户查看，false 时在列表中显示未读提示 */
  seen?: boolean
}

export interface CruxAutomation {
  id: CruxID
  spaceId: CruxID
  name: string
  creatorId?: CruxID
  enabled: boolean
  lastScheduledDate?: string
  /** 已结算到的计划水位（ms），用于精确计算下次触发与唤醒补跑 */
  checkedThrough?: number
  trigger: CruxAutomationTrigger
  target: CruxAutomationTarget
  instruction?: string
  projectId?: CruxID
  execution?: CruxAutomationExecutionConfig
  /** 复用会话模式（threadMode='continue'）绑定的最近线程 */
  boundThreadId?: string
  boundThreadCwd?: string
  lastRunAt?: string
  runs: CruxAutomationRun[]
}

/* ---------------- 收件箱（PRD 2.6 + REA 实测校准） ---------------- */

/** 事件类型：决定进入「重要」还是「其他」（REA 实测：执行异常/@提及/被指派 → 重要） */
export type CruxInboxKind =
  | 'assign'         // 任务指派给你或处理人变化
  | 'mention'        // 评论 @ 你
  | 'status'         // 关注任务的状态/优先级变化
  | 'dispatch'       // Agent 派发状态（等待 Runtime / 执行异常）
  | 'automation'     // 自动化或汇报结果
  | 'triage'         // 分拣台责任提醒（「此任务需要你分拣」）

export type CruxInboxSection = 'important' | 'other'

export type CruxInboxActionKind = 'review' | 'decision' | 'handoff' | 'mention' | 'fyi'

export type CruxInboxTargetTab = 'activity' | 'workflow' | 'runs'

export interface CruxInboxItem {
  id: CruxID
  section: CruxInboxSection
  kind: CruxInboxKind
  title: string
  body?: string
  /** 同一任务的通知在 UI 上聚合为一行（任务级提醒） */
  taskId?: CruxID
  /** Space scope also applies to automation reminders without a task. */
  spaceId?: CruxID
  /** 触发通知的成员或 Agent（如 `agent:<id>`） */
  actorId?: CruxID
  /** 精确关联评论 ID，用于直达锚点高亮 */
  commentId?: CruxID
  /** 推荐跳转的详情标签页 */
  targetTab?: CruxInboxTargetTab
  /** 动作决策级别 */
  actionKind?: CruxInboxActionKind
  at: string
  read: boolean
  recipientIds?: CruxID[]
  /** 稍后处理：到时回对应分区；期间从活跃列表隐藏 */
  snoozedUntil?: string
  /** 已清理：可恢复，清理不删除任务/评论/活动 */
  cleared?: boolean
}

export const CRUX_INBOX_CAPACITY = 600

/** 保持收件箱总容量上限：优先保留未清理活跃项，淘汰最旧已清理项。 */
export function trimCruxInbox(inbox: CruxInboxItem[]): CruxInboxItem[] {
  if (inbox.length <= CRUX_INBOX_CAPACITY) return inbox
  const active: CruxInboxItem[] = []
  const cleared: CruxInboxItem[] = []
  for (const item of inbox) {
    if (item.cleared) cleared.push(item)
    else active.push(item)
  }
  const keepCleared = Math.max(0, CRUX_INBOX_CAPACITY - active.length)
  const kept = new Set([...active.slice(0, CRUX_INBOX_CAPACITY), ...cleared.slice(0, keepCleared)])
  return inbox.filter((item) => kept.has(item))
}

/* ---------------- Agent / 技能 / 小队（配置层，PRD 2.1/2.9/2.10） ---------------- */

/** Runtime 驱动标识；兼容历史 claude-code / custom，同时支持全部 4 个真实执行驱动 */
export type CruxRuntimeKind = 'codex' | 'claudeCode' | 'pi' | 'opencode' | 'claude-code' | 'custom'

export type CruxWorkingDirectoryMode = 'repo' | 'temp'

export type CruxAgentAvatarId = z.infer<typeof cruxAgentAvatarIdSchema>
export type CruxSaveAgentInput = (CruxAgentInput & { id?: CruxID }) | z.infer<typeof cruxAgentAvatarPatchSchema>

export interface CruxAgent {
  id: CruxID
  spaceId: CruxID
  name: string
  description?: string
  avatarId?: CruxAgentAvatarId
  /** 职责与工作方式指令 */
  instructions: string
  skillIds: CruxID[]
  /** 代码库引用（名称级，连接由 runtime 模块负责） */
  repositories: Array<{ name: string; url?: string }>
  runtimeKind: CruxRuntimeKind
  workingDirectory: CruxWorkingDirectoryMode
  /** 空间知识库检索范围（未设置时按默认空间策略处理） */
  knowledgeScope?: SpaceKnowledgeScope
  /** 当 knowledgeScope 为 collections 时限定的知识库合集 ID */
  kbCollectionIds?: CruxID[]
  enabled: boolean
  archived?: boolean
  /** 独占使用该 Agent 的小队；由小队成员配置维护 */
  exclusiveCrewId?: CruxID
  createdAt: string
}

export interface CruxSkill {
  id: CruxID
  spaceId?: CruxID
  name: string
  description?: string
  /** 技能内容：动手前检查 / 改后验证 / 汇报格式 */
  content: string
  createdAt: string
}

export interface CruxCrewMemberRef {
  kind: 'agent' | 'member'
  id: CruxID
  name: string
}

export interface CruxCrew {
  id: CruxID
  spaceId: CruxID
  name: string
  description?: string
  instructions?: string
  /** 本地名册中的负责人，不代表认证或权限授权 */
  ownerId?: CruxID
  archived?: boolean
  captain: CruxCrewMemberRef
  members: CruxCrewMemberRef[]
  createdAt: string
}

/* ---------------- 快照与输入 ---------------- */

export interface CruxSnapshot {
  spaces: CruxSpace[]
  members: CruxMember[]
  taskTypes: CruxTaskType[]
  taskStatuses: CruxTaskStatus[]
  taskLabels: CruxTaskLabel[]
  tasks: CruxTask[]
  comments: CruxComment[]
  activities: CruxActivity[]
  projects: CruxProject[]
  iterations: CruxIteration[]
  versionDeliveries?: CruxVersionDelivery[]
  milestones?: CruxMilestone[]
  views: CruxView[]
  triageDecisions: CruxTriageDecision[]
  automations: CruxAutomation[]
  inbox: CruxInboxItem[]
  agents: CruxAgent[]
  skills: CruxSkill[]
  crews: CruxCrew[]
}

export interface CruxTaskHandoff {
  sourceDraftId?: string
  files?: import('./task-source-files').TaskSourceFile[]
  id: string
  versionLabel?: string
  materialDigest?: string
  material?: { documentId: string; versionId: string; bodyDigest: string }
}

export interface CruxTaskSharedMaterial {
  sourceDraftId?: string
  documentId: string
  versionId: string
  title: string
  versionLabel: string
  bodyDigest: string
  localBody?: string
}
export type CruxTaskOutputReview = z.infer<typeof cruxTaskOutputReviewSchema>
export type CruxTaskOutputReviewOutput = z.infer<typeof cruxTaskOutputReviewOutputSchema>
export type CruxTaskOutputReviewRecord = z.infer<typeof cruxTaskOutputReviewRecordSchema>
export type CruxTaskOutputReviewStatus = z.infer<typeof cruxTaskOutputReviewStatusSchema>
export type CruxTaskOutputReviewPatch = z.infer<typeof cruxTaskOutputReviewPatchSchema>

export interface CruxTaskInput {
  feishuSource?: CruxTask['feishuSource']
  externalRef?: ExternalWorkItemRef
  bindConversation?: { id: string; title: string }
  handoff?: CruxTaskHandoff
  spaceId: CruxID
  creatorId?: CruxID
  title: string
  description?: string
  typeId?: CruxID
  statusId?: CruxID
  priority?: CruxPriority
  assigneeIds?: CruxID[]
  executor?: CruxExecutorRef | null
  labelIds?: CruxID[]
  projectId?: CruxID | null
  iterationIds?: CruxID[]
  parentTaskId?: CruxID | null
  triagePending?: boolean
  lightweightSource?: 'conversation'
  workKind?: CruxTaskWorkKind
  acceptanceCriteria?: string[]
}

export interface CruxTaskPatchInput {
  bindConversation?: { id: string; title: string }
  clarification?: { commentId: string; action: 'confirm' | 'withdraw'; expectedCount: number; reason?: string }
  expectedDescription?: string
  expectedTitle?: string
  expectedPostDescription?: string
  workKind?: CruxTaskWorkKind
  acceptanceCriteria?: string[]
  title?: string
  description?: string
  typeId?: CruxID | null
  statusId?: CruxID
  priority?: CruxPriority
  assigneeIds?: CruxID[]
  executor?: CruxExecutorRef | null
  labelIds?: CruxID[]
  projectId?: CruxID | null
  iterationIds?: CruxID[]
  followerToggle?: CruxID
  parentTaskId?: CruxID | null
  sharedMaterial?: CruxTaskSharedMaterial
  outputReview?: CruxTaskOutputReviewPatch
}

export type CruxTriageInput = Omit<CruxTriageDecision, 'at'> & { assigneeIds?: CruxID[]; iterationId?: CruxID; expectedUpdatedAt?: string }

export interface CruxLightweightTaskRestoreInput {
  taskId: CruxID
  expectedUpdatedAt: string
  statusId?: CruxID
  assigneeIds?: CruxID[]
}

export interface CruxAgentInput {
  spaceId: CruxID
  name: string
  description?: string
  avatarId?: CruxAgentAvatarId
  instructions: string
  skillIds?: CruxID[]
  repositories?: Array<{ name: string; url?: string }>
  runtimeKind?: CruxRuntimeKind
  workingDirectory?: CruxWorkingDirectoryMode
  knowledgeScope?: SpaceKnowledgeScope
  kbCollectionIds?: CruxID[]
  enabled?: boolean
  archived?: boolean
}

export interface CruxCrewInput {
  id?: CruxID
  spaceId: CruxID
  name: string
  description?: string
  instructions?: string
  ownerId?: CruxID | null
  captainAgentId?: CruxID
  captainMemberId?: CruxID
  memberRefs: Array<{ kind: 'agent' | 'member'; id: CruxID }>
  exclusiveAgentIds?: CruxID[]
  archived?: boolean
}

export interface CruxAutomationInput {
  spaceId: CruxID
  name: string
  enabled?: boolean
  trigger: CruxAutomationTrigger
  target: CruxAutomationTarget
  instruction?: string
  projectId?: CruxID
  execution?: CruxAutomationExecutionConfig
  clearBoundThread?: boolean
}

/* ---------------- 渲染层 API 契约（preload satisfies） ---------------- */

export interface CruxFailure { ok: false; error: string; context?: CruxWorkspaceContext; code?: string; outcomeUnknown?: boolean; pending?: boolean }
export interface CruxPendingCommand { commandId: string; operation: string; state: string; outcomeUnknown: boolean; errorCode: string | null; createdAt: number; taskHandoff?: { id: string; spaceId: string; creatorId?: string } }

export interface CruxApi {
  workspacePending: () => Promise<{ ok: true; data: CruxPendingCommand[] } | CruxFailure>
  discardWorkspaceCommand: (input: { commandId: string }) => Promise<{ ok: true; context: CruxWorkspaceContext } | CruxFailure>
  workspaceStatus: () => Promise<{ ok: true; context: CruxWorkspaceContext } | CruxFailure>
  selectWorkspace: (input: { connectionId: string | null }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  retryWorkspaceCommand: (input: { commandId: string }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  /** The browser can hand its freshly authorized snapshot to the renderer in memory. Desktop IPC sends context only. */
  onWorkspaceChanged: (callback: (context: CruxWorkspaceContext, snapshot?: CruxSnapshot) => void) => () => void

  snapshot: () => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  /** 分拣台待办队列（含优先级建议） */
  triageQueue: (spaceId: CruxID) => Promise<{ ok: true; data: Array<{ task: CruxTask; suggested: 'urgent' | 'high' | 'medium' | 'low'; reason: string }> } | CruxFailure>

  createSpace: (input: { name: string; key: string; description?: string; visibility?: 'public' | 'private'; initialTaskTypes?: CruxInitialTaskType[]; template?: CruxSpaceTemplate; enabledModules?: Partial<CruxSpaceModules>; initialized?: boolean; seedStarterTask?: boolean }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  updateSpace: (input: { id: CruxID; name?: string; description?: string; multiAssignee?: boolean; visibility?: 'public' | 'private'; archived?: boolean; template?: CruxSpaceTemplate; enabledModules?: Partial<CruxSpaceModules>; initialized?: boolean; initialTaskTypes?: CruxInitialTaskType[]; seedStarterTask?: boolean }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  joinSpace: (input: { spaceId: CruxID; memberId?: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  inviteMember: (input: { name: string; email?: string; title?: string; role?: CruxRole; spaceId?: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  updateMember: (input: { id: CruxID; name?: string; email?: string; title?: string; role?: CruxRole }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  removeMember: (input: { id: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  setSpaceMembers: (input: { spaceId: CruxID; memberIds: CruxID[] }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  createTaskType: (input: { spaceId: CruxID; name: string; requiredHints?: string[]; statusIds?: CruxID[] }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  updateTaskType: (input: { id: CruxID; name?: string; statusIds?: CruxID[] }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  removeTaskType: (input: { id: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  createTaskStatus: (input: { spaceId: CruxID; name: string; category: CruxStatusCategory }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  removeTaskStatus: (input: { id: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  createLabel: (input: { spaceId?: CruxID; name: string; color?: string }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  archiveLabel: (input: { id: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  createTask: (input: CruxTaskInput) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext; taskId: CruxID } | CruxFailure>
  updateTask: (input: { id: CruxID; patch: CruxTaskPatchInput }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  restoreLightweightTask: (input: CruxLightweightTaskRestoreInput) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  transitionTask: (input: CruxTransitionTaskInput) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  recordTaskDelivery: (input: RecordTaskDeliveryInput) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  removeTask: (input: { id: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  addRelation: (input: { taskId: CruxID; relation: CruxTaskRelation }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  removeRelation: (input: { taskId: CruxID; targetTaskId: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  addComment: (input: { taskId: CruxID; body: string; authorId: string; parentId?: CruxID; sourceId?: string; sourceFiles?: import('./task-source-files').TaskSourceFile[] }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  resolveComment: (input: { id: CruxID; resolved: boolean }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  createProject: (input: { spaceId: CruxID; name: string; goal?: string; ownerIds?: CruxID[] }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  updateProject: (input: { id: CruxID; name?: string; goal?: string; ownerIds?: CruxID[]; status?: CruxProject['status'] }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  createIteration: (input: { spaceId: CruxID; name: string; goal?: string; startDate: string; endDate: string; taskIds?: CruxID[]; predecessorId?: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  updateIteration: (input: { id: CruxID; name?: string; goal?: string; startDate?: string; endDate?: string; status?: CruxIteration['status']; taskIds?: CruxID[]; predecessorId?: CruxID | null }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  /** Reject unfinished scope; carryOver is accepted for old callers and never moves work. */
  completeIteration: (input: { id: CruxID; carryOver?: 'backlog' | 'next' }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  recordVersionDelivery: (input: CruxRecordVersionDeliveryInput) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  saveMilestone: (input: CruxSaveMilestoneInput) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  completeMilestone: (input: CruxMilestoneCommandInput) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  removeMilestone: (input: CruxMilestoneCommandInput) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  saveView: (input: { id?: CruxID; spaceId: CruxID; name: string; filter: CruxViewFilter; groupBy: CruxView['groupBy'] }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  removeView: (input: { id: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  triage: (input: CruxTriageInput) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  saveAutomation: (input: CruxAutomationInput & { id?: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  toggleAutomation: (input: { id: CruxID; enabled: boolean }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  removeAutomation: (input: { id: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  /** 手动触发一次（用于验证规则或本机真实调度执行） */
  runAutomation: (input: { id: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  markAutomationSeen: (input: { id?: CruxID; spaceId?: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  markInboxRead: (input: { ids?: CruxID[]; all?: boolean; section?: CruxInboxSection; spaceId?: CruxID; read?: boolean }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  /** 稍后处理（REA 实测选项：20 分钟 / 2 小时 / 明天 / 下周） */
  snoozeInbox: (input: { id?: CruxID; ids?: CruxID[]; option: '20m' | '2h' | 'tomorrow' | 'nextweek' }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  /** 清理通知：移入「已清理」，可恢复；不删除任务/评论/活动 */
  clearInbox: (input: { ids?: CruxID[]; all?: boolean; section?: CruxInboxSection; spaceId?: CruxID; onlyRead?: boolean }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  restoreInbox: (input: { id?: CruxID; ids?: CruxID[] }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  saveAgent: (input: CruxSaveAgentInput) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  /** 归档 Agent，保留历史引用；saveAgent({ archived:false, ... }) 恢复。 */
  removeAgent: (input: { id: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  saveSkill: (input: { id?: CruxID; name: string; description?: string; content: string; spaceId?: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  removeSkill: (input: { id: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  saveCrew: (input: CruxCrewInput) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
  /** 归档小队，保留名册和历史引用；saveCrew({ archived:false, ... }) 恢复。 */
  removeCrew: (input: { id: CruxID }) => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>

  /** 重置演示数据 */
  resetDemo: () => Promise<{ ok: true; data: CruxSnapshot; context?: CruxWorkspaceContext } | CruxFailure>
}

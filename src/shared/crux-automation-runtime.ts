import { z } from 'zod'
import type {
  CruxAutomationExecutionConfig,
  CruxAutomationPermissionMode,
  CruxAutomationRun,
  CruxAutomationRunOutcome,
  CruxAutomationTrigger,
  CruxID,
} from './crux'
import { type CruxAutomationSchedule, ALL_WEEKDAYS, WORK_WEEKDAYS } from './crux-automation-schedule'

export const AUTOMATION_TIME_LIMIT_OPTIONS = [5, 15, 30, 60, 120] as const
export type AutomationTimeLimitMinutes = (typeof AUTOMATION_TIME_LIMIT_OPTIONS)[number]

export const DEFAULT_AUTOMATION_TIME_LIMIT_MINUTES: AutomationTimeLimitMinutes = 30
export const DEFAULT_PRECHECK_TIMEOUT_SECONDS = 30
export const MAX_AUTOMATION_CONCURRENCY = 2
export const MAX_AUTOMATION_RUNS_STORED = 50

export const ACTIVE_AUTOMATION_RUN_OUTCOMES: ReadonlySet<CruxAutomationRunOutcome> = new Set([
  'queued',
  'running',
  'waiting_approval',
])

export function isActiveAutomationOutcome(outcome: CruxAutomationRunOutcome): boolean {
  return ACTIVE_AUTOMATION_RUN_OUTCOMES.has(outcome)
}

export const PERMISSION_MODE_META: Record<
  CruxAutomationPermissionMode,
  {
    readonly label: string
    readonly shortLabel: string
    readonly description: string
    readonly danger?: boolean
  }
> = {
  'approval-required': {
    label: '安全审批（推荐）',
    shortLabel: '按需审批',
    description: '只读分析自动放行，涉及改文件或执行命令时暂停并等待你批准。',
  },
  'auto-accept-edits': {
    label: '允许编辑文件',
    shortLabel: '编辑文件',
    description: '允许在工作目录内自动修改文件，执行终端命令仍需你批准。',
  },
  auto: {
    label: '自动执行',
    shortLabel: '自动执行',
    description: '常规文件编辑和常见检查命令自动执行，高风险操作停下询问。',
  },
  'full-access': {
    label: '完全访问',
    shortLabel: '完全访问',
    description: '无人值守下不经确认执行全部编辑与命令，请仅用于可信目录。',
    danger: true,
  },
}

export interface CruxAutomationEngineModel {
  readonly id: string
  readonly displayName: string
}

export interface CruxAutomationEngineChoice {
  readonly instanceId: string
  readonly driverKind: string
  readonly displayName: string
  readonly selectedModel?: string
  readonly models: readonly CruxAutomationEngineModel[]
  readonly unavailableReason?: string
}

export interface CruxAutomationLiveRun {
  readonly automationId: CruxID
  readonly runId: CruxID
  readonly outcome: Extract<CruxAutomationRunOutcome, 'queued' | 'running' | 'waiting_approval'>
  readonly startedAt: string
  readonly threadId?: string
  readonly threadCwd?: string
  readonly threadSource?: 'work' | 'code'
  readonly stepPreview?: string
  readonly pendingApprovalCount?: number
}

export interface CruxAutomationRuntimeState {
  readonly managedWorkspacePath: string
  readonly recentDirectories: readonly string[]
  readonly activeRuns: readonly CruxAutomationLiveRun[]
  readonly teamRunsByAutomation?: Record<string, CruxAutomationRun[]>
  readonly timeZone: string
}

export interface CruxAutomationRuntimeEvent {
  readonly kind: 'state_changed' | 'run_updated' | 'snapshot_changed'
  readonly automationId?: CruxID
  readonly runId?: CruxID
  readonly state?: CruxAutomationRuntimeState
}

export const cruxAutomationRunNowInputSchema = z.object({
  id: z.string().min(1).max(256),
}).strict()

export const cruxAutomationStopRunInputSchema = z.object({
  automationId: z.string().min(1).max(256),
  runId: z.string().min(1).max(256),
}).strict()

export const cruxAutomationMarkSeenInputSchema = z.object({
  automationId: z.string().min(1).max(256).optional(),
  spaceId: z.string().min(1).max(256).optional(),
}).strict()

export const cruxAutomationListEnginesInputSchema = z.object({
  cwd: z.string().min(1).max(4096).optional(),
  refresh: z.boolean().optional(),
}).strict()

export type CruxAutomationResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string; readonly code?: string }

export interface CruxAutomationDesktopApi {
  getRuntimeState: () => Promise<CruxAutomationResult<CruxAutomationRuntimeState>>
  listEngines: (input?: z.input<typeof cruxAutomationListEnginesInputSchema>) => Promise<CruxAutomationResult<readonly CruxAutomationEngineChoice[]>>
  pickDirectory: () => Promise<CruxAutomationResult<{ readonly path: string } | null>>
  runNow: (input: z.input<typeof cruxAutomationRunNowInputSchema>) => Promise<CruxAutomationResult<{ readonly run: CruxAutomationRun }>>
  stopRun: (input: z.input<typeof cruxAutomationStopRunInputSchema>) => Promise<CruxAutomationResult<{ readonly stopped: boolean }>>
  markSeen: (input: z.input<typeof cruxAutomationMarkSeenInputSchema>) => Promise<CruxAutomationResult<{ readonly marked: number }>>
  onEvent: (listener: (event: CruxAutomationRuntimeEvent) => void) => () => void
}

/* ---------------- 开箱即用示例模板（空状态直出 + 模板库复用，点击预填，保存前绝不运行） ---------------- */

export interface AutomationStarterTemplate {
  readonly id: string
  readonly name: string
  readonly summary: string
  readonly category: 'schedule' | 'event'
  readonly trigger: CruxAutomationTrigger
  readonly instruction: string
  readonly execution: Partial<CruxAutomationExecutionConfig>
  readonly permissionBadge: string
}

function todayMidnightMs(): number {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function buildAutomationStarterTemplates(): readonly AutomationStarterTemplate[] {
  const sixHourly: CruxAutomationSchedule = {
    kind: 'every',
    minutes: 360,
    from: todayMidnightMs(),
  }
  return [
    {
      id: 'starter-morning-triage',
      name: '早间受阻与高优梳理',
      summary: '总结当前空间受阻、高优先级和待推进任务，按负责人标出今日优先项。',
      category: 'schedule',
      trigger: {
        kind: 'schedule',
        value: '09:00',
        days: [...WORK_WEEKDAYS],
        schedule: { kind: 'weekly', days: [...WORK_WEEKDAYS], time: '09:00' },
      },
      instruction: '梳理当前空间中处于受阻、高优或紧急状态的未完成任务，按负责人分组汇总卡点与建议下一步，输出简明早报。',
      execution: {
        workspaceMode: 'managed',
        runtimeMode: 'approval-required',
        interactionMode: 'plan',
        threadMode: 'continue',
        timeLimitMinutes: 15,
        notifyInbox: true,
      },
      permissionBadge: '只读分析',
    },
    {
      id: 'starter-nightly-tests',
      name: '夜间构建与测试巡检',
      summary: '在项目目录执行完整类型检查与构建测试，逐条说明失败原因与定位。',
      category: 'schedule',
      trigger: {
        kind: 'schedule',
        value: '02:00',
        days: [...ALL_WEEKDAYS],
        schedule: { kind: 'weekly', days: [...ALL_WEEKDAYS], time: '02:00' },
      },
      instruction: '在绑定的项目目录中运行类型检查与测试套件，若全部通过给出简短汇总；若有失败，逐条列出报错位置、根因分析与最小修复建议，不要直接提交代码。',
      execution: {
        workspaceMode: 'repo',
        runtimeMode: 'auto',
        interactionMode: 'default',
        threadMode: 'new_thread',
        timeLimitMinutes: 60,
        notifyInbox: true,
      },
      permissionBadge: '自动执行',
    },
    {
      id: 'starter-new-task-triage',
      name: '新任务自动初检与拆解',
      summary: '空间创建新任务时自动检查验收标准是否完整，并把拆解建议写回评论。',
      category: 'event',
      trigger: { kind: 'task_created' },
      instruction: '阅读新创建任务的标题、描述与现有材料：检查是否缺少验收标准、边界条件或风险说明，输出结构化初检结论与建议拆分步骤。',
      execution: {
        workspaceMode: 'managed',
        runtimeMode: 'approval-required',
        interactionMode: 'plan',
        threadMode: 'new_thread',
        timeLimitMinutes: 15,
        writeBackTaskComment: true,
        notifyInbox: true,
      },
      permissionBadge: '只读 · 回写评论',
    },
    {
      id: 'starter-comment-review',
      name: '评论 @review 自动自检',
      summary: '任务评论中出现 @review 时立即结合上下文输出审查清单与潜在回归点。',
      category: 'event',
      trigger: { kind: 'comment', value: '@review' },
      instruction: '结合该任务正文、验收标准与最新评论中的 @review 请求，对照改动范围输出结构化审查意见、边界用例和潜在回归点。',
      execution: {
        workspaceMode: 'repo',
        runtimeMode: 'approval-required',
        interactionMode: 'plan',
        threadMode: 'new_thread',
        timeLimitMinutes: 30,
        writeBackTaskComment: true,
        notifyInbox: true,
      },
      permissionBadge: '只读 · 回写评论',
    },
    {
      id: 'starter-doc-links',
      name: '定时文档与依赖健康检查',
      summary: '每 6 小时检查仓库文档失效链接或配置漂移，发现异常再汇报。',
      category: 'schedule',
      trigger: {
        kind: 'schedule',
        value: '00:00',
        schedule: sixHourly,
      },
      instruction: '扫描项目文档与关键配置中的失效引用、死链或过时说明，按页面列出待修清单；若没有发现问题，一句话确认无异常即可。',
      execution: {
        workspaceMode: 'repo',
        runtimeMode: 'approval-required',
        interactionMode: 'plan',
        threadMode: 'new_thread',
        timeLimitMinutes: 30,
        notifyInbox: true,
      },
      permissionBadge: '只读分析',
    },
    {
      id: 'starter-weekly-recap',
      name: '每周进度与变更回顾',
      summary: '每周五 17:00 汇总本周完成的任务与代码变化，起草周报与下周关注项。',
      category: 'schedule',
      trigger: {
        kind: 'schedule',
        value: '17:00',
        days: [5],
        schedule: { kind: 'weekly', days: [5], time: '17:00' },
      },
      instruction: '汇总本周已完成任务、仍在进行或受阻的事项，以及绑定工程目录近 7 天的关键提交变化，输出可直接发团队的周报草稿与下周风险提醒。',
      execution: {
        workspaceMode: 'managed',
        runtimeMode: 'approval-required',
        interactionMode: 'plan',
        threadMode: 'continue',
        timeLimitMinutes: 30,
        notifyInbox: true,
      },
      permissionBadge: '只读分析',
    },
  ]
}

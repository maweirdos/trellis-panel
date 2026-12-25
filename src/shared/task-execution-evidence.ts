import {
  isActiveTaskExecutionStatus,
  type TaskExecutionIsolation,
  type TaskExecutionSession,
} from './task-execution-session'

export type TaskEvidenceKind =
  | 'bugfix'
  | 'backend'
  | 'multi_service'
  | 'performance'
  | 'ui_change'
  | 'feature'
  | 'doc'

export interface TaskExecutionCommandEvidence {
  readonly stepId: string
  readonly command: string
  readonly status: 'running' | 'done' | 'error'
  readonly exitCode?: number
  readonly durationMs?: number
  readonly outputPreview?: string
}

export interface TaskExecutionCheckComparison {
  readonly command: string
  readonly previousPassed: boolean
  readonly currentPassed: boolean
  readonly previousDurationMs: number
  readonly currentDurationMs: number
  readonly deltaMs: number
  readonly improved: boolean
}

export interface TaskExecutionServiceEvidence {
  readonly key: string
  readonly name: string
  readonly fileCount: number
  readonly additions: number
  readonly deletions: number
  readonly checkPassed: number
  readonly checkFailed: number
  readonly retryableCommands: string[]
  readonly services: Array<{ readonly appId: string; readonly readiness: string }>
  readonly status: 'passed' | 'failed' | 'changed' | 'untouched'
}

export interface TaskExecutionEvidenceSummary {
  readonly kind: TaskEvidenceKind
  readonly tags: TaskEvidenceKind[]
  readonly hasUiDiff: boolean
  readonly hasImageArtifacts: boolean
  readonly changeStats: {
    readonly totalFiles: number
    readonly additions: number
    readonly deletions: number
    readonly uiFiles: number
    readonly backendFiles: number
    readonly testFiles: number
    readonly docFiles: number
    readonly comparison: 'compared' | 'no-baseline' | 'unavailable'
  }
  readonly commands: TaskExecutionCommandEvidence[]
  readonly hostChecks: {
    readonly total: number
    readonly passed: number
    readonly failed: number
    readonly retryableFailedCommands: string[]
    readonly comparisons: TaskExecutionCheckComparison[]
  }
  readonly services: TaskExecutionServiceEvidence[]
  readonly verifiedArtifacts: Array<{
    readonly path: string
    readonly label: string
    readonly kind: 'doc' | 'image' | 'code' | 'other'
    readonly bytes?: number
    readonly sourceRunId?: string
  }>
  readonly testReturn?: {
    readonly recordedAt: string
    readonly note: string
    readonly members: string[]
    readonly revision: string
  }
  readonly uncoveredRisks: string[]
  readonly bugfix?: {
    readonly reproCommands: TaskExecutionCommandEvidence[]
    readonly regressionChecks: number
    readonly regressionPassed: number
    readonly affectedScopes: string[]
    readonly uncoveredScope: string[]
  }
  readonly backend?: {
    readonly touchedModules: string[]
    readonly commandsRun: number
    readonly checksPassed: number
    readonly checksTotal: number
    readonly impactedServices: string[]
  }
  readonly performance?: {
    readonly metrics: Array<{
      readonly label: string
      readonly beforeMs: number
      readonly afterMs: number
      readonly deltaMs: number
      readonly improved: boolean
    }>
  }
}

export type TaskDeliveryNextActionKind =
  | 'reconcile_unknown'
  | 'continue_fix'
  | 'continue_latest'
  | 'retry_checks'
  | 'run_checks'
  | 'recheck_target'
  | 'adopt_worktree'
  | 'review_delivery'
  | 'inspect_checks'
  | 'sync_outputs'
  | 'none'

export interface TaskExecutionDeliverySummary {
  readonly recommendedAction: TaskDeliveryNextActionKind
  readonly isolation: TaskExecutionIsolation
  readonly hasChanges: boolean
  readonly hasPendingOrUnknown: boolean
  readonly targetDrifted: boolean
  readonly hasConflict: boolean
  readonly conflictFiles: string[]
  readonly targetBranch?: string
  readonly driftCount: number
  readonly adopted: boolean
  readonly adoptTargetBranch?: string
  readonly published: boolean
  readonly checksTotal: number
  readonly checksPassed: number
  readonly checksFailed: number
  readonly verifiedState: 'passed' | 'failed' | 'pending' | 'none'
  readonly blockerReason?: string
}

const UI_FILE_RE = /\.(?:tsx|jsx|vue|svelte|css|scss|sass|less|html)$/i
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:test|spec)\.[^.]+$/i
const DOC_FILE_RE = /\.(?:md|mdx|txt|rst|adoc|pdf|docx?)$/i
const BACKEND_PATH_RE = /(?:^|\/)(?:main|server|backend|api|service|services|controller|dao|mapper|model|domain|repository|worker|daemon|migrations?|sql)\/|(?:\.(?:java|go|py|rs|cs|sql|proto|kt|php|rb))$/i

const BUG_SIGNAL_RE = /\b(?:bug|fix|hotfix|defect|crash|error|regression)\b|缺陷|故障|报错|异常|修复|闪退|崩溃|退回|不生效/i
const PERF_SIGNAL_RE = /\b(?:perf|performance|latency|benchmark|throughput|slow|oom|memory\s*leak)\b|性能|耗时|慢查询|卡顿|帧率|内存泄漏|优化加载|吞吐/i
const DOC_SIGNAL_RE = /\b(?:prd|rfc|spec|readme|docs?)\b|需求文档|设计文档|实施方案|白皮书|说明书/i

function parseCommandScope(
  command: string,
  childPrefixes: readonly string[] = [],
): { readonly memberKey: string; readonly runnable: boolean } {
  const bracketMatch = /^\[([^\]]+)\]\s/.exec(command)
  if (bracketMatch?.[1]) {
    return { memberKey: bracketMatch[1], runnable: false }
  }
  if (childPrefixes.length > 0) {
    const dirFlagMatch = /(?:^|\s)(?:--dir|-C|--prefix|--cwd)(?:=|\s+)['"]?([^\s'"&;|]+)['"]?/.exec(command)
    const cdMatch = /^\s*cd\s+(?:\/d\s+)?['"]?([^'"&;|]+?)['"]?(?:\s*&&|\s*;)/.exec(command)
    const rawTarget = (dirFlagMatch?.[1] ?? cdMatch?.[1])?.trim()
    if (rawTarget) {
      const normalized = rawTarget.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '')
      const matchedChild = childPrefixes.find(
        prefix => normalized === prefix || normalized.startsWith(`${prefix}/`),
      )
      if (matchedChild) {
        return { memberKey: matchedChild, runnable: true }
      }
    }
  }
  return { memberKey: '.', runnable: true }
}

function durationBetween(startedAt?: string, finishedAt?: string): number | undefined {
  if (!startedAt || !finishedAt) return undefined
  const start = Date.parse(startedAt)
  const end = Date.parse(finishedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined
  return end - start
}

function modulePrefixOf(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^\/+/, '')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length <= 1) return normalized || '.'
  if (parts[0] === 'src' || parts[0] === 'packages') {
    return parts.slice(0, Math.min(3, parts.length - 1)).join('/')
  }
  return parts.slice(0, Math.min(2, parts.length - 1)).join('/')
}

/**
 * 纯函数证据投影：严格仅基于会话内真实 diff、工具命令步骤、宿主机检查、人工验证记录和已核实产物，
 * 绝不编造虚假复现、虚假性能指标或虚假生效结论。
 */
export function projectExecutionEvidence(session: TaskExecutionSession): TaskExecutionEvidenceSummary {
  const delivery = session.delivery
  const files = delivery?.files ?? []
  const checks = delivery?.checks ?? []
  const previousChecks = delivery?.previousChecks ?? []
  const verifiedArtifacts = (delivery?.artifacts ?? [])
    .filter(item => item.verifiedExists)
    .map(item => ({
      path: item.path,
      label: item.label,
      kind: item.kind,
      ...(item.bytes !== undefined ? { bytes: item.bytes } : {}),
      ...(item.sourceRunId ? { sourceRunId: item.sourceRunId } : {}),
    }))

  let additions = 0
  let deletions = 0
  let uiFiles = 0
  let backendFiles = 0
  let testFiles = 0
  let docFiles = 0

  for (const file of files) {
    additions += file.additions
    deletions += file.deletions
    const normalized = file.path.replace(/\\/g, '/')
    if (TEST_FILE_RE.test(normalized)) {
      testFiles += 1
    } else if (DOC_FILE_RE.test(normalized)) {
      docFiles += 1
    } else if (UI_FILE_RE.test(normalized)) {
      uiFiles += 1
    } else if (BACKEND_PATH_RE.test(normalized)) {
      backendFiles += 1
    } else {
      backendFiles += 1
    }
  }

  const hasImageArtifacts = verifiedArtifacts.some(item => item.kind === 'image')
  const hasUiDiff = uiFiles > 0 || hasImageArtifacts

  const commands: TaskExecutionCommandEvidence[] = session.steps
    .filter(step => step.kind === 'command' && Boolean(step.command?.trim()))
    .slice(-16)
    .map(step => {
      const durationMs = durationBetween(step.startedAt, step.finishedAt)
      const preview = step.output?.trim() ? step.output.trim().slice(0, 320) : undefined
      return {
        stepId: step.id,
        command: step.command!.trim(),
        status: step.status,
        ...(step.exitCode !== undefined ? { exitCode: step.exitCode } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(preview ? { outputPreview: preview } : {}),
      }
    })

  const prevByCommand = new Map(previousChecks.map(item => [item.command, item]))
  const comparisons: TaskExecutionCheckComparison[] = []
  let checksPassed = 0
  let checksFailed = 0
  const retryableFailedCommands: string[] = []

  for (const check of checks) {
    const ok = check.passed && check.exitCode === 0
    if (ok) {
      checksPassed += 1
    } else {
      checksFailed += 1
      if (parseCommandScope(check.command).runnable) {
        retryableFailedCommands.push(check.command)
      }
    }
    const prev = prevByCommand.get(check.command)
    if (prev) {
      const prevPassed = prev.passed && prev.exitCode === 0
      const deltaMs = check.durationMs - prev.durationMs
      comparisons.push({
        command: check.command,
        previousPassed: prevPassed,
        currentPassed: ok,
        previousDurationMs: prev.durationMs,
        currentDurationMs: check.durationMs,
        deltaMs,
        improved: (!prevPassed && ok) || (prevPassed && ok && deltaMs < 0),
      })
    }
  }

  // 多仓库 / 多服务范围聚合
  const childList = session.workspace.childWorktrees ?? session.workspace.directMembers ?? []
  const memberKeys = new Map<string, string>()
  memberKeys.set('.', session.workspace.repoName)
  for (const child of childList) {
    memberKeys.set(child.relPath, child.relPath)
  }

  const latestVerification = session.verifications?.at(-1)
  if (latestVerification) {
    for (const member of latestVerification.members) {
      if (!memberKeys.has(member.key)) {
        memberKeys.set(member.key, member.key === '.' ? session.workspace.repoName : member.key)
      }
    }
  }

  const serviceBuckets = new Map<
    string,
    {
      key: string
      name: string
      fileCount: number
      additions: number
      deletions: number
      checkPassed: number
      checkFailed: number
      retryableCommands: string[]
      services: Array<{ readonly appId: string; readonly readiness: string }>
    }
  >()

  for (const [key, name] of memberKeys) {
    serviceBuckets.set(key, {
      key,
      name,
      fileCount: 0,
      additions: 0,
      deletions: 0,
      checkPassed: 0,
      checkFailed: 0,
      retryableCommands: [],
      services: [],
    })
  }

  const childPrefixes = childList
    .map(child => child.relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)

  for (const file of files) {
    const normalized = file.path.replace(/\\/g, '/')
    const matchedChild = childPrefixes.find(prefix => normalized === prefix || normalized.startsWith(`${prefix}/`))
    const key = matchedChild ?? '.'
    const bucket = serviceBuckets.get(key)
    if (bucket) {
      bucket.fileCount += 1
      bucket.additions += file.additions
      bucket.deletions += file.deletions
    }
  }

  for (const check of checks) {
    const scope = parseCommandScope(check.command, childPrefixes)
    const bucket = serviceBuckets.get(scope.memberKey) ?? serviceBuckets.get('.')
    if (!bucket) continue
    if (check.passed && check.exitCode === 0) {
      bucket.checkPassed += 1
    } else {
      bucket.checkFailed += 1
      if (scope.runnable) bucket.retryableCommands.push(check.command)
    }
  }

  if (latestVerification) {
    for (const member of latestVerification.members) {
      const bucket = serviceBuckets.get(member.key)
      if (!bucket) continue
      bucket.services = member.services.map(svc => ({ appId: svc.appId, readiness: svc.readiness }))
    }
  }

  const statusOrder: Record<TaskExecutionServiceEvidence['status'], number> = {
    failed: 0,
    changed: 1,
    passed: 2,
    untouched: 3,
  }

  const services: TaskExecutionServiceEvidence[] = Array.from(serviceBuckets.values())
    .map(bucket => {
      const hasUnhealthyService = bucket.services.some(svc => svc.readiness === 'unhealthy')
      const status: TaskExecutionServiceEvidence['status'] =
        bucket.checkFailed > 0 || hasUnhealthyService
          ? 'failed'
          : bucket.checkPassed > 0 && (bucket.fileCount > 0 || bucket.services.length > 0)
            ? 'passed'
            : bucket.fileCount > 0
              ? 'changed'
              : bucket.checkPassed > 0
                ? 'passed'
                : 'untouched'
      return { ...bucket, status }
    })
    .sort((a, b) => statusOrder[a.status] - statusOrder[b.status])

  const changedRepoCount = services.filter(item => item.fileCount > 0).length
  const runningServiceCount = services.reduce((sum, item) => sum + item.services.length, 0)
  const isMultiService = changedRepoCount >= 2 || runningServiceCount >= 2

  const titleAndContext = `${session.brief.taskTitle} ${session.externalRef?.itemKind ?? ''}`
  const isBugSignal = session.externalRef?.itemKind === 'bug' || BUG_SIGNAL_RE.test(titleAndContext)
  const isPerfSignal = PERF_SIGNAL_RE.test(titleAndContext)
  const isDocOnly =
    session.intent === 'plan' ||
    (files.length > 0 && docFiles === files.length) ||
    (files.length === 0 && verifiedArtifacts.length > 0 && verifiedArtifacts.every(a => a.kind === 'doc')) ||
    (files.length === 0 && DOC_SIGNAL_RE.test(titleAndContext))

  const tags: TaskEvidenceKind[] = []
  if (isBugSignal) tags.push('bugfix')
  if (isMultiService) tags.push('multi_service')
  if (isPerfSignal) tags.push('performance')
  if (hasUiDiff) tags.push('ui_change')
  if (!hasUiDiff && backendFiles > 0) tags.push('backend')
  if (isDocOnly) tags.push('doc')
  if (tags.length === 0) tags.push('feature')

  let kind: TaskEvidenceKind
  if (isDocOnly && files.length === docFiles) {
    kind = 'doc'
  } else if (isMultiService) {
    kind = 'multi_service'
  } else if (isPerfSignal && comparisons.length > 0) {
    kind = 'performance'
  } else if (isBugSignal) {
    kind = 'bugfix'
  } else if (!hasUiDiff && backendFiles > 0) {
    kind = 'backend'
  } else if (hasUiDiff) {
    kind = 'ui_change'
  } else if (isPerfSignal) {
    kind = 'performance'
  } else {
    kind = 'feature'
  }

  const testReturn =
    latestVerification?.result === 'failed'
      ? {
          recordedAt: latestVerification.recordedAt,
          note: latestVerification.note,
          members: latestVerification.members.map(member =>
            member.key === '.' ? session.workspace.repoName : member.key,
          ),
          revision: latestVerification.revision,
        }
      : undefined

  const uncoveredRisks: string[] = []
  if (session.status === 'reconciling' || session.turnDelivery?.state === 'unknown') {
    uncoveredRisks.push('原回合或工具结果待核对')
  }
  if (delivery?.comparison === 'unavailable') {
    uncoveredRisks.push('文件差异对比不可用')
  } else if (delivery?.comparison === 'no-baseline' && session.intent === 'implement') {
    uncoveredRisks.push('缺少 Git 基线，无法完整统计变更')
  }
  if (files.length > 0 && checks.length === 0 && !latestVerification) {
    uncoveredRisks.push('尚未运行项目检查或人工验证')
  }
  if (checksFailed > 0) {
    uncoveredRisks.push(`${checksFailed} 项检查未通过`)
  }
  if (delivery?.mergeReadiness?.state === 'conflict') {
    uncoveredRisks.push('与目标分支存在合并冲突')
  } else if (delivery?.mergeReadiness?.state === 'branch_drifted') {
    uncoveredRisks.push(delivery.mergeReadiness.problem ?? '原项目分支与目标分支不一致')
  } else if (delivery?.mergeReadiness?.state === 'unknown') {
    uncoveredRisks.push('合回或交付结果待核对')
  }
  if (services.some(item => item.services.some(svc => svc.readiness === 'unhealthy'))) {
    uncoveredRisks.push('存在未就绪或异常的验证服务')
  }

  const affectedScopes = Array.from(
    new Set(files.map(file => modulePrefixOf(file.path))),
  ).slice(0, 8)

  const impactedServices = services
    .filter(item => item.fileCount > 0 || item.services.length > 0)
    .map(item => item.name)

  const perfMetrics = comparisons.map(item => ({
    label: item.command,
    beforeMs: item.previousDurationMs,
    afterMs: item.currentDurationMs,
    deltaMs: item.deltaMs,
    improved: item.improved,
  }))

  return {
    kind,
    tags,
    hasUiDiff,
    hasImageArtifacts,
    changeStats: {
      totalFiles: files.length,
      additions,
      deletions,
      uiFiles,
      backendFiles,
      testFiles,
      docFiles,
      comparison: delivery?.comparison ?? (files.length > 0 ? 'compared' : 'no-baseline'),
    },
    commands,
    hostChecks: {
      total: checks.length,
      passed: checksPassed,
      failed: checksFailed,
      retryableFailedCommands,
      comparisons,
    },
    services,
    verifiedArtifacts,
    ...(testReturn ? { testReturn } : {}),
    uncoveredRisks,
    ...(tags.includes('bugfix')
      ? {
          bugfix: {
            reproCommands: commands.slice(0, 6),
            regressionChecks: checks.length,
            regressionPassed: checksPassed,
            affectedScopes,
            uncoveredScope: uncoveredRisks,
          },
        }
      : {}),
    ...(tags.includes('backend') || (!hasUiDiff && backendFiles > 0)
      ? {
          backend: {
            touchedModules: affectedScopes,
            commandsRun: commands.length,
            checksPassed,
            checksTotal: checks.length,
            impactedServices,
          },
        }
      : {}),
    ...(tags.includes('performance') && perfMetrics.length > 0
      ? {
          performance: {
            metrics: perfMetrics,
          },
        }
      : {}),
  }
}

/**
 * 基于真实工作区、合回记录、交付记录、检查结果与测试退回状态计算唯一推荐下一步。
 * 核心红线：任意 `pending` / `unknown` / `reconciling` 状态严格优先进入 `reconcile_unknown`，禁止误报成功。
 */
export function projectDeliverySummary(
  session: TaskExecutionSession,
  options?: { readonly hasTaskChanges?: boolean; readonly canContinueFix?: boolean },
): TaskExecutionDeliverySummary {
  const delivery = session.delivery
  const files = delivery?.files ?? []
  const checks = delivery?.checks ?? []
  const checksPassed = checks.filter(check => check.passed && check.exitCode === 0).length
  const checksFailed = checks.length - checksPassed
  const hasChanges = files.length > 0

  const hasPendingAdoption = Boolean(session.adoptionRecords?.some(item => item.state === 'pending'))
  const hasUnknownCodeDelivery = Boolean(
    session.codeDelivery?.records.some(item => item.status === 'pending' || item.status === 'unknown'),
  )
  const hasUnknownTurn =
    session.status === 'reconciling' || session.turnDelivery?.state === 'unknown'
  const mergeReadiness = delivery?.mergeReadiness
  const hasPendingOrUnknown =
    hasPendingAdoption ||
    hasUnknownCodeDelivery ||
    hasUnknownTurn ||
    mergeReadiness?.state === 'unknown'

  const adoptions = new Map(session.adoptionRecords?.map(row => [row.key, row.state]))
  const adopted =
    !hasPendingAdoption &&
    (adoptions.size > 0
      ? Array.from(adoptions.values()).includes('applied')
      : Boolean(delivery?.adoptedAt))

  const published = Boolean(
    session.codeDelivery?.records.some(
      row => row.status === 'succeeded' && (row.action === 'push' || row.action === 'review'),
    ),
  )

  const latestVerification = session.verifications?.at(-1)
  const verifiedState: TaskExecutionDeliverySummary['verifiedState'] =
    latestVerification?.result === 'failed'
      ? 'failed'
      : latestVerification?.result === 'passed'
        ? 'passed'
        : hasChanges && checks.length === 0
          ? 'pending'
          : 'none'

  const targetBranch =
    mergeReadiness?.targetBranch ??
    session.workspace.targetBranches?.['.'] ??
    session.workspace.baseBranch
  const driftCount = mergeReadiness
    ? (mergeReadiness.driftCount ?? 0)
    : (session.workspace.baseDriftCommits?.length ?? 0)
  const targetDrifted = mergeReadiness
    ? mergeReadiness.state === 'branch_drifted'
    : false
  const conflictFiles = mergeReadiness?.conflictFiles ?? []
  const hasConflict = mergeReadiness?.state === 'conflict' || conflictFiles.length > 0

  const isWorktree = session.workspace.isolation === 'worktree'
  const active = isActiveTaskExecutionStatus(session.status)
  const canCheck =
    session.intent === 'implement' &&
    !session.worktreeReclamation &&
    session.workspace.isolation !== 'readonly'
  const finished = session.status === 'completed' || session.status === 'awaiting_review'

  let recommendedAction: TaskDeliveryNextActionKind = 'none'
  let blockerReason: string | undefined

  if (hasPendingOrUnknown) {
    recommendedAction = 'reconcile_unknown'
    blockerReason =
      mergeReadiness?.problem ??
      (hasPendingAdoption
        ? '上次合回结果待核对'
        : hasUnknownCodeDelivery
          ? '上次代码交付结果待核对'
          : '原回合或工具结果待核对')
  } else if (active) {
    recommendedAction = 'none'
  } else if (verifiedState === 'failed' && options?.canContinueFix !== false) {
    recommendedAction = 'continue_fix'
    blockerReason = latestVerification?.note?.trim() || '人工验证未通过，待继续修复'
  } else if (options?.hasTaskChanges) {
    recommendedAction = 'continue_latest'
  } else if (!finished) {
    recommendedAction = 'none'
  } else if (canCheck && checksFailed > 0) {
    recommendedAction = 'retry_checks'
    blockerReason = `${checksFailed} 项项目检查失败`
  } else if (hasConflict) {
    recommendedAction = 'recheck_target'
    blockerReason = mergeReadiness?.problem ?? '与目标分支存在合并冲突'
  } else if (targetDrifted && isWorktree && hasChanges && !adopted) {
    recommendedAction = 'recheck_target'
    blockerReason = mergeReadiness?.problem ?? '原项目分支与目标分支不一致，请切换后重新核对'
  } else if (canCheck && hasChanges && checks.length === 0 && verifiedState !== 'passed') {
    recommendedAction = 'run_checks'
  } else if (isWorktree && hasChanges && !adopted) {
    recommendedAction = 'adopt_worktree'
  } else if (hasChanges) {
    recommendedAction = 'review_delivery'
  } else if (checks.length > 0) {
    recommendedAction = 'inspect_checks'
  } else if (!session.externalRef && !delivery?.syncedToTaskAt && session.messages.some(m => m.role === 'assistant' && m.text.trim())) {
    recommendedAction = 'sync_outputs'
  }

  return {
    recommendedAction,
    isolation: session.workspace.isolation,
    hasChanges,
    hasPendingOrUnknown,
    targetDrifted,
    hasConflict,
    conflictFiles,
    ...(targetBranch ? { targetBranch } : {}),
    driftCount,
    adopted,
    ...(delivery?.adoptTargetBranch ? { adoptTargetBranch: delivery.adoptTargetBranch } : {}),
    published,
    checksTotal: checks.length,
    checksPassed,
    checksFailed,
    verifiedState,
    ...(blockerReason ? { blockerReason } : {}),
  }
}

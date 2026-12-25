import { api } from '@/api'
import {
  DEFAULT_JIRA_MILESTONES,
  DEFAULT_SPACE_JIRA_MAPPING,
  type JiraGlobalDefaults,
  type JiraMilestoneMapping,
  type SpaceExtendedSettings,
  type SpaceJiraMapping
} from '@/crux/collaboration-platform-store'
import { useCrux } from '@/crux/store'
import type { CruxSnapshot, CruxSpace, CruxStatusCategory, CruxTask } from '@shared/crux'
import type { ExternalWorkAction, ExternalWorkItem, ExternalWorkItemDetail, ExternalWorkStatusCategory } from '@shared/external-work'
import { sameTaskExternalRef } from '@shared/task-execution-session'
import { canReadTaskSpace, taskSourceKey } from '@workspace/collaboration/task-detail/task-access'
import { issueProjectChanged, linkedIssue } from './delivery-task'

export function isStartAction(action: ExternalWorkAction): boolean {
  return action.semantic === 'start' && action.targetCategory === 'in_progress' && !action.requiresComment && !action.requiredFields.length
}

export interface SpaceMatchCandidate {
  space: CruxSpace
  score: number
  reasons: string[]
}

export interface ExternalSpaceRoutingResult {
  kind: 'unique' | 'ambiguous' | 'none'
  matches: SpaceMatchCandidate[]
  recommendedSpace: CruxSpace | null
  reason: string
}

export function splitRuleTokens(raw: string | undefined | null): string[] {
  if (!raw) return []
  return raw
    .split(/[,，;\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)
}

export function extractItemComponents(item: ExternalWorkItem, detail?: ExternalWorkItemDetail | null): string[] {
  const fromMeta = item.providerMeta?.components
  const fromDetail = detail?.providerDetail?.components
  const raw = Array.isArray(fromMeta) && fromMeta.length > 0
    ? fromMeta
    : Array.isArray(fromDetail)
      ? fromDetail
      : []
  return raw
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim())
}

export function resolveEffectiveJiraMilestones(
  globalDefaults: JiraGlobalDefaults,
  mapping?: SpaceJiraMapping | null
): JiraMilestoneMapping {
  if (mapping?.overrideMilestones && mapping.milestones) {
    return {
      ...DEFAULT_JIRA_MILESTONES,
      ...globalDefaults.milestones,
      ...mapping.milestones
    }
  }
  return {
    ...DEFAULT_JIRA_MILESTONES,
    ...globalDefaults.milestones
  }
}

export function resolveEffectiveAutoPromote(
  globalDefaults: JiraGlobalDefaults,
  mapping?: SpaceJiraMapping | null
): boolean {
  return mapping?.autoPromoteOnImplement ?? globalDefaults.autoPromoteOnImplement
}

export function automaticJiraSpace(
  routing: ExternalSpaceRoutingResult,
  spaces: readonly CruxSpace[],
  settings: Record<string, SpaceExtendedSettings>,
  defaults: JiraGlobalDefaults,
): CruxSpace | undefined {
  const space = routing.recommendedSpace
  if (!space) return
  const mapping = settings[space.id]?.jiraMapping
  if (!resolveEffectiveAutoPromote(defaults, mapping)) return
  if (routing.kind === 'unique' || spaces.length === 1 && !mapping?.enabled) return space
}

export function resolveEffectiveAutoReopen(
  globalDefaults: JiraGlobalDefaults,
  mapping?: SpaceJiraMapping | null
): boolean {
  return mapping?.autoReopenOnBounce ?? globalDefaults.autoReopenOnBounce
}

function normalizedSpaceMapping(
  spaceId: string,
  spaceSettings: Record<string, SpaceExtendedSettings>
): SpaceJiraMapping {
  const raw = spaceSettings[spaceId]?.jiraMapping
  return raw ? { ...DEFAULT_SPACE_JIRA_MAPPING, ...raw } : { ...DEFAULT_SPACE_JIRA_MAPPING }
}

/**
 * 按空间 Jira 映射规则自动计算工单归属空间。
 * 优先级：项目 + 组件/标签精准命中 > 仅项目命中 > 泛匹配；当最高分唯一时返回 unique。
 */
export function matchSpacesForExternalItem(
  item: ExternalWorkItem,
  spaces: readonly CruxSpace[],
  spaceSettings: Record<string, SpaceExtendedSettings>,
  lastPickedSpaceId: string | null,
  detail?: ExternalWorkItemDetail | null
): ExternalSpaceRoutingResult {
  const activeSpaces = spaces.filter((sp) => !sp.archived)
  if (activeSpaces.length === 0) {
    return { kind: 'none', matches: [], recommendedSpace: null, reason: '当前没有可用空间' }
  }

  const itemProjectKey = item.projectKey.trim().toLowerCase()
  const itemProjectName = item.projectName.trim().toLowerCase()
  const itemComponents = extractItemComponents(item, detail).map((c) => c.toLowerCase())
  const itemLabels = item.labels.map((l) => l.trim().toLowerCase())
  const itemTextFallback = `${item.title} ${item.projectName}`.toLowerCase()

  const candidates: SpaceMatchCandidate[] = []

  for (const space of activeSpaces) {
    const mapping = normalizedSpaceMapping(space.id, spaceSettings)
    if (!mapping.enabled) continue
    if (mapping.connectionId && mapping.connectionId !== item.ref.connectionId) continue

    const projectTokens = splitRuleTokens(mapping.projectKeys).map((t) => t.toLowerCase())
    const componentTokens = splitRuleTokens(mapping.componentKeywords).map((t) => t.toLowerCase())
    const labelTokens = splitRuleTokens(mapping.labelKeywords).map((t) => t.toLowerCase())

    let score = 0
    const reasons: string[] = []

    if (projectTokens.length > 0) {
      const matchedProject = projectTokens.find((tok) => tok === itemProjectKey || tok === itemProjectName)
      if (!matchedProject) continue
      score += 20
      reasons.push(`项目 ${item.projectKey || item.projectName}`)
    } else {
      score += 5
      reasons.push('承接全部项目')
    }

    if (componentTokens.length > 0) {
      const matchedComponent = componentTokens.find((tok) =>
        itemComponents.some((comp) => comp === tok || comp.includes(tok))
      )
      if (!matchedComponent) continue
      score += 40
      reasons.push(`组件匹配「${matchedComponent}」`)
    }

    if (labelTokens.length > 0) {
      const matchedLabel = labelTokens.find((tok) =>
        itemLabels.some((lbl) => lbl === tok || lbl.includes(tok))
      )
      if (!matchedLabel) continue
      score += 30
      reasons.push(`标签匹配「${matchedLabel}」`)
    }

    if (mapping.connectionId === item.ref.connectionId) {
      score += 5
    }

    candidates.push({ space, score, reasons })
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.score - a.score)
    const topScore = candidates[0].score
    const topTier = candidates.filter((c) => c.score === topScore)
    if (topTier.length === 1) {
      return {
        kind: 'unique',
        matches: candidates,
        recommendedSpace: topTier[0].space,
        reason: topTier[0].reasons.join(' · ')
      }
    }
    const remembered = topTier.find((c) => c.space.id === lastPickedSpaceId)?.space ?? topTier[0].space
    return {
      kind: 'ambiguous',
      matches: topTier,
      recommendedSpace: remembered,
      reason: `有 ${topTier.length} 个空间同时命中规则，请确认目标空间`
    }
  }

  // 没有任何空间开启 Jira 映射：若仅存在 1 个可用空间，则推荐该空间；否则参考上次选择或启发式匹配空间名
  if (activeSpaces.length === 1) {
    return {
      kind: 'none',
      matches: [],
      recommendedSpace: activeSpaces[0],
      reason: '尚未配置空间映射规则，默认推荐当前唯一空间'
    }
  }

  const nameHintSpace = activeSpaces.find((sp) => {
    const keyLower = sp.key.trim().toLowerCase()
    const nameLower = sp.name.trim().toLowerCase()
    return (keyLower && keyLower === itemProjectKey) || (nameLower.length >= 2 && itemTextFallback.includes(nameLower))
  })
  const fallbackSpace = nameHintSpace
    ?? activeSpaces.find((sp) => sp.id === lastPickedSpaceId)
    ?? activeSpaces[0]

  return {
    kind: 'none',
    matches: [],
    recommendedSpace: fallbackSpace,
    reason: nameHintSpace
      ? `未配显式规则，按名称推荐「${nameHintSpace.name}」`
      : '未命中空间映射规则，请选择归属空间'
  }
}

/** 将 Jira 状态名称按 3 里程碑规则映射到 crux 状态类别。 */
export function mapExternalStatusToCruxCategory(
  statusName: string,
  fallbackCategory: ExternalWorkStatusCategory,
  milestones: JiraMilestoneMapping
): CruxStatusCategory {
  const lower = statusName.trim().toLowerCase()
  const matchesAny = (raw: string): boolean =>
    splitRuleTokens(raw).some((tok) => {
      const t = tok.toLowerCase()
      return lower === t || lower.includes(t)
    })

  if (lower) {
    if (matchesAny(milestones.reviewKeywords)) return 'in_review'
    if (matchesAny(milestones.inProgressKeywords)) return 'in_progress'
    if (matchesAny(milestones.todoKeywords)) return 'todo'
  }

  switch (fallbackCategory) {
    case 'in_progress': return 'in_progress'
    case 'review': return 'in_review'
    case 'done': return 'done'
    case 'cancelled': return 'cancelled'
    case 'backlog': return 'backlog'
    default: return 'todo'
  }
}

/** 在目标空间中寻找最匹配期望状态类别且属于默认任务类型允许范围的 CruxStatusId。 */
export function resolveTargetCruxStatusId(
  snapshot: CruxSnapshot,
  spaceId: string,
  desiredCategory: CruxStatusCategory
): string | undefined {
  const spaceStatuses = snapshot.taskStatuses
    .filter((s) => s.spaceId === spaceId)
    .sort((a, b) => a.order - b.order)
  if (spaceStatuses.length === 0) return undefined

  const defaultType = snapshot.taskTypes.find((t) => t.spaceId === spaceId && t.isDefault)
  const allowedIds = defaultType?.statusIds?.length
    ? new Set(defaultType.statusIds)
    : new Set(spaceStatuses.map((s) => s.id))
  const allowed = spaceStatuses.filter((s) => allowedIds.has(s.id))
  if (allowed.length === 0) return undefined

  const exact = allowed.find((s) => s.category === desiredCategory)
  if (exact) return exact.id
  if (desiredCategory === 'in_review') {
    return allowed.find((s) => s.category === 'in_progress')?.id ?? allowed[0].id
  }
  if (desiredCategory === 'in_progress') {
    return allowed.find((s) => s.category === 'todo')?.id ?? allowed[0].id
  }
  return allowed[0].id
}

function escapeJqlValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** 根据空间映射规则和目标修复版本，构建版本按需拉单的 JQL。 */
export function buildSpaceVersionJql(mapping: SpaceJiraMapping | null | undefined, fixVersion: string): string {
  const clauses: string[] = []
  const ver = fixVersion.trim()
  if (ver) {
    clauses.push(`fixVersion = "${escapeJqlValue(ver)}"`)
  }
  const projectKeys = splitRuleTokens(mapping?.projectKeys)
  if (projectKeys.length === 1) {
    clauses.push(`project = "${escapeJqlValue(projectKeys[0])}"`)
  } else if (projectKeys.length > 1) {
    clauses.push(`project in (${projectKeys.map((k) => `"${escapeJqlValue(k)}"`).join(', ')})`)
  }
  const components = splitRuleTokens(mapping?.componentKeywords)
  if (components.length === 1) {
    clauses.push(`component = "${escapeJqlValue(components[0])}"`)
  } else if (components.length > 1) {
    clauses.push(`component in (${components.map((c) => `"${escapeJqlValue(c)}"`).join(', ')})`)
  }
  const labels = splitRuleTokens(mapping?.labelKeywords)
  if (labels.length === 1) {
    clauses.push(`labels = "${escapeJqlValue(labels[0])}"`)
  } else if (labels.length > 1) {
    clauses.push(`labels in (${labels.map((l) => `"${escapeJqlValue(l)}"`).join(', ')})`)
  }
  const extra = mapping?.extraJql?.trim()
  if (extra) {
    clauses.push(`(${extra})`)
  }
  return clauses.length > 0
    ? `${clauses.join(' AND ')} ORDER BY priority DESC, updated DESC`
    : 'ORDER BY updated DESC'
}

export interface PromoteExternalItemOptions {
  item: ExternalWorkItem
  detail?: ExternalWorkItemDetail | null
  spaceId: string
  spaceName: string
  desiredCategory?: CruxStatusCategory
  iterationId?: string
  assigneeIds?: string[]
  milestones?: JiraMilestoneMapping
  startWorkflow?: boolean
}

export interface PromoteExternalItemResult {
  ok: boolean
  task?: CruxTask
  created: boolean
  error?: string
}

/** Jira 纳入正式空间时解析默认负责人：优先按 Jira 经办人匹配空间成员，否则回退为当前操作人或本机 Owner。 */
export function resolveDefaultJiraAssigneeIds(
  snapshot: CruxSnapshot,
  spaceId: string,
  item: Pick<ExternalWorkItem, 'assigneeName'>,
  context: { key: string; state: string; actorId?: string | null },
  explicitAssigneeIds?: readonly string[],
): string[] {
  const space = snapshot.spaces.find((candidate) => candidate.id === spaceId)
  if (!space) return []
  const memberSet = new Set(space.memberIds)
  const validExplicit = (explicitAssigneeIds ?? []).filter((id) => memberSet.has(id))
  if (validExplicit.length > 0) return [...new Set(validExplicit)]

  const rawAssignee = item.assigneeName?.trim() ?? ''
  const normalized = rawAssignee.toLowerCase()
  if (normalized && !['未分配', 'unassigned', 'none', '-', '—'].includes(normalized)) {
    const spaceMembers = snapshot.members.filter((member) => memberSet.has(member.id))
    const matched = spaceMembers.filter((member) => {
      const name = member.name.trim().toLowerCase()
      const email = member.email?.trim().toLowerCase() ?? ''
      const emailLocal = email.includes('@') ? email.slice(0, email.indexOf('@')) : ''
      return name === normalized || (email && email === normalized) || (emailLocal && emailLocal === normalized)
    })
    if (matched.length === 1) return [matched[0].id]
  }

  if (context.actorId && memberSet.has(context.actorId)) return [context.actorId]
  if (context.key === 'local') {
    const localOwner = snapshot.members.find((member) => member.role === 'owner' && memberSet.has(member.id))
    if (localOwner) return [localOwner.id]
  }
  if (space.ownerId && memberSet.has(space.ownerId)) return [space.ownerId]
  return []
}

/** 同一工单在当前项目只有一个归属。版本拉单仍按 Jira 状态入库，研发开工由工作流决定初始状态。 */
export async function promoteExternalItemToSpace(
  options: PromoteExternalItemOptions
): Promise<PromoteExternalItemResult> {
  const crux = useCrux.getState()
  const snapshot = crux.snapshot
  if (!snapshot) {
    return { ok: false, created: false, error: '协作工作台尚未初始化完成' }
  }

  const origin = taskSourceKey(snapshot, crux.workspaceContext)
  const matches = (task: CruxTask): boolean => linkedIssue(task, options.item.ref)
  const failed = (error: string): PromoteExternalItemResult => ({ ok: false, created: false, error })
  const { detail, iterationId, spaceId, startWorkflow } = options
  if (detail && (!sameTaskExternalRef(detail.item.ref, options.item.ref) ||
    detail.item.ref.connectionId !== options.item.ref.connectionId ||
    detail.item.ref.connectionRevision !== options.item.ref.connectionRevision)) return failed('工单来源已变化，请刷新')
  if (startWorkflow && crux.workspaceContext.state !== 'connected') return failed('团队连接已断开，请重新连接')
  const descriptionText = detail?.descriptionText?.trim() || options.item.descriptionExcerpt?.trim()
    || (!startWorkflow && [
      options.item.projectName ? `外部项目：${options.item.projectName}` : null,
      options.item.ref.url ? `来源链接：${options.item.ref.url}` : null
    ].filter(Boolean).join('\n'))

  const targetCategory = options.desiredCategory
    ?? mapExternalStatusToCruxCategory(
      options.item.statusName,
      options.item.statusCategory,
      options.milestones ?? DEFAULT_JIRA_MILESTONES
    )
  const statusId = resolveTargetCruxStatusId(snapshot, options.spaceId, targetCategory)

  let created = false
  // 在工作区写队列内重新读取，避免看板、抽屉和版本拉单并发时覆盖迭代或重复建单。
  const res = await crux.run(`纳入空间「${options.spaceName}」`, async () => {
    const { snapshot: current, workspaceContext } = useCrux.getState()
    if (!current || taskSourceKey(current, workspaceContext) !== origin || !canReadTaskSpace(current, workspaceContext, spaceId) ||
      !current.spaces.some(space => space.id === spaceId && !space.archived) || startWorkflow && workspaceContext.state !== 'connected') {
      return { ok: false as const, error: '空间已变化，请刷新' }
    }
    const linked = current.tasks.filter(matches)
    if (linked.length > 1) return { ok: false as const, error: '工单关联了多个任务，请核对归属' }
    const existing = linked[0]
    if (existing) {
      if (issueProjectChanged(existing, options.item.ref)) return { ok: false as const, error: '工单所属项目已变化，请核对原任务' }
      if (existing.spaceId !== spaceId) return { ok: false as const, error: `工单已关联其他空间任务 ${existing.id}` }
      if (!iterationId || existing.iterationIds.includes(iterationId)) return { ok: true as const, data: current }
      return api.crux.updateTask({ id: existing.id, patch: { iterationIds: [...existing.iterationIds, iterationId] } })
    }
    created = true
    const resolvedAssignees = resolveDefaultJiraAssigneeIds(
      current,
      spaceId,
      detail?.item ?? options.item,
      workspaceContext,
      options.assigneeIds,
    )
    return api.crux.createTask({
      spaceId,
      title: options.item.title,
      ...(descriptionText ? { description: descriptionText } : {}),
      ...(startWorkflow ? { workKind: 'code' as const } : { statusId }),
      ...(resolvedAssignees.length > 0 ? { assigneeIds: resolvedAssignees } : {}),
      ...(options.iterationId ? { iterationIds: [options.iterationId] } : {}),
      priority: options.item.priority,
      externalRef: options.item.ref
    })
  })
  if (!res || !res.ok && 'outcomeUnknown' in res && res.outcomeUnknown) {
    await crux.bootstrap()
  } else if (!res.ok) {
    return failed(res.error)
  }
  const latest = useCrux.getState()
  if (!latest.snapshot || taskSourceKey(latest.snapshot, latest.workspaceContext) !== origin) return failed('工作区已切换')
  const task = latest.snapshot.tasks.find(matches)
  if (!task || task.spaceId !== spaceId || iterationId && !task.iterationIds.includes(iterationId)) {
    return failed(res && !res.ok ? res.error : '未找到关联任务，请刷新后重试')
  }
  return { ok: true, task, created: created && Boolean(res?.ok) }
}

const REOPEN_STATUS_REGEX = /重新打开|打回|退回|驳回|不通过|reopen|reject/i

export interface ExternalStatusCheckpoint {
  statusName: string
  statusCategory: ExternalWorkStatusCategory
  commentCount: number
  updatedAt: number | null
}

/** 检测远端 Jira 工单是否发生测试打回（从待验收/已完成退回进行中/待处理，或显式进入重新打开状态）。 */
export function detectExternalBounce(
  previous: ExternalStatusCheckpoint | null | undefined,
  current: ExternalWorkItem
): { bounced: boolean; fromStatus: string; toStatus: string } {
  const currentName = current.statusName.trim()
  const isExplicitReopen = REOPEN_STATUS_REGEX.test(currentName)
  if (!previous) {
    if (isExplicitReopen) {
      return { bounced: true, fromStatus: '待验收', toStatus: currentName }
    }
    return { bounced: false, fromStatus: '', toStatus: currentName }
  }

  if (previous.statusName === currentName && previous.statusCategory === current.statusCategory) {
    return { bounced: false, fromStatus: previous.statusName, toStatus: currentName }
  }

  const wasDelivered = previous.statusCategory === 'review' || previous.statusCategory === 'done'
  const backToWork = current.statusCategory === 'in_progress' || current.statusCategory === 'todo'
  if ((wasDelivered && backToWork) || (isExplicitReopen && !REOPEN_STATUS_REGEX.test(previous.statusName))) {
    return {
      bounced: true,
      fromStatus: previous.statusName,
      toStatus: currentName
    }
  }

  return { bounced: false, fromStatus: previous.statusName, toStatus: currentName }
}

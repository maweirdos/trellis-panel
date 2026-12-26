import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { SpaceExecutionKbContextResult } from '@main/services/kb/kb-v2-service'
import type {
  TaskExecutionContextReceipt,
  TaskExecutionContextReceiptBasis,
  TaskExecutionContextReceiptItem,
  TaskExecutionContextReceiptStage,
  TaskExecutionEngine,
  TaskExecutionLaunchRequest,
  TaskExecutionStep,
  TaskExecutionWorkspace,
} from '@shared/task-execution-session'
import type { InitialWirePayload } from './context-envelope'

const MAX_DESCRIPTION_CHARS = 16_000
const MAX_EXCERPT_CHARS = 4_000
const MAX_SKILL_CHARS = 6_000
const REPO_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'] as const

function utf8Bytes(value?: string): number {
  const trimmed = value?.trim()
  return trimmed ? Buffer.byteLength(trimmed, 'utf8') : 0
}

function boundedBytes(value: string | undefined, maxChars: number): number {
  const trimmed = value?.trim()
  if (!trimmed) return 0
  return Buffer.byteLength(trimmed.slice(0, maxChars), 'utf8')
}

function normalizeList(items?: readonly string[]): string[] {
  return (items ?? []).map((item) => item.trim()).filter((item) => item.length > 0)
}

function discoverRepoInstructionItems(repoRoot: string): TaskExecutionContextReceiptItem[] {
  const found: TaskExecutionContextReceiptItem[] = []
  for (const name of REPO_INSTRUCTION_FILES) {
    try {
      const fullPath = join(repoRoot, name)
      if (!existsSync(fullPath)) continue
      const stat = statSync(fullPath)
      if (!stat.isFile()) continue
      found.push({
        id: `repo_file:${name}`,
        kind: 'rule',
        title: name,
        source: 'repo_file',
        stage: 'discovered',
        basis: 'snapshot',
        coverage: 'index-only',
        bytes: Math.max(0, Math.trunc(stat.size)),
      })
    } catch {
      // 忽略权限或瞬时 IO 异常，避免阻塞启动准备。
    }
  }
  return found
}

function repoScopeDetail(workspace: TaskExecutionWorkspace): string {
  const parts: string[] = [
    workspace.isolation === 'worktree' ? '独立工作树' : workspace.isolation === 'direct' ? '当前目录' : '只读目录',
  ]
  if (workspace.baseBranch) parts.push(`基线 ${workspace.baseBranch}`)
  if (workspace.childWorktrees?.length) parts.push(`${workspace.childWorktrees.length} 个子仓`)
  return parts.join(' · ')
}

function stepMentionsRepoFile(step: TaskExecutionStep, fileName: string): boolean {
  const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`(^|[\\\\/\\s'"\`])${escaped}($|[\\s'"\`,:;)])`, 'i')
  if (step.filePaths?.some((entry) => pattern.test(entry))) return true
  if (step.kind === 'tool' || step.kind === 'command' || step.kind === 'file') {
    if (step.command && pattern.test(step.command)) return true
    if (step.detail && pattern.test(step.detail)) return true
    if (step.title && pattern.test(step.title)) return true
  }
  return false
}

function applyRepoFileReadEvidence(
  items: readonly TaskExecutionContextReceiptItem[],
  steps?: readonly TaskExecutionStep[],
): TaskExecutionContextReceiptItem[] {
  if (!steps?.length) return [...items]
  return items.map((item) => {
    if (item.source !== 'repo_file' || item.stage === 'read' || item.stage === 'used') return item
    const readHit = steps.some((step) => stepMentionsRepoFile(step, item.title))
    if (!readHit) return item
    return {
      ...item,
      stage: 'read',
      basis: 'tool_read',
      coverage: 'full',
    }
  })
}

function buildBaselineItems(
  req: TaskExecutionLaunchRequest,
  workspace: TaskExecutionWorkspace,
  adopted: boolean,
  kbContext?: SpaceExecutionKbContextResult,
): TaskExecutionContextReceiptItem[] {
  const stage: TaskExecutionContextReceiptStage = adopted ? 'adopted' : 'discovered'
  const basis: TaskExecutionContextReceiptBasis = adopted ? 'envelope_packed' : 'snapshot'
  const items: TaskExecutionContextReceiptItem[] = []

  const description = req.taskDescription?.trim() ?? ''
  const descBytes = utf8Bytes(description)
  const descDelivered = boundedBytes(description, MAX_DESCRIPTION_CHARS)
  const sourceTitle = req.externalRef?.displayKey
    ? `${req.externalRef.displayKey} ${req.taskTitle}`
    : req.taskTitle
  items.push({
    id: req.externalRef?.displayKey ? `source:${req.externalRef.displayKey}` : `source:${req.taskId}`,
    kind: 'source',
    title: sourceTitle,
    source: req.externalRef?.providerId === 'jira' ? 'jira' : 'task',
    stage,
    basis,
    coverage: !description ? 'index-only' : description.length > MAX_DESCRIPTION_CHARS ? 'partial' : 'full',
    ...(descBytes > 0 ? { bytes: descBytes } : {}),
    ...(adopted && descDelivered > 0 ? { deliveredBytes: descDelivered } : {}),
  })

  items.push({
    id: `repo:${workspace.repoName}`,
    kind: 'repo',
    title: workspace.repoName,
    source: 'workspace',
    stage,
    basis,
    coverage: 'full',
    detail: repoScopeDetail(workspace),
  })

  items.push(...discoverRepoInstructionItems(workspace.repoRoot))

  for (const [index, title] of normalizeList(req.matchedRuleTitles).entries()) {
    const titleBytes = utf8Bytes(title)
    items.push({
      id: `rule:${index}`,
      kind: 'rule',
      title,
      source: 'governance',
      stage,
      basis,
      coverage: 'index-only',
      ...(titleBytes > 0 ? { bytes: titleBytes } : {}),
      ...(adopted && titleBytes > 0 ? { deliveredBytes: titleBytes } : {}),
    })
  }

  for (const [index, skill] of (req.executorSkills ?? []).entries()) {
    const content = skill.content.trim()
    const bytes = utf8Bytes(content)
    const delivered = boundedBytes(content, MAX_SKILL_CHARS)
    items.push({
      id: `skill:${index}`,
      kind: 'skill',
      title: skill.name,
      source: 'agent',
      stage,
      basis,
      coverage: !content ? 'index-only' : content.length > MAX_SKILL_CHARS ? 'partial' : 'full',
      ...(bytes > 0 ? { bytes } : {}),
      ...(adopted && delivered > 0 ? { deliveredBytes: delivered } : {}),
    })
  }

  for (const material of req.pinnedMaterials ?? []) {
    const excerpt = material.excerpt?.trim() ?? ''
    const bytes = utf8Bytes(excerpt)
    const delivered = boundedBytes(excerpt, MAX_EXCERPT_CHARS)
    items.push({
      id: `material:${material.id}`,
      kind: 'material',
      title: material.title,
      version: material.version,
      source: 'task',
      stage,
      basis,
      coverage: !excerpt ? 'index-only' : excerpt.length > MAX_EXCERPT_CHARS ? 'partial' : 'full',
      ...(bytes > 0 ? { bytes } : {}),
      ...(adopted && delivered > 0 ? { deliveredBytes: delivered } : {}),
    })
  }

  for (const doc of kbContext?.linkedDocs ?? []) {
    const snippet = doc.snippet.trim()
    const bytes = utf8Bytes(snippet)
    items.push({
      id: `kb-doc:${doc.id}`,
      kind: 'material',
      title: doc.title,
      source: 'task',
      stage,
      basis,
      coverage: snippet ? 'full' : 'index-only',
      ...(bytes > 0 ? { bytes } : {}),
      ...(adopted && bytes > 0 ? { deliveredBytes: bytes } : {}),
      detail: '任务关联知识',
    })
  }

  const ragBlock = kbContext?.ragBlock?.trim() ?? ''
  if (ragBlock) {
    const ragBytes = utf8Bytes(ragBlock)
    items.push({
      id: 'kb:space-rag',
      kind: 'material',
      title: '空间文档库检索参考',
      source: 'workspace',
      stage,
      basis,
      coverage: 'partial',
      ...(ragBytes > 0 ? { bytes: ragBytes } : {}),
      ...(adopted && ragBytes > 0 ? { deliveredBytes: ragBytes } : {}),
      ...(kbContext?.hitCount ? { detail: `命中 ${kbContext.hitCount} 条` } : { detail: '空间文档库' }),
    })
  }

  const criteria = normalizeList(req.acceptanceCriteria)
  const notes = normalizeList(req.confirmedNotes)
  if (criteria.length > 0 || notes.length > 0) {
    const combined = [...criteria, ...notes].join('\n')
    const bytes = utf8Bytes(combined)
    items.push({
      id: 'criteria:brief',
      kind: 'criteria',
      title: '验收条件与确认笔记',
      source: 'task',
      stage,
      basis,
      coverage: 'full',
      ...(bytes > 0 ? { bytes } : {}),
      ...(adopted && bytes > 0 ? { deliveredBytes: bytes } : {}),
      detail: `${criteria.length} 条验收 · ${notes.length} 条笔记`,
    })
  }

  return items
}

function validGeneration(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

export function createInitialContextReceipt(
  req: TaskExecutionLaunchRequest,
  workspace: TaskExecutionWorkspace,
  now: string,
  queued: boolean,
  connectionGeneration?: number,
): TaskExecutionContextReceipt {
  const gen = validGeneration(connectionGeneration)
  return {
    overallStage: 'discovered',
    firstTurnState: queued ? 'queued' : 'preparing',
    ...(gen !== undefined ? { connectionGeneration: gen } : {}),
    updatedAt: now,
    items: buildBaselineItems(req, workspace, false),
  }
}

export function markContextReceiptAdopted(
  existing: TaskExecutionContextReceipt | undefined,
  req: TaskExecutionLaunchRequest,
  workspace: TaskExecutionWorkspace,
  wire: InitialWirePayload,
  driverKind: TaskExecutionEngine['driverKind'],
  now: string,
  manualReady: boolean,
  connectionGeneration?: number,
  kbContext?: SpaceExecutionKbContextResult,
): TaskExecutionContextReceipt {
  const deliveryChannel: TaskExecutionContextReceipt['deliveryChannel'] =
    driverKind === 'codex' || driverKind === 'claudeCode' || driverKind === 'claude'
      ? 'developer_instructions'
      : 'user_prompt_fallback'
  const envelopeDigest = createHash('sha256')
    .update(`${wire.standingInstructions}\0${wire.hiddenContext}\0${wire.userPrompt}`, 'utf8')
    .digest('hex')
  const gen = validGeneration(connectionGeneration) ?? validGeneration(existing?.connectionGeneration)
  return {
    overallStage: 'adopted',
    firstTurnState: manualReady ? 'ready_manual' : 'sending',
    deliveryChannel,
    envelopeDigest,
    ...(gen !== undefined ? { connectionGeneration: gen } : {}),
    updatedAt: now,
    items: buildBaselineItems(req, workspace, true, kbContext),
  }
}

export function markContextReceiptAdmitted(
  receipt: TaskExecutionContextReceipt | undefined,
  info: {
    readonly commandId: string
    readonly threadId?: string
    readonly runId?: string
  },
  now: string,
): TaskExecutionContextReceipt | undefined {
  if (!receipt) return undefined
  const items = receipt.items.map((item) =>
    item.source === 'repo_file' || item.stage !== 'adopted'
      ? item
      : { ...item, basis: 'daemon_admitted' as const },
  )
  return {
    ...receipt,
    overallStage: receipt.overallStage === 'discovered' ? 'adopted' : receipt.overallStage,
    firstTurnState: 'admitted',
    commandId: info.commandId,
    ...(info.threadId ? { threadId: info.threadId } : {}),
    ...(info.runId ? { runId: info.runId } : {}),
    updatedAt: now,
    items,
  }
}

export function markContextReceiptDelivered(
  receipt: TaskExecutionContextReceipt | undefined,
  info: {
    readonly runId?: string
    readonly turnId?: string
    readonly nativeThreadId?: string
    readonly engineAcceptedAt?: string
    readonly firstOutputAt?: string
  },
  now: string,
): TaskExecutionContextReceipt | undefined {
  if (!receipt) return undefined
  const hasOutput = Boolean(info.firstOutputAt || receipt.firstOutputAt)
  const nextStage: TaskExecutionContextReceiptStage = hasOutput ? 'read' : 'delivered'
  const nextBasis: TaskExecutionContextReceiptBasis = hasOutput ? 'turn_output' : 'engine_accepted'
  const items = receipt.items.map((item) => {
    if (item.source === 'repo_file') return item
    if (item.stage === 'used') return item
    if (item.stage === 'read' && !hasOutput) return item
    return {
      ...item,
      stage: nextStage,
      basis: nextBasis,
    }
  })
  const overallStage: TaskExecutionContextReceiptStage =
    receipt.overallStage === 'used' ? 'used' : nextStage
  return {
    ...receipt,
    overallStage,
    firstTurnState: receipt.firstTurnState === 'settled' ? 'settled' : hasOutput ? 'active' : 'delivered',
    ...(info.runId ? { runId: info.runId } : {}),
    ...(info.turnId ? { turnId: info.turnId } : {}),
    ...(info.nativeThreadId ? { nativeThreadId: info.nativeThreadId } : {}),
    ...(info.engineAcceptedAt ? { engineAcceptedAt: info.engineAcceptedAt } : {}),
    ...(info.firstOutputAt ? { firstOutputAt: info.firstOutputAt } : {}),
    updatedAt: now,
    items,
  }
}

export function markContextReceiptActive(
  receipt: TaskExecutionContextReceipt | undefined,
  info: {
    readonly firstOutputAt?: string
    readonly steps?: readonly TaskExecutionStep[]
  },
  now: string,
): TaskExecutionContextReceipt | undefined {
  if (!receipt) return undefined
  const canRead =
    Boolean(info.firstOutputAt)
    || receipt.overallStage === 'delivered'
    || receipt.overallStage === 'read'
    || receipt.overallStage === 'used'
  let items = applyRepoFileReadEvidence(receipt.items, info.steps)
  if (canRead) {
    items = items.map((item) => {
      if (item.source === 'repo_file' || item.stage === 'used' || item.stage === 'read') return item
      if (item.stage === 'delivered' || info.firstOutputAt) {
        return { ...item, stage: 'read', basis: 'turn_output' }
      }
      return item
    })
  }
  const changedItems = items.some((item, idx) => item !== receipt.items[idx])
  const nextOverall: TaskExecutionContextReceiptStage = !canRead
    ? receipt.overallStage
    : receipt.overallStage === 'used'
      ? 'used'
      : 'read'
  const nextFirstTurn =
    !canRead || receipt.firstTurnState === 'settled'
      ? receipt.firstTurnState
      : 'active'
  const nextFirstOutputAt = receipt.firstOutputAt ?? info.firstOutputAt
  if (
    !changedItems
    && nextOverall === receipt.overallStage
    && nextFirstTurn === receipt.firstTurnState
    && nextFirstOutputAt === receipt.firstOutputAt
  ) {
    return receipt
  }
  return {
    ...receipt,
    overallStage: nextOverall,
    firstTurnState: nextFirstTurn,
    ...(nextFirstOutputAt ? { firstOutputAt: nextFirstOutputAt } : {}),
    updatedAt: now,
    items,
  }
}

export function markContextReceiptSettled(
  receipt: TaskExecutionContextReceipt | undefined,
  info: {
    readonly status: 'completed' | 'failed' | 'stopped'
    readonly hasVerifiedChanges: boolean
    readonly steps?: readonly TaskExecutionStep[]
  },
  now: string,
): TaskExecutionContextReceipt | undefined {
  if (!receipt) return undefined
  let items = applyRepoFileReadEvidence(receipt.items, info.steps)
  if (info.status !== 'completed') {
    return {
      ...receipt,
      firstTurnState: info.status,
      updatedAt: now,
      items,
    }
  }
  const deliveredOrBeyond =
    receipt.overallStage === 'delivered'
    || receipt.overallStage === 'read'
    || receipt.overallStage === 'used'
  let overallStage = receipt.overallStage
  if (deliveredOrBeyond && info.hasVerifiedChanges) {
    overallStage = 'used'
    items = items.map((item) =>
      item.kind === 'repo'
        ? { ...item, stage: 'used', basis: 'verified_changes' }
        : item,
    )
  }
  return {
    ...receipt,
    overallStage,
    firstTurnState: 'settled',
    updatedAt: now,
    items,
  }
}

export function markContextReceiptUnverified(
  receipt: TaskExecutionContextReceipt | undefined,
  now: string,
  options?: { readonly initialTurn?: boolean },
): TaskExecutionContextReceipt | undefined {
  if (!receipt) return undefined
  const items = receipt.items.map((item) =>
    item.source === 'repo_file' && item.stage === 'discovered'
      ? item
      : item.stage === 'used'
        ? item
        : { ...item, stage: 'unverified' as const, basis: 'reconcile_needed' as const },
  )
  const preserveFirstTurn =
    options?.initialTurn === false
    && (
      receipt.firstTurnState === 'settled'
      || receipt.firstTurnState === 'active'
      || receipt.firstTurnState === 'delivered'
    )
  return {
    ...receipt,
    overallStage: 'unverified',
    firstTurnState: preserveFirstTurn ? receipt.firstTurnState : 'unverified',
    updatedAt: now,
    items,
  }
}

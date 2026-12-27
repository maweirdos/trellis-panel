import { clsx } from 'clsx'
import {
  AlertTriangle,
  Check,
  ChevronRight,
  FileText,
  FolderGit2,
  Image as ImageIcon,
  ListChecks,
  RefreshCw,
  ScrollText,
  Sparkles,
  Tag,
} from 'lucide-react'
import { Fragment, useMemo, useState, type CSSProperties, type JSX } from 'react'
import {
  Button,
  DisclosureGrid,
  NumberTicker,
  ShimmerText,
  Tooltip,
} from '@/my/ui'
import type {
  TaskExecutionContextReceipt,
  TaskExecutionContextReceiptBasis,
  TaskExecutionContextReceiptCoverage,
  TaskExecutionContextReceiptItem,
  TaskExecutionContextReceiptStage,
  TaskExecutionSession,
} from '@shared/task-execution-session'

const STAGE_META: Record<
  TaskExecutionContextReceiptStage,
  { label: string; tone: 'neutral' | 'info' | 'warning' | 'success' }
> = {
  discovered: { label: '已识别', tone: 'neutral' },
  adopted: { label: '已载入', tone: 'neutral' },
  delivered: { label: '已注入', tone: 'info' },
  read: { label: '已读取', tone: 'info' },
  used: { label: '已使用', tone: 'success' },
  unverified: { label: '待核对', tone: 'warning' },
}

const BASIS_LABEL: Record<TaskExecutionContextReceiptBasis, string> = {
  snapshot: '任务快照',
  envelope_packed: '已整理上下文',
  daemon_admitted: '会话已受理',
  engine_accepted: '模型已接收',
  turn_output: '首轮已响应',
  tool_read: '工具实读确认',
  verified_changes: '改动已落盘确认',
  reconcile_needed: '需核对回执',
}

const COVERAGE_META: Record<
  TaskExecutionContextReceiptCoverage,
  { label: string; warn: boolean }
> = {
  full: { label: '全文', warn: false },
  partial: { label: '部分正文', warn: true },
  'index-only': { label: '仅索引', warn: true },
  omitted: { label: '未带入', warn: true },
  unavailable: { label: '不可用', warn: true },
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico)$/i
const ABS_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\\\\|\/(?:Users|home|var|tmp|opt|etc|Volumes)\/)/

function cleanDisplayTitle(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return raw
  // Strip raw trailing parenthesized absolute paths or branch hashes if embedded.
  const withoutAbsParens = trimmed.replace(/\s*\((?:[a-zA-Z]:[\\/]|\/)[^)]+\)\s*$/, '').trim()
  if (ABS_PATH_RE.test(withoutAbsParens)) {
    const parts = withoutAbsParens.replace(/\\/g, '/').split('/').filter(Boolean)
    return parts.at(-1) ?? withoutAbsParens
  }
  return withoutAbsParens
}

function itemCategoryLabel(
  item: TaskExecutionContextReceiptItem,
  isolation: TaskExecutionSession['workspace']['isolation'],
): string {
  switch (item.kind) {
    case 'rule':
      return item.source === 'repo_file' ? '项目规范' : '团队规范'
    case 'skill':
      return '技能规范'
    case 'material':
      if (item.source === 'workspace') return '空间文档'
      return IMAGE_EXT_RE.test(item.title) ? '图片附件' : '参考材料'
    case 'criteria':
      return item.detail || '验收条件'
    case 'source':
      return item.source === 'jira' ? '工单正文' : '任务正文'
    case 'repo':
      return isolation === 'worktree' ? '工作副本' : '代码目录'
  }
}

function itemKindIcon(item: TaskExecutionContextReceiptItem): JSX.Element {
  switch (item.kind) {
    case 'source':
      return <Tag size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
    case 'repo':
      return <FolderGit2 size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
    case 'rule':
      return <ScrollText size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
    case 'skill':
      return <Sparkles size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
    case 'criteria':
      return <ListChecks size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
    default:
      return IMAGE_EXT_RE.test(item.title)
        ? <ImageIcon size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
        : <FileText size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
  }
}

/** 历史会话兼容投影：绝不把“已发送/未核对”升级为“已使用”；仅仓库改动在真实落盘时升为 used。 */
function synthesizeLegacyReceipt(session: TaskExecutionSession): TaskExecutionContextReceipt {
  const delivery = session.turnDelivery
  const hasOutput = session.messages.some(m => m.role === 'assistant' && m.text.trim().length > 0)
  const hasFileChanges = (session.delivery?.files.length ?? 0) > 0
  const unverified =
    session.status === 'reconciling' ||
    delivery?.state === 'unknown' ||
    delivery?.state === 'rejected'

  const contentStage: TaskExecutionContextReceiptStage = unverified
    ? 'unverified'
    : hasOutput
      ? 'read'
      : delivery?.state === 'delivered' || Boolean(session.threadId)
        ? 'delivered'
        : 'adopted'

  const contentBasis: TaskExecutionContextReceiptBasis = unverified
    ? 'reconcile_needed'
    : hasOutput
      ? 'turn_output'
      : delivery?.state === 'delivered'
        ? 'engine_accepted'
        : 'envelope_packed'

  const repoStage: TaskExecutionContextReceiptStage = unverified
    ? 'unverified'
    : hasFileChanges
      ? 'used'
      : contentStage

  const repoBasis: TaskExecutionContextReceiptBasis = unverified
    ? 'reconcile_needed'
    : hasFileChanges
      ? 'verified_changes'
      : contentBasis

  const items: TaskExecutionContextReceiptItem[] = []
  items.push({
    id: `source:${session.taskId}`,
    kind: 'source',
    title: session.externalRef?.displayKey
      ? `${session.externalRef.displayKey} · ${session.brief.taskTitle}`
      : session.brief.taskTitle,
    source: session.externalRef ? 'jira' : 'task',
    stage: contentStage,
    basis: contentBasis,
  })
  items.push({
    id: `repo:${session.workspace.repoName}`,
    kind: 'repo',
    title: session.workspace.repoName,
    source: 'workspace',
    stage: repoStage,
    basis: repoBasis,
  })
  for (const rule of session.brief.matchedRuleTitles) {
    items.push({
      id: `rule:${rule}`,
      kind: 'rule',
      title: rule,
      source: 'governance',
      stage: contentStage,
      basis: contentBasis,
    })
  }
  for (const material of session.brief.pinnedMaterials) {
    items.push({
      id: `material:${material.id}`,
      kind: 'material',
      title: material.title,
      version: material.version,
      source: 'task',
      stage: contentStage,
      basis: contentBasis,
    })
  }
  if (session.brief.acceptanceCriteria.length > 0) {
    items.push({
      id: 'criteria:list',
      kind: 'criteria',
      title: `验收条件（${session.brief.acceptanceCriteria.length}）`,
      source: 'task',
      stage: contentStage,
      basis: contentBasis,
    })
  }

  return {
    overallStage: repoStage,
    firstTurnState: unverified
      ? 'unverified'
      : session.status === 'queued'
        ? 'queued'
        : session.status === 'preparing'
          ? 'preparing'
          : session.status === 'completed' || session.status === 'awaiting_review'
            ? 'settled'
            : session.status === 'failed'
              ? 'failed'
              : session.status === 'stopped'
                ? session.manualStartReady
                  ? 'ready_manual'
                  : 'stopped'
                : session.threadId
                  ? 'active'
                  : 'sending',
    deliveryChannel: session.brief.contextSnapshot?.deliveryChannel,
    envelopeDigest: session.brief.contextDigest,
    threadId: session.threadId,
    updatedAt: session.updatedAt,
    items,
  }
}

function isTrimmedWarningItem(item: TaskExecutionContextReceiptItem): boolean {
  if (!item.coverage || !COVERAGE_META[item.coverage].warn) return false
  // 仓库规范文件、团队规范标题与图片附件按设计采用索引/按需实读，不属于正文裁切警告
  if (item.coverage === 'index-only') {
    if (item.source === 'repo_file' || item.source === 'governance') return false
    if (item.kind === 'material' && IMAGE_EXT_RE.test(item.title)) return false
  }
  return true
}

export interface ContextReceiptStripProps {
  session: TaskExecutionSession
  working?: boolean
  waiting?: boolean
  defaultExpanded?: boolean
  embedded?: boolean
  onReconcile?: () => void
  reconciling?: boolean
}

export function ContextReceiptStrip({
  session,
  working = false,
  waiting = false,
  defaultExpanded = false,
  embedded = false,
  onReconcile,
  reconciling = false,
}: ContextReceiptStripProps): JSX.Element {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [rawOpen, setRawOpen] = useState(false)

  const receipt = useMemo(
    () => session.contextReceipt ?? synthesizeLegacyReceipt(session),
    [session],
  )

  const isUnverified = receipt.overallStage === 'unverified'
  const isSettledStage = receipt.overallStage === 'read' || receipt.overallStage === 'used'
  const isDetecting = working && !waiting && !isUnverified && !isSettledStage

  const ruleCount = useMemo(
    () => receipt.items.filter(item => item.kind === 'rule' || item.kind === 'skill').length,
    [receipt.items],
  )
  const materialCount = useMemo(
    () => receipt.items.filter(item => item.kind === 'material').length,
    [receipt.items],
  )
  const criteriaCount = useMemo(
    () => receipt.items.filter(item => item.kind === 'criteria').length,
    [receipt.items],
  )
  const warnCoverageCount = useMemo(
    () => receipt.items.filter(isTrimmedWarningItem).length,
    [receipt.items],
  )

  // Sort expanded items cleanly: rules & skills first, then materials & criteria, then source & workspace.
  const orderedItems = useMemo(() => {
    const order: Record<TaskExecutionContextReceiptItem['kind'], number> = {
      rule: 0,
      skill: 1,
      material: 2,
      criteria: 3,
      source: 4,
      repo: 5,
    }
    return [...receipt.items].sort((a, b) => order[a.kind] - order[b.kind])
  }, [receipt.items])

  const detectingLabel = useMemo(() => {
    const parts: string[] = []
    if (ruleCount > 0) parts.push(`${ruleCount} 条规范`)
    if (materialCount > 0) parts.push(`${materialCount} 份材料`)
    if (criteriaCount > 0) parts.push(`${criteriaCount} 项验收`)
    if (parts.length > 0) {
      return `已识别 ${parts.join(' · ')}，注入会话`
    }
    return session.externalRef ? '正在识别适用规范与工单材料…' : '正在识别适用规范与任务材料…'
  }, [criteriaCount, materialCount, ruleCount, session.externalRef])

  const settledParts = useMemo(() => {
    const list: Array<{ key: string; node: JSX.Element }> = []
    if (ruleCount > 0) {
      list.push({
        key: 'rules',
        node: (
          <span className="te-ctx-metric tabular-nums">
            <NumberTicker value={ruleCount} />
            <span> 条规范</span>
          </span>
        ),
      })
    }
    if (materialCount > 0) {
      list.push({
        key: 'materials',
        node: (
          <span className="te-ctx-metric tabular-nums">
            <NumberTicker value={materialCount} />
            <span> 份材料</span>
          </span>
        ),
      })
    }
    if (criteriaCount > 0) {
      list.push({
        key: 'criteria',
        node: (
          <span className="te-ctx-metric tabular-nums">
            <NumberTicker value={criteriaCount} />
            <span> 项验收</span>
          </span>
        ),
      })
    }
    if (list.length === 0) {
      list.push({
        key: 'source',
        node: (
          <span className="te-ctx-metric">
            {session.externalRef ? '工单上下文' : '任务上下文'}
          </span>
        ),
      })
    }
    if (warnCoverageCount > 0) {
      list.push({
        key: 'warn',
        node: (
          <span className="te-ctx-warn tabular-nums">
            <NumberTicker value={warnCoverageCount} />
            <span> 项已精简</span>
          </span>
        ),
      })
    }
    return list
  }, [criteriaCount, materialCount, ruleCount, session.externalRef, warnCoverageCount])

  const rawSnap = session.brief.contextSnapshot
  const hasRawContent = Boolean(
    rawSnap && (rawSnap.userPrompt.trim() || rawSnap.standingInstructions.trim() || rawSnap.evidenceBlock.trim()),
  )

  return (
    <div className={clsx('te-ctx-node', embedded && 'is-embedded')}>
      <div className="te-ctx-head">
        <button
          type="button"
          className="te-ctx-trigger"
          data-transcript-disclosure
          aria-expanded={expanded}
          onClick={() => setExpanded(open => !open)}
        >
          {isUnverified ? (
            <AlertTriangle size={13} className="shrink-0 text-my-warning-text" aria-hidden="true" />
          ) : (
            <Sparkles
              size={13}
              className={clsx('te-ctx-sparkle shrink-0', isDetecting && 'is-active')}
              aria-hidden="true"
            />
          )}

          {isUnverified ? (
            <span key="unverified" className="my-phase-swap truncate text-my-warning-text">上下文回执待核对</span>
          ) : isDetecting ? (
            <span key={detectingLabel} className="my-phase-swap min-w-0 truncate">
              <ShimmerText active>{detectingLabel}</ShimmerText>
            </span>
          ) : (
            <span key="settled" className="my-phase-swap te-ctx-summary">
              <span className="te-ctx-prefix">已自动载入</span>
              {settledParts.map((part) => (
                <Fragment key={part.key}>
                  <span className="te-ctx-dot" aria-hidden="true">·</span>
                  {part.node}
                </Fragment>
              ))}
            </span>
          )}

          <ChevronRight
            size={12}
            className="my-disclosure-chevron te-ctx-chevron shrink-0"
            data-open={expanded || undefined}
            aria-hidden="true"
          />
        </button>

        {isUnverified && onReconcile && (
          <Button
            size="sm"
            variant="ghost"
            disabled={reconciling}
            onClick={onReconcile}
          >
            <RefreshCw size={12} className={reconciling ? 'motion-safe:animate-spin' : undefined} aria-hidden="true" />
            <span>核对</span>
          </Button>
        )}
      </div>

      <DisclosureGrid mode="flow" open={expanded} animated={orderedItems.length <= 40}>
        <div className="te-ctx-drawer">
          <ul className="te-ctx-list">
            {orderedItems.map((item, index) => {
              const itemStage = STAGE_META[item.stage]
              const cov = item.coverage ? COVERAGE_META[item.coverage] : undefined
              const displayTitle = cleanDisplayTitle(item.title)
              const category = itemCategoryLabel(item, session.workspace.isolation)
              const staggerStyle = orderedItems.length <= 40
                ? ({ '--my-stagger-delay': `calc(${Math.min(index, 5)} * var(--my-motion-press))` } as CSSProperties)
                : undefined
              return (
                <li
                  key={item.id}
                  className={clsx('te-ctx-item', orderedItems.length <= 40 && 'my-stagger-item')}
                  style={staggerStyle}
                >
                  {itemKindIcon(item)}
                  <span className="min-w-0 truncate text-my-xs text-my-primary" title={displayTitle}>
                    {displayTitle}
                  </span>
                  <span className="te-ctx-dot" aria-hidden="true">·</span>
                  <span className="shrink-0 text-my-2xs text-my-tertiary">{category}</span>
                  {item.version && (
                    <span className="shrink-0 font-mono text-my-2xs text-my-tertiary">{item.version}</span>
                  )}
                  {cov && isTrimmedWarningItem(item) && (
                    <span className="shrink-0 text-my-2xs text-my-warning-text">{cov.label}</span>
                  )}
                  <Tooltip label={BASIS_LABEL[item.basis]}>
                    <span className="te-ctx-item-stage ml-auto shrink-0" data-tone={itemStage.tone}>
                      {item.stage === 'used' ? (
                        <Check size={10} className="my-check-draw shrink-0" aria-hidden="true" />
                      ) : (item.stage === 'read' || item.stage === 'delivered') ? (
                        <span className="te-ctx-stage-dot" aria-hidden="true" />
                      ) : null}
                      <span>{itemStage.label}</span>
                    </span>
                  </Tooltip>
                </li>
              )
            })}
          </ul>

          {hasRawContent && rawSnap && (
            <div className="te-ctx-raw-wrap">
              <button
                type="button"
                className="te-context-raw-toggle"
                aria-expanded={rawOpen}
                onClick={() => setRawOpen(open => !open)}
              >
                <span>查看注入原文</span>
                <ChevronRight
                  size={11}
                  className="my-disclosure-chevron"
                  data-open={rawOpen || undefined}
                  aria-hidden="true"
                />
              </button>
              <DisclosureGrid mode="flow" open={rawOpen}>
                <div className="te-context-raw-drawer my-scrollbar mt-1.5">
                  {rawSnap.userPrompt.trim() && (
                    <div className="te-context-raw-section">
                      <div className="te-context-raw-title">首轮指令</div>
                      <pre className="te-context-raw-code">{rawSnap.userPrompt}</pre>
                    </div>
                  )}
                  {rawSnap.standingInstructions.trim() && (
                    <div className="te-context-raw-section">
                      <div className="te-context-raw-title">角色约束</div>
                      <pre className="te-context-raw-code">{rawSnap.standingInstructions}</pre>
                    </div>
                  )}
                  {rawSnap.evidenceBlock.trim() && (
                    <div className="te-context-raw-section">
                      <div className="te-context-raw-title">任务上下文</div>
                      <pre className="te-context-raw-code">{rawSnap.evidenceBlock}</pre>
                    </div>
                  )}
                </div>
              </DisclosureGrid>
            </div>
          )}
        </div>
      </DisclosureGrid>
    </div>
  )
}

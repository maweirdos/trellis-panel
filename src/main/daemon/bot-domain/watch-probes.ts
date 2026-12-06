import type { GitLabConfig, JiraConfig } from '../../../shared/types'
import { gitlabInspectWatchTarget } from '../../services/gitlab'
import { jiraGetIssueStatus } from '../../services/jira'
import { getSettings } from '../../services/store'
import type { ScheduleProbeFn } from './two-stage-scheduler'

export interface BotWatchProbeDeps {
  readonly readGitlabConfig?: () => GitLabConfig
  readonly readJiraConfig?: () => JiraConfig
  readonly inspectGitlab?: typeof gitlabInspectWatchTarget
  readonly queryJiraStatus?: typeof jiraGetIssueStatus
}

const TERMINAL_PIPELINE_STATUSES = new Set(['success', 'failed', 'canceled', 'skipped'])
const TERMINAL_MR_STATES = new Set(['merged', 'closed'])
const REOPEN_KEYWORD_RE = /(?:reopen|打回|重新打开|退回)/i

function formatPipelineLabel(status: string): string {
  switch (status) {
    case 'success': return '✅ 检查通过'
    case 'failed': return '❌ 检查失败'
    case 'canceled': return '⏹ 已取消'
    case 'skipped': return '⏭ 已跳过'
    default: return `状态：${status}`
  }
}

function extractJiraIssueKey(rawRef: string): string {
  const match = /[A-Z][A-Z0-9_]+-\d+/i.exec(rawRef)
  return (match?.[0] ?? rawRef).trim()
}

/**
 * 构建零 Token 外部状态盯梢探针集合：
 * - 第一阶段纯代码只读查询 GitLab Pipeline/MR 或 Jira 工单状态，未变不消费任何模型额度；
 * - 命中终态或状态变化后返回 `changed: true`，交由两段式调度器通知并自动结束一次性盯梢。
 */
export function createBotWatchProbes(deps: BotWatchProbeDeps = {}): Record<
  'ci_finished' | 'pr_updated' | 'ticket_reopened' | 'once_wait',
  ScheduleProbeFn
> {
  const readGitlab = deps.readGitlabConfig ?? (() => getSettings().gitlab)
  const readJira = deps.readJiraConfig ?? (() => getSettings().jira)
  const inspectGitlab = deps.inspectGitlab ?? gitlabInspectWatchTarget
  const queryJiraStatus = deps.queryJiraStatus ?? jiraGetIssueStatus

  const prBaselines = new Map<string, string>()
  const jiraBaselines = new Map<string, string>()

  const checkCiFinished: ScheduleProbeFn = async (schedule) => {
    const targetRef = schedule.waitTargetRef?.trim()
    if (!targetRef) return { changed: false }
    const cfg = readGitlab()
    if (!cfg.enabled || !cfg.baseUrl || !cfg.project) return { changed: false }

    const inspected = await inspectGitlab(cfg, targetRef).catch(() => null)
    if (!inspected?.ok || !inspected.pipeline) return { changed: false }
    const p = inspected.pipeline
    if (!TERMINAL_PIPELINE_STATUSES.has(p.status)) {
      return { changed: false }
    }
    return {
      changed: true,
      summary: `${formatPipelineLabel(p.status)}：GitLab 流水线 #${p.id}（${p.ref}）已结束。`,
      details: { pipelineId: p.id, status: p.status, webUrl: p.webUrl },
    }
  }

  const checkPrUpdated: ScheduleProbeFn = async (schedule) => {
    const targetRef = schedule.waitTargetRef?.trim()
    if (!targetRef) return { changed: false }
    const cfg = readGitlab()
    if (!cfg.enabled || !cfg.baseUrl || !cfg.project) return { changed: false }

    const inspected = await inspectGitlab(cfg, targetRef).catch(() => null)
    if (!inspected?.ok || !inspected.mr) return { changed: false }

    const mr = inspected.mr
    const pipeline = inspected.pipeline
    const fingerprint = `${mr.state}|${mr.updatedAt ?? ''}|${mr.mergeStatus ?? ''}|${pipeline?.status ?? ''}`
    const prev = prBaselines.get(schedule.scheduleId)

    if (!prev) {
      if (TERMINAL_MR_STATES.has(mr.state)) {
        return {
          changed: true,
          summary: `MR !${mr.iid}「${mr.title}」当前已变为 ${mr.state === 'merged' ? '已合并' : '已关闭'}。`,
          details: { mrIid: mr.iid, state: mr.state, webUrl: mr.webUrl },
        }
      }
      prBaselines.set(schedule.scheduleId, fingerprint)
      return { changed: false }
    }

    if (prev === fingerprint) return { changed: false }
    prBaselines.delete(schedule.scheduleId)
    return {
      changed: true,
      summary: `MR !${mr.iid}「${mr.title}」有新动态：状态 ${mr.state}${pipeline ? ` · 流水线 ${pipeline.status}` : ''}。`,
      details: { mrIid: mr.iid, state: mr.state, webUrl: mr.webUrl, pipelineStatus: pipeline?.status ?? null },
    }
  }

  const checkTicketReopened: ScheduleProbeFn = async (schedule, _bot, signal) => {
    const targetRef = schedule.waitTargetRef?.trim()
    if (!targetRef) return { changed: false }
    const cfg = readJira()
    if (!cfg.enabled || !cfg.baseUrl) return { changed: false }

    const issueKey = extractJiraIssueKey(targetRef)
    const res = await queryJiraStatus(cfg, issueKey, { signal }).catch(() => null)
    if (!res?.ok || !res.status) return { changed: false }

    const currentStatus = res.status
    const prev = jiraBaselines.get(schedule.scheduleId)
    if (!prev) {
      if (REOPEN_KEYWORD_RE.test(currentStatus)) {
        return {
          changed: true,
          summary: `Jira 工单 ${issueKey} 当前状态为「${currentStatus}」，请及时查看处理。`,
          details: { issueKey, status: currentStatus },
        }
      }
      jiraBaselines.set(schedule.scheduleId, currentStatus)
      return { changed: false }
    }

    if (prev === currentStatus) return { changed: false }
    jiraBaselines.delete(schedule.scheduleId)
    return {
      changed: true,
      summary: `Jira 工单 ${issueKey} 状态已由「${prev}」变更为「${currentStatus}」。`,
      details: { issueKey, previousStatus: prev, status: currentStatus },
    }
  }

  const checkOnceWait: ScheduleProbeFn = async (schedule, bot, signal) => {
    switch (schedule.waitEventKind) {
      case 'ci_finished':
        return checkCiFinished(schedule, bot, signal)
      case 'pr_updated':
        return checkPrUpdated(schedule, bot, signal)
      case 'ticket_reopened':
        return checkTicketReopened(schedule, bot, signal)
      default:
        return { changed: false }
    }
  }

  return {
    ci_finished: checkCiFinished,
    pr_updated: checkPrUpdated,
    ticket_reopened: checkTicketReopened,
    once_wait: checkOnceWait,
  }
}

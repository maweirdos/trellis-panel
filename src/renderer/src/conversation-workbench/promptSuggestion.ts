import type { ConversationProjectedWorkItem } from '../../../shared/conversation/command-runtime'
import { isActiveRun, latestExecutedRun, type ConversationRun } from './threadProjectionModel'

export interface PromptSuggestion {
  readonly key: string
  readonly text: string
  readonly reason: string
}

export interface DerivePromptSuggestionInput {
  readonly threadId: string
  readonly runs: readonly ConversationRun[]
  readonly turnItems?: readonly ConversationProjectedWorkItem[]
}

export function deriveNextPromptSuggestion(input: DerivePromptSuggestionInput): PromptSuggestion | null {
  const { threadId, runs, turnItems = [] } = input
  if (!threadId || runs.length === 0) return null
  if (runs.some((run) => isActiveRun(run))) return null

  const latestSettled = latestExecutedRun(runs)
  if (!latestSettled || latestSettled.outcomeUnknown || latestSettled.lifecycle?.backgroundRunning) return null

  const key = `${threadId}:${latestSettled.id}:${latestSettled.status}`

  if (latestSettled.status === 'interrupted' || latestSettled.status === 'cancelled') {
    return {
      key,
      text: '从中断处继续完成剩余改动。',
      reason: '上次回合已中断',
    }
  }

  const hasProposedPlan = latestSettled.status === 'completed' && turnItems.some((item) =>
    item.runId === latestSettled.id && item.type === 'proposed_plan' && item.status === 'completed' && item.markdown.trim())
  if (hasProposedPlan) {
    return {
      key,
      text: '按上述方案开始实施。',
      reason: '方案已生成',
    }
  }

  return null
}

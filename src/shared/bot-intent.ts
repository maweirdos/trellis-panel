import type { z } from 'zod'
import type { botWaitEventKindSchema } from './bot-domain'

export type BotWaitEventKind = z.infer<typeof botWaitEventKindSchema>

export type PersonalAssistantIntent =
  | {
      readonly kind: 'once_wait'
      readonly waitEventKind: BotWaitEventKind
      readonly waitTargetRef: string
      readonly title: string
      readonly ttlMinutes: number
    }
  | {
      readonly kind: 'daily_brief'
      readonly enabled: boolean
    }
  | {
      readonly kind: 'remember_habit'
      readonly text: string
    }

const HABIT_RE = /^(?:请|帮我)?记住[，,：:\s]+(.{2,200})$/u
const DAILY_BRIEF_ENABLE_RE = /(?:开启|打开|启用|每天.*?(?:发|看|推送?)|定时.*?(?:发|推送?)|恢复).*?(?:今日摘要|每日摘要|早间简报|晨间要点)/u
const DAILY_BRIEF_DISABLE_RE = /(?:关闭|停用|暂停|取消|别发|不用发).*?(?:今日摘要|每日摘要|早间简报|晨间要点)/u
const WATCH_RE = /(?:帮我|请|先|麻烦)?盯(?:一下|着|紧)?(.{1,120})/u
const PR_REF_RE = /\b(?:PR|MR)\s*#?\s*(\d{1,8})\b/i
const CI_HINT_RE = /(?:CI|流水线|构建|检查|跑测|单测|check|pipeline|build)/i

/**
 * 轻量识别 CruxBot 聊天框里的三类日常指令：
 * 1) 一句话盯 PR/CI；2) 开启/关闭只读今日摘要；3) 记住一条个人习惯。
 * 仅用于输入框上方 1 键快捷确认条，绝不劫持正常 Enter 发送。
 */
export function detectPersonalAssistantIntent(rawText: string): PersonalAssistantIntent | null {
  const text = rawText.trim()
  if (!text || text.length > 260) return null

  const habitMatch = HABIT_RE.exec(text)
  if (habitMatch?.[1]) {
    const habitText = habitMatch[1].trim()
    if (habitText.length >= 2) {
      return { kind: 'remember_habit', text: habitText }
    }
  }

  if (DAILY_BRIEF_DISABLE_RE.test(text)) {
    return { kind: 'daily_brief', enabled: false }
  }
  if (DAILY_BRIEF_ENABLE_RE.test(text)) {
    return { kind: 'daily_brief', enabled: true }
  }

  const watchMatch = WATCH_RE.exec(text)
  if (watchMatch && (PR_REF_RE.test(text) || CI_HINT_RE.test(text))) {
    const prMatch = PR_REF_RE.exec(text)
    const isCi = CI_HINT_RE.test(text)
    const waitEventKind: BotWaitEventKind = isCi ? 'ci_finished' : 'pr_updated'
    const waitTargetRef = prMatch
      ? `${text.toUpperCase().includes('MR') ? 'MR' : 'PR'} #${prMatch[1]}`
      : watchMatch[1].replace(/[，。,.\s]*(?:过了|挂了|通过|结束|好了).*$/u, '').trim().slice(0, 80) || '当前流水线检查'
    const title = `盯 ${waitTargetRef}${isCi && prMatch ? ' 检查' : ''}`.slice(0, 120)
    return {
      kind: 'once_wait',
      waitEventKind,
      waitTargetRef,
      title,
      ttlMinutes: 120,
    }
  }

  return null
}

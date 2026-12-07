/** Pure helper providing concise, distinct-category starter suggestions for the Assistant home stage. */

export type AssistantSuggestionCategory = 'brief' | 'watch' | 'habit' | 'delegate'

export interface AssistantStarterSuggestion {
  readonly id: string
  readonly category: AssistantSuggestionCategory
  readonly label: string
  readonly prompt: string
}

const SUGGESTION_POOL: readonly AssistantStarterSuggestion[] = [
  {
    id: 'brief-today',
    category: 'brief',
    label: '梳理今日待办与阻塞卡点',
    prompt: '帮我汇总今天待处理和被卡住的任务',
  },
  {
    id: 'watch-pr',
    category: 'watch',
    label: '盯紧一次 PR 或流水线检查，跑完立刻叫我',
    prompt: '帮我盯一下 PR #42，检查跑完马上告诉我',
  },
  {
    id: 'habit-verify',
    category: 'habit',
    label: '记住一条习惯：改动后默认跑编译和类型检查',
    prompt: '记住，以后代码改动默认先帮我跑编译和类型检查',
  },
  {
    id: 'delegate-risk',
    category: 'delegate',
    label: '帮我盘点当前工程最近改动的潜在风险',
    prompt: '帮我整理当前工程最近的改动风险并给出下一步建议',
  },
  {
    id: 'brief-returned',
    category: 'brief',
    label: '看看最近有没有被打回或待我核对的事项',
    prompt: '看看最近有没有被打回或需要我核对的事项',
  },
  {
    id: 'watch-main',
    category: 'watch',
    label: '盯一次主分支构建状态，出结果后自动停',
    prompt: '帮我盯一下 main 分支构建检查，有结果提醒我',
  },
  {
    id: 'habit-concise',
    category: 'habit',
    label: '记住我的回复偏好：结论先行，用大白话讲清原因',
    prompt: '记住，以后回复尽量结论先行、用大白话说明',
  },
  {
    id: 'delegate-plan',
    category: 'delegate',
    label: '把零散想法拆成开发步骤与验收清单',
    prompt: '把这段需求拆成清晰的开发步骤和验收清单：',
  },
]

const CATEGORIES: readonly AssistantSuggestionCategory[] = ['brief', 'watch', 'habit', 'delegate']

export function pickAssistantSuggestions(batchIndex: number, count = 3): readonly AssistantStarterSuggestion[] {
  const safeCount = Math.max(1, Math.min(count, CATEGORIES.length))
  const startCat = Math.abs(batchIndex) % CATEGORIES.length
  const picked: AssistantStarterSuggestion[] = []
  for (let offset = 0; offset < CATEGORIES.length && picked.length < safeCount; offset++) {
    const category = CATEGORIES[(startCat + offset) % CATEGORIES.length]
    const candidates = SUGGESTION_POOL.filter(item => item.category === category)
    if (!candidates.length) continue
    const pickIdx = Math.floor(Math.abs(batchIndex) / CATEGORIES.length) % candidates.length
    picked.push(candidates[pickIdx])
  }
  return picked
}

/** Pure helper providing concise, distinct-category starter suggestions for the CruxBot home stage. */

export type AssistantSuggestionCategory = 'brief' | 'watch' | 'habit' | 'delegate'

export interface AssistantStarterSuggestion {
  readonly id: string
  readonly category: AssistantSuggestionCategory
  readonly label: string
  readonly prompt: string
}

const SUGGESTION_POOL: readonly AssistantStarterSuggestion[] = [
  {
    id: 'delegate-dispatch',
    category: 'delegate',
    label: '把任务或工单派发给研发 Agent 跟进执行',
    prompt: '帮我安排合适的研发 Agent 跟进这个任务，并盯住执行进展：',
  },
  {
    id: 'brief-today',
    category: 'brief',
    label: '梳理今日待办、运行中 Agent 与阻塞卡点',
    prompt: '帮我汇总今天待处理、执行中和被卡住的任务，给出晨间工作摘要',
  },
  {
    id: 'watch-pr',
    category: 'watch',
    label: '盯紧 PR 或构建流水线检查，出结果立刻叫我',
    prompt: '帮我盯一下 PR #42 的检查和构建状态，跑完马上提醒我',
  },
  {
    id: 'delegate-handoff',
    category: 'delegate',
    label: '帮我接管收尾当前长对话，验证通过后再通知',
    prompt: '请帮我接力把当前线程收尾并运行验证，通过后停下等我验收',
  },
  {
    id: 'habit-verify',
    category: 'habit',
    label: '记住一条习惯：改动后默认跑编译和类型检查',
    prompt: '记住，以后代码改动默认先帮我跑编译和类型检查',
  },
  {
    id: 'brief-returned',
    category: 'brief',
    label: '核对最近被打回或待我拍板的托管事项',
    prompt: '看看最近有没有被打回、待审批或需要我拍板的事项',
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
]

const CATEGORIES: readonly AssistantSuggestionCategory[] = ['brief', 'watch', 'habit', 'delegate']

export function pickAssistantSuggestions(batchIndex: number, count = 4): readonly AssistantStarterSuggestion[] {
  const safeCount = Math.max(1, Math.min(count, CATEGORIES.length, SUGGESTION_POOL.length))
  const startIdx = (Math.abs(batchIndex) * safeCount) % SUGGESTION_POOL.length
  const picked: AssistantStarterSuggestion[] = []
  for (let offset = 0; offset < safeCount; offset++) {
    picked.push(SUGGESTION_POOL[(startIdx + offset) % SUGGESTION_POOL.length])
  }
  return picked
}

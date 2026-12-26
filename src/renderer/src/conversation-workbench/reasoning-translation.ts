import { createContext, useCallback, useContext } from 'react'
import { create } from 'zustand'
import { api } from '@/api'
import type { ConversationTaskLocator } from '@shared/conversation/task-scope'

export interface ReasoningTranslationScope {
  readonly cwd: string
  readonly threadId: string
  readonly task?: ConversationTaskLocator
}

/** 当前时间线所属的会话；缺省时思考不提供翻译。 */
export const ReasoningTranslationContext = createContext<ReasoningTranslationScope | undefined>(undefined)

export type ReasoningTranslationRecord =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly error: string }
  | { readonly status: 'done'; readonly text: string; readonly model: string; readonly view: 'original' | 'translation' }

const MAX_RECORDS = 200

const useRecords = create<{ readonly records: ReadonlyMap<string, ReasoningTranslationRecord> }>(() => ({ records: new Map() }))

function write(key: string, record: ReasoningTranslationRecord): void {
  useRecords.setState(({ records }) => {
    const next = new Map(records)
    next.delete(key)
    next.set(key, record)
    for (const [oldest, { status }] of next) {
      if (next.size <= MAX_RECORDS) break
      if (status !== 'loading') next.delete(oldest)
    }
    return { records: next }
  })
}

async function request(key: string, { cwd, threadId, task }: ReasoningTranslationScope, itemId: string): Promise<void> {
  if (useRecords.getState().records.get(key)?.status === 'loading') return
  write(key, { status: 'loading' })
  try {
    const result = await api.conversationTranslateReasoning({ cwd, threadId, itemId, ...(task && { task }) })
    write(key, result.ok
      ? { status: 'done', ...result.translation, view: 'translation' }
      : { status: 'error', error: result.error })
  } catch (error) {
    write(key, { status: 'error', error: error instanceof Error ? error.message : '翻译失败' })
  }
}

/** 中文为主的思考无需翻译；代码不参与判断，一个英文单词与一个汉字等量。 */
function isMostlyChinese(text: string): boolean {
  const prose = text.replace(/```[\s\S]*?```|`[^`]*`|https?:\/\/\S+/g, ' ')
  const chinese = prose.match(/\p{Script=Han}/gu)?.length ?? 0
  const words = prose.match(/[A-Za-z]{2,}/g)?.length ?? 0
  return chinese >= words
}

export interface ReasoningTranslation {
  readonly record?: ReasoningTranslationRecord
  readonly translate: () => void
  readonly show: (view: 'original' | 'translation') => void
}

export function useReasoningTranslation(itemId: string | undefined, text: string, streaming: boolean): ReasoningTranslation | undefined {
  const scope = useContext(ReasoningTranslationContext)
  const key = scope && itemId ? `${scope.threadId}\0${itemId}` : ''
  const record = useRecords(state => state.records.get(key))
  const translate = useCallback(() => {
    if (scope && itemId) void request(key, scope, itemId)
  }, [scope, itemId, key])
  const show = useCallback((view: 'original' | 'translation') => {
    const current = useRecords.getState().records.get(key)
    if (current?.status === 'done') write(key, { ...current, view })
  }, [key])
  if (!key || streaming || (!record && isMostlyChinese(text))) return undefined
  return { record, translate, show }
}

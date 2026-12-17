import { create } from 'zustand'
import type {
  TaskExecutionApi,
  TaskExecutionDeletePreflight,
  TaskExecutionDeletePreflightInput,
  TaskExecutionEngineChoice,
  TaskExecutionHandToBotInput,
  TaskExecutionLaunchRequest,
  TaskExecutionListEnginesInput,
  TaskExecutionRemoveInput,
  TaskExecutionRepoInspection,
  TaskExecutionRespondApprovalInput,
  TaskExecutionResult,
  TaskExecutionRunChecksInput,
  TaskExecutionSession,
  TaskExecutionSteerInput,
  TaskExecutionSyncOutputsInput,
} from '@shared/task-execution-session'
import { taskExecutionApi } from './api'

export interface PendingOpenTaskSession {
  sessionId: string
  taskId: string
  title: string
  nonce: number
}

export interface TaskExecutionsState {
  sessions: TaskExecutionSession[]
  initialized: boolean
  loading: boolean
  error: string | null
  pendingOpenSession: PendingOpenTaskSession | null
  setPendingOpenSession: (target: Omit<PendingOpenTaskSession, 'nonce'> | null) => void
  consumePendingOpenSession: (nonce: number) => void
  refresh: () => Promise<void>
  ensureSubscribed: () => () => void
  fetchSession: (sessionId: string) => Promise<TaskExecutionResult<TaskExecutionSession>>
  launch: (req: TaskExecutionLaunchRequest) => Promise<TaskExecutionResult<TaskExecutionSession>>
  steer: (input: TaskExecutionSteerInput) => Promise<TaskExecutionResult<TaskExecutionSession>>
  respondApproval: (
    input: TaskExecutionRespondApprovalInput,
  ) => Promise<TaskExecutionResult<TaskExecutionSession>>
  stop: (sessionId: string) => Promise<TaskExecutionResult<TaskExecutionSession>>
  handToBot: (
    input: TaskExecutionHandToBotInput,
  ) => Promise<TaskExecutionResult<TaskExecutionSession>>
  reclaimFromBot: (sessionId: string) => Promise<TaskExecutionResult<TaskExecutionSession>>
  runChecks: (
    input: TaskExecutionRunChecksInput,
  ) => Promise<TaskExecutionResult<TaskExecutionSession>>
  revertTurn: (sessionId: string) => Promise<TaskExecutionResult<TaskExecutionSession>>
  adoptChanges: TaskExecutionApi['adoptChanges']
  recordVerification: TaskExecutionApi['recordVerification']
  syncOutputs: (
    input: TaskExecutionSyncOutputsInput,
  ) => Promise<TaskExecutionResult<TaskExecutionSession>>
  startReview: (sessionId: string) => Promise<TaskExecutionResult<TaskExecutionSession>>
  inspectRepo: (repoRoot?: string) => Promise<TaskExecutionResult<TaskExecutionRepoInspection>>
  listEngines: (input: TaskExecutionListEnginesInput) => Promise<TaskExecutionResult<TaskExecutionEngineChoice[]>>
  pickRepo: () => Promise<TaskExecutionResult<TaskExecutionRepoInspection | null>>
  preflightRemove: (
    input: TaskExecutionDeletePreflightInput,
  ) => Promise<TaskExecutionResult<TaskExecutionDeletePreflight>>
  remove: (input: TaskExecutionRemoveInput) => Promise<TaskExecutionResult<{ sessionId: string }>>
}

const UNAVAILABLE_RESULT: TaskExecutionResult<never> = {
  ok: false,
  code: 'ipc_unavailable',
  error: '当前环境暂不支持本地任务执行引擎',
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim()
    ? error.message
    : '任务执行请求失败，请稍后重试'
}

function sortSessions(sessions: TaskExecutionSession[]): TaskExecutionSession[] {
  return [...sessions].sort((a, b) => {
    const timeDiff = b.updatedAt.localeCompare(a.updatedAt)
    return timeDiff !== 0 ? timeDiff : b.createdAt.localeCompare(a.createdAt)
  })
}

function mergeSession(
  sessions: TaskExecutionSession[],
  incoming: TaskExecutionSession,
): TaskExecutionSession[] {
  const index = sessions.findIndex((item) => item.id === incoming.id)
  if (index === -1) return sortSessions([incoming, ...sessions])
  const next = sessions.slice()
  next[index] = incoming
  return sortSessions(next)
}

async function runWithClient<T>(
  action: (client: TaskExecutionApi) => Promise<TaskExecutionResult<T>>,
  onSuccess?: (data: T) => void,
): Promise<TaskExecutionResult<T>> {
  const client = taskExecutionApi()
  if (!client) return UNAVAILABLE_RESULT
  try {
    const result = await action(client)
    if (result.ok) onSuccess?.(result.data)
    return result
  } catch (error) {
    return { ok: false, error: toErrorMessage(error) }
  }
}

let subscriberCount = 0
let unsubscribeEvent: (() => void) | null = null

export const useTaskExecutions = create<TaskExecutionsState>((set, get) => {
  const upsert = (session: TaskExecutionSession): void => {
    set((state) => ({ sessions: mergeSession(state.sessions, session) }))
  }

  return {
    sessions: [],
    initialized: false,
    loading: false,
    error: null,
    pendingOpenSession: null,

    setPendingOpenSession(target) {
      set({
        pendingOpenSession: target ? { ...target, nonce: Date.now() } : null,
      })
    },

    consumePendingOpenSession(nonce) {
      set((state) =>
        state.pendingOpenSession?.nonce === nonce
          ? { pendingOpenSession: null }
          : state,
      )
    },

    async refresh() {
      const client = taskExecutionApi()
      if (!client) {
        set({ initialized: true, loading: false, error: null })
        return
      }
      set({ loading: true, error: null })
      try {
        const result = await client.list()
        if (result.ok) {
          set({
            sessions: sortSessions(result.data),
            initialized: true,
            loading: false,
            error: null,
          })
        } else {
          set({ initialized: true, loading: false, error: result.error })
        }
      } catch (error) {
        set({ initialized: true, loading: false, error: toErrorMessage(error) })
      }
    },

    ensureSubscribed() {
      subscriberCount += 1
      if (!unsubscribeEvent) {
        const client = taskExecutionApi()
        if (client) {
          unsubscribeEvent = client.onEvent((event) => {
            if (event.type === 'session_updated') {
              upsert(event.session)
            } else if (event.type === 'session_removed') {
              set((state) => ({
                sessions: state.sessions.filter((item) => item.id !== event.sessionId),
              }))
            }
          })
          if (!get().initialized && !get().loading) {
            void get().refresh()
          }
        } else if (!get().initialized) {
          set({ initialized: true, loading: false, error: null })
        }
      }

      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        subscriberCount = Math.max(0, subscriberCount - 1)
        if (subscriberCount === 0 && unsubscribeEvent) {
          unsubscribeEvent()
          unsubscribeEvent = null
        }
      }
    },

    fetchSession(sessionId) {
      return runWithClient((client) => client.get(sessionId), upsert)
    },

    launch(req) {
      return runWithClient((client) => client.launch(req), upsert)
    },

    steer(input) {
      return runWithClient((client) => client.steer(input), upsert)
    },

    respondApproval(input) {
      return runWithClient((client) => client.respondApproval(input), upsert)
    },

    stop(sessionId) {
      return runWithClient((client) => client.stop(sessionId), upsert)
    },

    handToBot(input) {
      return runWithClient((client) => client.handToBot(input), upsert)
    },

    reclaimFromBot(sessionId) {
      return runWithClient((client) => client.reclaimFromBot(sessionId), upsert)
    },

    runChecks(input) {
      return runWithClient((client) => client.runChecks(input), upsert)
    },

    revertTurn(sessionId) {
      return runWithClient((client) => client.revertTurn(sessionId), upsert)
    },

    adoptChanges(input) {
      return runWithClient((client) => client.adoptChanges(input), upsert)
    },
    recordVerification(input) {
      return runWithClient((client) => client.recordVerification(input), upsert)
    },

    syncOutputs(input) {
      return runWithClient((client) => client.syncOutputs(input), upsert)
    },

    startReview(sessionId) {
      return runWithClient((client) => client.startReview(sessionId), upsert)
    },

    inspectRepo(repoRoot) {
      return runWithClient((client) => client.inspectRepo(repoRoot))
    },

    listEngines(input) {
      return runWithClient((client) => client.listEngines(input))
    },

    pickRepo() {
      return runWithClient((client) => client.pickRepo())
    },

    preflightRemove(input) {
      return runWithClient((client) => client.preflightRemove(input))
    },

    async remove(input) {
      const targetSessionId = typeof input === 'string' ? input : input.sessionId
      const res = await runWithClient(
        (client) => client.remove(input),
        (data) => {
          set((state) => ({
            sessions: state.sessions.filter((item) => item.id !== data.sessionId),
          }))
        },
      )
      if (!res.ok && res.code === 'NOT_FOUND') {
        set((state) => ({
          sessions: state.sessions.filter((item) => item.id !== targetSessionId),
        }))
        return { ok: true, data: { sessionId: targetSessionId } }
      }
      return res
    },
  }
})

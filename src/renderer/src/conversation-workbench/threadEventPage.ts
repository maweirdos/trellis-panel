import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type {
  ConversationLifecycleEvent,
  ConversationProjectedWorkItem,
  ConversationRuntimeRequest,
  ConversationThreadEventPage,
  ConversationThreadSnapshot,
} from '@shared/conversation/command-runtime'
import type { ConversationRunEvidence } from '@shared/conversation/desktop'
import { ModelSelection } from '@shared/conversation/modelSelection'
import {
  deriveTimelineRows,
  isActiveRun,
  isQueuedRun,
  sameReadIdentity,
  type ConversationMessage,
  type ConversationRun,
  type ConversationThreadProjection,
} from './threadProjectionModel'

const decodeModelSelection = Schema.decodeUnknownOption(ModelSelection)

function upsertMessage(
  messages: readonly ConversationMessage[],
  next: ConversationMessage,
): readonly ConversationMessage[] {
  const index = messages.findIndex((message) => message.id === next.id)
  if (index === -1) return [...messages, next]
  if (messages[index] === next) return messages
  const copy = messages.slice()
  copy[index] = next
  return copy
}

function applyMessageDelta(
  messages: readonly ConversationMessage[],
  messageId: string,
  text: string,
): readonly ConversationMessage[] {
  const index = messages.findIndex((message) => message.id === messageId)
  if (index === -1) return messages
  const existing = messages[index]
  const copy = messages.slice()
  copy[index] = { ...existing, text: existing.text + text, streaming: true }
  return copy
}

function upsertRequest(
  requests: readonly ConversationRuntimeRequest[],
  next: ConversationRuntimeRequest,
): readonly ConversationRuntimeRequest[] {
  const index = requests.findIndex((request) => request.requestId === next.requestId)
  if (index === -1) return [...requests, next]
  const copy = requests.slice()
  copy[index] = next
  return copy
}

export function applyEventPage(
  projection: ConversationThreadProjection,
  page: Extract<ConversationThreadEventPage, { readonly kind: 'events' }>,
): { readonly projection: ConversationThreadProjection; readonly cursor: ConversationThreadSnapshot['cursor'] } {
  const previous = projection.cursor
  if (previous && sameReadIdentity(previous, page.cursor) && previous.sequence > page.cursor.sequence) {
    return { projection, cursor: previous }
  }
  const events = page.events.filter(({ sequence }) => sequence > (projection.cursor?.sequence ?? -1))
  if (!events.length && projection.cursor?.sequence === page.cursor.sequence) {
    return { projection, cursor: page.cursor }
  }
  let messages = projection.messages
  let thread = projection.thread
  const runs = [...projection.runs]
  let queuePaused = projection.queuePaused
  let runtimeRequests = projection.runtimeRequests
  let parent = projection.relations?.parent ?? null
  let goal = projection.goal ?? null
  let usageLimitRecovery = projection.usageLimitRecovery ?? null
  let checkpoints = [...projection.checkpoints]
  const children = new Map((projection.relations?.children ?? []).map(item => [item.id, item]))
  let items: Map<string, ConversationProjectedWorkItem> | undefined
  const updateRun = (id: unknown, update: (run: ConversationRun) => ConversationRun): void => {
    const index = runs.findIndex(run => run.id === id)
    if (index >= 0) runs[index] = update(runs[index])
  }
  for (const entry of events) {
    const event = entry.event as Record<string, unknown> & { readonly type?: string }
    const payload = event.payload as Record<string, unknown> | undefined
    if (event.type === 'crux.lifecycle') {
      if (entry.event.type !== 'crux.lifecycle') continue
      const body = entry.event.payload
      if (body.kind === 'relation') {
        const { relation, removed } = body
        if (event.threadId === projection.thread.id) {
          if (relation.parentThreadId === projection.thread.id) {
            if (removed) children.delete(relation.id)
            else children.set(relation.id, relation)
          } else if (relation.childThreadId === projection.thread.id) {
            if (!removed) parent = relation
            else if (parent?.id === relation.id) parent = null
          }
        }
        continue
      }
      if (body.kind === 'goal') goal = body.goal
      if (body.kind === 'usage-limit-recovery') usageLimitRecovery = body.recovery
      if (body.kind === 'checkpoint') {
        const index = checkpoints.findIndex(
          item => item.checkpointId === body.checkpoint.checkpointId
            || (item.runId === body.checkpoint.runId && item.phase === body.checkpoint.phase),
        )
        if (index === -1) checkpoints.push(body.checkpoint)
        else checkpoints[index] = body.checkpoint
      }
      if (body.kind === 'checkpoint-files') {
        updateRun(event.runId, run => ({ ...run, checkpointFiles: body.files }))
      }
      if (body.kind === 'usage') {
        const { request, context, live } = body
        updateRun(event.runId, run => ({
          ...run,
          ...(request && !run.requests?.some(item => item.id === request.id) ? { requests: [...run.requests ?? [], request] } : {}),
          ...(context ? { context } : {}),
          ...(live ? { live } : {}),
        }))
      }
      if (body.kind === 'compaction') updateRun(event.runId, run => ({ ...run, compaction: body.compaction }))
      if (body.kind === 'handoff') updateRun(event.runId, run => ({ ...run, handoff: body.handoff }))
      const lifecycle = payload as ConversationLifecycleEvent['payload']
      if (lifecycle.kind === 'queue') queuePaused = lifecycle.paused
      if (lifecycle.kind === 'request') {
        runtimeRequests =
          lifecycle.request.status === 'resolved' || lifecycle.request.status === 'expired'
            ? runtimeRequests.filter((request) => request.requestId !== lifecycle.request.requestId)
            : upsertRequest(runtimeRequests, lifecycle.request)
      }
      if (lifecycle.kind === 'dispatch' && lifecycle.status === 'unknown') {
        updateRun(event.runId, run => ({ ...run, outcomeUnknown: true }))
      }
      if (lifecycle.kind === 'run' || lifecycle.kind === 'terminal-evidence') {
        updateRun(event.runId, run => {
          const previousLifecycle = run.lifecycle
          const phase = lifecycle.kind === 'run' ? lifecycle.phase : undefined
          const terminalEvidence = lifecycle.kind === 'terminal-evidence' ? lifecycle.evidence : previousLifecycle?.terminalEvidence
          return {
            ...run,
            lifecycle: {
              foregroundEnded: phase === 'foreground-ended' || phase === 'settled' || Boolean(previousLifecycle?.foregroundEnded),
              backgroundRunning: phase === 'background-running' || (phase !== 'settled' && Boolean(previousLifecycle?.backgroundRunning)),
              stopRequested: phase === 'stop-requested' || phase === 'stop-unconfirmed' || Boolean(previousLifecycle?.stopRequested),
              ...(terminalEvidence && { terminalEvidence }),
            },
          }
        })
      }
      continue
    }
    if (event.type === 'crux.message-delta') {
      if (payload && typeof payload.messageId === 'string' && typeof payload.text === 'string') {
        messages = applyMessageDelta(messages, payload.messageId, payload.text)
      }
      continue
    }
    if (event.type === 'crux.run-evidence') {
      updateRun(event.runId, run => ({ ...run, ...payload as ConversationRunEvidence }))
      continue
    }
    if (event.type === 'message.updated' && payload) {
      const message = payload as unknown as ConversationMessage
      if (typeof message.id === 'string') messages = upsertMessage(messages, message)
      continue
    }
    const wireEvent = entry.event
    if (wireEvent.type === 'thread.metadata-updated' && wireEvent.threadId === thread.id) {
      const { title, modelSelection, runtimeMode, interactionMode, lastVisitedAt, tags, snoozedUntil, titleRenamed } = wireEvent.payload
      thread = {
        ...thread,
        title,
        modelSelection: Option.getOrElse(decodeModelSelection(modelSelection), () => thread.modelSelection),
        ...(runtimeMode !== undefined ? { runtimeMode } : {}),
        ...(interactionMode !== undefined ? { interactionMode } : {}),
        ...(lastVisitedAt !== undefined ? { lastVisitedAt } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
        ...(titleRenamed !== undefined ? { titleRenamed } : {}),
      }
      continue
    }
    if (wireEvent.type === 'turn-item.updated') {
      const item = wireEvent.payload
      if (
        item.type === 'dynamic_tool' ||
        item.type === 'command_execution' ||
        item.type === 'file_search' ||
        item.type === 'web_search' ||
        item.type === 'proposed_plan' ||
        item.type === 'todo_list' ||
        item.type === 'file_change' ||
        item.type === 'reasoning' ||
        item.type === 'system_notice'
      ) {
        items ??= new Map((projection.turnItems ?? []).map(previousItem => [previousItem.id, previousItem]))
        items.set(item.id, item)
      }
      continue
    }
    if ((event.type === 'run.created' || event.type === 'run.updated') && payload && typeof payload === 'object') {
      const next = payload as unknown as ConversationRun
      if (typeof next.id === 'string') {
        const index = runs.findIndex((run) => run.id === next.id)
        if (index === -1) runs.push(next)
        else runs[index] = { ...runs[index], ...next }
      }
    }
  }
  const turnItems = items ? [...items.values()] : projection.turnItems ?? []
  const relations = { parent, children: [...children.values()] }
  const activeRun = [...runs].reverse().find((run) => isActiveRun(run))
  const next: ConversationThreadProjection = {
    ...projection,
    thread,
    cursor: page.cursor,
    messages,
    runs,
    queuePaused,
    runtimeRequests,
    turnItems,
    relations,
    goal,
    usageLimitRecovery,
    checkpoints,
    rows: deriveTimelineRows(messages, runs, turnItems, relations.children, {
      forkOrigin: projection.forkOrigin,
      inheritedMessages: projection.inheritedMessages,
    }),
    queuedRuns: runs.filter((run) => isQueuedRun(run)),
    activeRun,
  }
  return { projection: next, cursor: page.cursor }
}

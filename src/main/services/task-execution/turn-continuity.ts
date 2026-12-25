import { pathKey } from '@main/services/private-conversations/files'
import type { ConversationThreadSnapshot } from '@shared/conversation/command-runtime'
import type { TaskExecutionSession, TaskTurnDelivery } from '@shared/task-execution-session'
import {
  markContextReceiptDelivered,
  markContextReceiptSettled,
  markContextReceiptUnverified,
} from './context-receipt'
import { toIsoTimestamp } from './projection'

type Run = ConversationThreadSnapshot['runs'][number]

export function taskRun(snapshot: ConversationThreadSnapshot, session: TaskExecutionSession): Run | undefined {
  const delivery = session.turnDelivery
  const steerId = delivery?.kind === 'steer' ? delivery.messageId : undefined
  const runs = snapshot.runs.filter(run => !steerId || run.userMessageId !== steerId)
  // An accepted steer has its own completed message row while its target is
  // still running. A queued successor must not take the target's stop button.
  const live = runs.find(run => run.lifecycle?.backgroundRunning || run.status === 'running' || run.status === 'starting')
  if (live) return live
  const unresolved = runs.find(run => run.outcomeUnknown || run.status === 'waiting')
  if (unresolved) return unresolved
  const queued = runs.find(run => run.status === 'queued')
  if (queued && !snapshot.queuePaused) return queued
  const target = session.stopIntent?.runId ?? delivery?.targetRunId
  return runs.find(run => run.id === target) ?? runs.at(-1)
}

export function settledTaskStatus(run?: Run): 'completed' | 'failed' | 'stopped' | undefined {
  if (!run || run.outcomeUnknown || run.lifecycle?.backgroundRunning) return
  if (run.status === 'completed') return 'completed'
  if (run.status === 'failed') return 'failed'
  if (run.status === 'cancelled' || run.status === 'interrupted') return 'stopped'
}

export function isDirectPersonalDelivery(session: TaskExecutionSession): boolean {
  return session.workspaceKey === 'local' && !session.externalRef && session.intent === 'implement' &&
    session.workspace.isolation === 'direct' && !session.delivery?.baseSha
}

/** A path comes from a successful file tool, never from a display label or a model reply. */
export function directFileWrites(session: TaskExecutionSession, snapshot: ConversationThreadSnapshot): { path: string; sourceRunId: string }[] {
  const delivery = session.turnDelivery
  if (!isDirectPersonalDelivery(session) || !session.workspace.repoIdentity ||
    !session.threadId || session.threadId !== snapshot.thread.id || snapshot.cursor.threadId !== session.threadId ||
    delivery?.state !== 'delivered' || !delivery.storageId || delivery.storageId !== snapshot.cursor.storageId) return []
  const receipt = snapshot.runs.find(item => item.id === delivery.runId)
  const run = taskRun(snapshot, session)
  if (!receipt || receipt.threadId !== session.threadId || receipt.userMessageId !== delivery.messageId ||
    settledTaskStatus(receipt) !== 'completed' || !run || run.threadId !== session.threadId ||
    run.id !== (delivery.kind === 'steer' ? delivery.targetRunId : delivery.runId) ||
    settledTaskStatus(run) !== 'completed' || run.providerInstanceId !== session.engine.instanceId ||
    (delivery.nativeTurnId && delivery.nativeTurnId !== run.nativeTurnId) ||
    (delivery.nativeThreadId && delivery.nativeThreadId !== run.providerThreadId)) return []

  const paths = new Map<string, string>()
  for (const item of snapshot.turnItems ?? []) {
    if (item.type !== 'file_change' || item.status !== 'completed' || item.runId !== run.id ||
      item.threadId !== session.threadId || (item.providerThreadId && item.providerThreadId !== run.providerThreadId) ||
      (item.providerTurnId && item.providerTurnId !== run.nativeTurnId) || item.nativeItemRef?.driver !== session.engine.driverKind ||
      item.nativeItemRef.strength !== 'strong' || !item.nativeItemRef.nativeId) continue
    for (const change of item.changes ?? []) {
      if (change.oldPath) paths.delete(pathKey(change.oldPath))
      const key = pathKey(change.path)
      if (!change.oldPath && (change.operation === 'add' || change.operation === 'update')) paths.set(key, change.path)
      else paths.delete(key)
    }
  }
  return [...paths.values()].map(path => ({ path, sourceRunId: run.id }))
}

export function observeTurnDelivery(session: TaskExecutionSession, snapshot: ConversationThreadSnapshot): TaskExecutionSession {
  const delivery = session.turnDelivery
  if (!delivery || delivery.state === 'rejected' || delivery.state === 'delivered') return session
  const now = new Date().toISOString()
  const run = snapshot.runs.find(item => item.userMessageId === delivery.messageId)
  if (!run || run.threadId !== session.threadId || snapshot.thread.id !== session.threadId ||
    delivery.runId && delivery.runId !== run.id || delivery.storageId && delivery.storageId !== snapshot.cursor.storageId) {
    const contextReceipt = markContextReceiptUnverified(session.contextReceipt, now, {
      initialTurn: delivery.kind === 'initial',
    })
    return {
      ...session,
      turnDelivery: { ...delivery, state: 'unknown' },
      ...(contextReceipt ? { contextReceipt } : {}),
    }
  }
  const target = delivery.kind === 'steer' ? snapshot.runs.find(item => item.id === delivery.targetRunId) : run
  const sameTarget = target && (!delivery.nativeTurnId || delivery.nativeTurnId === target.nativeTurnId) &&
    (!delivery.nativeThreadId || delivery.nativeThreadId === target.providerThreadId)
  const accepted = sameTarget && !run.outcomeUnknown && (delivery.kind === 'steer'
    ? run.status === 'completed' : Boolean(run.engineAcceptedAt || run.firstOutputAt))
  const state: TaskTurnDelivery['state'] = accepted ? 'delivered'
    : run.outcomeUnknown || !sameTarget ? 'unknown'
      : run.status === 'queued' ? 'queued'
        : settledTaskStatus(run) ? 'rejected' : 'pending'
  const turnDelivery: TaskTurnDelivery = { ...delivery, runId: run.id, state, storageId: snapshot.cursor.storageId }
  if (!accepted) {
    const contextReceipt = state === 'unknown'
      ? markContextReceiptUnverified(session.contextReceipt, now, { initialTurn: delivery.kind === 'initial' })
      : state === 'rejected' && delivery.kind === 'initial'
        ? markContextReceiptSettled(session.contextReceipt, { status: 'failed', hasVerifiedChanges: false }, now)
        : session.contextReceipt
    return {
      ...session,
      turnDelivery,
      ...(contextReceipt && contextReceipt !== session.contextReceipt ? { contextReceipt } : {}),
    }
  }
  turnDelivery.nativeTurnId = target.nativeTurnId
  turnDelivery.nativeThreadId = target.providerThreadId ?? undefined
  turnDelivery.pendingBrief = undefined
  const brief = { ...session.brief, ...delivery.pendingBrief, contextDigest: delivery.digest }
  const context = session.brief.contextSnapshot
  const contextReceipt = markContextReceiptDelivered(
    session.contextReceipt,
    {
      runId: run.id,
      turnId: target.nativeTurnId,
      nativeThreadId: target.providerThreadId ?? undefined,
      engineAcceptedAt: run.engineAcceptedAt,
      firstOutputAt: run.firstOutputAt,
    },
    now,
  )
  return {
    ...session,
    turnDelivery,
    ...(contextReceipt ? { contextReceipt } : {}),
    sourceDigest: delivery.sourceDigest ?? session.sourceDigest,
    brief: context ? { ...brief, contextSnapshot: {
      ...context,
      deliveredDeltaDigests: [...(context.deliveredDeltaDigests ?? []).slice(-31), delivery.digest],
      ...(delivery.delta && { lastDeltaAt: run.engineAcceptedAt ?? toIsoTimestamp(run.completedAt, now) }),
    } } : brief,
  }
}

import { randomUUID } from 'node:crypto'
import type { CollaborationItem, CollaborationRun } from '../../../../shared/model-collaboration'
import { evaluateFlow, readObservation, type WorkObject } from '../../../../shared/workflow/dynamic'
import { matchingQuestions, workflowObjectId, workflowReport } from '../../../../shared/workflow/dynamic-evidence'
import { DaemonError } from '../../../platform/errors'
import { hash } from '../../../services/private-conversations/files'
import type { CollaborationRecord } from './store'

export function observeOutput(run: CollaborationRun, item: CollaborationItem): void {
  if (run.plan.steps.some(step => step.flow?.source === item.id)) {
    item.observation = readObservation(item.output ?? '', item.commandId)
    item.output = item.observation.report
  }
  if (item.instance && !item.output?.trim()) throw Error('未取得该项的检查报告，请重试。')
}

function expand(record: CollaborationRecord, item: CollaborationItem, objects: WorkObject[], sourceCommand: string): void {
  const { run } = record
  const state = record.steps[run.items.indexOf(item)]
  const children = objects.map((object): CollaborationItem => ({
    id: workflowObjectId(item.id, object.key, hash),
    instance: { stepId: item.id, object, sourceCommand },
    name: object.label, kind: 'review', dependsOn: item.dependsOn,
    instruction: item.instruction, agentId: item.agentId, target: item.target,
    attempt: 1, commandId: randomUUID(), history: [], messages: [],
    status: object.missing ? 'input' : 'pending',
    question: object.missing ? { id: randomUUID(), text: object.missing } : undefined,
  }))
  const ids = children.map(child => child.id)
  if (run.items.some(other => ids.includes(other.id))) throw new DaemonError('E_CONFLICT', '检查对象已在运行记录中，请核对原执行。')
  item.expanded = true
  item.dependsOn = ids
  run.items.push(...children)
  record.steps.push(...children.map(() => ({ binding: state.binding, bindingError: state.bindingError })))
}

/** Synchronous with the pending → preparing save, before any model or tool invocation. */
export function resolveFlow(record: CollaborationRecord, item: CollaborationItem, parents: CollaborationItem[]): boolean {
  const { flow } = item
  if (!flow) return false
  if (item.expanded) {
    item.output = workflowReport(parents)
    item.status = item.confirmAfter ? 'confirm' : 'completed'
    item.finishedAt = Date.now()
    return true
  }
  const source = parents.find(parent => parent.id === flow.source)
  if (!source || !source.observation || source.observation.evidence !== source.commandId) {
    throw new DaemonError('E_CONFLICT', '请先重新核对调查步骤的依据。')
  }
  const result = evaluateFlow(flow, source.observation, item.scopeKeys)
  item.decision = { sourceCommand: source.commandId, reason: result.reason }
  if (result.kind === 'run') return false
  if (result.kind === 'wait') {
    item.status = 'blocked'
    item.error = `${result.reason} 请返回“${source.name}”补充后重试。`
  } else if (result.kind === 'skip') {
    item.decision.skipped = true
    item.output = `跳过本步。${result.reason}。`
    item.status = item.confirmAfter || flow.type !== 'when' && flow.empty === 'confirm' ? 'confirm' : 'completed'
    item.finishedAt = Date.now()
  } else if (result.kind === 'expand') {
    if (flow.type === 'proposal' && !item.scopeApproval) {
      item.awaitingScope = true
      item.status = 'confirm'
      item.output = result.objects.map(object => `${object.label} · ${object.detail}`).join('\n')
    } else {
      expand(record, item, result.objects, source.commandId)
    }
  }
  return true
}

export function confirmStep(run: CollaborationRun, item: CollaborationItem, commandId: string, scopeKeys?: string[]): void {
  if (item.awaitingScope) {
    const source = run.items.find(parent => parent.id === item.flow?.source)
    if (item.flow?.type !== 'proposal' || source?.status !== 'completed' || source.commandId !== item.decision?.sourceCommand ||
      source.observation?.evidence !== source.commandId || evaluateFlow(item.flow, source.observation, scopeKeys).kind !== 'expand') {
      throw new DaemonError('E_CONFLICT', '所选对象与当前调查结果不符，请重新核对范围。')
    }
    item.scopeApproval = commandId
    if (scopeKeys) item.scopeKeys = scopeKeys
    delete item.awaitingScope
    delete item.output
    item.status = 'pending'
    return
  }
  item.confirmedByCommand = commandId
  item.status = 'completed'
}

export function answerInvestigation(run: CollaborationRun, item: CollaborationItem, commandId: string, text: string, ids?: string[]): void {
  const selected = ids ? matchingQuestions(run, item).filter(step => ids.includes(step.question!.id)) : [item]
  if (!selected.includes(item) || selected.length !== (ids?.length ?? 1) || selected.some(step => step.messages.length >= 32)) {
    throw new DaemonError('E_CONFLICT', '待补充的对象、问题或接收岗位已变化，请核对后再回答。')
  }
  const at = Date.now()
  for (const step of selected) {
    step.messages.push({
      text, at, attempt: step.attempt, supplement: true,
      commandId: step === item ? commandId : randomUUID(),
      ...(selected.length > 1 && { groupCommandId: commandId }),
    })
    delete step.question
    step.status = 'pending'
  }
}

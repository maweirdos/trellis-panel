import { fixedPostInput, type CruxTask } from '@shared/crux'
import { nativeTaskOutputSelectionSchema, type NativeTaskStart } from '@shared/native-task-execution'
import type { ProductTaskEngine, ProductTaskView } from '@shared/product-task-entry'
import { taskInputCanonical } from '@shared/team-canonical'
import { workflowOutputNames as outputNames } from '@shared/workflow/portable-definition'

export { outputNames }

export const isFileOutput = (kind: string): boolean => kind === 'selected-file' || kind === 'source-patch'

/** Paths in task text are suggestions. Sharing still requires a selection at launch. */
export function taskFileChoices(task: CruxTask): string[] {
  if (task.workflow?.stage !== 'developing') return []
  const plan = task.workflow.history.slice().reverse().find(event => event.action === 'approve_plan')
  const post = fixedPostInput(task)
  const text = [plan?.body, post?.title, post?.description, ...(post?.acceptanceCriteria ?? [])].join('\n')
  const files = new Set<string>()
  for (const token of text.matchAll(/`([^`\r\n]+)`|[^\s`"'（）()【】，、。；：,;]+/gu)) {
    const relativePath = (token[1] ?? token[0]).replaceAll('\\', '/')
    if (!token[1] && !relativePath.includes('/')) continue
    if (!/^[\p{L}\p{N}_@./-]+\.[a-zA-Z0-9]+$/u.test(relativePath)) continue
    const file = nativeTaskOutputSelectionSchema.shape.source.safeParse({ kind: 'file', relativePath })
    if (file.success) files.add(relativePath)
    if (files.size === 16) break
  }
  return [...files]
}

export function selectOutputs(view: ProductTaskView, paths: Record<string, string>): {
  outputs: NativeTaskStart['outputs']
  issue?: string
} {
  if (view.retryOf && !view.successor) return { outputs: view.outputSelections ?? [] }
  const outputs: NativeTaskStart['outputs'] = []
  for (const output of view.outputs) {
    if (!isFileOutput(output.kind)) {
      outputs.push({ outputId: output.id, source: { kind: 'assistant' } })
      continue
    }
    const path = paths[output.id]?.trim().replaceAll('\\', '/')
    if (!path && !output.required) continue
    if (!path) return { outputs, issue: `请选择要交付的${outputNames[output.kind]}。` }
    const selected = nativeTaskOutputSelectionSchema.safeParse({ outputId: output.id, source: { kind: 'file', relativePath: path } })
    if (!selected.success) return { outputs, issue: '请填写工程内的相对路径，避开隐藏目录和上级目录。' }
    outputs.push(selected.data)
  }
  return { outputs }
}

/** A duplicate prepare can observe an existing entry, but cannot authorize its Start. */
export function matchesPreparedLaunch(view: ProductTaskView, prepared: ProductTaskView, engine: ProductTaskEngine,
  codexAcpModel: string | undefined): boolean {
  return Boolean(prepared.preparedNow && prepared.owner === 'native' && prepared.state === 'prepared' && prepared.entryId &&
    !prepared.historical && !prepared.readOnly && !prepared.retryOf && !prepared.blockers.length &&
    !prepared.contextPreflightError && prepared.contextPreflight && !prepared.contextPreflight.needsConfirmation &&
    view.sourceDigest && prepared.sourceDigest === view.sourceDigest &&
    taskInputCanonical(view.continuation?.selection ?? null) === taskInputCanonical(prepared.continuation?.selection ?? null) &&
    prepared.engine && taskInputCanonical(prepared.engine) === taskInputCanonical(engine) &&
    prepared.codexAcpModel === codexAcpModel && taskInputCanonical(prepared.outputs) === taskInputCanonical(view.outputs))
}

export function executionLabel(view: ProductTaskView): string {
  if (view.readOnly) return '执行记录'
  if (view.successor) return '已退回，待修改'
  if (view.preparationPending) return '正在准备工程'
  if (view.permissions.length) return '等待操作确认'
  if (view.outputSharePending) return '成果同步待核对'
  if (view.awaitingOutputReview) return '待确认成果'
  if (view.state === 'failed') return '执行未完成'
  if (view.state === 'unknown') return '执行结果待核对'
  if (view.state === 'stop-requested') return '正在停止'
  if (view.outcome === 'failed') return '本轮失败'
  if (view.outcome === 'cancelled') return '本轮已取消'
  if (view.state === 'stopped') {
    if (view.canRestart || view.canRetry) return '已停止，可重新准备'
    return view.outcome === 'completed' && view.evidence?.outputs.length ? '已保存本轮成果' : '已停止'
  }
  if (view.state === 'running') return view.promptWritten ? '开发中' : '正在等待发送回执'
  if (view.state === 'starting') return '正在启动'
  if (view.state === 'idle') return '本轮已结束'
  if (view.state === 'preparing') return '准备结果待核对'
  if (view.state === 'prepared') return '工程已准备'
  return view.blockers.length ? '待补齐开发条件' : '可以准备开发'
}

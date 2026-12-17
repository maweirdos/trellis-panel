import { posix } from 'node:path'
import type { TaskRuntimeGroupNode } from '../../../shared/task-runtime-group'

export interface RuntimeChanges {
  files: string[]
  revision?: string
  problem?: string
}

/** Git paths are relative to the member, including both sides of a rename. */
function matches(file: string, path: string): boolean {
  const pattern = path.replace(/\/+$/, '')
  if (!/[*?]/.test(pattern)) return file === pattern || file.startsWith(`${pattern}/`)
  return posix.matchesGlob(file, pattern)
}

export function recommendRuntimeNodes(nodes: TaskRuntimeGroupNode[], changes: Map<string, RuntimeChanges>): string[] {
  const problems: string[] = []
  const byId = new Map(nodes.map(node => [node.id, node]))
  const impacted = new Set<TaskRuntimeGroupNode>()
  const consumers = new Map<string, TaskRuntimeGroupNode[]>()
  for (const node of nodes) {
    for (const id of node.dependsOn) {
      const list = consumers.get(id) ?? []
      list.push(node)
      consumers.set(id, list)
    }
    for (const id of node.impacts ?? []) {
      if (!byId.has(id)) problems.push(`${node.name} 关联的模块缺失 · ${id}`)
    }
    const source = changes.get(node.memberKey)
    if (!source) continue
    const hit = source.files.find(file => !node.paths.length || node.paths.some(path => matches(file, path)))
    if (hit) {
      node.reasons.push(`改动 · ${hit}`)
      impacted.add(node)
    } else if (source.problem) node.reasons.push('影响范围待核对')
  }
  for (const [key, source] of changes) {
    if (source.problem) problems.push(`${key} · ${source.problem}`)
    if (source.files.length && ![...impacted].some(node => node.memberKey === key)) {
      problems.push(`${key} 的改动未匹配模块，请手动选择。`)
    }
  }
  // Only actual change propagation expands consumers. Adding a prerequisite must
  // not pull in every unrelated application that also uses the prerequisite.
  for (const node of impacted) {
    const targets = [...consumers.get(node.id) ?? [], ...(node.impacts ?? []).map(id => byId.get(id))]
    for (const target of targets) {
      if (!target || impacted.has(target)) continue
      target.reasons.push(`${node.name} 变化`)
      impacted.add(target)
    }
  }
  const recommended = new Set(impacted)
  for (const node of recommended) {
    node.recommended = true
    for (const id of node.dependsOn) {
      const dep = byId.get(id)
      if (!dep || recommended.has(dep)) continue
      dep.reasons.push(`${node.name} 依赖`)
      recommended.add(dep)
    }
  }
  return problems
}

/** Explicitly omitted dependencies stay manual. Missing definitions and cycles are not executable. */
export function runtimeOrder(nodes: Pick<TaskRuntimeGroupNode, 'id' | 'name' | 'manual' | 'dependsOn'>[], selected: string[]): { order: string[]; problems: string[] } {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const wanted = new Set(selected)
  const order: string[] = []
  const problems = new Set<string>()
  const stack: string[] = []
  const visited = new Set<string>()
  function visit(id: string): void {
    const node = byId.get(id)
    if (!node) { problems.add(`模块缺失 · ${id}`); return }
    if (visited.has(id) || !wanted.has(id)) return
    if (stack.includes(id)) {
      const cycle = [...stack.slice(stack.indexOf(id)), id].map(key => byId.get(key)?.name ?? key)
      problems.add(`循环依赖 · ${cycle.join(' → ')}`)
      return
    }
    stack.push(id)
    if (!node.manual) {
      for (const dep of node.dependsOn) {
        if (!byId.has(dep)) problems.add(`${node.name} 缺少依赖 · ${dep}`)
        else visit(dep)
      }
    }
    stack.pop()
    visited.add(id)
    order.push(id)
  }
  for (const id of selected) visit(id)
  return { order, problems: [...problems] }
}

/**
 * Pure binary split-tree algebra for embedded terminal tabs (max 4 panes per tab).
 */

export const MAX_PANES_PER_TAB = 4
export const MIN_SPLIT_RATIO = 0.18
export const MAX_SPLIT_RATIO = 0.82

export type TerminalSplitDirection = 'horizontal' | 'vertical'

export interface TerminalLeafNode {
  readonly kind: 'leaf'
  readonly paneId: string
}

export interface TerminalBranchNode {
  readonly kind: 'branch'
  readonly id: string
  readonly direction: TerminalSplitDirection
  readonly ratio: number
  readonly first: TerminalSplitNode
  readonly second: TerminalSplitNode
}

export type TerminalSplitNode = TerminalLeafNode | TerminalBranchNode

export function createLeafNode(paneId: string): TerminalLeafNode {
  return { kind: 'leaf', paneId }
}

export function listPaneIds(node: TerminalSplitNode): string[] {
  if (node.kind === 'leaf') return [node.paneId]
  return [...listPaneIds(node.first), ...listPaneIds(node.second)]
}

export function countPanes(node: TerminalSplitNode): number {
  if (node.kind === 'leaf') return 1
  return countPanes(node.first) + countPanes(node.second)
}

export function splitPaneNode(
  node: TerminalSplitNode,
  targetPaneId: string,
  newPaneId: string,
  direction: TerminalSplitDirection,
  branchId: string,
): TerminalSplitNode {
  if (node.kind === 'leaf') {
    if (node.paneId !== targetPaneId) return node
    return {
      kind: 'branch',
      id: branchId,
      direction,
      ratio: 0.5,
      first: node,
      second: createLeafNode(newPaneId),
    }
  }
  const nextFirst = splitPaneNode(node.first, targetPaneId, newPaneId, direction, branchId)
  if (nextFirst !== node.first) return { ...node, first: nextFirst }
  const nextSecond = splitPaneNode(node.second, targetPaneId, newPaneId, direction, branchId)
  if (nextSecond !== node.second) return { ...node, second: nextSecond }
  return node
}

export function removePaneNode(node: TerminalSplitNode, targetPaneId: string): TerminalSplitNode | null {
  if (node.kind === 'leaf') {
    return node.paneId === targetPaneId ? null : node
  }
  const nextFirst = removePaneNode(node.first, targetPaneId)
  if (nextFirst === null) return node.second
  const nextSecond = removePaneNode(node.second, targetPaneId)
  if (nextSecond === null) return node.first
  if (nextFirst === node.first && nextSecond === node.second) return node
  return { ...node, first: nextFirst, second: nextSecond }
}

export function updateBranchRatio(
  node: TerminalSplitNode,
  branchId: string,
  ratio: number,
): TerminalSplitNode {
  if (node.kind === 'leaf') return node
  if (node.id === branchId) {
    const clamped = Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, Number(ratio.toFixed(4))))
    return clamped === node.ratio ? node : { ...node, ratio: clamped }
  }
  const nextFirst = updateBranchRatio(node.first, branchId, ratio)
  if (nextFirst !== node.first) return { ...node, first: nextFirst }
  const nextSecond = updateBranchRatio(node.second, branchId, ratio)
  if (nextSecond !== node.second) return { ...node, second: nextSecond }
  return node
}

export function adjacentPaneId(node: TerminalSplitNode, currentPaneId: string, delta: 1 | -1): string {
  const panes = listPaneIds(node)
  if (panes.length <= 1) return currentPaneId
  const index = panes.indexOf(currentPaneId)
  if (index < 0) return panes[0]
  return panes[(index + delta + panes.length) % panes.length]
}

const STATUS_LABELS: Record<string, string> = {
  M: '修改', A: '新增', D: '删除', R: '重命名', C: '复制', T: '类型变更', U: '冲突', '?': '新增', ' ': '无变更'
}
export const codeLabel = (code: string): string => STATUS_LABELS[code.charAt(0)] ?? code

export function statusTone(code: string): 'add' | 'delete' | 'modify' | 'conflict' {
  const ch = code.charAt(0)
  if (ch === 'A' || ch === '?') return 'add'
  if (ch === 'D') return 'delete'
  if (ch === 'U') return 'conflict'
  return 'modify'
}

export function splitPathDisplay(filePath: string): { name: string; dir: string } {
  const idx = filePath.lastIndexOf('/')
  if (idx < 0) return { name: filePath, dir: '' }
  return { name: filePath.slice(idx + 1), dir: filePath.slice(0, idx) }
}

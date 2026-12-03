import { fmtBytes } from '../utils/format'

export function formatAttachmentSize(size: number | null): string {
  return size !== null && Number.isFinite(size) ? fmtBytes(size) : ''
}

export function formatDateTime(ms: number | null | undefined): string {
  if (!ms) return ''
  return new Date(ms).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

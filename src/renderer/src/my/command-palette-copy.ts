import { useApp } from '../store'

export function copyText(text: string, label: string): void {
  void navigator.clipboard?.writeText(text)
    .then(() => useApp.getState().pushToast({ kind: 'success', title: `已复制${label}`, body: text }))
    .catch(() => undefined)
}

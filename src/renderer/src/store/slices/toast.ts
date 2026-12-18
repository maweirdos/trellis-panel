import type { AppSlice, ToastSlice } from '@/store/types'

let toastSeq = 1

export const toastSlice: AppSlice<ToastSlice> = (set) => ({
  toasts: [],

  pushToast: (t) => {
    const id = toastSeq++
    set((s) => ({
      toasts: [...s.toasts.filter((item) => !(
        item.kind === t.kind && item.title === t.title && item.body === t.body &&
        item.task?.projectRoot === t.task?.projectRoot && item.task?.dirName === t.task?.dirName &&
        item.action?.label === t.action?.label
      )).slice(-2), { ...t, id }]
    }))
  },

  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
})

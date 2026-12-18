import { api } from '@/api'
import { useCopyFeedback as useSharedCopyFeedback } from '@workspace/controls/use-copy-feedback'

export function useCopyFeedback(ownerKey: unknown): ReturnType<typeof useSharedCopyFeedback> {
  return useSharedCopyFeedback(ownerKey, api?.copyToClipboard)
}

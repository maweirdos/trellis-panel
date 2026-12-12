import { useCopyFeedback as useSharedCopyFeedback } from '@workspace/controls/use-copy-feedback'
import { api } from '../api'

export function useCopyFeedback(ownerKey: unknown): ReturnType<typeof useSharedCopyFeedback> {
  return useSharedCopyFeedback(ownerKey, api?.copyToClipboard)
}

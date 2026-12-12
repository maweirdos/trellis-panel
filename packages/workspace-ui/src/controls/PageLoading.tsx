import { Loader2 } from 'lucide-react'

/** 延迟柔显的页面加载占位：140ms 内就绪时完全不闪现转圈，且维持表面底色杜绝白屏感。 */
export function PageLoading(): JSX.Element {
  return (
    <div className="my-page-loading" role="status" aria-label="正在加载页面">
      <Loader2 size={18} className="my-page-loading-indicator animate-spin text-my-icon-tertiary motion-reduce:animate-none" aria-hidden="true" />
    </div>
  )
}

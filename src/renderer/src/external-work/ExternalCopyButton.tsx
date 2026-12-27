import type { JSX, MouseEvent } from 'react'
import { Button, CopyMorphIcon, Tooltip } from '@/my/ui'
import { useCopyFeedback } from '@workspace/controls/use-copy-feedback'

interface ExternalCopyButtonProps {
  text: string
  label: string
  className?: string
  size?: number
  caption?: string
}

export function ExternalCopyButton({ text, label, className, size = 12, caption }: ExternalCopyButtonProps): JSX.Element {
  const { copy, status } = useCopyFeedback(text)
  const failed = status === 'error'
  const copied = status === 'copied'
  const feedback = failed ? '复制失败，重试复制' : copied ? '已复制' : ''
  const props = {
    'aria-label': label,
    'aria-busy': status === 'copying',
    'aria-disabled': status === 'copying',
    onClick(event: MouseEvent<HTMLButtonElement>) {
      event.stopPropagation()
      void copy(text)
    }
  }
  const content = <>
    <CopyMorphIcon copied={copied} error={failed} size={size} />
    {caption && <span>{caption}</span>}
    <span role="status" className="sr-only">{feedback}</span>
  </>
  return (
    <Tooltip label={feedback || label}>
      {className
        ? <button type="button" className={className} {...props}>{content}</button>
        : <Button size="sm" variant="ghost" {...props}>{content}</Button>}
    </Tooltip>
  )
}

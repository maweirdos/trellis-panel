import { Languages, LoaderCircle } from 'lucide-react'
import { useLayoutEffect, useRef } from 'react'
import { Button, Segmented, Tooltip } from '@/my/ui'
import type { ReasoningTranslation } from './reasoning-translation'

export function ReasoningTranslationAction({ translation }: { readonly translation: ReasoningTranslation }): JSX.Element | null {
  const { record, translate, show } = translation
  const requested = useRef(false)
  const translated = useRef<HTMLButtonElement>(null)
  const done = record?.status === 'done'

  // 触发按钮被切换器替换时，键盘焦点留在同一位置。
  useLayoutEffect(() => {
    if (!done || !requested.current) return
    requested.current = false
    if (document.activeElement === document.body) translated.current?.focus({ preventScroll: true })
  }, [done])

  if (done) {
    return (
      <Segmented value={record.view} size="sm" ariaLabel="思考语言" className="conversation-reasoning-language">
        <button type="button" className="my-segment my-segment-label" aria-pressed={record.view === 'original'} onClick={() => show('original')}>
          原文
        </button>
        <Tooltip label={record.model}>
          <button ref={translated} type="button" className="my-segment my-segment-label" aria-pressed={record.view === 'translation'} onClick={() => show('translation')}>
            译文
          </button>
        </Tooltip>
      </Segmented>
    )
  }
  // 失败时由正文里的「重试」承接，不留两个入口。
  if (record?.status === 'error') return null
  const loading = record?.status === 'loading'
  const label = loading ? '翻译中' : '翻译'
  return (
    <Tooltip label={label}>
      <button type="button" className="my-icon-control" aria-label={label} aria-busy={loading || undefined} aria-disabled={loading || undefined}
        onClick={() => {
          if (loading) return
          requested.current = true
          translate()
        }}>
        {loading
          ? <LoaderCircle size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
          : <Languages size={14} aria-hidden="true" />}
      </button>
    </Tooltip>
  )
}

export function ReasoningTranslationError({ translation }: { readonly translation?: ReasoningTranslation }): JSX.Element | null {
  if (translation?.record?.status !== 'error') return null
  return (
    <div className="conversation-reasoning-translation-error" role="alert">
      <span>{translation.record.error}</span>
      <Button variant="ghost" size="sm" onClick={translation.translate}>重试</Button>
    </div>
  )
}

import { File as FileIcon, Image, LoaderCircle, Quote, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { MOTION_DISCLOSURE_MS, MOTION_LOADING_DELAY_MS, MOTION_NORMAL_MS, prefersReducedMotion, usePresence } from '@/my/motion'
import { DisclosureGrid, useFlipList } from '@/my/ui'
import { useInteractionSignal } from '@/utils/interaction-scope'
import { formatArtifactCommentsTextForDisplay } from '@shared/conversation/artifactCommentMessage'
import { formatCompactQuoteText } from './AssistantCitationChip'
import type { ComposerPromptEditorHandle } from './ComposerPromptEditorTiptap'
import { isQuoteReference } from './useComposerDraft'
import type { useComposerSend } from './useComposerSend'
import './composer-attachments.css'

interface ComposerAttachmentsProps {
  readonly send: ReturnType<typeof useComposerSend>
  readonly interactive: boolean
  readonly canRemoveAttachment: boolean
  readonly promptRef: RefObject<ComposerPromptEditorHandle | null>
}

interface TrayItem {
  readonly id: string
  readonly kind: 'file' | 'citation' | 'quote'
  readonly icon: ReactNode
  readonly label: string
  readonly title?: string
  readonly removeLabel: string
  readonly removeTitle?: string
}

function itemKey(item: TrayItem): string {
  return `${item.kind}:${item.id}`
}

interface PixelOrigin {
  readonly key: string
  readonly left: number
  readonly bottom: number
  readonly color: string
}

function useTrayLayout(order: string, animated: boolean) {
  // The grid track starts at zero height. The list already has its natural size.
  const list = useRef<HTMLDivElement>(null)
  const previous = useRef<DOMRect>()
  useFlipList(list, order, { enabled: animated })

  // A bottom-docked composer moves its top edge as rows wrap. Match FLIP's timing
  // so a row that stays at the bottom doesn't move twice or get clipped.
  useLayoutEffect(() => {
    const tray = list.current?.parentElement
    const before = previous.current
    const next = animated ? list.current?.getBoundingClientRect() : undefined
    previous.current = next
    if (!tray || !before || !next || before.width !== next.width ||
        before.height === next.height || prefersReducedMotion()) return
    const animation = tray.animate(
      [{ height: `${before.height}px` }, { height: `${next.height}px` }],
      { duration: MOTION_NORMAL_MS, easing: getComputedStyle(tray).getPropertyValue('--my-ease-spring').trim() },
    )
    return () => {
      if (animation.playState === 'running') previous.current = tray.getBoundingClientRect()
      animation.cancel()
    }
  }, [animated, order])
  return list
}

function RemovalPixels({ origin }: { origin: PixelOrigin }) {
  return (
    <svg aria-hidden="true" className="composer-removal-pixels" width="12" height="12"
      viewBox="-6 -6 12 12" fill="currentColor" shapeRendering="crispEdges"
      style={{ left: origin.left, bottom: origin.bottom, color: origin.color }}>
      <rect x="-5" y="-5" />
      <rect x="-3" y="-3" />
      <rect x="1" y="-3" />
      <rect x="3" y="-5" />
      <rect x="-1" y="-1" />
      <rect x="-5" y="3" />
      <rect x="-3" y="1" />
      <rect x="1" y="1" />
      <rect x="3" y="3" />
    </svg>
  )
}

function AttachmentEntry({ item, disabled, releasing, onRemove }: {
  readonly item: TrayItem
  readonly disabled: boolean
  readonly releasing: boolean
  readonly onRemove: (button: HTMLButtonElement) => void
}) {
  const pressed = useRef(false)
  const quote = item.kind === 'quote'
  return (
    <div className={quote ? 'conversation-quote-block is-composer' : 'acp-source-chip conversation-context-chip my-attach-chip'}
      data-kind={item.kind}>
      {item.icon}
      {quote ? <span className="conversation-quote-content">
        <span className="conversation-quote-text" dir="auto">{item.label}</span>
      </span> : <span title={item.title}>{item.label}</span>}
      <button
        type="button"
        className={quote ? 'conversation-quote-action-btn' : 'my-icon-control'}
        title={item.removeTitle}
        aria-label={item.removeLabel}
        disabled={disabled}
        aria-busy={releasing || undefined}
        onPointerDown={event => { pressed.current = event.isPrimary && event.button === 0 }}
        onPointerLeave={event => { if (event.buttons) pressed.current = false }}
        onPointerCancel={() => { pressed.current = false }}
        onKeyDown={event => { if (event.key === 'Escape') pressed.current = false }}
        onClick={event => {
          if (event.detail && !pressed.current) return
          pressed.current = false
          onRemove(event.currentTarget)
        }}
      >
        {releasing ? <LoaderCircle className="animate-spin motion-reduce:animate-none" size={13} aria-hidden="true" />
          : <X size={13} aria-hidden="true" />}
      </button>
    </div>
  )
}

function AttachmentTray({ items, promptRef, disabled, releasingId, onRemove }: {
  readonly items: readonly TrayItem[]
  readonly promptRef: ComposerAttachmentsProps['promptRef']
  readonly disabled: (item: TrayItem) => boolean
  readonly releasingId: string | undefined
  readonly onRemove: (item: TrayItem) => void | Promise<boolean>
}) {
  const slot = useRef<HTMLDivElement>(null)
  const closingHeight = useRef(0)
  const signal = useInteractionSignal()
  const [origin, setOrigin] = useState<PixelOrigin>()
  const open = items.length > 0
  const quotes = items[0]?.kind === 'quote'
  const keys = items.map(itemKey)
  const order = JSON.stringify(keys)
  const animateList = items.length <= 40
  const { mounted } = usePresence(open, MOTION_DISCLOSURE_MS)
  const list = useTrayLayout(order, open && animateList)
  const restored = origin && keys.includes(origin.key)
  const releasingLast = items.length === 1 && items[0].kind === 'file' && items[0].id === releasingId

  useLayoutEffect(() => {
    // Other references can disappear while the attachment release is in flight.
    if (list.current) closingHeight.current = releasingLast ? list.current.getBoundingClientRect().height : 0
  }, [list, order, releasingLast])

  useLayoutEffect(() => {
    if (!origin) return
    if (restored) {
      setOrigin(undefined)
      return
    }
    const timer = window.setTimeout(() => setOrigin(undefined), MOTION_NORMAL_MS)
    return () => window.clearTimeout(timer)
  }, [origin, restored])

  async function remove(button: HTMLButtonElement, item: TrayItem) {
    const host = slot.current
    if (!host) return
    const bounds = host.getBoundingClientRect()
    const trigger = button.getBoundingClientRect()
    const color = getComputedStyle(button).color
    // Keep only the last row's footprint while the grid closes. A send never arms this exit.
    if (items.length === 1) closingHeight.current = bounds.height
    if (document.activeElement === button) promptRef.current?.focus()
    const result = onRemove(item)
    if (result && !await result) {
      closingHeight.current = 0
      return
    }
    if (!host.isConnected || signal?.aborted || document.hidden || prefersReducedMotion()) return
    if (result && host.getBoundingClientRect().width !== bounds.width) return
    setOrigin({
      key: itemKey(item),
      left: Math.round(trigger.left + trigger.width / 2 - bounds.left),
      bottom: Math.round(bounds.bottom - trigger.top - trigger.height / 2),
      color,
    })
  }

  return (
    <div className="composer-attachment-slot" ref={slot} data-instant={!animateList || undefined}>
      <div className="my-attach-tray" data-open={open || undefined}>
        <div className="my-attach-tray-inner">
          {open && <div ref={list} className={quotes ? 'conversation-composer-quotes' : 'acp-source-references'}
            role={quotes ? 'list' : undefined} aria-label={quotes ? '引用内容' : undefined}>
            {items.map((item, index) => (
              <div key={keys[index]} data-flip-id={keys[index]} role={quotes ? 'listitem' : undefined} className="composer-attachment-entry">
                <AttachmentEntry
                  item={item}
                  disabled={disabled(item)}
                  releasing={item.kind === 'file' && releasingId === item.id}
                  onRemove={button => void remove(button, item)}
                />
              </div>
            ))}
          </div>}
          {!open && mounted && closingHeight.current > 0 && <div aria-hidden="true" style={{ height: closingHeight.current }} />}
        </div>
      </div>
      {origin && <RemovalPixels key={origin.key} origin={origin} />}
    </div>
  )
}

function trayItems({ attachments, references }: Pick<ComposerAttachmentsProps['send'], 'attachments' | 'references'>) {
  const chips: TrayItem[] = attachments.map(attachment => ({
    kind: 'file', id: attachment.id, label: attachment.name, title: attachment.name,
    icon: attachment.type === 'image' ? <Image size={14} aria-hidden="true" /> : <FileIcon size={14} aria-hidden="true" />,
    removeLabel: `移除附件 ${attachment.name}`,
  }))
  const quotes: TrayItem[] = []
  for (const reference of references) {
    if (isQuoteReference(reference)) {
      quotes.push({
        kind: 'quote', id: reference.id,
        icon: <Quote size={12} className="conversation-quote-icon" aria-hidden="true" />,
        label: formatCompactQuoteText(reference.text ?? '') || reference.text?.trim() || reference.label,
        removeTitle: '移除引用', removeLabel: `移除引用：${reference.label}`,
      })
    } else {
      const removeLabel = reference.id.startsWith('artifact-annotations:')
        ? `从本次发送中移除${reference.label}（不删除画布批注）`
        : `移除${reference.label}`
      chips.push({
        kind: 'citation', id: reference.id, label: reference.label,
        title: reference.text ? formatArtifactCommentsTextForDisplay(reference.text) : reference.label,
        icon: <Quote size={13} aria-hidden="true" />,
        removeTitle: removeLabel, removeLabel,
      })
    }
  }

  return { chips, quotes }
}

export function ComposerAttachments({ send, interactive, canRemoveAttachment, promptRef }: ComposerAttachmentsProps) {
  const { attachments, references, attachmentIntake } = send
  const { chips, quotes } = useMemo(() => trayItems({ attachments, references }), [attachments, references])
  const operation = attachmentIntake.state
  const releasingId = operation.pending && operation.kind === 'remove' ? operation.attachmentId : undefined
  const adding = operation.pending && operation.kind === 'add'
  const [showProgress, setShowProgress] = useState(false)

  useEffect(() => {
    if (!adding) {
      setShowProgress(false)
      return
    }
    const timer = window.setTimeout(() => setShowProgress(true), MOTION_LOADING_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [adding])

  const trayProps = {
    promptRef, releasingId,
    disabled: (item: TrayItem) => item.kind === 'file' ? !canRemoveAttachment : !interactive,
    onRemove: (item: TrayItem) => item.kind === 'file' ? attachmentIntake.remove(item.id) : send.removeReference(item.id),
  }
  return <>
    <AttachmentTray items={chips} {...trayProps} />
    <AttachmentTray items={quotes} {...trayProps} />
    <DisclosureGrid mode="flow" open={adding && showProgress}>
      <p className="my-activity-note px-4 pt-2" role="status">
        <LoaderCircle size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />正在准备附件…
      </p>
    </DisclosureGrid>
  </>
}

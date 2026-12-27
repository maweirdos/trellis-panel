import { useCallback, useEffect, useLayoutEffect, useState, type JSX } from 'react'
import { useMobileStore, type MobileToast } from '@mobile/store/mobileStore'
import { NotificationCard } from '@workspace/controls/NotificationCard'
import { MOTION_PAGE_MS, usePresence } from '@workspace/controls/presence'

function ToastSlot({ toast, open, hidden, onExit }: {
  toast: MobileToast
  open: boolean
  hidden: boolean
  onExit: (id: string) => void
}): JSX.Element | null {
  const dismiss = useMobileStore((s) => s.dismissToast)
  const { mounted, state } = usePresence(open, MOTION_PAGE_MS)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const paused = hidden || hovered || focused || expanded || !open
  const durationMs = toast.kind === 'warn' || toast.kind === 'error' ? 9000 : 5000

  useEffect(() => {
    if (paused) return
    const timer = window.setTimeout(() => dismiss(toast.id), durationMs)
    return () => window.clearTimeout(timer)
  }, [paused, dismiss, toast.id, durationMs])

  useLayoutEffect(() => {
    if (!mounted) onExit(toast.id)
  }, [mounted, toast.id, onExit])

  if (!mounted) return null
  return (
    <div
      className="my-toast-slot"
      data-state={state}
      aria-hidden={!open || undefined}
      ref={(element) => { if (element) element.inert = !open }}
    >
      <div className="my-toast-slot-inner">
        <div
          className="my-toast"
          data-state={state}
          onPointerEnter={(event) => setHovered(event.pointerType === 'mouse')}
          onPointerLeave={() => setHovered(false)}
          onFocusCapture={() => setFocused(true)}
          onBlurCapture={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
          }}
        >
          <NotificationCard
            notification={{ kind: toast.kind, title: toast.text }}
            onDismiss={() => dismiss(toast.id)}
            onExpandedChange={setExpanded}
            durationMs={durationMs}
            paused={paused}
          />
        </div>
      </div>
    </div>
  )
}

export function MobileToasts(): JSX.Element {
  const toasts = useMobileStore((s) => s.toasts)
  const [slots, setSlots] = useState(toasts)
  const [hidden, setHidden] = useState(document.hidden)

  useEffect(() => {
    const sync = (): void => setHidden(document.hidden)
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [])

  useLayoutEffect(() => {
    setSlots((prev) => {
      const arriving = toasts.filter((toast) => !prev.includes(toast))
      return arriving.length ? [...prev, ...arriving] : prev
    })
  }, [toasts])

  const remove = useCallback((id: string) => {
    setSlots((prev) => prev.filter((toast) => toast.id !== id))
  }, [])

  return (
    <section className="mobile-toast-host" aria-label="通知">
      {slots.map((toast) => (
        <ToastSlot key={toast.id} toast={toast} open={toasts.includes(toast)} hidden={hidden} onExit={remove} />
      ))}
    </section>
  )
}

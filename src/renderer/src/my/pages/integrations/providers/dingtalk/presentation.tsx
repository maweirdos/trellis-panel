import { Eye, EyeOff, X } from 'lucide-react'
import { useState, type JSX, type ReactNode } from 'react'
import { IntegrationProductIcon } from '@/my/pages/integrations/IntegrationProductIcon'
import { IntegrationActionTitle, IntegrationJobStatus, IntegrationResourceState, type IntegrationResource } from '@/my/pages/integrations/IntegrationSections'
import { DisclosureGrid, KnockIndicator, Modal, useRetainedValue } from '@/my/ui'
import type { DingApp, DingAssistant, DingDelivery } from '@shared/dingtalk-integration'
import type { DeliveryReceipt } from '@shared/integrations'

export function DingTalkAppIndicator({ state }: { state: DingApp['state'] }): JSX.Element {
  if (state === 'credentials-verified') return <KnockIndicator tone="success" mode="online" />
  if (state === 'degraded' || state === 'revoked') return <KnockIndicator tone="danger" mode="offline" active={false} />
  return <KnockIndicator tone="warning" mode="offline" active={false} />
}

export function DingTalkAssistantIndicator({ state }: { state: DingAssistant['state'] }): JSX.Element {
  if (state === 'registered') return <KnockIndicator tone="success" mode="online" />
  if (state === 'connecting' || state === 'retrying') return <KnockIndicator tone="warning" mode="reconnecting" />
  if (state === 'blocked' || state === 'degraded') return <KnockIndicator tone="danger" mode="offline" active={false} />
  return <KnockIndicator tone="info" mode="offline" active={false} />
}

export function DingTalkSecretField({
  label,
  value,
  onChange,
  required = true,
  maxLength = 4096,
  disabled
}: {
  label: string
  value: string
  onChange(value: string): void
  required?: boolean
  maxLength?: number
  disabled?: boolean
}): JSX.Element {
  const [visible, setVisible] = useState(false)
  return (
    <label className="block space-y-1.5">
      <span className="my-item-title">{label}</span>
      <div className="relative flex items-center">
        <input
          className="my-input w-full pr-9"
          type={visible ? 'text' : 'password'}
          value={value}
          maxLength={maxLength}
          autoComplete="new-password"
          spellCheck={false}
          required={required}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
        />
        <button
          type="button"
          className="my-icon-control absolute right-1.5 text-my-tertiary hover:text-my-primary"
          aria-label={visible ? `隐藏${label}` : `显示${label}`}
          disabled={disabled}
          onClick={() => setVisible((v) => !v)}
        >
          {visible ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
        </button>
      </div>
    </label>
  )
}

/** Keep provider dialogs inside the shared themed, scoped Modal. */
export function DingTalkDialog({ title, subtitle, open = true, busy = false, onClose, children, footer }: { title: string; subtitle?: string; open?: boolean; busy?: boolean; onClose(): void; children: ReactNode; footer?: ReactNode }): JSX.Element {
  return <Modal open={open} placement="center" ariaLabel={title} onClose={onClose}>
    <div className="flex max-h-[var(--my-modal-max-height)] flex-col">
      <header className="flex shrink-0 items-center gap-3 border-b border-my-line px-5 py-4">
        <IntegrationProductIcon provider="dingtalk" />
        <div className="min-w-0 flex-1"><h2 className="text-my-lg font-medium"><IntegrationActionTitle busy={busy} title={title} /></h2>{subtitle && <p className="my-item-description mt-1">{subtitle}</p>}</div>
        <button type="button" className="my-icon-control" disabled={busy} aria-label={`关闭${title}`} onClick={onClose}><X size={16} aria-hidden="true" /></button>
      </header>
      <div className="my-scrollbar min-h-0 space-y-4 overflow-y-auto px-5 py-4">{children}</div>
      {footer && <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-my-line px-5 py-3">{footer}</footer>}
    </div>
  </Modal>
}

export type DingSnapshotIssue = Exclude<IntegrationResource<unknown>, { state: 'ready' }> | null

export function DingSnapshotNotice({ issue }: { issue: DingSnapshotIssue }): JSX.Element {
  const retained = useRetainedValue(issue)
  return (
    <DisclosureGrid open={Boolean(issue)}>
      {retained && <IntegrationResourceState resource={retained} />}
    </DisclosureGrid>
  )
}

export function DingDeliveryResult({ state, children }: {
  state: DingDelivery['state'] | DeliveryReceipt['state'] | null
  children: ReactNode
}): JSX.Element {
  const retained = useRetainedValue(state && { state, children })
  return (
    <DisclosureGrid open={Boolean(state)}>
      {retained && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <IntegrationJobStatus state={retained.state} />
            {(retained.state === 'uncertain' || retained.state === 'unknown') && (
              /* craft-ok: risk 发送结果未知时告知不会自动重发，防止重复通知 */
              <span className="text-my-xs text-my-warning-text">不会自动重发</span>
            )}
          </div>
          {retained.children}
        </div>
      )}
    </DisclosureGrid>
  )
}

export function DingTalkRow({ title, detail, children }: { title: ReactNode; detail?: ReactNode; children: ReactNode }): JSX.Element {
  return <div className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
    <div className="min-w-0 flex-1"><h4 className="my-item-title">{title}</h4>{detail && <div className="my-item-description mt-1 break-words">{detail}</div>}</div>
    <div className="flex flex-wrap items-center gap-2">{children}</div>
  </div>
}

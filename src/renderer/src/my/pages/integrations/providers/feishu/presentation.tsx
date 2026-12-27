import { Eye, EyeOff, X } from 'lucide-react'
import { useState, type JSX, type ReactNode, type RefObject } from 'react'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { IntegrationProductIcon } from '@/my/pages/integrations/IntegrationProductIcon'
import { DisclosureGrid, KnockIndicator, Modal, useRetainedValue } from '@/my/ui'
import type { FeishuBrand, FeishuConnection } from '@shared/feishu-integration'

const connectionStates: Record<FeishuConnection['state'], string> = {
  verified: '已验证',
  connecting: '正在连接',
  connected: '接收中',
  blocked: '接收不可用',
  failed: '连接失败',
  stopped: '已停用'
}

export function feishuBrandLabel(brand?: FeishuBrand): string {
  return brand === 'lark' ? 'Lark' : '飞书'
}

export function feishuConsoleUrl(brand?: FeishuBrand): string {
  return brand === 'lark' ? 'https://open.larksuite.com/app' : 'https://open.feishu.cn/app'
}

export function feishuConnectionStatus(connection: FeishuConnection): string {
  if (connection.kind === 'organization' && (connection.state === 'verified' || connection.state === 'connected')) {
    return '已连接'
  }
  if (connection.state === 'connected' && connection.kind === 'assistant' && !connection.allowedChatIds.length) {
    return '待添加群聊'
  }
  if (connection.state === 'connected' && connection.kind === 'agent' && !connection.allowedChatIds.length) {
    return '接收私聊'
  }
  return connectionStates[connection.state]
}

export function FeishuConnectionIndicator({ connection }: { connection: FeishuConnection }): JSX.Element {
  const online = connection.kind === 'organization'
    ? connection.state === 'verified' || connection.state === 'connected'
    : connection.state === 'connected'
  if (online) return <KnockIndicator tone="success" mode="online" />
  if (connection.state === 'connecting') return <KnockIndicator tone="warning" mode="reconnecting" />
  if (connection.state === 'failed' || connection.state === 'blocked') {
    return <KnockIndicator tone="danger" mode="offline" active={false} />
  }
  return <KnockIndicator tone="info" mode="offline" active={false} />
}

export function FeishuSecretField({
  label,
  inputRef,
  disabled,
  required = true,
  maxLength = 512,
  onHasValue
}: {
  label: string
  inputRef: RefObject<HTMLInputElement>
  disabled?: boolean
  required?: boolean
  maxLength?: number
  onHasValue: (has: boolean) => void
}): JSX.Element {
  const [visible, setVisible] = useState(false)
  return (
    <label className="block space-y-1">
      <span className="my-item-title">{label}</span>
      <div className="relative flex items-center">
        <input
          ref={inputRef}
          className="my-input w-full pr-9"
          type={visible ? 'text' : 'password'}
          autoComplete="off"
          spellCheck={false}
          required={required}
          maxLength={maxLength}
          disabled={disabled}
          onChange={(event) => onHasValue(Boolean(event.target.value.trim()))}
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

export function FeishuDialog({ open = true, title, subtitle, onClose, children, footer }: {
  open?: boolean
  title: string
  subtitle?: string
  onClose: () => void
  children: ReactNode
  footer: ReactNode
}): JSX.Element {
  return <Modal open={open} placement="center" ariaLabel={title} width={448} onClose={onClose}>
    <div className="flex max-h-[var(--my-modal-max-height)] flex-col">
      <header className="flex shrink-0 items-center gap-3 border-b border-my-line px-5 py-4">
        <IntegrationProductIcon provider="feishu" />
        <div className="min-w-0 flex-1">
          <h2 className="text-my-lg font-medium">{title}</h2>
          {subtitle && <p className="my-item-description mt-1 break-words">{subtitle}</p>}
        </div>
        <button type="button" className="my-icon-control" onClick={onClose} aria-label={`关闭${title}`}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div className="my-scrollbar min-h-0 space-y-4 overflow-y-auto px-5 py-4">{children}</div>
      <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-my-line px-5 py-3">{footer}</footer>
    </div>
  </Modal>
}

export function FeishuError({ title, message, actions }: {
  title: string
  message: string
  actions?: ReactNode
}): JSX.Element {
  const retained = useRetainedValue(message ? { title, message, actions } : null)
  return (
    <DisclosureGrid open={Boolean(message)}>
      {retained && <FeedbackNotice variant="bar-compact" title={retained.title} description={retained.message} actions={retained.actions} />}
    </DisclosureGrid>
  )
}

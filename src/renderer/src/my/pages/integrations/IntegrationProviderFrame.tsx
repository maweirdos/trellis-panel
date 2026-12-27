import './integration.css'
import { X } from 'lucide-react'
import { useLayoutEffect, useRef, type JSX, type ReactNode } from 'react'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { Modal } from '@/my/ui'
import { useInteractionGuard } from '@/utils/interaction-scope'
import type { IntegrationDirectoryEntry } from '@shared/integration-directory'
import type { ProviderId } from '@shared/integrations'
import { IntegrationProductIcon } from './IntegrationProductIcon'

/** 右栏集成详情容器：统一呈现产品标识头、实时状态、主快捷动作与分区内容。 */
export function IntegrationProviderFrame({
  entry,
  children,
  status,
  meta,
  actions,
  flowActive = false
}: {
  entry: IntegrationDirectoryEntry
  children: ReactNode
  /** 真实连接状态胶囊（如 KnockIndicator + 已连接），无真实状态时不传。 */
  status?: ReactNode
  /** 真实对象标识摘要（如认证账号、实例主机、连接数），禁止写入解释性描述。 */
  meta?: ReactNode
  actions?: ReactNode
  flowActive?: boolean
}): JSX.Element {
  const title = useRef<HTMLHeadingElement>(null)
  const canInteract = useInteractionGuard()
  useLayoutEffect(() => {
    if (!canInteract()) return
    title.current?.focus({ preventScroll: true })
  }, [entry.id, canInteract])

  return (
    <div className="integration-provider-frame" data-integration-detail={entry.id} data-flow-active={flowActive || undefined}>
      {!flowActive && (
        <header className="integration-product-hero" {...guideAnchorProps(GUIDE_ANCHORS.integrationsOverview)}>
          <div className="integration-product-tile">
            <IntegrationProductIcon provider={entry.providerId} size="lg" />
          </div>
          <div className="integration-product-heading-col">
            <div className="integration-product-title-row">
              <h2 ref={title} tabIndex={-1} data-focus-ring="none" className="integration-product-title my-text-balance">
                {entry.name}
              </h2>
              {status}
            </div>
            {meta && <div className="integration-product-subline">{meta}</div>}
          </div>
          {actions && <div className="integration-hero-actions">{actions}</div>}
        </header>
      )}
      <div className="integration-provider-sections">{children}</div>
    </div>
  )
}

/**
 * 集成编辑右侧抽屉：复用 Modal 的主题 Portal、焦点、Esc 与退场托管，
 * 由 `.integration-drawer` 统一贴右全高布局与水平滑移进退场（220ms spring 进 / 130ms exit 退）。
 * 条件渲染时外层包 `<ModalPresence>`；常驻挂载时用 `open` 切换。
 */
export function IntegrationDrawer({
  open = true,
  onClose,
  title,
  provider,
  meta,
  toolbar,
  footer,
  width = 'var(--my-integration-drawer-width)',
  closeDisabled = false,
  children
}: {
  open?: boolean
  onClose: () => void
  title: string
  provider?: ProviderId
  /** 真实对象标识（如项目路径、实例域名），不放说明文字。 */
  meta?: ReactNode
  /** 头部下方的固定区（如 Tabs / Segmented）。 */
  toolbar?: ReactNode
  /** 底部固定操作区，最多 1 枚 primary。 */
  footer?: ReactNode
  width?: string | number
  closeDisabled?: boolean
  children: ReactNode
}): JSX.Element {
  return (
    <Modal open={open} placement="center" onClose={onClose} ariaLabel={title} width={width}>
      <div className="integration-drawer">
        <header className="integration-drawer-header">
          <div className="flex min-w-0 items-center gap-3">
            {provider && <IntegrationProductIcon provider={provider} />}
            <div className="min-w-0 flex-1">
              <h2 className="integration-drawer-title">{title}</h2>
              {meta && <div className="mt-0.5 truncate text-my-xs text-my-tertiary">{meta}</div>}
            </div>
            <button type="button" className="my-icon-control shrink-0" aria-label="关闭" disabled={closeDisabled} onClick={onClose}>
              <X size={16} />
            </button>
          </div>
          {toolbar && <div className="mt-4">{toolbar}</div>}
        </header>
        <div className="integration-drawer-body my-scrollbar">{children}</div>
        {footer && <footer className="integration-drawer-footer">{footer}</footer>}
      </div>
    </Modal>
  )
}

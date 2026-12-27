import './gitlab.css'
import { X } from 'lucide-react'
import type { JSX, ReactNode } from 'react'
import { IntegrationProductIcon } from '@/my/pages/integrations/IntegrationProductIcon'
import { IntegrationActionTitle, IntegrationError } from '@/my/pages/integrations/IntegrationSections'
import { Modal } from '@/my/ui'

/** Keep provider dialogs inside the shared theme, focus and interaction owner. */
export function GitlabDialog({ title, subtitle, busy, error, close, children, drawer = false }: {
  title: string
  subtitle?: string
  busy: boolean
  error: string | null
  close: () => void
  children: ReactNode
  drawer?: boolean
}): JSX.Element {
  return <Modal open placement="center" onClose={close} ariaLabel={title} width={drawer ? 'var(--my-integration-drawer-width, var(--my-modal-width))' : 640}>
    <div className={drawer ? 'gitlab-detail-drawer flex h-full min-h-0 flex-col' : undefined}>
    <div className="flex items-center gap-3 border-b border-my-line p-5">
      <IntegrationProductIcon provider="gitlab" />
      <div className="min-w-0 flex-1"><h3 className="font-medium"><IntegrationActionTitle busy={busy} title={title} /></h3>{subtitle && <p className="my-item-description mt-1 break-words">{subtitle}</p>}</div>
      <button type="button" className="my-icon-control" aria-label="关闭弹窗" onClick={close}><X size={16} /></button>
    </div>
    <div className={`${drawer ? 'min-h-0 flex-1' : 'max-h-[65vh]'} space-y-5 overflow-y-auto p-5 my-scrollbar`} style={{ scrollbarGutter: 'stable' }}>
      <IntegrationError message={error} />
      {children}
    </div>
    </div>
  </Modal>
}

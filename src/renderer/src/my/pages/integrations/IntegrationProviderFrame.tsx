import { useLayoutEffect, useRef, type JSX, type ReactNode } from 'react'
import type { IntegrationDirectoryEntry } from '../../../../../shared/integration-directory'
import { useInteractionGuard } from '../../../utils/interaction-scope'
import { GUIDE_ANCHORS, guideAnchorProps } from '../../guides/anchors'
import { IntegrationProductIcon } from './IntegrationProductIcon'

/** 右栏集成详情容器：统一呈现产品标识头与分区内容，导航切换由常驻左栏承接。 */
export function IntegrationProviderFrame({
  entry,
  children,
  flowActive = false
}: {
  entry: IntegrationDirectoryEntry
  children: ReactNode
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
          <div className="min-w-0 flex-1">
            <h2 ref={title} tabIndex={-1} className="my-text-balance text-my-xl font-semibold text-my-primary">
              {entry.name}
            </h2>
            <p className="my-item-description mt-1.5">{entry.description}</p>
          </div>
        </header>
      )}
      <div className="integration-provider-sections">{children}</div>
    </div>
  )
}

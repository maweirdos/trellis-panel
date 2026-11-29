import { Suspense, useLayoutEffect, useRef, type JSX } from 'react'
import { api, hasIpc } from '../../api'
import { ErrorBoundary } from '../../components/ErrorBoundary'
import { useApp } from '../../store'
import { projectRootKey } from '../navigation'
import { getSettingsDestination } from '../settings-catalog'
import { useMy } from '../store'
import { Button } from '../ui'
import { ContextSidebarPane } from './ContextRegion'
import { GatewayPage, ModelsPage, SettingsPage } from './page-registry'
import { PageBody, PageContent, PageLayout } from './PageLayout'
import { PageLoading } from './PageLoading'
import { SettingsNavigation } from './SettingsNavigation'
import '../../pages/settings/preferences.css'

export type SettingsRoutePage = 'settings' | 'models' | 'gateway'

/** 统一设置工作区：在主工作区内部承接标准左栏导航与右侧居中设置画布，覆盖 settings / models / gateway。 */
export function SettingsWorkspace({ activePage }: { activePage: SettingsRoutePage }): JSX.Element {
  const settingsView = useMy((state) => state.settingsView)
  const root = useApp((state) => projectRootKey(state.snapshot?.meta.root))
  const bodyRef = useRef<HTMLDivElement>(null)
  const destination = getSettingsDestination(activePage, settingsView)
  const Icon = destination.icon
  const routeKey = `${activePage}:${activePage === 'settings' ? settingsView : ''}`
  const contentBoundaryKey = activePage === 'gateway' ? `gateway:${root ?? 'preview'}` : routeKey

  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }, [routeKey])

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-row bg-my-surface-1">
      <ContextSidebarPane ariaLabel="设置导航" resizeLabel="调整设置侧栏宽度">
        <header className="flex h-my-header shrink-0 items-center gap-2 px-4">
          <h2 className="my-sidebar-heading flex-1 font-medium text-my-primary">设置</h2>
        </header>
        <SettingsNavigation />
      </ContextSidebarPane>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <PageLayout variant="centered" className="my-settings-layout">
          <PageBody ref={bodyRef}>
            <PageContent>
              <div key={routeKey} className="my-subview-stage">
                <header className="settings-page-heading">
                  <span className="settings-page-icon" aria-hidden="true">
                    <Icon size={18} strokeWidth={1.7} />
                  </span>
                  <div className="settings-page-copy">
                    <h1 className="my-text-balance">{destination.title}</h1>
                    <p>{destination.description}</p>
                  </div>
                  {activePage === 'settings' && settingsView === 'preferences' && (
                    <Button
                      className="settings-page-action"
                      variant="outline"
                      disabled={!hasIpc || !api.onboarding}
                      onClick={() => window.dispatchEvent(new Event('trellis-open-onboarding'))}
                    >
                      打开设置向导
                    </Button>
                  )}
                </header>
                <Suspense fallback={<PageLoading />}>
                  <ErrorBoundary key={contentBoundaryKey}>
                    {activePage === 'models' ? <ModelsPage /> : activePage === 'gateway' ? <GatewayPage /> : <SettingsPage />}
                  </ErrorBoundary>
                </Suspense>
              </div>
            </PageContent>
          </PageBody>
        </PageLayout>
      </div>
    </div>
  )
}

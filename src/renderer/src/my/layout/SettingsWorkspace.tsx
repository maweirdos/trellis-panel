import '@workspace/styles/preferences.css'
import { useLayoutEffect, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { modelSettingsOwner } from '@/conversation-workbench/model-settings-navigation'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { projectRootKey } from '@/my/navigation'
import { getSettingsDestination } from '@/my/settings-catalog'
import { useMy } from '@/my/store'
import { Button } from '@/my/ui'
import { useApp } from '@/store'
import { LazyStage } from '@workspace/controls/PageLoading'
import { ContextSidebarPane } from './ContextRegion'
import { PageBody, PageContent, PageLayout } from './PageLayout'
import { SettingsNavigation } from './SettingsNavigation'
import { GatewayPage, ModelsPage, SettingsPage } from './page-registry'

export type SettingsRoutePage = 'settings' | 'models' | 'gateway'

/** 统一设置工作区：在主工作区内部承接标准左栏导航与右侧居中设置画布，覆盖 settings / models / gateway。 */
export function SettingsWorkspace({ activePage }: { activePage: SettingsRoutePage }): JSX.Element {
  const settingsView = useMy((state) => state.settingsView)
  const root = useApp((state) => projectRootKey(state.snapshot?.meta.root))
  const modelSettingsReturn = useApp((state) => state.modelSettingsReturn)
  const returnToChatFromModelSettings = useApp((state) => state.returnToChatFromModelSettings)
  const refreshSettings = useApp((state) => state.refreshSettings)
  const [returnBusy, setReturnBusy] = useState(false)
  const returnPending = useRef(false)
  const [returnFailure, setReturnFailure] = useState<string | null>(null)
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
                <header
                  className="settings-page-heading"
                  {...(activePage === 'models'
                    ? guideAnchorProps(GUIDE_ANCHORS.settingsModels)
                    : activePage === 'gateway'
                      ? guideAnchorProps(GUIDE_ANCHORS.settingsGateway)
                      : activePage === 'settings' && settingsView === 'usage'
                        ? guideAnchorProps(GUIDE_ANCHORS.settingsUsage)
                        : {})}
                >
                  <span className="settings-page-icon" aria-hidden="true">
                    <Icon size={18} strokeWidth={1.7} />
                  </span>
                  <div className="settings-page-copy">
                    <h1 className="my-text-balance">{destination.title}</h1>
                    {(activePage === 'models' && modelSettingsReturn ? '保存供应商后，添加或获取模型并启用，再回到对话发送。' : destination.description) && (
                      <p>{activePage === 'models' && modelSettingsReturn
                        ? '保存供应商后，添加或获取模型并启用，再回到对话发送。'
                        : destination.description}</p>
                    )}
                  </div>
                  {activePage === 'settings' && settingsView === 'preferences' && (
                    <Button
                      className="settings-page-action"
                      variant="outline"
                      disabled={!hasIpc || !api.onboarding}
                      onClick={() => window.dispatchEvent(new Event('crux-open-onboarding'))}
                      {...guideAnchorProps(GUIDE_ANCHORS.settingsOnboardingBtn)}
                    >
                      打开设置向导
                    </Button>
                  )}
                  {activePage === 'models' && modelSettingsReturn !== null && (
                    <div className="settings-page-action flex flex-col items-end gap-1">
                      <Button
                        variant="outline"
                        disabled={returnBusy}
                        onClick={() => {
                          if (returnPending.current) return
                          returnPending.current = true
                          setReturnBusy(true)
                          setReturnFailure(null)
                          refreshSettings()
                            .then(() => returnToChatFromModelSettings(modelSettingsOwner(modelSettingsReturn.privateCodeChat), modelSettingsReturn.id))
                            .then((returned) => {
                              if (!returned) setReturnFailure('未能回到原会话，请从会话列表重新打开。')
                            })
                            .catch(() => setReturnFailure('未能核对模型配置，请稍后再试。'))
                            .finally(() => { returnPending.current = false; setReturnBusy(false) })
                        }}
                      >
                        {returnBusy ? '正在核对模型配置…' : '回到刚才那句话'}
                      </Button>
                      {returnFailure && <p role="alert" className="text-my-xs text-my-danger-text">{returnFailure}</p>}
                    </div>
                  )}
                </header>
                <LazyStage variant="subview" layout="flow" animateOnlyAfterLoad>
                  <ErrorBoundary key={contentBoundaryKey}>
                    {activePage === 'models' ? <ModelsPage /> : activePage === 'gateway' ? <GatewayPage /> : <SettingsPage />}
                  </ErrorBoundary>
                </LazyStage>
              </div>
            </PageContent>
          </PageBody>
        </PageLayout>
      </div>
    </div>
  )
}

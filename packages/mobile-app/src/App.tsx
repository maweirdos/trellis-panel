import {
  AlertCircle,
  CheckSquare,
  MessageSquare,
  RefreshCw,
  ShieldAlert,
  WifiOff,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { isDarkTheme, themeColorScheme } from '@shared/theme'
import { InteractionScope } from '@workspace/controls/interaction-scope'
import { MOTION_PAGE_MS, usePresence } from '@workspace/controls/presence'
import { Button, DisclosureGrid, LazyStage, useRetainedValue } from '@workspace/controls/ui'
import { dispatchEscKey } from '@workspace/esc-layer'
import { BottomSheet } from './components/BottomSheet'
import { DiffSheet } from './components/DiffSheet'
import { HostSwitcherSheet } from './components/HostSwitcherSheet'
import { MobileToasts } from './components/MobileToasts'
import { SettingsSheet } from './components/SettingsSheet'
import {
  consumeLocationPairingHash,
  installViewportKeyboardBridge,
  parsePairingInput,
  subscribeAppLifecycle,
  syncSystemChrome,
} from './native/bridge'
import { useMobileStore, type MobileTab } from './store/mobileStore'
import { ApprovalsView } from './views/ApprovalsView'
import { PairHostView } from './views/PairHostView'
import { SessionsView } from './views/SessionsView'
import { TasksView } from './views/TasksView'
import { ThreadView } from './views/ThreadView'

const TABS = [
  { id: 'sessions', title: '对话', icon: MessageSquare, view: SessionsView },
  { id: 'approvals', title: '审批', icon: ShieldAlert, view: ApprovalsView },
  { id: 'tasks', title: '任务', icon: CheckSquare, view: TasksView },
] as const satisfies readonly { id: MobileTab; title: string; icon: typeof MessageSquare; view: () => JSX.Element }[]

// Keep the lower page opaque while the higher one fades. Reversals reuse the same DOM and opacity.
function TabPage({ active, children }: { active: boolean; children: ReactNode }): JSX.Element | null {
  const { mounted } = usePresence(active, MOTION_PAGE_MS)
  const pageRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const page = pageRef.current
    if (!page) return
    page.inert = !active
    if (!page.dataset.ready) {
      if (page.previousElementSibling) void page.getBoundingClientRect()
      page.dataset.ready = 'true'
    }
  }, [active, mounted])

  if (!mounted) return null
  return (
    <div ref={pageRef} className="mobile-tab-page" aria-hidden={!active || undefined}>
      <InteractionScope active={active}>{children}</InteractionScope>
    </div>
  )
}

export function App(): JSX.Element {
  const hydrated = useMobileStore((s) => s.hydrated)
  const activeHost = useMobileStore((s) => s.activeHost())
  const theme = useMobileStore((s) => s.resolvedTheme())
  const density = useMobileStore((s) => s.resolvedDensity())
  const tab = useMobileStore((s) => s.tab)
  const activeThreadId = useMobileStore((s) => s.activeThreadId)
  const composingNewThread = useMobileStore((s) => s.composingNewThread)
  const wsState = useMobileStore((s) => s.wsState)
  const networkOnline = useMobileStore((s) => s.networkOnline)
  const revokedReason = useMobileStore((s) => s.revokedReason)
  const totalPendingApprovals = useMobileStore((s) => s.totalPendingApprovals)
  const pairSheetOpen = useMobileStore((s) => s.pairSheetOpen)
  const diffSheetRunId = useMobileStore((s) => s.diffSheetRunId)

  const hydrate = useMobileStore((s) => s.hydrate)
  const setTab = useMobileStore((s) => s.setTab)
  const setPairSheetOpen = useMobileStore((s) => s.setPairSheetOpen)
  const setDiffSheetRunId = useMobileStore((s) => s.setDiffSheetRunId)
  const startPairing = useMobileStore((s) => s.startPairing)
  const handleForegroundResume = useMobileStore((s) => s.handleForegroundResume)
  const handleNetworkChange = useMobileStore((s) => s.handleNetworkChange)
  const reconnectNow = useMobileStore((s) => s.reconnectNow)
  const pushToast = useMobileStore((s) => s.pushToast)

  const [keyboardOpen, setKeyboardOpen] = useState(false)

  // Apply Crux theme tokens + dark class + native StatusBar / theme-color
  useLayoutEffect(() => {
    const html = document.documentElement
    html.dataset.myTheme = theme
    html.dataset.myFontSize = density
    html.classList.toggle('dark', isDarkTheme(theme))
    html.style.colorScheme = themeColorScheme(theme)
    const raf = window.requestAnimationFrame(() => syncSystemChrome(theme))
    return () => window.cancelAnimationFrame(raf)
  }, [theme, density])

  // Boot hydration + deep-link / #pair auto-pairing + keyboard & lifecycle bridges
  useEffect(() => {
    const handlePairingUrl = (rawUrl: string): void => {
      const parsed = parsePairingInput(rawUrl)
      if (!parsed) return
      const urls =
        parsed.candidateUrls.length > 0
          ? parsed.candidateUrls
          : window.location.origin.startsWith('http')
            ? [window.location.origin]
            : []
      if (urls.length === 0) return
      void startPairing({
        urls,
        code: parsed.code,
        hostFingerprint: parsed.hostFingerprint,
      }).catch((err) => {
        pushToast('error', err instanceof Error ? err.message : '自动配对失败，请重试')
      })
    }

    void hydrate().then(() => {
      const initialHashPair = consumeLocationPairingHash()
      if (initialHashPair) {
        const urls =
          initialHashPair.candidateUrls.length > 0
            ? initialHashPair.candidateUrls
            : window.location.origin.startsWith('http')
              ? [window.location.origin]
              : []
        if (urls.length > 0) {
          void startPairing({
            urls,
            code: initialHashPair.code,
            hostFingerprint: initialHashPair.hostFingerprint,
          }).catch((err) => {
            pushToast('error', err instanceof Error ? err.message : '扫码配对失败，请重试')
          })
        }
      }
    })

    const disposeKb = installViewportKeyboardBridge((open) => setKeyboardOpen(open))
    const disposeLifecycle = subscribeAppLifecycle({
      onResume: () => handleForegroundResume(),
      onOnline: () => handleNetworkChange(true),
      onOffline: () => handleNetworkChange(false),
      onDeepLink: (url) => {
        // Scrub hash if deep link came from current window hashchange
        if (window.location.hash.startsWith('#pair')) {
          consumeLocationPairingHash()
        }
        handlePairingUrl(url)
      },
    })

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.isComposing) {
        if (dispatchEscKey()) {
          event.preventDefault()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)

    return () => {
      disposeKb()
      disposeLifecycle()
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [hydrate, startPairing, handleForegroundResume, handleNetworkChange, pushToast])

  const inThreadView = Boolean(activeHost && (activeThreadId || composingNewThread))
  const showBanner = Boolean(
    activeHost && (!networkOnline || wsState === 'reconnecting' || wsState === 'revoked'),
  )

  const banner = useRetainedValue(showBanner ? { wsState, networkOnline, revokedReason } : null)
  const surface = !activeHost ? 'pair' : inThreadView ? 'thread' : 'tabs'

  return (
    <div
      className="my-root mobile-app-shell"
      data-my-theme={theme}
      data-my-font-size={density}
    >
      <DisclosureGrid open={showBanner} className="flex-none">
        {banner && (
          <div
            className="mobile-conn-banner"
            data-tone={banner.wsState === 'revoked' ? 'danger' : 'warning'}
            role="status"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {!banner.networkOnline ? (
                <WifiOff size={14} className="shrink-0" aria-hidden="true" />
              ) : (
                <AlertCircle size={14} className="shrink-0" aria-hidden="true" />
              )}
              <span className="truncate">
                {banner.wsState === 'revoked'
                  ? banner.revokedReason || '设备授权已撤销'
                  : !banner.networkOnline ? '设备已离线' : '正在重连桌面工作台…'}
              </span>
            </div>
            {banner.wsState === 'revoked' ? (
              <Button variant="outline" size="sm" onClick={() => setPairSheetOpen(true)}>
                重新配对
              </Button>
            ) : (
              <Button variant="ghost" size="sm" onClick={reconnectNow}>
                <RefreshCw size={13} aria-hidden="true" />
                <span>重试</span>
              </Button>
            )}
          </div>
        )}
      </DisclosureGrid>

      <LazyStage loading={!hydrated} variant="page" revealKey={surface}>
        <main className="mobile-main">
          {activeHost ? (
            <>
              <div key={activeHost.hostId} className="mobile-tab-stack" hidden={inThreadView}>
                <InteractionScope active={!inThreadView}>
                  {TABS.map(({ id, view: View }) => (
                    <TabPage key={id} active={tab === id}>
                      <View />
                    </TabPage>
                  ))}
                </InteractionScope>
              </div>
              {inThreadView && <ThreadView keyboardOpen={keyboardOpen} />}
            </>
          ) : (
            <PairHostView />
          )}
        </main>

        {surface === 'tabs' && (
          <nav className="mobile-tabbar" data-tab={tab} aria-label="主导航">
            {TABS.map(({ id, title, icon: Icon }) => (
              <button
                key={id}
                type="button"
                className="mobile-tab-btn"
                aria-current={tab === id ? 'page' : undefined}
                onClick={() => setTab(id)}
              >
                <span className="mobile-tab-icon-wrap">
                  <Icon size={20} aria-hidden="true" />
                  {id === 'approvals' && totalPendingApprovals > 0 && (
                    <span className="mobile-tab-badge">
                      {totalPendingApprovals > 99 ? '99+' : totalPendingApprovals}
                    </span>
                  )}
                </span>
                <span>{title}</span>
              </button>
            ))}
          </nav>
        )}
      </LazyStage>

      {/* Shared Opaque Bottom Sheets */}
      <HostSwitcherSheet />
      <SettingsSheet />

      <BottomSheet
        open={pairSheetOpen}
        onClose={() => setPairSheetOpen(false)}
        title="添加桌面主机"
      >
        <PairHostView embedded />
      </BottomSheet>

      <DiffSheet
        open={Boolean(diffSheetRunId)}
        host={activeHost}
        threadId={activeThreadId}
        runId={diffSheetRunId}
        onClose={() => setDiffSheetRunId(null)}
      />

      <MobileToasts />
    </div>
  )
}

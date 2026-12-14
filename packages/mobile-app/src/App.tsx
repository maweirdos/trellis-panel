import { useEffect, useState, type JSX } from 'react'
import {
  AlertCircle,
  CheckSquare,
  MessageSquare,
  RefreshCw,
  ShieldAlert,
  WifiOff,
  X,
} from 'lucide-react'
import { isDarkTheme, themeColorScheme } from '@shared/theme'
import { dispatchEscKey } from '@workspace/esc-layer'
import { Button } from '@workspace/controls/ui'
import { BottomSheet } from './components/BottomSheet'
import { DiffSheet } from './components/DiffSheet'
import { HostSwitcherSheet } from './components/HostSwitcherSheet'
import { SettingsSheet } from './components/SettingsSheet'
import { ApprovalsView } from './views/ApprovalsView'
import { PairHostView } from './views/PairHostView'
import { SessionsView } from './views/SessionsView'
import { TasksView } from './views/TasksView'
import { ThreadView } from './views/ThreadView'
import { useMobileStore, type MobileTab } from './store/mobileStore'
import {
  consumeLocationPairingHash,
  installViewportKeyboardBridge,
  parsePairingInput,
  subscribeAppLifecycle,
  syncSystemChrome,
} from './native/bridge'

export function App(): JSX.Element {
  const hydrated = useMobileStore((s) => s.hydrated)
  const hosts = useMobileStore((s) => s.hosts)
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
  const toasts = useMobileStore((s) => s.toasts)

  const hydrate = useMobileStore((s) => s.hydrate)
  const setTab = useMobileStore((s) => s.setTab)
  const setPairSheetOpen = useMobileStore((s) => s.setPairSheetOpen)
  const setDiffSheetRunId = useMobileStore((s) => s.setDiffSheetRunId)
  const startPairing = useMobileStore((s) => s.startPairing)
  const handleForegroundResume = useMobileStore((s) => s.handleForegroundResume)
  const handleNetworkChange = useMobileStore((s) => s.handleNetworkChange)
  const reconnectNow = useMobileStore((s) => s.reconnectNow)
  const pushToast = useMobileStore((s) => s.pushToast)
  const dismissToast = useMobileStore((s) => s.dismissToast)

  const [keyboardOpen, setKeyboardOpen] = useState(false)

  // Apply Crux theme tokens + dark class + native StatusBar / theme-color
  useEffect(() => {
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

  const handleTabClick = (next: MobileTab): void => {
    setTab(next)
  }

  return (
    <div
      className="my-root mobile-app-shell"
      data-my-theme={theme}
      data-my-font-size={density}
    >
      {/* Non-blocking connection / revoked status banner */}
      {showBanner && (
        <div
          className="mobile-conn-banner"
          data-tone={wsState === 'revoked' ? 'danger' : 'warning'}
          role="status"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {!networkOnline ? (
              <WifiOff size={14} className="shrink-0" aria-hidden="true" />
            ) : (
              <AlertCircle size={14} className="shrink-0" aria-hidden="true" />
            )}
            <span className="truncate">
              {wsState === 'revoked'
                ? revokedReason || '此设备授权已被桌面端撤销，请重新扫码配对'
                : !networkOnline
                  ? '当前设备已离线，恢复网络后将自动重连'
                  : '正在重连桌面工作台…'}
            </span>
          </div>
          {wsState === 'revoked' ? (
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

      {/* Main Viewport */}
      <main className="mobile-main">
        {!hydrated ? (
          <div className="flex flex-1 items-center justify-center text-my-sm text-my-tertiary">
            正在初始化 Crux Mobile…
          </div>
        ) : hosts.length === 0 ? (
          <PairHostView />
        ) : inThreadView ? (
          <ThreadView keyboardOpen={keyboardOpen} />
        ) : tab === 'sessions' ? (
          <SessionsView />
        ) : tab === 'approvals' ? (
          <ApprovalsView />
        ) : (
          <TasksView />
        )}
      </main>

      {/* Bottom 3-Tab Navigation Bar (hidden inside focused ThreadView or Pairing) */}
      {hydrated && hosts.length > 0 && !inThreadView && (
        <nav className="mobile-tabbar" aria-label="主导航">
          <button
            type="button"
            className="mobile-tab-btn"
            aria-current={tab === 'sessions' ? 'page' : undefined}
            onClick={() => handleTabClick('sessions')}
          >
            <span className="mobile-tab-icon-wrap">
              <MessageSquare size={20} aria-hidden="true" />
            </span>
            <span>对话</span>
          </button>

          <button
            type="button"
            className="mobile-tab-btn"
            aria-current={tab === 'approvals' ? 'page' : undefined}
            onClick={() => handleTabClick('approvals')}
          >
            <span className="mobile-tab-icon-wrap">
              <ShieldAlert size={20} aria-hidden="true" />
              {totalPendingApprovals > 0 && (
                <span className="mobile-tab-badge">
                  {totalPendingApprovals > 99 ? '99+' : totalPendingApprovals}
                </span>
              )}
            </span>
            <span>审批</span>
          </button>

          <button
            type="button"
            className="mobile-tab-btn"
            aria-current={tab === 'tasks' ? 'page' : undefined}
            onClick={() => handleTabClick('tasks')}
          >
            <span className="mobile-tab-icon-wrap">
              <CheckSquare size={20} aria-hidden="true" />
            </span>
            <span>任务</span>
          </button>
        </nav>
      )}

      {/* Shared Opaque Bottom Sheets */}
      <HostSwitcherSheet />
      <SettingsSheet />

      <BottomSheet
        open={pairSheetOpen}
        onClose={() => setPairSheetOpen(false)}
        title="添加桌面主机"
        subtitle="扫码或粘贴桌面配对链接即可接入多台开发机"
      >
        <PairHostView embedded onPaired={() => setPairSheetOpen(false)} />
      </BottomSheet>

      <DiffSheet
        open={Boolean(diffSheetRunId)}
        host={activeHost}
        threadId={activeThreadId}
        runId={diffSheetRunId}
        onClose={() => setDiffSheetRunId(null)}
      />

      {/* Toast Notifications */}
      {toasts.length > 0 && (
        <div className="mobile-toast-host" aria-live="polite">
          {toasts.map((toast) => (
            <div key={toast.id} className="mobile-toast-card">
              <span className="min-w-0 flex-1">{toast.text}</span>
              <button
                type="button"
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-my-base text-my-tertiary"
                aria-label="关闭提示"
                onClick={() => dismissToast(toast.id)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

import './my/my.css'
import './styles.css'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { isDarkTheme, resolveThemePreference, themeColorScheme } from '@shared/theme'
import { installOverlayScrollbars } from '@workspace/overlay-scrollbar'
import { installTitleTooltips } from '@workspace/title-tooltip'
import { ErrorBoundary } from './components/ErrorBoundary'
import { BootstrapGate } from './daemon/BootstrapGate'
import { readWindowTheme } from './my/appearance'
import { installScrollEdgeFades } from './my/scroll-edge-fade'

installOverlayScrollbars()
installTitleTooltips()
installScrollEdgeFades()

const rootEl = document.getElementById('root')
if (!rootEl) throw new Error('#root not found')
let appModulePromise: Promise<typeof import('./App')> | undefined
const loadApp = (): Promise<typeof import('./App')> => (appModulePromise ??= import('./App'))
// 仅预热轻量外壳 App.tsx；严禁在冷启动无条件预加载 Chat / ConversationWorkbench / Tiptap 巨包，
// 对话等重型页面交由侧栏悬停 preloadPage 或真实导航按需加载。
const preloadApp = (): void => {
  void loadApp().catch(() => undefined)
}
const App = React.lazy(loadApp)
const TrayMenu = React.lazy(() => import('./tray/TrayMenu'))
const DaemonQuitDialog = React.lazy(() => import('./daemon/QuitDialog').then(m => ({ default: m.DaemonQuitDialog })))
const DaemonLifecycleDialog = React.lazy(() => import('./daemon/LifecycleDialog').then(m => ({ default: m.DaemonLifecycleDialog })))
const mode = new URLSearchParams(window.location.search).get('mode')
const auxiliary = mode === 'doc' || mode === 'capsule' || mode === 'quicktodo'
if (auxiliary) {
  const effectiveTheme = resolveThemePreference(readWindowTheme(), window.matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.myTheme = effectiveTheme
  document.documentElement.classList.toggle('dark', isDarkTheme(effectiveTheme))
  document.documentElement.style.colorScheme = themeColorScheme(effectiveTheme)
}

function WindowRoot(): JSX.Element {
  if (mode === 'tray') {
    return <React.Suspense fallback={null}><TrayMenu /></React.Suspense>
  }
  if (mode === 'daemon-lifecycle' || mode === 'daemon-quit') {
    return <React.Suspense fallback={null}>
      {mode === 'daemon-lifecycle' ? <DaemonLifecycleDialog /> : <DaemonQuitDialog />}
    </React.Suspense>
  }
  if (auxiliary) return <ErrorBoundary compact><React.Suspense fallback={null}><App /></React.Suspense></ErrorBoundary>
  return <BootstrapGate preloadApp={preloadApp}><App /></BootstrapGate>
}

createRoot(rootEl).render(<React.StrictMode><WindowRoot /></React.StrictMode>)

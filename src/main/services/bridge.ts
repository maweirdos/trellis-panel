import { profileRoot } from '../platform/storage-paths'
import { app, BrowserWindow } from 'electron'
import { errorText } from '../../shared/errors'
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync, watch, type FSWatcher } from 'fs'
import { join } from 'path'
import { appCliPowerShell, appCliScript } from './access/app-cli'
import { accessEndpointPath } from './access/endpoint'
import { broadcastHostEvent, installHostEventSink, installWindowBroadcaster } from './host-event-sink'

export { installHostEventSink }

/**
 * AI-tool bridge: lets editor hooks talk to the panel.
 *
 * Three channels:
 *  1. Deep link  crux://open-task?dir=... | notify?text=... | task-event?path=...
 *  2. crux-cli.cmd shim on PATH (writes deep links / spawns them)
 *  3. crux config.yaml hooks calling `crux-cli task-event`
 * A bridge inbox folder also accepts JSON events for tools that prefer files.
 */

export interface BridgeHandlers {
  onTaskEvent: (taskDir: string | null, text: string | undefined, source: string) => void
  onNotify: (text: string) => void
  onOpenTask: (taskDir: string) => void
}

let inboxWatcher: FSWatcher | null = null
const inboxDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
const INBOX_SETTLE_MS = 250
const MAX_PENDING_INBOX_FILES = 256

export function bridgeDir(): string {
  return join(profileRoot(app), 'bridge')
}

export function inboxDir(): string {
  return join(bridgeDir(), 'inbox')
}

export function startInbox(handlers: BridgeHandlers): void {
  stopInbox()
  const dir = inboxDir()
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    return
  }
  const processFile = (file: string): void => {
    if (!file.endsWith('.json')) return
    try {
      const evt = JSON.parse(readFileSync(file, 'utf-8'))
      dispatch(evt?.type, evt, handlers)
    } catch {
      // malformed event — drop it
    }
    try {
      unlinkSync(file)
    } catch {
      // best effort
    }
  }
  const scheduleFile = (file: string): void => {
    if (!file.endsWith('.json')) return
    const existing = inboxDebounceTimers.get(file)
    if (existing) clearTimeout(existing)
    else if (inboxDebounceTimers.size >= MAX_PENDING_INBOX_FILES) return
    const timer = setTimeout(() => {
      inboxDebounceTimers.delete(file)
      if (!existsSync(file)) return
      processFile(file)
    }, INBOX_SETTLE_MS)
    timer.unref()
    inboxDebounceTimers.set(file, timer)
  }
  const drainDirectory = (): void => {
    try {
      for (const f of readdirSync(dir)) scheduleFile(join(dir, f))
    } catch {
      // ignore
    }
  }
  // drain leftovers first
  try {
    for (const f of readdirSync(dir)) processFile(join(dir, f))
  } catch {
    // ignore
  }
  try {
    inboxWatcher = watch(dir, { persistent: false }, (_eventType, rawFilename) => {
      if (!rawFilename) {
        drainDirectory()
        return
      }
      if (!rawFilename.endsWith('.json')) return
      scheduleFile(join(dir, rawFilename))
    })
    inboxWatcher.on('error', () => {
      stopInbox()
    })
  } catch {
    inboxWatcher = null
  }
}

export function stopInbox(): void {
  for (const timer of inboxDebounceTimers.values()) clearTimeout(timer)
  inboxDebounceTimers.clear()
  if (inboxWatcher) {
    try {
      inboxWatcher.close()
    } catch {
      // ignore
    }
    inboxWatcher = null
  }
}

function dispatch(type: unknown, rawEvt: unknown, handlers: BridgeHandlers): void {
  const evt = typeof rawEvt === 'object' && rawEvt !== null ? (rawEvt as Record<string, unknown>) : {}
  const text = typeof evt.text === 'string' ? evt.text : undefined
  const taskDir = typeof evt.taskDir === 'string' ? evt.taskDir : typeof evt.dir === 'string' ? evt.dir : null
  switch (type) {
    case 'task-event':
    case 'task-update':
      handlers.onTaskEvent(taskDir, text, String(evt.source ?? 'hook'))
      break
    case 'notify':
      handlers.onNotify(text ?? '收到桥接消息')
      break
    case 'open-task':
      if (taskDir) handlers.onOpenTask(taskDir)
      break
    default:
      handlers.onNotify(text ?? '收到未知桥接事件')
  }
}

/** Parse a crux:// URL from argv (Windows passes it as argv[1] on second instance). */
export function parseDeepLink(argv: string[]): { type: string; params: URLSearchParams } | null {
  for (const a of argv) {
    if (a.startsWith('crux://')) {
      try {
        // For non-special schemes `new URL` puts "open-task" (the part after //)
        // into hostname; some forms land in pathname instead — accept both.
        const url = new URL(a)
        const type = (url.hostname || url.pathname.replace(/^\//, '')).replace(/\/$/, '')
        return { type, params: url.searchParams }
      } catch {
        return null
      }
    }
  }
  return null
}

export function handleDeepLink(
  link: { type: string; params: URLSearchParams } | null,
  handlers: BridgeHandlers,
  bridgeToken: string
): void {
  if (!link) return
  const { type, params } = link
  // every deep link must carry the per-install bridge token
  if (params.get('t') !== bridgeToken) {
    handlers.onNotify('桥接请求被拒绝：令牌不匹配（请重新安装 crux-cli 命令）')
    return
  }
  if (type === 'open-task' || type === 'task-event') {
    const dir = params.get('dir') ?? params.get('path') ?? ''
    const taskDir = dir.replace(/task\.json$/, '').replace(/[\\/]+$/, '')
    if (type === 'open-task') handlers.onOpenTask(taskDir)
    else handlers.onTaskEvent(taskDir, params.get('text') ?? undefined, 'deeplink')
  } else if (type === 'notify') {
    handlers.onNotify(params.get('text') ?? '收到通知')
  }
}

export function installCruxCli(token: string): { ok: boolean; error?: string; path?: string } {
  const npmDir = join(app.getPath('appData'), 'npm')
  try {
    mkdirSync(npmDir, { recursive: true })
    const client = join(bridgeDir(), 'crux-cli-app.cjs')
    mkdirSync(bridgeDir(), { recursive: true })
    writeFileSync(client, appCliScript(), 'utf-8')
    // An ASCII PowerShell shim preserves Unicode installation/userData paths.
    writeFileSync(join(npmDir, 'crux-cli-app.ps1'), appCliPowerShell(process.execPath, client, accessEndpointPath()), 'ascii')
    const urls = {
      notify: `crux://notify?text=%MSG%&t=${token}`,
      open: `crux://open-task?dir=%DIR%&t=${token}`,
      openEmpty: `crux://open-task?t=${token}`,
      taskEvent: `crux://task-event?path=%P%&t=${token}`
    }
    // NOTE: no parenthesized blocks — %VAR% set inside a block would expand
    // at parse time (classic batch pitfall). goto-flow keeps expansion correct.
    const cmd = `@echo off
rem crux bridge CLI (project hooks -> crux)
rem NOTE: keep this file ASCII-only; cmd.exe parses it in the OEM codepage.
:try_app
if /i not "%~1"=="app" goto :try_notify
"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0crux-cli-app.ps1" %*
exit /b %errorlevel%
:try_notify
if /i not "%~1"=="notify" goto :try_open
if "%~2"=="" goto :usage
set "MSG=%~2"
if not "%~3"=="" set "MSG=%MSG% %~3"
if "%MSG%"=="" goto :usage
set "MSG=%MSG: =+%"
start "" "${urls.notify}"
exit /b 0
:try_open
if /i not "%~1"=="open" goto :try_task_event
if "%~2"=="" goto :open_empty
set "DIR=%~2"
start "" "${urls.open}"
exit /b 0
:open_empty
start "" "${urls.openEmpty}"
exit /b 0
:try_task_event
if /i not "%~1"=="task-event" goto :usage
if not defined TASK_JSON_PATH exit /b 0
set "P=%TASK_JSON_PATH%"
start "" "${urls.taskEvent}"
exit /b 0
:usage
echo Usage: crux-cli app list^|status^|start^|stop^|restart^|logs [appId] --project root
echo        crux-cli notify "message" ^| crux-cli open [taskDir] ^| crux-cli task-event
exit /b 1
`
    const p = join(npmDir, 'crux-cli.cmd')
    writeFileSync(p, cmd, 'utf-8')
    return { ok: true, path: p }
  } catch (e) {
    return { ok: false, error: errorText(e, '写入失败') }
  }
}

const AUXILIARY_SKIP_CHANNELS = new Set([
  'snapshot:updated',
  'acp:output',
  'acp:state',
  'workflow:output',
  'workflow:done',
  'observation:events',
  'material:updated',
  'crux:workspace-changed'
])

function shouldSkipWindowBroadcast(w: BrowserWindow, channel: string): boolean {
  const url = w.webContents.getURL()
  if (!url || url === 'about:blank' || url.startsWith('data:')) return true
  if (url.includes('mode=tray')) return true
  if (!AUXILIARY_SKIP_CHANNELS.has(channel)) return false
  // 隐藏或非对话辅助窗（速记、文档小窗、生命周期弹窗）不需要接收高频流式与全量项目快照
  if (url.includes('mode=quicktodo') || url.includes('mode=daemon-')) return true
  if (url.includes('mode=doc') && channel !== 'snapshot:updated' && channel !== 'document:changed') return true
  return false
}

installWindowBroadcaster((channel, payload) => {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && !shouldSkipWindowBroadcast(w, channel)) w.webContents.send(channel, payload)
  }
})

export function broadcastToWindows(channel: string, payload: unknown): void {
  broadcastHostEvent(channel, payload)
}

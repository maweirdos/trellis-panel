import type { IpcMainInvokeEvent } from 'electron'
import {
  getResourceMonitorSnapshot,
  reclaimResourceMonitorMemory,
  setResourceMonitorPaused,
  setResourceMonitorPublisher,
  subscribeResourceMonitor,
  terminateOwnedAgentProcess,
  unsubscribeResourceMonitor
} from '@main/services/resource-monitor/collector'
import { triggerAgentProcessPrioritySync } from '@main/services/resource-monitor/process-priority'
import {
  readResourceMonitorSettingsState,
  resetResourceMonitorSettings,
  updateResourceMonitorSettings
} from '@main/services/resource-monitor/settings-store'
import { ipcEvent, ipcInvoke } from '@shared/ipc-channels'
import { ipcFail, IpcErrorCode } from '@shared/ipc-errors'
import {
  resourceMonitorSettingsPatchSchema,
  resourceMonitorSubscribeOptionsSchema,
  resourceMonitorTerminateSchema,
  resourceMonitorWindowMinutesSchema,
  type ResourceMonitorSettingsState,
  type ResourceMonitorSnapshot
} from '@shared/resource-monitor'
import type { WindowDeps } from './deps'
import { handle } from './registry'

function isMainFrame(deps: WindowDeps, event: IpcMainInvokeEvent): boolean {
  const main = deps.getMain()
  return Boolean(
    main &&
    !main.isDestroyed() &&
    !event.sender.isDestroyed() &&
    main.webContents.id === event.sender.id &&
    event.senderFrame === main.webContents.mainFrame
  )
}

function sendToMain<T>(deps: WindowDeps, channel: string, payload: T): void {
  const main = deps.getMain()
  if (!main || main.isDestroyed() || main.webContents.isDestroyed()) return
  try {
    main.webContents.send(channel, payload)
  } catch {
    // Window may close mid-send.
  }
}

function emitSettings(deps: WindowDeps, state: ResourceMonitorSettingsState): void {
  sendToMain(deps, ipcEvent.resourceMonitorSettingsChanged, state)
}

export function registerResourceMonitorIpc(deps: WindowDeps): void {
  setResourceMonitorPublisher((wc, snapshot: ResourceMonitorSnapshot) => {
    if (wc.isDestroyed()) return
    try {
      wc.send(ipcEvent.resourceMonitorSample, snapshot)
    } catch {
      // Ignore closed webContents race.
    }
  })

  handle(ipcInvoke.resourceMonitor.getSettings, (event) => {
    if (!isMainFrame(deps, event)) {
      throw new Error('资源监控设置仅允许桌面主窗口访问。')
    }
    return readResourceMonitorSettingsState()
  })

  handle(ipcInvoke.resourceMonitor.updateSettings, (event, raw: unknown) => {
    if (!isMainFrame(deps, event)) {
      return ipcFail(IpcErrorCode.Denied, '资源监控设置仅允许桌面主窗口修改。')
    }
    const parsed = resourceMonitorSettingsPatchSchema.safeParse(raw)
    if (!parsed.success) {
      return ipcFail(IpcErrorCode.InvalidArg, '资源监控配置参数无效。')
    }
    try {
      const state = updateResourceMonitorSettings(parsed.data)
      triggerAgentProcessPrioritySync()
      emitSettings(deps, state)
      return { ok: true as const, state }
    } catch (error) {
      return ipcFail(IpcErrorCode.Io, error instanceof Error ? error.message : '保存资源监控设置失败。')
    }
  })

  handle(ipcInvoke.resourceMonitor.resetSettings, (event) => {
    if (!isMainFrame(deps, event)) {
      return ipcFail(IpcErrorCode.Denied, '资源监控设置仅允许桌面主窗口修改。')
    }
    try {
      const state = resetResourceMonitorSettings()
      triggerAgentProcessPrioritySync()
      emitSettings(deps, state)
      return { ok: true as const, state }
    } catch (error) {
      return ipcFail(IpcErrorCode.Io, error instanceof Error ? error.message : '重置资源监控设置失败。')
    }
  })

  handle(ipcInvoke.resourceMonitor.getSnapshot, (event, rawWindowMinutes: unknown) => {
    if (!isMainFrame(deps, event)) {
      throw new Error('资源监控仅允许桌面主窗口读取。')
    }
    const parsed = rawWindowMinutes === undefined
      ? { success: true as const, data: undefined }
      : resourceMonitorWindowMinutesSchema.safeParse(rawWindowMinutes)
    return getResourceMonitorSnapshot(parsed.success ? parsed.data : undefined)
  })

  handle(ipcInvoke.resourceMonitor.subscribe, (event, rawOptions: unknown) => {
    if (!isMainFrame(deps, event)) {
      return { ok: true as const }
    }
    const parsed = rawOptions === undefined
      ? { success: true as const, data: undefined }
      : resourceMonitorSubscribeOptionsSchema.safeParse(rawOptions)
    subscribeResourceMonitor(event.sender, parsed.success ? parsed.data : undefined)
    return { ok: true as const }
  })

  handle(ipcInvoke.resourceMonitor.unsubscribe, (event) => {
    if (!isMainFrame(deps, event)) {
      return { ok: true as const }
    }
    unsubscribeResourceMonitor(event.sender)
    return { ok: true as const }
  })

  handle(ipcInvoke.resourceMonitor.setPaused, (event, rawPaused: unknown) => {
    if (!isMainFrame(deps, event)) {
      return { ok: true as const, paused: false }
    }
    const nextPaused = setResourceMonitorPaused(Boolean(rawPaused))
    return { ok: true as const, paused: nextPaused }
  })

  handle(ipcInvoke.resourceMonitor.reclaimMemory, async (event) => {
    if (!isMainFrame(deps, event)) {
      return { ok: false, clearedCache: false, freedHintBytes: 0, beforeAppMemoryBytes: 0, afterAppMemoryBytes: 0 }
    }
    return reclaimResourceMonitorMemory()
  })

  handle(ipcInvoke.resourceMonitor.terminateProcess, (event, rawInput: unknown) => {
    if (!isMainFrame(deps, event)) {
      return ipcFail(IpcErrorCode.Denied, '终止 Agent 进程仅允许桌面主窗口发起。')
    }
    const parsed = resourceMonitorTerminateSchema.safeParse(rawInput)
    if (!parsed.success) {
      return ipcFail(IpcErrorCode.InvalidArg, '终止进程请求参数无效。')
    }
    return terminateOwnedAgentProcess(parsed.data)
  })
}

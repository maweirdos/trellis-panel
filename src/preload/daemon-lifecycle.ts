import { contextBridge, ipcRenderer } from 'electron'
import type { DaemonLifecycleDialogApi } from '../shared/daemon-lifecycle-dialog'
import { ipcInvoke } from '../shared/contracts/window-channels'
import { normalizeThemePreference } from '../shared/theme'

const theme = process.argv.find(value => value.startsWith('--daemon-lifecycle-theme='))?.split('=')[1]
const density = process.argv.find(value => value.startsWith('--daemon-lifecycle-density='))?.split('=')[1]
const lifecycleBridge: DaemonLifecycleDialogApi = {
  appearance: {
    theme: normalizeThemePreference(theme, 'system'),
    ...(density === 'small' || density === 'standard' || density === 'large' ? { fontSize: density } : {})
  },
  state: () => ipcRenderer.invoke(ipcInvoke.daemonLifecycleDialog.state),
  decide: input => ipcRenderer.invoke(ipcInvoke.daemonLifecycleDialog.decide, input)
}
contextBridge.exposeInMainWorld('daemonLifecycleDialog', lifecycleBridge)

export const ipcInvoke = {
  tray: {
    ready: 'tray:ready',
    painted: 'tray:painted',
    act: 'tray:act',
    publish: 'tray:publish'
  },
  docxPreviewResult: 'docxPreview:result',
  daemonQuit: { state: 'daemonQuit:state', decide: 'daemonQuit:decide' },
  daemonLifecycleDialog: { state: 'daemonLifecycleDialog:state', decide: 'daemonLifecycleDialog:decide' }
} as const

export const ipcEvent = {
  trayMenuState: 'tray:menu-state',
  docxPreviewInput: 'docxPreview:input',
  themeChanged: 'settings:themeChanged'
} as const

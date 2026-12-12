export const preloadEntries = ['index', 'docx-preview', 'tray-menu', 'daemon-lifecycle', 'daemon-quit'] as const
export type PreloadEntry = typeof preloadEntries[number]

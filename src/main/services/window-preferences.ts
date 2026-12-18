import { join } from 'node:path'
import type { WebPreferences } from 'electron'
import type { PreloadEntry } from '@main/platform/preload-entries.mts'

export function windowPreferences(entry: PreloadEntry): WebPreferences {
  return {
    preload: join(__dirname, `../preload/${entry}.js`),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    spellcheck: false
  }
}
